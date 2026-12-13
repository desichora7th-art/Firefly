#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Firefly - a tiny 100% local realtime chat server with P2P federation.

* Pure Python standard library only (no pip installs). Works on Python 3.8+,
  including the last Windows 7-compatible Python (3.8.10).
* All data (accounts, friends, messages) lives in ./firefly_data/firefly.db
  (SQLite) next to this file. Nothing ever goes to an internet service.
* Realtime via a hand-rolled WebSocket endpoint at ws://host:port/ws
  (RFC 6455 implemented here so no third-party package is needed).
* P2P: every Firefly server is independent. To chat with someone on a
  different server you add "username" + "their server address (ip:port)";
  the two servers then relay messages to each other directly (peer-to-peer
  federation, Diffie-Hellman handshake + HMAC-signed requests, no accounts
  ever leave their home server).

Run:      python server.py            (opens http://127.0.0.1:8765)
Options:  --port 8765   --host 0.0.0.0   --no-browser
Stop:     Ctrl+C
"""

import argparse
import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import socket
import sqlite3
import struct
import sys
import threading
import time
import urllib.request
import urllib.error
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

APP_NAME = "Firefly"
VERSION = "2.0.0"

ROOT = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(ROOT, "static")
DATA_DIR = os.environ.get("FIREFLY_DATA_DIR") or os.path.join(ROOT, "firefly_data")
DB_PATH = os.path.join(DATA_DIR, "firefly.db")

WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
MAX_BODY = 64 * 1024            # max JSON API request body (bytes)
MAX_UPLOAD = 25 * 1024 * 1024   # max uploaded file size (bytes)
MAX_FED_BODY = 40 * 1024 * 1024  # max federated payload (file messages are base64)
MAX_MESSAGE = 2000              # max chat message length (chars)
MAX_FRAME = 1 << 20             # max WebSocket frame (bytes)
TOKEN_TTL = 30 * 24 * 3600      # login token lifetime (30 days)
PBKDF2_ITERS = 120000

USERNAME_RE = re.compile(r"^[A-Za-z0-9_]{3,20}$")
HEXCOLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")

RATE_WINDOW = 10.0              # message flood protection
RATE_MAX = 25


# ---------------------------------------------------------------------------
# Database (SQLite, one connection + global lock - plenty for a local chat)
# ---------------------------------------------------------------------------

_db = None
_db_lock = threading.RLock()


def now():
    return int(time.time())


def init_db():
    global _db
    os.makedirs(DATA_DIR, exist_ok=True)
    _db = sqlite3.connect(DB_PATH, check_same_thread=False)
    _db.row_factory = sqlite3.Row
    _db.execute("PRAGMA journal_mode=WAL")
    _db.execute("PRAGMA synchronous=NORMAL")
    _db.executescript("""
        CREATE TABLE IF NOT EXISTS users(
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            username     TEXT NOT NULL COLLATE NOCASE UNIQUE,
            pass_hash    TEXT NOT NULL,
            salt         TEXT NOT NULL,
            display_name TEXT NOT NULL DEFAULT '',
            avatar       TEXT NOT NULL DEFAULT '',
            avatar_color TEXT NOT NULL DEFAULT '',
            status_text  TEXT NOT NULL DEFAULT '',
            created_at   INTEGER NOT NULL,
            last_seen    INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS tokens(
            token      TEXT PRIMARY KEY,
            user_id    INTEGER NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS friends(
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id      INTEGER NOT NULL,
            friend_id    INTEGER NOT NULL,
            status       TEXT NOT NULL DEFAULT 'pending',
            requested_by INTEGER NOT NULL,
            last_read_id INTEGER NOT NULL DEFAULT 0,
            created_at   INTEGER NOT NULL,
            UNIQUE(user_id, friend_id)
        );
        CREATE TABLE IF NOT EXISTS messages(
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            sender_id    INTEGER NOT NULL,
            recipient_id INTEGER NOT NULL,
            body         TEXT NOT NULL,
            created_at   INTEGER NOT NULL,
            remote_mid   INTEGER,
            delivered    INTEGER NOT NULL DEFAULT 1,
            group_id     INTEGER,
            kind         TEXT NOT NULL DEFAULT 'text',
            meta         TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_msgs_pair
            ON messages(sender_id, recipient_id, id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_msgs_remote
            ON messages(sender_id, remote_mid) WHERE remote_mid IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_msgs_group
            ON messages(group_id, id);
        CREATE TABLE IF NOT EXISTS files(
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id   INTEGER NOT NULL,
            name       TEXT NOT NULL,
            size       INTEGER NOT NULL,
            mime       TEXT NOT NULL DEFAULT '',
            kind       TEXT NOT NULL DEFAULT 'other',
            data       BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS groups(
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            name        TEXT NOT NULL,
            kind        TEXT NOT NULL DEFAULT 'group',
            description TEXT NOT NULL DEFAULT '',
            color       TEXT NOT NULL DEFAULT '',
            owner_id    INTEGER NOT NULL,
            join_code   TEXT NOT NULL DEFAULT '',
            created_at  INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS group_members(
            group_id  INTEGER NOT NULL,
            user_id   INTEGER NOT NULL,
            role      TEXT NOT NULL DEFAULT 'member',
            joined_at INTEGER NOT NULL,
            UNIQUE(group_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS group_reads(
            group_id    INTEGER NOT NULL,
            user_id     INTEGER NOT NULL,
            last_read_id INTEGER NOT NULL DEFAULT 0,
            UNIQUE(group_id, user_id)
        );
        CREATE TABLE IF NOT EXISTS peers(
            server_id TEXT PRIMARY KEY,
            name      TEXT NOT NULL DEFAULT '',
            key       TEXT NOT NULL DEFAULT '',
            host      TEXT NOT NULL DEFAULT '',
            port      INTEGER NOT NULL DEFAULT 0,
            last_seen INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS fed_outbox(
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            peer_id    TEXT NOT NULL,
            kind       TEXT NOT NULL,
            data       TEXT NOT NULL,
            dest       TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS meta(
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
    """)
    # migrations for databases created with v1.0/v1.1
    for stmt in ("ALTER TABLE users ADD COLUMN is_remote INTEGER NOT NULL DEFAULT 0",
                 "ALTER TABLE users ADD COLUMN remote_uid TEXT NOT NULL DEFAULT ''",
                 "ALTER TABLE users ADD COLUMN remote_peer TEXT NOT NULL DEFAULT ''",
                 "ALTER TABLE messages ADD COLUMN remote_mid INTEGER",
                 "ALTER TABLE messages ADD COLUMN delivered INTEGER NOT NULL DEFAULT 1",
                 "ALTER TABLE messages ADD COLUMN group_id INTEGER",
                 "ALTER TABLE messages ADD COLUMN kind TEXT NOT NULL DEFAULT 'text'",
                 "ALTER TABLE messages ADD COLUMN meta TEXT NOT NULL DEFAULT ''"):
        try:
            _db.execute(stmt)
        except sqlite3.OperationalError:
            pass                       # column already exists
    _db.commit()


def q(sql, params=(), fetch="run"):
    with _db_lock:
        cur = _db.execute(sql, params)
        if fetch == "all":
            return cur.fetchall()
        if fetch == "one":
            return cur.fetchone()
        _db.commit()
        return cur.lastrowid


# ---------------------------------------------------------------------------
# Passwords / tokens / users
# ---------------------------------------------------------------------------

def make_salt():
    return secrets.token_hex(16)


def hash_pw(password, salt_hex):
    return hashlib.pbkdf2_hmac(
        "sha256", password.encode("utf-8"), bytes.fromhex(salt_hex), PBKDF2_ITERS
    ).hex()


def get_user_by_name(name):
    return q("SELECT * FROM users WHERE username = ?", (name,), "one")


def get_user_by_id(uid):
    return q("SELECT * FROM users WHERE id = ?", (uid,), "one")


def public_user(u):
    if u is None:
        return None
    out = {
        "id": u["id"],
        "username": u["username"],
        "display_name": u["display_name"] or u["username"],
        "avatar": u["avatar"] or "",
        "avatar_color": u["avatar_color"] or "",
        "status_text": u["status_text"] or "",
        "last_seen": u["last_seen"] or 0,
        "remote": None,
    }
    if u["is_remote"]:
        peer = get_peer(u["remote_peer"])
        out["remote"] = {
            "host": peer["host"] if peer else "",
            "port": peer["port"] if peer else 0,
            "server_name": peer["name"] if peer else "",
        }
    return out


def create_token(uid):
    t = secrets.token_hex(32)
    q("INSERT INTO tokens(token, user_id, created_at) VALUES(?,?,?)", (t, uid, now()))
    return t


def user_for_token(token):
    if not token:
        return None
    row = q(
        "SELECT u.*, t.created_at AS token_created FROM tokens t "
        "JOIN users u ON u.id = t.user_id WHERE t.token = ?",
        (token,), "one",
    )
    if not row:
        return None
    if now() - row["token_created"] > TOKEN_TTL:
        q("DELETE FROM tokens WHERE token = ?", (token,))
        return None
    return row


def friend_ids(uid):
    return [r["friend_id"] for r in q(
        "SELECT friend_id FROM friends WHERE user_id=? AND status='accepted'",
        (uid,), "all")]


def is_friend(a, b):
    return q(
        "SELECT 1 FROM friends WHERE user_id=? AND friend_id=? AND status='accepted'",
        (a, b), "one") is not None


# ---------------------------------------------------------------------------
# Files / attachments
# ---------------------------------------------------------------------------

CODE_EXTS = {".py", ".js", ".ts", ".jsx", ".tsx", ".html", ".htm", ".css",
             ".json", ".md", ".txt", ".sh", ".bat", ".c", ".cpp", ".h", ".hpp",
             ".java", ".kt", ".cs", ".go", ".rs", ".rb", ".php", ".lua", ".sql",
             ".yml", ".yaml", ".xml", ".ini", ".cfg", ".toml", ".swift"}

def sanitize_filename(name):
    name = os.path.basename(str(name or "file")).strip()
    name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name)
    name = name.strip(". ") or "file"
    return name[:120]


def file_kind(name, mime):
    mime = (mime or "").lower()
    ext = os.path.splitext(name.lower())[1]
    if mime.startswith("image/"):
        return "image"
    if mime.startswith("video/"):
        return "video"
    if mime.startswith("audio/"):
        return "audio"
    if mime == "application/pdf" or ext == ".pdf":
        return "pdf"
    if ext in CODE_EXTS or mime.startswith("text/"):
        return "code"
    if ext in (".doc", ".docx", ".odt", ".rtf"):
        return "doc"
    if ext in (".ppt", ".pptx", ".odp", ".key"):
        return "ppt"
    if ext in (".xls", ".xlsx", ".ods", ".csv"):
        return "sheet"
    if ext in (".zip", ".rar", ".7z", ".tar", ".gz"):
        return "archive"
    return "other"


def insert_file(owner_id, name, mime, data):
    return q(
        "INSERT INTO files(owner_id, name, size, mime, kind, data, created_at) "
        "VALUES(?,?,?,?,?,?,?)",
        (owner_id, name, len(data), mime, file_kind(name, mime),
         sqlite3.Binary(data), now()))


def get_file(fid):
    return q("SELECT * FROM files WHERE id=?", (fid,), "one")


def public_file(f):
    if f is None:
        return None
    return {"id": f["id"], "name": f["name"], "size": f["size"],
            "mime": f["mime"], "kind": f["kind"]}


# ---------------------------------------------------------------------------
# Groups / communities  (roles: owner > admin > member > visitor)
# ---------------------------------------------------------------------------

GROUP_ROLES = ("owner", "admin", "member", "visitor")
ROLE_RANK = {"owner": 3, "admin": 2, "member": 1, "visitor": 0}


def group_role(gid, uid):
    row = q("SELECT role FROM group_members WHERE group_id=? AND user_id=?",
            (gid, uid), "one")
    return row["role"] if row else None


def group_member_ids(gid):
    return [r["user_id"] for r in q(
        "SELECT user_id FROM group_members WHERE group_id=?", (gid,), "all")]


def is_group_member(gid, uid):
    return group_role(gid, uid) is not None


def public_group(g, uid):
    role = group_role(g["id"], uid)
    lm = q("SELECT id, sender_id, body, kind, created_at FROM messages WHERE "
           "group_id=? ORDER BY id DESC LIMIT 1", (g["id"],), "one")
    unread = 0
    if role:
        lr = q("SELECT last_read_id FROM group_reads WHERE group_id=? AND "
               "user_id=?", (g["id"], uid), "one")
        last_read = lr["last_read_id"] if lr else 0
        unread = q("SELECT COUNT(*) AS c FROM messages WHERE group_id=? AND "
                   "id>? AND sender_id!=?",
                   (g["id"], last_read, uid), "one")["c"]
    members = q("SELECT COUNT(*) AS c FROM group_members WHERE group_id=?",
                (g["id"],), "one")["c"]
    out = {
        "id": g["id"], "name": g["name"], "kind": g["kind"],
        "description": g["description"], "color": g["color"],
        "owner_id": g["owner_id"], "members": members, "role": role,
        "unread": unread,
    }
    if role in ("owner", "admin") and g["join_code"]:
        out["join_code"] = g["join_code"]
    if lm:
        out["last_message"] = {"id": lm["id"], "sender_id": lm["sender_id"],
                               "body": lm["body"], "kind": lm["kind"],
                               "created_at": lm["created_at"]}
    return out


def broadcast_group(gid, payload, exclude=None):
    """Send a WS payload to every online member of a group."""
    with online_lock:
        targets = set()
        for uid in group_member_ids(gid):
            if exclude is not None and uid == exclude:
                continue
            targets.update(online.get(uid, ()))
    for ws in targets:
        ws.send_json(payload)


def make_join_code():
    alphabet = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
    return "".join(secrets.choice(alphabet) for _ in range(6))


def check_rate(uid):
    """Flood protection. Returns True if the user is sending too fast."""
    tn = time.time()
    with rate_lock:
        lst = [t for t in rate_hits.get(uid, []) if tn - t < RATE_WINDOW]
        if len(lst) >= RATE_MAX:
            rate_hits[uid] = lst
            return True
        lst.append(tn)
        rate_hits[uid] = lst
        return False


# ---------------------------------------------------------------------------
# Online registry + WebSocket plumbing (RFC 6455, hand-rolled)
# ---------------------------------------------------------------------------

online = {}          # user_id -> set(WSClient)
online_lock = threading.Lock()
typing_last = {}     # (user_id, peer_id) -> ts
typing_lock = threading.Lock()
rate_hits = {}       # user_id -> [timestamps]
rate_lock = threading.Lock()


class WSClient(object):
    __slots__ = ("sock", "rfile", "open", "send_lock", "user_id")

    def __init__(self, sock, rfile):
        self.sock = sock
        self.rfile = rfile
        self.open = True
        self.send_lock = threading.Lock()
        self.user_id = None

    def send_frame(self, op, payload):
        """Send one unmasked frame. Returns False if the socket is dead."""
        if not self.open:
            return False
        n = len(payload)
        if n < 126:
            header = struct.pack("!BB", 0x80 | op, n)
        elif n < 65536:
            header = struct.pack("!BBH", 0x80 | op, 126, n)
        else:
            header = struct.pack("!BBQ", 0x80 | op, 127, n)
        try:
            with self.send_lock:
                self.sock.sendall(header + payload)
            return True
        except Exception:
            self.open = False
            return False

    def send_json(self, obj):
        return self.send_frame(
            1, json.dumps(obj, separators=(",", ":")).encode("utf-8"))

    def _read_exact(self, n):
        buf = b""
        while len(buf) < n:
            chunk = self.rfile.read(n - len(buf))
            if not chunk:
                raise ConnectionError("socket closed")
            buf += chunk
        return buf

    def recv_message(self):
        """Return the next text message as str, or None when closed."""
        frag = None
        while True:
            hdr = self._read_exact(2)
            b1, b2 = hdr[0], hdr[1]
            opcode = b1 & 0x0F
            fin = bool(b1 & 0x80)
            masked = bool(b2 & 0x80)
            ln = b2 & 0x7F
            if ln == 126:
                ln = struct.unpack("!H", self._read_exact(2))[0]
            elif ln == 127:
                ln = struct.unpack("!Q", self._read_exact(8))[0]
            if ln > MAX_FRAME:
                raise ConnectionError("frame too large")
            mask = self._read_exact(4) if masked else b""
            payload = self._read_exact(ln) if ln else b""
            if masked and payload:
                payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))

            if opcode == 8:                       # close
                self.open = False
                try:
                    self.send_frame(8, payload[:2])
                except Exception:
                    pass
                return None
            if opcode == 9:                       # ping -> pong
                self.send_frame(10, payload)
                continue
            if opcode == 10:                      # pong
                continue
            if opcode in (1, 2):                  # text / binary data
                if frag is not None:
                    raise ConnectionError("unexpected new data frame")
                if fin:
                    try:
                        return payload.decode("utf-8")
                    except UnicodeDecodeError:
                        return None
                frag = payload
            elif opcode == 0:                     # continuation
                if frag is None:
                    raise ConnectionError("unexpected continuation frame")
                frag += payload
                if fin:
                    data, frag = frag, None
                    try:
                        return data.decode("utf-8")
                    except UnicodeDecodeError:
                        return None
            # else: ignore unknown opcode


def sockets_of(uid):
    with online_lock:
        return list(online.get(uid, ()))


def prune_socket(ws):
    """Remove ws from the registry. Returns True if the user went fully offline."""
    with online_lock:
        s = online.get(ws.user_id)
        if s is None:
            return True
        s.discard(ws)
        if s:
            return False
        del online[ws.user_id]
        return True


def drop_socket(ws):
    """Registry cleanup + presence broadcast + last_seen update."""
    if not ws.user_id:
        return
    went_offline = prune_socket(ws)
    if went_offline:
        q("UPDATE users SET last_seen=? WHERE id=?", (now(), ws.user_id))
        broadcast_presence(ws.user_id, False)


def send_to_user(uid, obj):
    for ws in sockets_of(uid):
        ws.send_json(obj)


def broadcast_presence(uid, is_online):
    targets = set()
    with online_lock:
        for f in friend_ids(uid):
            targets.update(online.get(f, ()))
    payload = json.dumps(
        {"type": "presence", "user_id": uid, "online": is_online},
        separators=(",", ":")).encode("utf-8")
    for ws in targets:
        ws.send_frame(1, payload)


def pinger_loop(stop_event):
    """Send a WebSocket ping to every open socket every 25s so dead
    connections are detected (browsers answer automatically)."""
    while not stop_event.wait(25):
        with online_lock:
            socks = [w for s in online.values() for w in list(s)]
        for w in socks:
            if not w.send_frame(9, b""):
                drop_socket(w)


def accept_pair(pending_row):
    """Accept a pending friend request: mark it accepted + mirror row."""
    rid = pending_row["id"]
    q("UPDATE friends SET status='accepted' WHERE id=?", (rid,))
    q(
        "INSERT OR IGNORE INTO friends(user_id, friend_id, status, requested_by, "
        "last_read_id, created_at) VALUES(?,?,'accepted',?,0,?)",
        (pending_row["friend_id"], pending_row["user_id"],
         pending_row["requested_by"], now()),
    )


# ---------------------------------------------------------------------------
# P2P federation: two independent Firefly servers relay messages to each other
# ---------------------------------------------------------------------------

# RFC 3526 2048-bit MODP group (group 14) for the server-to-server handshake.
DH_P = int((
    "FFFFFFFFFFFFFFFFC90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74"
    "020BBEA63B139B22514A08798E3404DDEF9519B3CD3A431B302B0A6DF25F1437"
    "4FE1356D6D51C245E485B576625E7EC6F44C42E9A637ED6B0BFF5CB6F406B7ED"
    "EE386BFB5A899FA5AE9F24117C4B1FE649286651ECE45B3DC2007CB8A163BF05"
    "98DA48361C55D39A69163FA8FD24CF5F83655D23DCA3AD961C62F356208552BB"
    "9ED529077096966D670C354E4ABC9804F1746C08CA18217C32905E462E36CE3B"
    "E39E772C180E86039B2783A2EC07A28FB5C55DF06F4C52C9DE2BCBF695581718"
    "3995497CEA956AE515D2261898FA051015728E5A8AACAA68FFFFFFFFFFFFFFFF"), 16)
DH_G = 2

FED_TS_TTL = 600                    # signed request timestamp window (seconds)
FED_TIMEOUT = 6                     # HTTP timeout for server-to-server calls
FED_MAX_QUEUED = 300                # max events served per poll

fed_lock = threading.RLock()        # serialises handshakes per call site


class FedError(Exception):
    pass


class FedAuthError(FedError):
    pass


# -- server identity ---------------------------------------------------------

SERVER_ID = ""
SERVER_NAME = ""


def init_server_identity():
    """Stable random server id + hostname, stored in the local DB."""
    global SERVER_ID, SERVER_NAME
    row = q("SELECT value FROM meta WHERE key='server_id'", (), "one")
    if row:
        SERVER_ID = row["value"]
    else:
        SERVER_ID = secrets.token_hex(16)
        q("INSERT INTO meta(key, value) VALUES('server_id', ?)", (SERVER_ID,))
    row = q("SELECT value FROM meta WHERE key='server_name'", (), "one")
    name = row["value"] if row else (socket.gethostname() or "firefly")
    if not row:
        q("INSERT INTO meta(key, value) VALUES('server_name', ?)", (name,))
    SERVER_NAME = name
    return name


def set_server_name(name):
    global SERVER_NAME
    name = name.strip()[:40] or "firefly"
    SERVER_NAME = name
    q("UPDATE meta SET value=? WHERE key='server_name'", (name,))


# -- peers -------------------------------------------------------------------

def get_peer(server_id):
    return q("SELECT * FROM peers WHERE server_id=?", (server_id,), "one")


def upsert_peer(server_id, name, key, host="", port=0):
    with fed_lock:
        row = get_peer(server_id)
        if row is None:
            q("INSERT INTO peers(server_id, name, key, host, port, last_seen) "
              "VALUES(?,?,?,?,?,?)",
              (server_id, name, key, host, port, now()))
        else:
            q("UPDATE peers SET name=?, key=?, last_seen=?, "
              "host=CASE WHEN ?!='' THEN ? ELSE host END, "
              "port=CASE WHEN ?!=0 THEN ? ELSE port END WHERE server_id=?",
              (name, key, now(), host, host, port, port, server_id))
    return get_peer(server_id)


# -- remote ("shadow") users -------------------------------------------------
# A shadow user is a lightweight local placeholder for someone whose real
# account lives on a peer server. They can never log in (no password hash).

def sanitize_username(name):
    name = re.sub(r"[^A-Za-z0-9_]", "", str(name or ""))
    return name[:20]


def get_or_create_shadow(peer_id, r_uid, profile=None):
    r_uid = str(r_uid)
    row = q("SELECT * FROM users WHERE is_remote=1 AND remote_peer=? AND "
            "remote_uid=?", (peer_id, r_uid), "one")
    if row:
        if profile:
            q("UPDATE users SET display_name=?, avatar=?, avatar_color=?, "
              "status_text=? WHERE id=?",
              (profile.get("display_name") or row["display_name"],
               profile.get("avatar") or row["avatar"],
               profile.get("avatar_color") or row["avatar_color"],
               profile.get("status_text") or row["status_text"],
               row["id"]))
            row = get_user_by_id(row["id"])
        return row
    uname = sanitize_username(profile.get("username") if profile else "") \
        or "friend"
    base = uname
    while get_user_by_name(uname):
        uname = ("%s~%s" % (base[:14], r_uid))[:20]
        if not get_user_by_name(uname):
            break
    uid = q(
        "INSERT INTO users(username, pass_hash, salt, display_name, avatar, "
        "avatar_color, status_text, created_at, last_seen, is_remote, "
        "remote_uid, remote_peer) VALUES(?,?,?,?,?,?,?,?,?,1,?,?)",
        (uname, "", "",
         (profile.get("display_name") if profile else "") or uname,
         (profile.get("avatar") if profile else "") or "",
         (profile.get("avatar_color") if profile else "") or "",
         (profile.get("status_text") if profile else "") or "",
         now(), 0, r_uid, peer_id))
    return get_user_by_id(uid)


def shadow_of(peer_id, r_uid):
    return q("SELECT * FROM users WHERE is_remote=1 AND remote_peer=? AND "
             "remote_uid=?", (peer_id, str(r_uid)), "one")


def shadows_of_peer(peer_id):
    return q("SELECT * FROM users WHERE is_remote=1 AND remote_peer=?",
             (peer_id,), "all")


# -- shadow presence ---------------------------------------------------------

shadow_online = {}                  # shadow user_id -> last confirmed ts
shadow_lock = threading.Lock()


def shadow_is_online(uid):
    with shadow_lock:
        return shadow_online.get(uid, 0) > now() - 75


def set_shadow_online(uid, is_on):
    """Track remote-friend presence; broadcast transitions to local friends."""
    changed = False
    with shadow_lock:
        was = uid in shadow_online
        if is_on:
            shadow_online[uid] = time.time()
        elif was:
            del shadow_online[uid]
        changed = was != is_on
    if changed:
        broadcast_presence(uid, is_on)


# -- wire format: XOR keystream (sha256-CTR) + HMAC-SHA256 signing ------------

def keystream_xor(key_hex, nonce, data):
    out = bytearray()
    kb = bytes.fromhex(key_hex)
    counter = 0
    while len(out) < len(data):
        out += hashlib.sha256(
            kb + nonce.encode("utf-8") + b":%d" % counter).digest()
        counter += 1
    return bytes(b ^ out[i] for i, b in enumerate(data))


def fed_sign(key_hex, ts, nonce, body):
    msg = ("%s\n" % ts).encode("utf-8") + nonce.encode("utf-8") + \
        hashlib.sha256(body).digest()
    return hmac.new(bytes.fromhex(key_hex), msg, hashlib.sha256).hexdigest()


def fed_http_post(host, port, path, body, headers=None, timeout=FED_TIMEOUT):
    url = "http://%s:%s%s" % (host, port, path)
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers=dict({"Content-Type": "application/json"}, **(headers or {})))
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return resp.read(), dict(resp.headers)
    except urllib.error.HTTPError as e:
        try:
            payload = json.loads(e.read().decode("utf-8"))
            msg = payload.get("error") or ("HTTP %s" % e.code)
        except Exception:
            msg = "HTTP %s" % e.code
        if e.code == 401:
            raise FedAuthError(msg)
        raise FedError(msg)
    except (urllib.error.URLError, socket.timeout, OSError) as e:
        raise FedError("couldn't reach the server at %s:%s" % (host, port))


def fed_hello(host, port):
    """Handshake with a peer server: Diffie-Hellman -> shared HMAC key."""
    priv = secrets.randbelow(DH_P - 3) + 2
    pub = pow(DH_G, priv, DH_P)
    body = json.dumps({"server_id": SERVER_ID, "name": SERVER_NAME,
                       "pubkey": str(pub), "proto": 1}).encode("utf-8")
    raw, _ = fed_http_post(host, port, "/api/fed/hello", body)
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise FedError("that address is not a Firefly server")
    if not data.get("ok"):
        raise FedError(data.get("error") or "handshake failed")
    try:
        their_pub = int(data.get("pubkey"))
        if not (2 <= their_pub <= DH_P - 2):
            raise ValueError
    except (TypeError, ValueError):
        raise FedError("bad handshake from that server")
    shared = pow(their_pub, priv, DH_P)
    key = hashlib.sha256(b"%d" % shared).hexdigest()
    peer_id = str(data.get("server_id") or "")
    if not peer_id or peer_id == SERVER_ID:
        raise FedError("bad server identity")
    return upsert_peer(peer_id, str(data.get("name") or ""), key, host, port)


def fed_signed_post(peer, path, payload, timeout=FED_TIMEOUT):
    """Send one HMAC-signed (and encrypted) request to a peer server."""
    body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    nonce = secrets.token_hex(12)
    body = keystream_xor(peer["key"], nonce, body)
    ts = str(now())
    mac = fed_sign(peer["key"], ts, nonce, body)
    raw, hdrs = fed_http_post(
        peer["host"], peer["port"], path, body,
        {"X-Firefly-Fed": "%s %s %s %s" % (SERVER_ID, ts, nonce, mac)},
        timeout)
    rnonce = hdrs.get("X-Firefly-Fed-Resp") or ""
    if rnonce:
        raw = keystream_xor(peer["key"], rnonce, raw)
    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise FedError("bad response from peer server")
    if not data.get("ok"):
        raise FedError(data.get("error") or "peer request failed")
    return data


def fed_call(peer, path, payload, timeout=FED_TIMEOUT):
    """Signed call with automatic re-handshake if the peer rejects our key."""
    for attempt in (0, 1):
        if attempt == 1:
            peer = fed_hello(peer["host"], peer["port"])
        try:
            return fed_signed_post(peer, path, payload, timeout)
        except FedAuthError:
            if attempt == 1:
                raise
        except FedError:
            raise
    raise FedError("unreachable")


def fed_call_addr(host, port, path, payload, timeout=FED_TIMEOUT):
    peer = None
    for row in q("SELECT * FROM peers WHERE host=? AND port=?",
                 (host, port), "all"):
        peer = row
    if peer is None or not peer["key"]:
        peer = fed_hello(host, port)
    return fed_call(peer, path, payload, timeout)


# -- outbound queue ----------------------------------------------------------
# dest=''  -> the peer polls us and fetches these (we may not know its address)
# dest=host:port -> our retry thread pushes them directly to the peer

def fed_queue(peer_id, kind, data, dest=""):
    q("INSERT INTO fed_outbox(peer_id, kind, data, dest, created_at) "
      "VALUES(?,?,?,?,?)",
      (peer_id, kind, json.dumps(data, separators=(",", ":")), dest, now()))


def fed_peer_addr(peer_id):
    row = get_peer(peer_id)
    if row and row["host"]:
        return row
    return None


def fed_push_or_queue(peer_id, path, payload):
    """Try to deliver now; if the peer is unreachable, queue for retry."""
    peer = fed_peer_addr(peer_id)
    if peer is None:
        fed_queue(peer_id, path.rsplit("/", 1)[-1], payload, dest="")
        return False
    try:
        fed_call(peer, path, payload)
        return True
    except FedError:
        fed_queue(peer_id, path.rsplit("/", 1)[-1], payload,
                  dest="%s:%s" % (peer["host"], peer["port"]))
        return False


# -- background loops --------------------------------------------------------

def peers_to_poll():
    ids = set()
    for r in q("SELECT DISTINCT remote_peer AS p FROM users WHERE is_remote=1 "
               "AND remote_peer!=''", (), "all"):
        ids.add(r["p"])
    for r in q("SELECT DISTINCT peer_id AS p FROM fed_outbox WHERE dest=''",
               (), "all"):
        ids.add(r["p"])
    out = []
    for sid in ids:
        row = get_peer(sid)
        if row and row["host"] and row["key"]:
            out.append(row)
    return out


def online_uids_for_peer(peer):
    """Local (non-shadow) users of ours that this peer knows and that are online."""
    out = []
    seen = set()
    for s in shadows_of_peer(peer["server_id"]):
        for f in friend_ids(s["id"]):
            if f in seen:
                continue
            fu = get_user_by_id(f)
            if fu and not fu["is_remote"]:
                seen.add(f)
                with online_lock:
                    if f in online:
                        out.append(f)
    return out


poll_ack = {}                       # peer_id -> last processed outbox event id


def fed_process_event(peer, kind, data):
    """Handle one event fetched from a peer's outbox (peer -> us direction)."""
    if kind == "message":
        sender = get_or_create_shadow(
            peer["server_id"], data.get("from_uid"), data.get("from_user"))
        rcpt = get_user_by_id(int(data.get("to_uid") or 0))
        if rcpt is None or rcpt["is_remote"] or sender is None:
            return
        mkind = str(data.get("kind") or "text")
        meta = data.get("meta") if isinstance(data.get("meta"), dict) else {}
        file_b64 = data.get("file_b64")
        if mkind in ("file", "voice") and file_b64:
            try:
                fdata = base64.b64decode(file_b64)
            except Exception:
                return
            if not fdata or len(fdata) > MAX_UPLOAD:
                return
            fid = insert_file(sender["id"],
                              sanitize_filename(meta.get("name")),
                              str(meta.get("mime") or ""), fdata)
            meta = dict(meta)
            meta["file_id"] = fid
        try:
            mid = q(
                "INSERT OR IGNORE INTO messages(sender_id, recipient_id, body, "
                "created_at, remote_mid, delivered, kind, meta) "
                "VALUES(?,?,?,?,?,1,?,?)",
                (sender["id"], rcpt["id"], str(data.get("body") or "")[:MAX_MESSAGE],
                 int(data.get("ts") or now()), int(data.get("mid") or 0),
                 mkind, json.dumps(meta, separators=(",", ":"))))
        except (TypeError, ValueError):
            return
        if mid:
            set_shadow_online(sender["id"], True)
            send_to_user(rcpt["id"], {"type": "new_message", "message":
                {"id": mid, "sender_id": sender["id"],
                 "recipient_id": rcpt["id"], "body": str(data.get("body") or ""),
                 "created_at": int(data.get("ts") or now()),
                 "kind": mkind, "meta": meta}})
    elif kind == "call":
        shadow = get_or_create_shadow(
            peer["server_id"], data.get("from_uid"), data.get("from_user"))
        rcpt = get_user_by_id(int(data.get("to_uid") or 0))
        if shadow is None or rcpt is None or rcpt["is_remote"]:
            return
        try:
            ts = int(data.get("ts") or 0)
        except (TypeError, ValueError):
            ts = 0
        if now() - ts > 45:                # stale signaling is useless
            return
        payload = dict(data.get("data") or {})
        payload["type"] = str(data.get("ev") or "call_end")
        payload["from"] = shadow["id"]
        send_to_user(rcpt["id"], payload)
    elif kind == "friend_accepted":
        shadow = shadow_of(peer["server_id"], data.get("uid"))
        if shadow is None:
            return
        r_uid = str(data.get("requester") or "")
        if r_uid:
            rows = [r for r in q(
                "SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                (int(r_uid), shadow["id"]), "all") if r["status"] == "pending"]
        else:
            rows = q("SELECT * FROM friends WHERE friend_id=? AND "
                     "status='pending'", (shadow["id"],), "all")
        for row in rows:
            accept_pair(row)
            send_to_user(row["user_id"], {"type": "friend_accepted",
                                          "user": public_user(shadow)})
            send_to_user(row["user_id"], {"type": "friends_updated"})
    elif kind == "friend_denied":
        shadow = shadow_of(peer["server_id"], data.get("uid"))
        if shadow is None:
            return
        r_uid = str(data.get("requester") or "")
        if r_uid:
            rows = [r for r in q(
                "SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                (int(r_uid), shadow["id"]), "all") if r["status"] == "pending"]
        else:
            rows = q("SELECT * FROM friends WHERE friend_id=? AND "
                     "status='pending'", (shadow["id"],), "all")
        users = set()
        for row in rows:
            q("DELETE FROM friends WHERE id=?", (row["id"],))
            users.add(row["user_id"])
        for uid in users:
            send_to_user(uid, {"type": "friends_updated"})
    elif kind == "unfriend":
        shadow = shadow_of(peer["server_id"], data.get("from_uid"))
        rcpt = get_user_by_id(int(data.get("to_uid") or 0))
        if shadow is None or rcpt is None or rcpt["is_remote"]:
            return
        q("DELETE FROM friends WHERE (user_id=? AND friend_id=?) OR "
          "(user_id=? AND friend_id=?)",
          (rcpt["id"], shadow["id"], shadow["id"], rcpt["id"]))
        send_to_user(rcpt["id"], {"type": "friend_removed",
                                  "user_id": shadow["id"]})
        send_to_user(rcpt["id"], {"type": "friends_updated"})
    elif kind == "read":
        shadow = shadow_of(peer["server_id"], data.get("from_uid"))
        rcpt = get_user_by_id(int(data.get("to_uid") or 0))
        if shadow is None or rcpt is None:
            return
        try:
            up_to = int(data.get("up_to") or 0)
        except (TypeError, ValueError):
            up_to = 0
        row = q("SELECT last_read_id FROM friends WHERE user_id=? AND "
                "friend_id=?", (rcpt["id"], shadow["id"]), "one")
        if row and up_to > row["last_read_id"]:
            q("UPDATE friends SET last_read_id=? WHERE user_id=? AND "
              "friend_id=?", (up_to, rcpt["id"], shadow["id"]))
            send_to_user(rcpt["id"], {"type": "read", "user_id": shadow["id"],
                                      "up_to": up_to})
    elif kind == "typing":
        shadow = shadow_of(peer["server_id"], data.get("from_uid"))
        rcpt = get_user_by_id(int(data.get("to_uid") or 0))
        if shadow is None or rcpt is None:
            return
        try:
            ts = int(data.get("ts") or 0)
        except (TypeError, ValueError):
            ts = 0
        if now() - ts > 10:
            return
        send_to_user(rcpt["id"], {"type": "typing", "user_id": shadow["id"],
                                  "typing": bool(data.get("typing"))})


def fed_poll_loop(stop_event):
    """Poll every peer we know the address of: fetch their events for us."""
    interval = max(0.5, float(os.environ.get("FIREFLY_POLL") or 3))
    while not stop_event.wait(interval):
        for peer in peers_to_poll():
            try:
                ack = poll_ack.get(peer["server_id"], 0)
                data = fed_call(peer, "/api/fed/poll",
                                {"ack": ack,
                                 "online": online_uids_for_peer(peer)})
            except FedError:
                continue
            top = ack
            for ev in (data.get("events") or [])[:FED_MAX_QUEUED]:
                try:
                    fed_process_event(peer, str(ev.get("kind") or ""),
                                      ev.get("data") or {})
                except Exception:
                    pass
                try:
                    top = max(top, int(ev.get("id") or 0))
                except (TypeError, ValueError):
                    pass
            poll_ack[peer["server_id"]] = top
            for p in (data.get("presence") or []):
                shadow = shadow_of(peer["server_id"], p.get("uid"))
                if shadow:
                    set_shadow_online(shadow["id"], bool(p.get("online")))


def fed_retry_loop(stop_event):
    """Push queued events that we must deliver directly to a known address."""
    while not stop_event.wait(10):
        try:
            rows = q("SELECT * FROM fed_outbox WHERE dest!='' AND kind!='typing' "
                     "ORDER BY id LIMIT 100", (), "all")
        except Exception:
            rows = []
        for r in rows:
            peer = get_peer(r["peer_id"])
            if peer is None or not peer["host"] or not peer["key"]:
                continue
            try:
                fed_call(peer, "/api/fed/" + r["kind"],
                         json.loads(r["data"]))
            except FedError:
                # drop stale entries after a week of failures
                if now() - r["created_at"] > 7 * 24 * 3600:
                    q("DELETE FROM fed_outbox WHERE id=?", (r["id"],))
                continue
            q("DELETE FROM fed_outbox WHERE id=?", (r["id"],))
            if r["kind"] == "message":
                try:
                    q("UPDATE messages SET delivered=1 WHERE id=?",
                      (json.loads(r["data"]).get("local_mid"),))
                except Exception:
                    pass
        # housekeeping: fetch-mode leftovers older than a week
        q("DELETE FROM fed_outbox WHERE dest='' AND created_at < ?",
          (now() - 7 * 24 * 3600,))
        q("DELETE FROM fed_outbox WHERE dest!='' AND created_at < ?",
          (now() - 7 * 24 * 3600,))


# -- address helpers ---------------------------------------------------------

HTTPD_PORT = 8765
LOCAL_IPS = []


def parse_addr(addr):
    """'192.168.1.20' or '192.168.1.20:8765' or 'myhost.example.com:9000'."""
    addr = str(addr).strip().strip("/")
    addr = re.sub(r"^https?://", "", addr)
    if addr.lower().startswith("http"):
        raise ValueError("Use a plain address like 192.168.1.20:8765")
    host, sep, port = addr.rpartition(":")
    if not sep:
        host, port = addr, "8765"
    host = host.strip("[]")
    if not host or len(host) > 253:
        raise ValueError("That server address doesn't look right")
    if "/" in host or " " in host:
        raise ValueError("That server address doesn't look right")
    try:
        p = int(port)
    except ValueError:
        raise ValueError("Port must be a number, like 192.168.1.20:8765")
    if not (1 <= p <= 65535):
        raise ValueError("Port must be between 1 and 65535")
    return host, p


# ---------------------------------------------------------------------------
# HTTP handler: static files + JSON API + WebSocket upgrade
# ---------------------------------------------------------------------------

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Firefly/" + VERSION
    data = {}

    def log_message(self, fmt, *args):    # keep the console clean
        pass

    # -- low-level helpers ---------------------------------------------------

    def _send_json(self, code, obj):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.end_headers()
        self.wfile.write(body)

    def _serve_file(self, fname, ctype):
        path = os.path.join(STATIC_DIR, fname)
        try:
            with open(path, "rb") as f:
                body = f.read()
        except OSError:
            self._send_json(404, {"ok": False,
                                  "error": "missing file static/" + fname})
            return
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def _auth(self):
        h = self.headers.get("Authorization") or ""
        token = h[7:].strip() if h.startswith("Bearer ") else None
        row = user_for_token(token)
        if not row:
            self._send_json(401, {"ok": False, "error": "Please sign in again"})
            return None
        return row

    # -- routing -------------------------------------------------------------

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers",
                         "Content-Type, Authorization")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):
        url = urlparse(self.path)
        path = url.path
        if path == "/ws":
            return self.handle_ws()
        if path in ("/", "/index.html"):
            return self._serve_file("index.html", "text/html; charset=utf-8")
        if path == "/style.css":
            return self._serve_file("style.css", "text/css; charset=utf-8")
        if path == "/app.js":
            return self._serve_file("app.js", "text/javascript; charset=utf-8")
        if path == "/health":
            return self._send_json(200, {"ok": True, "app": APP_NAME,
                                         "version": VERSION,
                                         "server_name": SERVER_NAME,
                                         "server_id": SERVER_ID})
        if path == "/api/me":
            return self.api_me()
        if path == "/api/friends":
            return self.api_friends()
        if path == "/api/messages":
            return self.api_messages_get(parse_qs(url.query))
        if path == "/api/serverinfo":
            return self.api_serverinfo()
        m = re.match(r"^/api/file/(\d+)$", path)
        if m:
            return self.api_file_get(int(m.group(1)), parse_qs(url.query))
        if path == "/api/groups":
            return self.api_groups_list()
        if path == "/api/groups/discover":
            return self.api_groups_discover()
        if path == "/api/groups/members":
            return self.api_groups_members(parse_qs(url.query))
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_POST(self):
        path = urlparse(self.path).path
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = 0
        if path.startswith("/api/fed/"):
            if length > MAX_FED_BODY:
                return self._send_json(413, {"ok": False,
                                             "error": "Body too large"})
            raw = self.rfile.read(length) if length > 0 else b""
            return self.handle_fed(path, raw)   # body may be encrypted
        if path == "/api/upload":
            if length > MAX_UPLOAD:
                return self._send_json(413, {"ok": False, "error":
                    "File too large (max 25 MB)"})
            return self.api_upload(length)
        if length > MAX_BODY:
            return self._send_json(413, {"ok": False, "error": "Body too large"})
        raw = self.rfile.read(length) if length > 0 else b""
        try:
            data = json.loads(raw.decode("utf-8")) if raw else {}
        except Exception:
            return self._send_json(400, {"ok": False, "error": "Invalid JSON"})
        if not isinstance(data, dict):
            return self._send_json(400, {"ok": False, "error": "Invalid JSON"})
        routes = {
            "/api/register":        self.api_register,
            "/api/login":           self.api_login,
            "/api/logout":          self.api_logout,
            "/api/profile":         self.api_profile,
            "/api/password":        self.api_password,
            "/api/friends/add":     self.api_friends_add,
            "/api/friends/respond": self.api_friends_respond,
            "/api/friends/remove":  self.api_friends_remove,
            "/api/friends/read":    self.api_read,
            "/api/messages":        self.api_message_send,
            "/api/groups/create":   self.api_groups_create,
            "/api/groups/edit":     self.api_groups_edit,
            "/api/groups/invite":   self.api_groups_invite,
            "/api/groups/join":     self.api_groups_join,
            "/api/groups/role":     self.api_groups_role,
            "/api/groups/kick":     self.api_groups_kick,
            "/api/groups/leave":    self.api_groups_leave,
            "/api/groups/remove":   self.api_groups_remove,
            "/api/groups/read":     self.api_groups_read,
        }
        handler = routes.get(path)
        if not handler:
            return self._send_json(404, {"ok": False, "error": "Not found"})
        self.data = data
        return handler()

    # -- auth API ------------------------------------------------------------

    def api_register(self):
        d = self.data
        username = str(d.get("username") or "").strip()
        password = str(d.get("password") or "")
        if not USERNAME_RE.match(username):
            return self._send_json(400, {"ok": False, "error":
                "Username must be 3-20 letters, numbers or underscores"})
        if len(password) < 4:
            return self._send_json(400, {"ok": False, "error":
                "Password must be at least 4 characters"})
        if len(password) > 128:
            return self._send_json(400, {"ok": False, "error":
                "Password too long (max 128)"})
        if get_user_by_name(username):
            return self._send_json(409, {"ok": False, "error":
                "That username is already taken on this server"})
        salt = make_salt()
        uid = q(
            "INSERT INTO users(username, pass_hash, salt, display_name, "
            "created_at, last_seen) VALUES(?,?,?,?,?,?)",
            (username, hash_pw(password, salt), salt, username, now(), now()))
        token = create_token(uid)
        self._send_json(200, {"ok": True, "token": token,
                              "user": public_user(get_user_by_id(uid))})

    def api_login(self):
        d = self.data
        username = str(d.get("username") or "").strip()
        password = str(d.get("password") or "")
        row = get_user_by_name(username) if username else None
        if not row or not hmac.compare_digest(
                row["pass_hash"], hash_pw(password, row["salt"])):
            return self._send_json(401, {"ok": False, "error":
                "Invalid username or password"})
        q("UPDATE users SET last_seen=? WHERE id=?", (now(), row["id"]))
        token = create_token(row["id"])
        self._send_json(200, {"ok": True, "token": token,
                              "user": public_user(row)})

    def api_logout(self):
        me = self._auth()
        if not me:
            return
        h = self.headers.get("Authorization") or ""
        token = h[7:].strip()
        q("DELETE FROM tokens WHERE token=?", (token,))
        self._send_json(200, {"ok": True})

    def api_me(self):
        me = self._auth()
        if not me:
            return
        self._send_json(200, {"ok": True, "user": public_user(me),
                              "server": VERSION})

    def api_password(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        current = str(d.get("current") or "")
        new = str(d.get("new") or "")
        if not hmac.compare_digest(me["pass_hash"], hash_pw(current, me["salt"])):
            return self._send_json(400, {"ok": False,
                                         "error": "Current password is wrong"})
        if len(new) < 4:
            return self._send_json(400, {"ok": False, "error":
                "New password must be at least 4 characters"})
        salt = make_salt()
        q("UPDATE users SET pass_hash=?, salt=? WHERE id=?",
          (hash_pw(new, salt), salt, me["id"]))
        self._send_json(200, {"ok": True})

    def api_profile(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        display = str(d.get("display_name") or "").strip()[:32]
        status = str(d.get("status_text") or "").strip()[:120]
        avatar = str(d.get("avatar") or "").strip()[:8]
        color = str(d.get("avatar_color") or "").strip()
        if color and not HEXCOLOR_RE.match(color):
            color = ""
        if not display:
            display = me["username"]
        q("UPDATE users SET display_name=?, status_text=?, avatar=?, "
          "avatar_color=? WHERE id=?",
          (display, status, avatar, color, me["id"]))
        u = public_user(get_user_by_id(me["id"]))
        payload = {"type": "profile_updated", "user": u}
        send_to_user(me["id"], payload)
        for f in friend_ids(me["id"]):
            send_to_user(f, payload)
        self._send_json(200, {"ok": True, "user": u})

    # -- friends API ---------------------------------------------------------

    def api_friends(self):
        me = self._auth()
        if not me:
            return
        friends = []
        rows = q("SELECT friend_id, last_read_id FROM friends "
                 "WHERE user_id=? AND status='accepted'", (me["id"],), "all")
        for r in rows:
            fu = get_user_by_id(r["friend_id"])
            if not fu:
                continue
            lm = q(
                "SELECT id, sender_id, body, created_at FROM messages WHERE "
                "(sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?) "
                "ORDER BY id DESC LIMIT 1",
                (me["id"], fu["id"], fu["id"], me["id"]), "one")
            unread = q(
                "SELECT COUNT(*) AS c FROM messages WHERE sender_id=? AND "
                "recipient_id=? AND id>?",
                (fu["id"], me["id"], r["last_read_id"]), "one")["c"]
            with online_lock:
                is_on = fu["id"] in online
            if fu["is_remote"]:
                is_on = shadow_is_online(fu["id"])
            item = {"user": public_user(fu), "online": is_on,
                    "last_read_id": r["last_read_id"], "unread": unread}
            if lm:
                item["last_message"] = {"id": lm["id"], "sender_id": lm["sender_id"],
                                        "body": lm["body"],
                                        "created_at": lm["created_at"]}
            friends.append(item)
        friends.sort(key=lambda x: (x.get("last_message") or {}).get("created_at", 0),
                     reverse=True)
        incoming, outgoing = [], []
        for r in q("SELECT id, user_id, friend_id, requested_by FROM friends "
                   "WHERE status='pending' AND (friend_id=? OR user_id=?)",
                   (me["id"], me["id"]), "all"):
            other_id = r["requested_by"] if r["friend_id"] == me["id"] else r["friend_id"]
            other = get_user_by_id(other_id)
            if not other:
                continue
            if r["friend_id"] == me["id"]:
                incoming.append({"request_id": r["id"], "user": public_user(other)})
            else:
                outgoing.append({"request_id": r["id"], "user": public_user(other)})
        self._send_json(200, {"ok": True, "friends": friends,
                              "incoming": incoming, "outgoing": outgoing})

    def api_friends_add(self):
        me = self._auth()
        if not me:
            return
        name = str(self.data.get("username") or "").strip()
        if not name:
            return self._send_json(400, {"ok": False, "error":
                "Type the username of the person to add"})
        addr = str(self.data.get("server") or "").strip()
        if addr:
            try:
                host, port = parse_addr(addr)
            except ValueError as e:
                return self._send_json(400, {"ok": False, "error": str(e)})
            if port == HTTPD_PORT and host in LOCAL_IPS:
                return self._send_json(400, {"ok": False, "error":
                    "That's the address of THIS server - just type the "
                    "username without an address"})
            return self.api_friends_add_remote(me, name, host, port)
        target = get_user_by_name(name)
        if not target:
            return self._send_json(404, {"ok": False, "error":
                'No user called "%s" exists on this server' % name})
        if target["id"] == me["id"]:
            return self._send_json(400, {"ok": False, "error":
                "That's you - add someone else"})
        mine = q("SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                 (me["id"], target["id"]), "one")
        theirs = q("SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                   (target["id"], me["id"]), "one")
        me_pub = public_user(me)
        target_pub = public_user(target)

        if mine and mine["status"] == "accepted":
            return self._send_json(200, {"ok": True, "state": "friends",
                                         "friend": target_pub,
                                         "note": "You are already friends"})
        if theirs and theirs["status"] == "pending" \
                and theirs["requested_by"] == target["id"]:
            accept_pair(theirs)
            send_to_user(target["id"], {"type": "friend_accepted",
                                        "user": me_pub})
            send_to_user(me["id"], {"type": "friend_accepted",
                                    "user": target_pub})
            send_to_user(target["id"], {"type": "friends_updated"})
            send_to_user(me["id"], {"type": "friends_updated"})
            return self._send_json(200, {"ok": True, "state": "friends",
                                         "friend": target_pub,
                                         "note": "You matched - now friends!"})
        if mine and mine["status"] == "pending":
            return self._send_json(200, {"ok": True, "state": "pending",
                                         "friend": target_pub,
                                         "note": "Request already sent"})
        if mine:
            q("UPDATE friends SET status='pending', requested_by=? WHERE id=?",
              (me["id"], mine["id"]))
            rid = mine["id"]
        else:
            rid = q("INSERT INTO friends(user_id, friend_id, status, "
                    "requested_by, last_read_id, created_at) "
                    "VALUES(?,?,'pending',?,0,?)",
                    (me["id"], target["id"], me["id"], now()))
        send_to_user(target["id"], {"type": "friend_request",
                                    "request_id": rid, "user": me_pub})
        self._send_json(200, {"ok": True, "state": "sent",
                              "friend": target_pub,
                              "note": "Friend request sent to @%s" % target["username"]})

    def api_friends_add_remote(self, me, name, host, port):
        """Add a friend who lives on a different Firefly server (P2P)."""
        try:
            peer = fed_hello(host, port)
        except FedError as e:
            return self._send_json(400, {"ok": False, "error":
                "No Firefly server answered at %s:%s (%s)" % (host, port, e)})
        try:
            resp = fed_signed_post(peer, "/api/fed/request",
                                   {"user": public_user(me), "username": name})
        except FedError as e:
            return self._send_json(400, {"ok": False, "error": str(e)})
        target_info = resp.get("user") or {}
        try:
            r_uid = int(target_info.get("id") or 0)
        except (TypeError, ValueError):
            r_uid = 0
        if not r_uid:
            return self._send_json(400, {"ok": False, "error":
                "That server gave a bad answer - is the username correct?"})
        shadow = get_or_create_shadow(peer["server_id"], r_uid, target_info)
        target_pub = public_user(shadow)
        sname = resp.get("server_name") or peer["name"] or ("%s:%s" % (host, port))

        mine = q("SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                 (me["id"], shadow["id"]), "one")
        theirs = q("SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                   (shadow["id"], me["id"]), "one")

        if mine and mine["status"] == "accepted":
            return self._send_json(200, {"ok": True, "state": "friends",
                                         "friend": target_pub,
                                         "note": "You are already friends"})
        if theirs and theirs["status"] == "pending" \
                and theirs["requested_by"] == shadow["id"]:
            # they had already asked us - it's a match
            accept_pair(theirs)
            q("UPDATE friends SET status='accepted' WHERE user_id=? AND "
              "friend_id=?", (me["id"], shadow["id"]))
            fed_queue(peer["server_id"], "friend_accepted",
                      {"uid": me["id"], "requester": shadow["remote_uid"],
                       "user": public_user(me)},
                      dest=self._fed_dest(peer))
            send_to_user(me["id"], {"type": "friend_accepted",
                                    "user": target_pub})
            send_to_user(me["id"], {"type": "friends_updated"})
            return self._send_json(200, {"ok": True, "state": "friends",
                                         "friend": target_pub,
                                         "note": "You matched - now friends!"})
        if mine and mine["status"] == "pending":
            return self._send_json(200, {"ok": True, "state": "pending",
                                         "friend": target_pub,
                                         "note": "Request already sent"})
        if mine:
            q("UPDATE friends SET status='pending', requested_by=? WHERE id=?",
              (me["id"], mine["id"]))
        else:
            q("INSERT INTO friends(user_id, friend_id, status, requested_by, "
              "last_read_id, created_at) VALUES(?,?,'pending',?,0,?)",
              (me["id"], shadow["id"], me["id"], now()))
        send_to_user(me["id"], {"type": "friends_updated"})
        return self._send_json(200, {"ok": True, "state": "sent",
                                     "friend": target_pub,
                                     "note": "Request sent to @%s on server "
                                             "'%s' (P2P)" % (shadow["username"],
                                                             sname)})

    def _fed_dest(self, peer):
        return ("%s:%s" % (peer["host"], peer["port"])) if peer["host"] else ""

    def api_friends_respond(self):
        me = self._auth()
        if not me:
            return
        try:
            rid = int(self.data.get("request_id"))
        except (TypeError, ValueError):
            rid = -1
        accept = bool(self.data.get("accept"))
        row = q("SELECT * FROM friends WHERE id=? AND friend_id=? AND "
                "status='pending'", (rid, me["id"]), "one")
        if not row:
            return self._send_json(404, {"ok": False, "error":
                "That request is no longer there"})
        requester = get_user_by_id(row["user_id"])
        if accept and requester:
            accept_pair(row)
            if requester["is_remote"]:
                fed_queue(requester["remote_peer"], "friend_accepted",
                          {"uid": me["id"],
                           "requester": requester["remote_uid"],
                           "user": public_user(me)},
                          dest=self._fed_dest(get_peer(
                              requester["remote_peer"]) or
                              {"host": "", "port": 0}))
            send_to_user(requester["id"], {"type": "friend_accepted",
                                           "user": public_user(me)})
            send_to_user(requester["id"], {"type": "friends_updated"})
            send_to_user(me["id"], {"type": "friends_updated"})
            return self._send_json(200, {"ok": True, "state": "friends",
                                         "friend": public_user(requester)})
        q("DELETE FROM friends WHERE id=?", (rid,))
        if requester and requester["is_remote"]:
            fed_queue(requester["remote_peer"], "friend_denied",
                      {"uid": me["id"], "requester": requester["remote_uid"]},
                      dest=self._fed_dest(get_peer(requester["remote_peer"]) or
                                          {"host": "", "port": 0}))
        if requester:
            send_to_user(requester["id"], {"type": "friends_updated"})
        send_to_user(me["id"], {"type": "friends_updated"})
        self._send_json(200, {"ok": True, "state": "declined"})

    def api_friends_remove(self):
        me = self._auth()
        if not me:
            return
        try:
            peer = int(self.data.get("user_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad user_id"})
        other = get_user_by_id(peer)
        if other is None:
            return self._send_json(404, {"ok": False, "error": "No such user"})
        q("DELETE FROM friends WHERE (user_id=? AND friend_id=?) OR "
          "(user_id=? AND friend_id=?)", (me["id"], peer, peer, me["id"]))
        if other["is_remote"]:
            fed_push_or_queue(other["remote_peer"], "/api/fed/unfriend",
                              {"from_uid": me["id"],
                               "to_uid": other["remote_uid"]})
        else:
            send_to_user(peer, {"type": "friend_removed", "user_id": me["id"]})
            send_to_user(peer, {"type": "friends_updated"})
        send_to_user(me["id"], {"type": "friends_updated"})
        self._send_json(200, {"ok": True})

    def api_read(self):
        me = self._auth()
        if not me:
            return
        try:
            peer = int(self.data.get("peer"))
            mid = int(self.data.get("message_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad payload"})
        if not is_friend(me["id"], peer):
            return self._send_json(400, {"ok": False, "error": "Not friends"})
        row = q("SELECT last_read_id FROM friends WHERE user_id=? AND friend_id=?",
                (me["id"], peer), "one")
        if row and mid > row["last_read_id"]:
            q("UPDATE friends SET last_read_id=? WHERE user_id=? AND friend_id=?",
              (mid, me["id"], peer))
            other = get_user_by_id(peer)
            if other and other["is_remote"]:
                fed_push_or_queue(other["remote_peer"], "/api/fed/read",
                                  {"from_uid": me["id"],
                                   "to_uid": other["remote_uid"], "up_to": mid})
            else:
                send_to_user(peer, {"type": "read", "user_id": me["id"],
                                    "up_to": mid})
        self._send_json(200, {"ok": True})

    # -- messages API --------------------------------------------------------

    def _msg_out(self, r, with_sender=None):
        try:
            meta = json.loads(r["meta"]) if r["meta"] else {}
        except Exception:
            meta = {}
        if not isinstance(meta, dict):
            meta = {}
        out = {"id": r["id"], "sender_id": r["sender_id"],
               "recipient_id": r["recipient_id"], "group_id": r["group_id"],
               "body": r["body"], "created_at": r["created_at"],
               "kind": r["kind"], "meta": meta}
        if with_sender is not None:
            out["sender"] = with_sender
        return out

    def api_messages_get(self, qs):
        me = self._auth()
        if not me:
            return
        try:
            peer = int(qs.get("peer", ["0"])[0])
            gid = int(qs.get("group", ["0"])[0])
            before = int(qs.get("before", ["0"])[0])
            limit = int(qs.get("limit", ["50"])[0])
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad query"})
        limit = max(1, min(100, limit))
        if gid:
            role = group_role(gid, me["id"])
            if role is None:
                return self._send_json(400, {"ok": False,
                                             "error": "Not a member of this group"})
            rows = q(
                "SELECT * FROM messages WHERE group_id=? AND (?=0 OR id<?) "
                "ORDER BY id DESC LIMIT ?", (gid, before, before, limit), "all")
            msgs = [self._msg_out(r, public_user(get_user_by_id(r["sender_id"])))
                    for r in reversed(rows)]
            return self._send_json(200, {"ok": True, "messages": msgs})
        if not is_friend(me["id"], peer):
            return self._send_json(400, {"ok": False, "error": "Not friends"})
        rows = q(
            "SELECT * FROM messages "
            "WHERE ((sender_id=? AND recipient_id=?) OR (sender_id=? AND recipient_id=?)) "
            "AND (?=0 OR id<?) ORDER BY id DESC LIMIT ?",
            (me["id"], peer, peer, me["id"], before, before, limit), "all")
        msgs = [self._msg_out(r) for r in reversed(rows)]
        self._send_json(200, {"ok": True, "messages": msgs})

    def api_message_send(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        body = str(d.get("body") or "").strip()
        mkind = str(d.get("kind") or "text")
        if mkind not in ("text", "file", "voice"):
            mkind = "text"
        try:
            meta = d.get("meta") if isinstance(d.get("meta"), dict) else {}
        except Exception:
            meta = {}
        gid = 0
        try:
            gid = int(d.get("group") or 0)
        except (TypeError, ValueError):
            gid = 0
        try:
            peer = int(d.get("peer") or 0)
        except (TypeError, ValueError):
            peer = 0
        if mkind == "text" and not body:
            return self._send_json(400, {"ok": False, "error": "Type something"})
        if len(body) > MAX_MESSAGE:
            return self._send_json(400, {"ok": False, "error":
                "Message too long (max %d characters)" % MAX_MESSAGE})
        if gid:
            return self.api_message_send_group(me, gid, body, mkind, meta)
        if not peer:
            return self._send_json(400, {"ok": False, "error": "No recipient"})
        if not is_friend(me["id"], peer):
            return self._send_json(400, {"ok": False, "error":
                "You can only chat with friends"})
        if check_rate(me["id"]):
            return self._send_json(429, {"ok": False, "error":
                "You're sending messages too fast - take a breath"})
        ts = now()
        target = get_user_by_id(peer)
        is_remote = bool(target and target["is_remote"])
        mid = q("INSERT INTO messages(sender_id, recipient_id, body, created_at, "
                "delivered, kind, meta) VALUES(?,?,?,?,?,?,?)",
                (me["id"], peer, body, ts, 0 if is_remote else 1,
                 mkind, json.dumps(meta, separators=(",", ":"))))
        msg = {"id": mid, "sender_id": me["id"], "recipient_id": peer,
               "body": body, "created_at": ts, "kind": mkind, "meta": meta}
        payload = {"type": "new_message", "message": msg}
        if is_remote:
            fed_payload = {"from_uid": me["id"], "from_user": public_user(me),
                           "to_uid": target["remote_uid"], "body": body,
                           "mid": mid, "ts": ts, "local_mid": mid,
                           "kind": mkind, "meta": meta}
            if mkind in ("file", "voice") and meta.get("file_id"):
                f = get_file(int(meta["file_id"]))
                if f:
                    fed_payload["file_b64"] = base64.b64encode(
                        bytes(f["data"])).decode("ascii")
            ok = fed_push_or_queue(target["remote_peer"], "/api/fed/message",
                                   fed_payload)
            if ok:
                q("UPDATE messages SET delivered=1 WHERE id=?", (mid,))
        else:
            send_to_user(peer, payload)
        send_to_user(me["id"], payload)
        self._send_json(200, {"ok": True, "message": msg,
                              "sent": True if not is_remote else ok})

    def api_message_send_group(self, me, gid, body, mkind, meta):
        role = group_role(gid, me["id"])
        g = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
        if g is None or role is None:
            return self._send_json(400, {"ok": False,
                                         "error": "Not a member of this group"})
        if role == "visitor":
            return self._send_json(403, {"ok": False, "error":
                "Visitors can only read in this group"})
        if check_rate(me["id"]):
            return self._send_json(429, {"ok": False, "error":
                "You're sending messages too fast - take a breath"})
        ts = now()
        mid = q("INSERT INTO messages(sender_id, recipient_id, group_id, body, "
                "created_at, kind, meta) VALUES(?,0,?,?,?,?,?)",
                (me["id"], gid, body, ts, mkind,
                 json.dumps(meta, separators=(",", ":"))))
        msg = {"id": mid, "sender_id": me["id"], "group_id": gid,
               "body": body, "created_at": ts, "kind": mkind, "meta": meta,
               "sender": public_user(me)}
        broadcast_group(gid, {"type": "group_message", "group_id": gid,
                              "message": msg})
        self._send_json(200, {"ok": True, "message": msg})

    # -- files / uploads ------------------------------------------------------

    def api_upload(self, length):
        me = self._auth()
        if not me:
            return
        qs = parse_qs(urlparse(self.path).query)
        name = sanitize_filename((qs.get("name") or ["file"])[0])
        mime = str((qs.get("mime") or [""])[0])[:100]
        data = self.rfile.read(length) if length > 0 else b""
        if not data:
            return self._send_json(400, {"ok": False, "error": "Empty upload"})
        fid = insert_file(me["id"], name, mime, data)
        f = get_file(fid)
        self._send_json(200, {"ok": True, "file": public_file(f)})

    def _auth_flexible(self, qs):
        """Auth via Authorization header or ?t=<token> (for <img>/<a> tags)."""
        h = self.headers.get("Authorization") or ""
        token = h[7:].strip() if h.startswith("Bearer ") else None
        if not token and qs.get("t"):
            token = str(qs.get("t")[0])
        row = user_for_token(token)
        if not row:
            self._send_json(401, {"ok": False, "error": "Please sign in again"})
            return None
        return row

    def api_file_get(self, fid, qs):
        me = self._auth_flexible(qs)
        if not me:
            return
        f = get_file(fid)
        if f is None:
            return self._send_json(404, {"ok": False, "error": "No such file"})
        data = bytes(f["data"])
        total = len(data)
        download = qs.get("dl", ["0"])[0] in ("1", "true")
        disp = "attachment" if download else "inline"
        safe_name = f["name"].encode("ascii", "replace").decode().replace('"', "_")
        base_headers = [
            ("Accept-Ranges", "bytes"),
            ("Content-Disposition",
             '%s; filename="%s"' % (disp, safe_name)),
            ("X-Content-Type-Options", "nosniff"),
            ("Access-Control-Allow-Origin", "*"),
        ]
        rng = self.headers.get("Range") or ""
        m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
        start, end = 0, total - 1
        partial = False
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else total - 1
            else:
                start = max(0, total - int(m.group(2)))
                end = total - 1
            start = max(0, min(start, total - 1))
            end = max(start, min(end, total - 1))
            partial = True
        chunk = data[start:end + 1]
        self.send_response(206 if partial else 200)
        ctype = f["mime"] or "application/octet-stream"
        if ctype.startswith("text/") or f["kind"] == "code":
            ctype += "; charset=utf-8"
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(chunk)))
        if partial:
            self.send_header("Content-Range",
                             "bytes %d-%d/%d" % (start, end, total))
        for k, v in base_headers:
            self.send_header(k, v)
        self.end_headers()
        try:
            self.wfile.write(chunk)
        except Exception:
            pass

    def api_serverinfo(self):
        me = self._auth()
        if not me:
            return
        self._send_json(200, {"ok": True, "ips": LOCAL_IPS,
                              "port": HTTPD_PORT,
                              "server_name": SERVER_NAME,
                              "server_id": SERVER_ID,
                              "version": VERSION,
                              "app": APP_NAME})

    # -- groups / communities API ---------------------------------------------

    def api_groups_list(self):
        me = self._auth()
        if not me:
            return
        rows = q(
            "SELECT g.* FROM groups g JOIN group_members m ON m.group_id=g.id "
            "WHERE m.user_id=? ORDER BY g.id", (me["id"],), "all")
        groups = []
        for g in rows:
            item = public_group(g, me["id"])
            if item["role"]:
                groups.append(item)
        groups.sort(key=lambda x: (x.get("last_message") or {}).get("created_at", 0),
                    reverse=True)
        self._send_json(200, {"ok": True, "groups": groups})

    def api_groups_discover(self):
        me = self._auth()
        if not me:
            return
        rows = q("SELECT * FROM groups WHERE kind='community' AND join_code!='' "
                 "ORDER BY id DESC LIMIT 50", (), "all")
        out = []
        for g in rows:
            if group_role(g["id"], me["id"]) is not None:
                continue
            members = q("SELECT COUNT(*) AS c FROM group_members WHERE group_id=?",
                        (g["id"],), "one")["c"]
            out.append({"id": g["id"], "name": g["name"],
                        "description": g["description"], "color": g["color"],
                        "members": members})
        self._send_json(200, {"ok": True, "communities": out})

    def api_groups_members(self, qs):
        me = self._auth()
        if not me:
            return
        try:
            gid = int((qs.get("group") or ["0"])[0])
        except (TypeError, ValueError):
            gid = 0
        if group_role(gid, me["id"]) is None:
            return self._send_json(403, {"ok": False,
                                         "error": "Not a member of this group"})
        rows = q("SELECT m.user_id, m.role FROM group_members m WHERE "
                 "m.group_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 "
                 "WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END, "
                 "m.joined_at", (gid,), "all")
        out = []
        for r in rows:
            u = get_user_by_id(r["user_id"])
            if not u:
                continue
            with online_lock:
                on = u["id"] in online
            if u["is_remote"]:
                on = shadow_is_online(u["id"])
            item = public_user(u)
            item["role"] = r["role"]
            item["online"] = on
            out.append(item)
        self._send_json(200, {"ok": True, "members": out})

    def _group_event(self, gid):
        """Broadcast a refreshed group object to all its members."""
        g = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
        if g is None:
            return
        for uid in group_member_ids(gid):
            send_to_user(uid, {"type": "group_updated",
                               "group": public_group(g, uid)})

    def api_groups_create(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        name = str(d.get("name") or "").strip()[:40]
        kind = str(d.get("kind") or "group")
        if kind not in ("group", "community"):
            kind = "group"
        desc = str(d.get("description") or "").strip()[:160]
        color = str(d.get("color") or "").strip()
        if color and not HEXCOLOR_RE.match(color):
            color = ""
        if not name:
            return self._send_json(400, {"ok": False, "error":
                "Give the group a name"})
        code = make_join_code() if kind == "community" else ""
        gid = q("INSERT INTO groups(name, kind, description, color, owner_id, "
                "join_code, created_at) VALUES(?,?,?,?,?,?,?)",
                (name, kind, desc, color, me["id"], code, now()))
        q("INSERT INTO group_members(group_id, user_id, role, joined_at) "
          "VALUES(?,?,'owner',?)", (gid, me["id"], now()))
        self._group_event(gid)
        g = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
        self._send_json(200, {"ok": True, "group": public_group(g, me["id"])})

    def api_groups_edit(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        try:
            gid = int(d.get("group_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad group_id"})
        role = group_role(gid, me["id"])
        if role is None:
            return self._send_json(403, {"ok": False,
                                         "error": "Not a member of this group"})
        if ROLE_RANK[role] < ROLE_RANK["admin"]:
            return self._send_json(403, {"ok": False,
                                         "error": "Only admins can edit the group"})
        g = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
        name = str(d.get("name") or g["name"]).strip()[:40] or g["name"]
        desc = str(d.get("description") if d.get("description") is not None
                   else g["description"]).strip()[:160]
        color = str(d.get("color") or g["color"]).strip()
        if color and not HEXCOLOR_RE.match(color):
            color = g["color"]
        q("UPDATE groups SET name=?, description=?, color=? WHERE id=?",
          (name, desc, color, gid))
        self._group_event(gid)
        self._send_json(200, {"ok": True})

    def api_groups_invite(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        try:
            gid = int(d.get("group_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad group_id"})
        role = group_role(gid, me["id"])
        if role is None:
            return self._send_json(403, {"ok": False,
                                         "error": "Not a member of this group"})
        if ROLE_RANK[role] < ROLE_RANK["admin"]:
            return self._send_json(403, {"ok": False,
                                         "error": "Only admins can invite"})
        new_role = str(d.get("role") or "member")
        if new_role not in ("admin", "member", "visitor"):
            new_role = "member"
        if new_role == "admin" and role != "owner":
            return self._send_json(403, {"ok": False,
                                         "error": "Only the owner can add admins"})
        target = get_user_by_name(str(d.get("username") or ""))
        if target is None:
            return self._send_json(404, {"ok": False, "error":
                'No user called "%s" on this server' % d.get("username")})
        if target["id"] == me["id"]:
            return self._send_json(400, {"ok": False,
                                         "error": "That's you"})
        if is_group_member(gid, target["id"]):
            return self._send_json(400, {"ok": False,
                                         "error": "Already a member"})
        q("INSERT INTO group_members(group_id, user_id, role, joined_at) "
          "VALUES(?,?,?,?)", (gid, target["id"], new_role, now()))
        g = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
        send_to_user(target["id"], {"type": "group_added",
                                    "group": public_group(g, target["id"])})
        self._group_event(gid)
        self._send_json(200, {"ok": True,
                              "member": dict(public_user(target),
                                             role=new_role)})

    def api_groups_join(self):
        me = self._auth()
        if not me:
            return
        code = str(self.data.get("code") or "").strip().upper()
        g = q("SELECT * FROM groups WHERE join_code=?", (code,), "one") \
            if code else None
        if g is None and not code:
            try:
                gid = int(self.data.get("group_id") or 0)
            except (TypeError, ValueError):
                gid = 0
            if gid:
                cand = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
                if cand and cand["kind"] == "community" and cand["join_code"]:
                    g = cand
        if g is None:
            return self._send_json(404, {"ok": False, "error":
                "No community with that code"})
        if is_group_member(g["id"], me["id"]):
            return self._send_json(400, {"ok": False,
                                         "error": "You're already a member"})
        q("INSERT INTO group_members(group_id, user_id, role, joined_at) "
          "VALUES(?,?,'member',?)", (g["id"], me["id"], now()))
        self._group_event(g["id"])
        self._send_json(200, {"ok": True,
                              "group": public_group(g, me["id"])})

    def api_groups_role(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        try:
            gid = int(d.get("group_id"))
            uid = int(d.get("user_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad payload"})
        my_role = group_role(gid, me["id"])
        if my_role is None:
            return self._send_json(403, {"ok": False,
                                         "error": "Not a member of this group"})
        new_role = str(d.get("role") or "")
        if new_role not in ("admin", "member", "visitor"):
            return self._send_json(400, {"ok": False, "error": "Bad role"})
        their_role = group_role(gid, uid)
        if their_role is None or their_role == "owner":
            return self._send_json(400, {"ok": False,
                                         "error": "Can't change that member"})
        if new_role == "admin" and my_role != "owner":
            return self._send_json(403, {"ok": False,
                                         "error": "Only the owner can make admins"})
        if my_role != "owner" and ROLE_RANK[their_role] >= ROLE_RANK[my_role]:
            return self._send_json(403, {"ok": False,
                                         "error": "You can't change an equal or higher rank"})
        q("UPDATE group_members SET role=? WHERE group_id=? AND user_id=?",
          (new_role, gid, uid))
        self._group_event(gid)
        send_to_user(uid, {"type": "group_updated"})
        self._send_json(200, {"ok": True})

    def api_groups_kick(self):
        me = self._auth()
        if not me:
            return
        d = self.data
        try:
            gid = int(d.get("group_id"))
            uid = int(d.get("user_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad payload"})
        my_role = group_role(gid, me["id"])
        if my_role is None:
            return self._send_json(403, {"ok": False,
                                         "error": "Not a member of this group"})
        their_role = group_role(gid, uid)
        if their_role is None or their_role == "owner":
            return self._send_json(400, {"ok": False,
                                         "error": "Can't remove that member"})
        if my_role != "owner" and ROLE_RANK[their_role] >= ROLE_RANK[my_role]:
            return self._send_json(403, {"ok": False,
                                         "error": "You can't remove an equal or higher rank"})
        q("DELETE FROM group_members WHERE group_id=? AND user_id=?",
          (gid, uid))
        send_to_user(uid, {"type": "group_removed", "group_id": gid})
        self._group_event(gid)
        self._send_json(200, {"ok": True})

    def api_groups_leave(self):
        me = self._auth()
        if not me:
            return
        try:
            gid = int(self.data.get("group_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad group_id"})
        role = group_role(gid, me["id"])
        if role is None:
            return self._send_json(400, {"ok": False,
                                         "error": "Not a member"})
        if role == "owner":
            return self._send_json(400, {"ok": False, "error":
                "The owner can't leave - remove the group instead"})
        q("DELETE FROM group_members WHERE group_id=? AND user_id=?",
          (gid, me["id"]))
        send_to_user(me["id"], {"type": "group_removed", "group_id": gid})
        self._group_event(gid)
        self._send_json(200, {"ok": True})

    def api_groups_remove(self):
        me = self._auth()
        if not me:
            return
        try:
            gid = int(self.data.get("group_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad group_id"})
        g = q("SELECT * FROM groups WHERE id=?", (gid,), "one")
        if g is None or g["owner_id"] != me["id"]:
            return self._send_json(403, {"ok": False,
                                         "error": "Only the owner can delete the group"})
        for uid in group_member_ids(gid):
            send_to_user(uid, {"type": "group_removed", "group_id": gid})
        q("DELETE FROM messages WHERE group_id=?", (gid,))
        q("DELETE FROM group_members WHERE group_id=?", (gid,))
        q("DELETE FROM group_reads WHERE group_id=?", (gid,))
        q("DELETE FROM groups WHERE id=?", (gid,))
        self._send_json(200, {"ok": True})

    def api_groups_read(self):
        me = self._auth()
        if not me:
            return
        try:
            gid = int(self.data.get("group_id"))
            mid = int(self.data.get("message_id"))
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False, "error": "Bad payload"})
        if group_role(gid, me["id"]) is None:
            return self._send_json(403, {"ok": False,
                                         "error": "Not a member"})
        row = q("SELECT last_read_id FROM group_reads WHERE group_id=? AND "
                "user_id=?", (gid, me["id"]), "one")
        if row is None:
            q("INSERT INTO group_reads(group_id, user_id, last_read_id) "
              "VALUES(?,?,?)", (gid, me["id"], mid))
        elif mid > row["last_read_id"]:
            q("UPDATE group_reads SET last_read_id=? WHERE group_id=? AND "
              "user_id=?", (mid, gid, me["id"]))
        self._send_json(200, {"ok": True})

    # -- federation (server-to-server) API ------------------------------------

    def _send_fed_json(self, peer, obj):
        body = json.dumps(obj).encode("utf-8")
        nonce = secrets.token_hex(12)
        body = keystream_xor(peer["key"], nonce, body)
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("X-Firefly-Fed-Resp", nonce)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def handle_fed(self, path, raw):
        if path == "/api/fed/hello":
            try:
                data = json.loads(raw.decode("utf-8")) if raw else {}
            except Exception:
                return self._send_json(400, {"ok": False,
                                             "error": "Invalid JSON"})
            return self.api_fed_hello(data)
        h = (self.headers.get("X-Firefly-Fed") or "").split()
        if len(h) != 4:
            return self._send_json(401, {"ok": False,
                                         "error": "bad fed header"})
        sid, ts, nonce, mac = h
        if not ts.isdigit() or abs(now() - int(ts)) > FED_TS_TTL:
            return self._send_json(401, {"ok": False,
                                         "error": "stale fed request"})
        peer = get_peer(sid)
        if peer is None or not peer["key"]:
            return self._send_json(401, {"ok": False, "error":
                "unknown server - do a handshake first"})
        expect = fed_sign(peer["key"], ts, nonce, raw)
        if not hmac.compare_digest(mac, expect):
            return self._send_json(401, {"ok": False,
                                         "error": "bad signature"})
        try:
            plain = keystream_xor(peer["key"], nonce, raw).decode("utf-8")
            data = json.loads(plain)
        except Exception:
            return self._send_json(400, {"ok": False,
                                         "error": "Invalid JSON"})
        if not isinstance(data, dict):
            return self._send_json(400, {"ok": False,
                                         "error": "Invalid JSON"})
        q("UPDATE peers SET last_seen=? WHERE server_id=?", (now(), sid))
        dispatch = {
            "/api/fed/request":  self.api_fed_request,
            "/api/fed/message":  self.api_fed_message,
            "/api/fed/read":     self.api_fed_read,
            "/api/fed/typing":   self.api_fed_typing,
            "/api/fed/unfriend": self.api_fed_unfriend,
            "/api/fed/call":     self.api_fed_call,
            "/api/fed/poll":     self.api_fed_poll,
        }
        fn = dispatch.get(path)
        if fn is None:
            return self._send_json(404, {"ok": False, "error": "Not found"})
        return fn(peer, data)

    def api_fed_hello(self, data):
        try:
            their_pub = int(data.get("pubkey"))
            sid = str(data.get("server_id") or "")
        except (TypeError, ValueError):
            return self._send_json(400, {"ok": False,
                                         "error": "bad handshake"})
        if not (2 <= their_pub <= DH_P - 2) or not sid or sid == SERVER_ID:
            return self._send_json(400, {"ok": False,
                                         "error": "bad handshake"})
        priv = secrets.randbelow(DH_P - 3) + 2
        my_pub = pow(DH_G, priv, DH_P)
        shared = pow(their_pub, priv, DH_P)
        key = hashlib.sha256(b"%d" % shared).hexdigest()
        upsert_peer(sid, str(data.get("name") or ""), key)
        return self._send_json(200, {"ok": True, "server_id": SERVER_ID,
                                     "name": SERVER_NAME,
                                     "pubkey": str(my_pub)})

    def api_fed_request(self, peer, data):
        prof = data.get("user") or {}
        target = get_user_by_name(str(data.get("username") or ""))
        if target is None or target["is_remote"]:
            return self._send_fed_json(peer, {"ok": False, "error":
                'No user called "%s" on this server'
                % (data.get("username") or "")})
        profile = {
            "username": sanitize_username(prof.get("username")),
            "display_name": str(prof.get("display_name") or "")[:32],
            "avatar": str(prof.get("avatar") or "")[:8],
            "avatar_color": str(prof.get("avatar_color") or "")[:8],
            "status_text": str(prof.get("status_text") or "")[:120],
        }
        try:
            r_uid = int(prof.get("id") or 0)
        except (TypeError, ValueError):
            r_uid = 0
        if not r_uid:
            return self._send_fed_json(peer, {"ok": False,
                                              "error": "bad user info"})
        shadow = get_or_create_shadow(peer["server_id"], r_uid, profile)
        target_pub = public_user(target)
        mine = q("SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                 (target["id"], shadow["id"]), "one")
        theirs = q("SELECT * FROM friends WHERE user_id=? AND friend_id=?",
                   (shadow["id"], target["id"]), "one")

        if theirs and theirs["status"] == "accepted":
            return self._send_fed_json(peer, {"ok": True, "already": True,
                                              "user": target_pub,
                                              "server_name": SERVER_NAME})
        if mine and mine["status"] == "pending" \
                and mine["requested_by"] == target["id"]:
            # the target had already asked them - it's a match
            accept_pair(mine)
            q("UPDATE friends SET status='accepted' WHERE user_id=? AND "
              "friend_id=?", (shadow["id"], target["id"]))
            fed_queue(peer["server_id"], "friend_accepted",
                      {"uid": target["id"], "requester": shadow["remote_uid"],
                       "user": target_pub})
            send_to_user(target["id"], {"type": "friend_accepted",
                                        "user": public_user(shadow)})
            send_to_user(target["id"], {"type": "friends_updated"})
            return self._send_fed_json(peer, {"ok": True, "matched": True,
                                              "user": target_pub,
                                              "server_name": SERVER_NAME})
        if theirs and theirs["status"] == "pending":
            rid = theirs["id"]
        else:
            rid = q("INSERT INTO friends(user_id, friend_id, status, "
                    "requested_by, last_read_id, created_at) "
                    "VALUES(?,?,'pending',?,0,?)",
                    (shadow["id"], target["id"], shadow["id"], now()))
        send_to_user(target["id"], {"type": "friend_request",
                                    "request_id": rid,
                                    "user": public_user(shadow)})
        return self._send_fed_json(peer, {"ok": True, "user": target_pub,
                                          "server_name": SERVER_NAME})

    def api_fed_message(self, peer, data):
        fed_process_event(peer, "message", data)
        return self._send_fed_json(peer, {"ok": True})

    def api_fed_read(self, peer, data):
        fed_process_event(peer, "read", data)
        return self._send_fed_json(peer, {"ok": True})

    def api_fed_typing(self, peer, data):
        fed_process_event(peer, "typing", data)
        return self._send_fed_json(peer, {"ok": True})

    def api_fed_unfriend(self, peer, data):
        fed_process_event(peer, "unfriend", data)
        return self._send_fed_json(peer, {"ok": True})

    def api_fed_call(self, peer, data):
        fed_process_event(peer, "call", data)
        return self._send_fed_json(peer, {"ok": True})

    def api_fed_poll(self, peer, data):
        try:
            ack = int(data.get("ack") or 0)
        except (TypeError, ValueError):
            ack = 0
        q("DELETE FROM fed_outbox WHERE peer_id=? AND dest='' AND id<=?",
          (peer["server_id"], ack))
        rows = q("SELECT * FROM fed_outbox WHERE peer_id=? AND dest='' AND "
                 "id>? ORDER BY id LIMIT ?",
                 (peer["server_id"], ack, FED_MAX_QUEUED), "all")
        events = [{"id": r["id"], "kind": r["kind"],
                   "data": json.loads(r["data"])} for r in rows]
        # refresh shadow (their users') presence from their online list
        their_online = set(str(u) for u in (data.get("online") or []))
        for s in shadows_of_peer(peer["server_id"]):
            set_shadow_online(s["id"], s["remote_uid"] in their_online)
        # presence of our users, for their friends on the peer
        pres = []
        seen = set()
        for s in shadows_of_peer(peer["server_id"]):
            for f in friend_ids(s["id"]):
                if f in seen:
                    continue
                fu = get_user_by_id(f)
                if fu and not fu["is_remote"]:
                    seen.add(f)
                    with online_lock:
                        pres.append({"uid": f, "online": f in online})
        return self._send_fed_json(peer, {"ok": True, "events": events,
                                          "presence": pres})

    # -- WebSocket -----------------------------------------------------------

    def handle_ws(self):
        key = self.headers.get("Sec-WebSocket-Key") or ""
        upgrade = (self.headers.get("Upgrade") or "").lower()
        if upgrade != "websocket" or not key:
            return self._send_json(400, {"ok": False,
                                         "error": "WebSocket upgrade required"})
        accept = base64.b64encode(
            hashlib.sha1((key + WS_GUID).encode("ascii")).digest()).decode("ascii")
        self.close_connection = True
        try:
            self.wfile.write(
                b"HTTP/1.1 101 Switching Protocols\r\n"
                b"Upgrade: websocket\r\nConnection: Upgrade\r\n"
                b"Sec-WebSocket-Accept: " + accept.encode("ascii") + b"\r\n\r\n")
            self.wfile.flush()
        except Exception:
            return

        ws = WSClient(self.connection, self.rfile)

        # Expect {"type":"hello","token":...} within 10 seconds.
        user = None
        try:
            self.connection.settimeout(10)
            hello = ws.recv_message()
            if hello:
                msg = json.loads(hello)
                if isinstance(msg, dict) and msg.get("type") == "hello":
                    user = user_for_token(str(msg.get("token") or ""))
        except Exception:
            user = None
        if not user:
            ws.send_json({"type": "error", "error": "auth_failed"})
            try:
                ws.sock.close()
            except Exception:
                pass
            return

        try:
            self.connection.settimeout(75)
        except Exception:
            pass
        ws.user_id = user["id"]
        with online_lock:
            s = online.setdefault(user["id"], set())
            first_device = not s
            s.add(ws)
        friends = friend_ids(user["id"])
        online_ids = [f for f in friends if f in online or
                      (shadow_online.get(f, 0) > time.time() - 75)]
        groups = []
        for g in q("SELECT g.* FROM groups g JOIN group_members m ON "
                   "m.group_id=g.id WHERE m.user_id=? ORDER BY g.id",
                   (user["id"],), "all"):
            item = public_group(g, user["id"])
            if item["role"]:
                groups.append(item)
        ws.send_json({"type": "ready", "user": public_user(user),
                      "server": VERSION, "online": online_ids,
                      "groups": groups,
                      "serverinfo": {"ips": LOCAL_IPS, "port": HTTPD_PORT,
                                     "server_name": SERVER_NAME}})
        if first_device:
            q("UPDATE users SET last_seen=? WHERE id=?", (now(), user["id"]))
            broadcast_presence(user["id"], True)

        try:
            while True:
                raw = ws.recv_message()
                if raw is None:
                    break
                try:
                    msg = json.loads(raw)
                except Exception:
                    continue
                if not isinstance(msg, dict):
                    continue
                t = msg.get("type")
                if t == "ping":
                    ws.send_json({"type": "pong", "t": msg.get("t")})
                elif t == "typing":
                    gid_raw = msg.get("group")
                    if gid_raw:
                        try:
                            gid = int(gid_raw)
                        except (TypeError, ValueError):
                            continue
                        if group_role(gid, user["id"]) is None:
                            continue
                        is_typing = bool(msg.get("typing"))
                        k = ("g", user["id"], gid)
                        tn = time.time()
                        with typing_lock:
                            if is_typing and tn - typing_last.get(k, 0) < 1.5:
                                continue
                            typing_last[k] = tn
                        broadcast_group(gid, {"type": "group_typing",
                                              "group_id": gid,
                                              "user_id": user["id"],
                                              "typing": is_typing},
                                        exclude=user["id"])
                        continue
                    try:
                        peer = int(msg.get("peer"))
                    except (TypeError, ValueError):
                        continue
                    if not is_friend(user["id"], peer):
                        continue
                    is_typing = bool(msg.get("typing"))
                    if is_typing:
                        k = (user["id"], peer)
                        tn = time.time()
                        with typing_lock:
                            if tn - typing_last.get(k, 0) < 1.0:
                                continue
                            typing_last[k] = tn
                    other = get_user_by_id(peer)
                    if other and other["is_remote"]:
                        fed_push_or_queue(
                            other["remote_peer"], "/api/fed/typing",
                            {"from_uid": user["id"],
                             "to_uid": other["remote_uid"],
                             "typing": is_typing, "ts": now()})
                    else:
                        send_to_user(peer, {"type": "typing",
                                            "user_id": user["id"],
                                            "typing": is_typing})
                elif t in ("call_invite", "call_offer", "call_answer",
                           "call_reject", "call_busy", "call_end",
                           "call_cancel", "call_ice"):
                    try:
                        peer = int(msg.get("peer"))
                    except (TypeError, ValueError):
                        continue
                    if not is_friend(user["id"], peer):
                        continue
                    data = {}
                    if msg.get("sdp"):
                        data["sdp"] = str(msg.get("sdp"))[:200000]
                    if msg.get("cand") is not None:
                        data["cand"] = msg.get("cand")
                    if msg.get("call_id"):
                        data["call_id"] = str(msg.get("call_id"))[:64]
                    other = get_user_by_id(peer)
                    if other and other["is_remote"]:
                        fed_push_or_queue(
                            other["remote_peer"], "/api/fed/call",
                            {"ev": t, "from_uid": user["id"],
                             "from_user": public_user(user),
                             "to_uid": other["remote_uid"],
                             "ts": now(), "data": data})
                    else:
                        payload = dict(data)
                        payload["type"] = t
                        payload["from"] = user["id"]
                        send_to_user(peer, payload)
        except (ConnectionError, socket.timeout, OSError, ValueError):
            pass
        finally:
            drop_socket(ws)
            try:
                ws.sock.close()
            except Exception:
                pass


# ---------------------------------------------------------------------------
# Startup
# ---------------------------------------------------------------------------

def local_ips():
    ips = set()
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except Exception:
        pass
    try:
        for i in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = i[4][0]
            if not ip.startswith("127."):
                ips.add(ip)
    except Exception:
        pass
    return sorted(ips) or ["127.0.0.1"]


def main():
    global HTTPD_PORT, LOCAL_IPS
    ap = argparse.ArgumentParser(description="Firefly local chat server")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--host", default="0.0.0.0",
                    help="0.0.0.0 lets other devices connect (default)")
    ap.add_argument("--name", default="",
                    help="friendly name of this server (shown to P2P friends)")
    ap.add_argument("--no-browser", action="store_true")
    args = ap.parse_args()

    init_db()
    server_name = init_server_identity()
    if args.name:
        set_server_name(args.name)
        server_name = SERVER_NAME
    HTTPD_PORT = args.port
    LOCAL_IPS = local_ips()
    stop = threading.Event()
    threading.Thread(target=pinger_loop, args=(stop,), daemon=True).start()
    threading.Thread(target=fed_poll_loop, args=(stop,), daemon=True).start()
    threading.Thread(target=fed_retry_loop, args=(stop,), daemon=True).start()

    ThreadingHTTPServer.allow_reuse_address = True
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    httpd.daemon_threads = True

    port = httpd.server_address[1]
    print()
    print("  +---------------------------------------------------+")
    print("  |  %-48s |" % ("%s v%s - local chat + P2P" % (APP_NAME, VERSION)))
    print("  |                                                   |")
    print("  |  On this computer:  http://127.0.0.1:%-12d |" % port)
    for ip in LOCAL_IPS:
        print("  |  Other devices:     http://%-23s |" % ("%s:%d" % (ip, port)))
    print("  |                                                   |")
    print("  |  Server name:  %-42s |" % server_name[:42])
    print("  |  Data folder:  %s" % DATA_DIR[:41].ljust(40) + "|")
    print("  |  Everything stays on this machine.               |")
    print("  |  Stop the server with Ctrl+C                      |")
    print("  +---------------------------------------------------+")
    print()
    print("  Friends on other networks? In Firefly they add your")
    print("  username AND this machine's address: %s:%d" % (LOCAL_IPS[0], port))
    print()
    if args.host == "0.0.0.0":
        print("  Tip: to chat across the internet, forward TCP port %d"
              % port)
        print("  on your router to this machine (see README.md).")
        print()

    if not args.no_browser:
        threading.Timer(1.0, lambda: webbrowser.open(
            "http://127.0.0.1:%d" % port)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n  Firefly lights off - bye.")
    finally:
        stop.set()
        httpd.server_close()


if __name__ == "__main__":
    main()
