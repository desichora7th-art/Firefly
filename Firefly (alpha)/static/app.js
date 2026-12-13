/* ==========================================================================
   Firefly v2 — chat that glows. Vanilla JS client (no frameworks, no CDN).
   New in v2: files & previews, voice messages, audio calls, groups &
   communities with ranks, server IP display, deep customization.
   ========================================================================== */
"use strict";

/* ---------------- tiny helpers ---------------- */

function $(sel) { return document.querySelector(sel); }
function el(tag, cls, text) {
  var n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}
function esc(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
    .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function pad(n) { return n < 10 ? "0" + n : "" + n; }
function fmtTime(ts) {
  var d = new Date(ts * 1000);
  return pad(d.getHours()) + ":" + pad(d.getMinutes());
}
function dayKey(ts) { return new Date(ts * 1000).toDateString(); }
function fmtDay(ts) {
  var d = new Date(ts * 1000);
  var today = new Date();
  var yest = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === yest.toDateString()) return "Yesterday";
  var opts = { month: "short", day: "numeric" };
  if (d.getFullYear() !== today.getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString(undefined, opts);
}
function fmtSideTime(ts) {
  var d = new Date(ts * 1000);
  return d.toDateString() === new Date().toDateString()
    ? fmtTime(ts) : fmtDay(ts);
}
function fmtAgo(ts) {
  if (!ts) return "offline";
  var diff = Math.floor(Date.now() / 1000) - ts;
  if (diff < 60) return "just now";
  if (diff < 3600) return "seen " + Math.floor(diff / 60) + "m ago";
  if (diff < 86400) return "seen " + Math.floor(diff / 3600) + "h ago";
  return "seen " + fmtDay(ts);
}
function fmtSize(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(1) + " MB";
}
function fmtDur(secs) {
  secs = Math.max(0, Math.floor(secs || 0));
  var m = Math.floor(secs / 60), s = secs % 60;
  if (m >= 60) {
    var h = Math.floor(m / 60); m = m % 60;
    return h + ":" + pad(m) + ":" + pad(s);
  }
  return m + ":" + pad(s);
}
function trunc(s, n) { s = s || ""; return s.length > n ? s.slice(0, n - 1) + "…" : s; }
function previewText(msg) {
  if (!msg) return "";
  if (msg.kind === "file") {
    var k = (msg.meta && msg.meta.fkind) || "";
    if (k === "image") return "🖼 " + ((msg.meta && msg.meta.name) || "Photo");
    if (k === "video") return "🎬 " + ((msg.meta && msg.meta.name) || "Video");
    if (k === "pdf") return "📕 " + ((msg.meta && msg.meta.name) || "PDF");
    if (k === "ppt") return "📊 " + ((msg.meta && msg.meta.name) || "Presentation");
    return "📎 " + ((msg.meta && msg.meta.name) || "File");
  }
  if (msg.kind === "voice") return "🎤 Voice message";
  if (msg.kind === "call_log") return "📞 " + (msg.meta && msg.meta.dur !== undefined ? "Audio call · " + fmtDur(msg.meta.dur) : "Audio call");
  return msg.body;
}

/* ---------------- settings ---------------- */

var DEFAULT_SETTINGS = {
  theme: "forest", accent: "firefly", font: 15,
  bubble: "round", bg: "fireflies", density: "cozy",
  anim: "full", sound: true, vol: 0.6, enter: true, fontfam: "system"
};

function loadSettings() {
  try {
    var raw = localStorage.getItem("ff.settings");
    var s = raw ? JSON.parse(raw) : {};
    var out = {};
    for (var k in DEFAULT_SETTINGS) {
      out[k] = s[k] !== undefined ? s[k] : DEFAULT_SETTINGS[k];
    }
    return out;
  } catch (e) { return JSON.parse(JSON.stringify(DEFAULT_SETTINGS)); }
}
function saveSettings() {
  localStorage.setItem("ff.settings", JSON.stringify(S.settings));
}

var S = {
  token: localStorage.getItem("ff.token") || null,
  me: null,
  friends: [],
  groups: [],
  incoming: [],
  outgoing: [],
  usersById: {},
  groupMembers: {},     // gid -> [user with role]
  current: null,        // {type:"dm", user} | {type:"g", group}
  msgs: {},             // convKey -> [message]
  hasMore: {},
  loadingOlder: {},
  unread: {},           // convKey -> count
  peerRead: {},         // dm peerId -> last id THEY read of mine
  lastReadSent: {},
  online: new Set(),
  typingUntil: {},      // convKey -> {userId: msTimestamp}
  filter: "",
  ws: null,
  wsAttempts: 0,
  wsTimer: null,
  everConnected: false,
  settings: loadSettings(),
  tmpSeq: 0,
  serverinfo: null,
  call: null,           // active call state
  rec: null,            // voice recorder state
  pendingOffer: null    // buffered WebRTC offer while ringing
};

function convKey(c) {
  if (!c) return "";
  return c.type === "g" ? "g" + c.group.id : "d" + c.user.id;
}
function currentKey() { return convKey(S.current); }

var ACCENTS = [
  { id: "firefly", label: "Firefly" },
  { id: "amber", label: "Amber" },
  { id: "lime", label: "Lime" },
  { id: "emerald", label: "Emerald" },
  { id: "sky", label: "Sky" },
  { id: "rose", label: "Rose" },
  { id: "violet", label: "Violet" }
];
var THEMES = [
  { id: "forest", label: "Deep Forest" },
  { id: "night", label: "Night Moss" },
  { id: "pitch", label: "Pitch Black" },
  { id: "ocean", label: "Midnight Ocean" },
  { id: "meadow", label: "Meadow Day" }
];
var FONTS = [
  { id: "system", label: "System" },
  { id: "round", label: "Rounded" },
  { id: "serif", label: "Serif" },
  { id: "mono", label: "Mono" }
];
var DENSITY = [
  { id: "cozy", label: "Cozy" },
  { id: "compact", label: "Compact" }
];
var ANIM = [
  { id: "full", label: "Full" },
  { id: "reduced", label: "Reduced" },
  { id: "off", label: "Off" }
];
var AVATAR_EMOJIS = ["", "🐛", "🦋", "🐝", "🐞", "🦉", "🐱", "🐶", "🦊", "🐼",
  "🐸", "🦖", "🐙", "🦄", "🌈", "⭐", "🌙", "⚡", "🔥", "🍀",
  "🌻", "🍄", "💎", "✨", "💫", "🎮", "🎧", "🚀", "🦄", "🐲"];
var AVATAR_COLORS = ["#ffd94a", "#ffb020", "#f4a460", "#7ee081", "#3ddc97",
  "#4cc9f0", "#b388ff", "#ff8fa3", "#ff7d6b", "#c9d1a5"];
var GROUP_COLORS = ["#ffd94a", "#3ddc97", "#4cc9f0", "#b388ff", "#ff8fa3",
  "#ffb020", "#7ee081", "#ff7d6b"];
var CHAT_EMOJIS = ["😀", "😁", "😂", "🤣", "😊", "😍", "😎", "🤔", "🙃", "😴",
  "🤗", "🥳", "😢", "😭", "😤", "👍", "👎", "👋", "🙏", "💪",
  "🔥", "✨", "🎉", "❤️", "💚", "💛", "🌟", "⚡", "🍀", "🐛",
  "🌙", "☀️", "✅", "❌", "💯", "🤝"];
var ROLE_LABELS = { owner: "Owner", admin: "Admin", member: "Member",
  visitor: "Visitor" };

var AVATAR_PALETTE = AVATAR_COLORS;
function paletteFor(id) { return AVATAR_PALETTE[Math.abs(id) % AVATAR_PALETTE.length]; }

/* ---------------- API ---------------- */

function api(path, method, body) {
  var opts = { method: method || "GET", headers: {} };
  if (S.token) opts.headers["Authorization"] = "Bearer " + S.token;
  if (body !== undefined && body !== null) {
    opts.headers["Content-Type"] = "application/json";
    opts.body = JSON.stringify(body);
  }
  return fetch(path, opts).then(function (res) {
    return res.json().catch(function () { return {}; }).then(function (data) {
      if (!res.ok || data.ok === false) {
        if (res.status === 401 && S.me) forceLogout("Session expired — sign in again.");
        var err = new Error(data.error || ("Request failed (" + res.status + ")"));
        err.status = res.status;
        throw err;
      }
      return data;
    });
  }, function () {
    throw new Error("Cannot reach the Firefly server — is server.py running?");
  });
}

function fileUrl(fid, dl) {
  return "/api/file/" + fid + "?t=" + encodeURIComponent(S.token || "") +
    (dl ? "&dl=1" : "");
}
function fetchFileText(fid) {
  return fetch(fileUrl(fid), { headers: { "Authorization": "Bearer " + S.token } })
    .then(function (r) { return r.text(); });
}

function forceLogout(msg) {
  showToast(msg || "Signed out.", { error: true });
  doLogout();
}
function doLogout() {
  api("/api/logout", "POST", {}).catch(function () {});
  localStorage.removeItem("ff.token");
  localStorage.removeItem("ff.lastChat");
  if (S.call) endCall(true);
  if (S.ws) { try { S.ws.onclose = null; S.ws.close(); } catch (e) {} S.ws = null; }
  clearTimeout(S.wsTimer);
  setTimeout(function () { location.reload(); }, 400);
}

/* ---------------- WebSocket ---------------- */

function wsConnect() {
  if (!S.token || !S.me) return;
  if (S.ws) { try { S.ws.onclose = null; S.ws.close(); } catch (e) {} S.ws = null; }
  clearTimeout(S.wsTimer);
  var proto = location.protocol === "https:" ? "wss://" : "ws://";
  var ws;
  try { ws = new WebSocket(proto + location.host + "/ws"); }
  catch (e) { scheduleReconnect(); return; }
  S.ws = ws;

  ws.onopen = function () {
    ws.send(JSON.stringify({ type: "hello", token: S.token }));
  };
  ws.onmessage = function (ev) {
    var m;
    try { m = JSON.parse(ev.data); } catch (e) { return; }
    handleWs(m);
  };
  ws.onclose = function () {
    if (S.ws !== ws) return;
    S.ws = null;
    setConnUI(false);
    scheduleReconnect();
  };
  ws.onerror = function () {};
}
function scheduleReconnect() {
  clearTimeout(S.wsTimer);
  var delay = Math.min(10000, 1000 * Math.pow(2, S.wsAttempts++));
  S.wsTimer = setTimeout(wsConnect, delay);
  setConnUI(false);
}
function wsSend(obj) {
  if (S.ws && S.ws.readyState === 1) { S.ws.send(JSON.stringify(obj)); return true; }
  return false;
}
function setConnUI(connected) {
  var st = $("#conn-state"), banner = $("#conn");
  if (connected) {
    st.textContent = "online"; st.classList.add("ok");
    banner.classList.add("hidden");
    S.wsAttempts = 0;
  } else {
    st.textContent = "reconnecting…"; st.classList.remove("ok");
    banner.classList.remove("hidden");
  }
}

function handleWs(m) {
  switch (m.type) {
    case "ready":
      S.online = new Set(m.online || []);
      S.groups = m.groups || [];
      if (m.serverinfo) {
        applyServerinfo(Object.assign({}, S.serverinfo || {}, m.serverinfo));
      }
      setConnUI(true);
      if (S.everConnected) resyncAfterReconnect();
      S.everConnected = true;
      cacheUsers();
      renderSidebar();
      if (S.current) { renderHeader(); renderMessages(convKey(S.current)); }
      updateTitle();
      break;
    case "new_message":
      onIncoming(m.message);
      break;
    case "group_message":
      onGroupIncoming(m.group_id, m.message);
      break;
    case "typing":
      setTyping(convKey({ type: "d", user: { id: m.user_id } }), m.user_id, m.typing);
      renderHeader();
      renderSidebar();
      break;
    case "group_typing":
      setTyping("g" + m.group_id, m.user_id, m.typing);
      renderHeader();
      renderSidebar();
      break;
    case "read":
      S.peerRead[m.user_id] = Math.max(S.peerRead[m.user_id] || 0, m.up_to);
      if (S.current && S.current.type === "d" && S.current.user.id === m.user_id) {
        renderMessages(convKey(S.current));
      }
      break;
    case "presence":
      if (m.online) S.online.add(m.user_id);
      else {
        S.online.delete(m.user_id);
        var u = S.usersById[m.user_id];
        if (u) u.last_seen = Math.floor(Date.now() / 1000);
      }
      renderSidebar();
      if (S.current && S.current.type === "d" && S.current.user.id === m.user_id) {
        renderHeader();
      }
      break;
    case "friend_request":
      showToast("🐛 " + (m.user.display_name || m.user.username) +
        " sent you a friend request!", { onClick: function () { refreshFriends(); } });
      playSound("req");
      scheduleFriendsRefresh();
      break;
    case "friend_accepted":
      showToast("✦ You and " + (m.user.display_name || m.user.username) + " are now friends!");
      playSound("req");
      scheduleFriendsRefresh();
      break;
    case "friend_removed":
      scheduleFriendsRefresh();
      if (S.current && S.current.type === "d" && S.current.user.id === m.user_id) {
        closeConv();
      }
      showToast("A friend removed you from their list.", { error: true });
      break;
    case "friends_updated":
      scheduleFriendsRefresh();
      break;
    case "profile_updated":
      if (S.me && m.user.id === S.me.id) { S.me = m.user; renderMeCard(); }
      S.usersById[m.user.id] = m.user;
      renderSidebar();
      if (S.current && S.current.type === "d" && S.current.user.id === m.user.id) {
        renderHeader(); renderChAvatar();
      }
      break;
    case "group_added":
      addOrUpdateGroup(m.group);
      showToast("👥 You were added to " + m.group.name);
      playSound("req");
      break;
    case "group_updated":
      addOrUpdateGroup(m.group);
      if (S.current && S.current.type === "g" && m.group &&
          S.current.group.id === m.group.id) {
        S.current.group = m.group;
        renderHeader(); renderChAvatar();
        if (S.membersOpen === m.group.id) openGroupMembers(m.group.id, true);
      }
      renderSidebar();
      break;
    case "group_removed":
      S.groups = S.groups.filter(function (g) { return g.id !== m.group_id; });
      delete S.groupMembers[m.group_id];
      if (S.current && S.current.type === "g" && S.current.group.id === m.group_id) {
        closeConv();
      }
      showToast("A group was removed or you were removed from it.", { error: true });
      renderSidebar();
      break;
    case "call_invite": onCallInvite(m); break;
    case "call_offer": onCallOffer(m); break;
    case "call_answer": onCallAnswer(m); break;
    case "call_ice": onCallIce(m); break;
    case "call_reject": onCallFail(m, "declined the call"); break;
    case "call_busy": onCallFail(m, "is busy right now"); break;
    case "call_cancel": onCallFail(m, "cancelled the call"); break;
    case "call_end": onCallEnd(m); break;
    case "error":
      if (m.error === "auth_failed") forceLogout("Session expired — sign in again.");
      break;
  }
}

function setTyping(key, userId, on) {
  if (!S.typingUntil[key]) S.typingUntil[key] = {};
  if (on) {
    S.typingUntil[key][userId] = Date.now() + 4000;
    setTimeout(function () { renderHeader(); renderSidebar(); }, 4200);
  } else {
    delete S.typingUntil[key][userId];
  }
}

function addOrUpdateGroup(g) {
  if (!g || g.id === undefined) return;
  for (var i = 0; i < S.groups.length; i++) {
    if (S.groups[i].id === g.id) { S.groups[i] = g; return; }
  }
  S.groups.push(g);
}
function cacheUsers() {
  var i;
  for (i = 0; i < S.friends.length; i++) {
    S.usersById[S.friends[i].user.id] = S.friends[i].user;
  }
  for (i = 0; i < S.incoming.length; i++) {
    S.usersById[S.incoming[i].user.id] = S.incoming[i].user;
  }
  for (i = 0; i < S.outgoing.length; i++) {
    S.usersById[S.outgoing[i].user.id] = S.outgoing[i].user;
  }
  if (S.me) S.usersById[S.me.id] = S.me;
}

var friendsRefreshTimer = null;
function scheduleFriendsRefresh() {
  clearTimeout(friendsRefreshTimer);
  friendsRefreshTimer = setTimeout(function () {
    refreshFriends(); refreshGroups();
  }, 150);
}

function resyncAfterReconnect() {
  refreshFriends(); refreshGroups();
  if (S.current) fetchMessages(convKey(S.current), null);
}

/* ---------------- data loading ---------------- */

function loadMe() {
  return api("/api/me").then(function (r) {
    S.me = r.user; renderMeCard(); loadServerinfo();
  });
}

function loadServerinfo() {
  api("/api/serverinfo").then(function (r) {
    applyServerinfo(r);
  }).catch(function () {});
}
function applyServerinfo(info) {
  S.serverinfo = info;
  var chip = $("#me-server");
  if (chip && info && info.ips && info.ips.length) {
    var addr = info.ips[0] + ":" + info.port;
    chip.textContent = "📡 " + addr;
    chip.title = "Your server address — friends on other networks add this " +
      "to reach you. All addresses: " + info.ips.join(", ");
    chip.classList.remove("hidden");
  }
}

function refreshFriends() {
  return api("/api/friends").then(function (r) {
    S.friends = r.friends || [];
    S.incoming = r.incoming || [];
    S.outgoing = r.outgoing || [];
    cacheUsers();
    renderSidebar();
    updateTitle();
  });
}

function refreshGroups() {
  return api("/api/groups").then(function (r) {
    S.groups = r.groups || [];
    renderSidebar();
    updateTitle();
  });
}

/* ---------------- sound engine (WebAudio synth, no files) ---------------- */

var AC = null;
function ensureAC() {
  if (AC) { if (AC.state === "suspended") { try { AC.resume(); } catch (e) {} } return; }
  try {
    var C = window.AudioContext || window.webkitAudioContext;
    if (C) AC = new C();
  } catch (e) { AC = null; }
}
document.addEventListener("pointerdown", ensureAC, true);

function vol() { return S.settings.sound ? (S.settings.vol || 0.6) : 0; }

function tone(freq, at, dur, type, gain, freq2) {
  try {
    var o = AC.createOscillator(), g = AC.createGain();
    o.type = type || "sine";
    o.frequency.setValueAtTime(freq, at);
    if (freq2) o.frequency.exponentialRampToValueAtTime(freq2, at + dur);
    g.gain.setValueAtTime(0.0001, at);
    g.gain.exponentialRampToValueAtTime(gain, at + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, at + dur);
    o.connect(g); g.connect(AC.destination);
    o.start(at); o.stop(at + dur + 0.02);
  } catch (e) {}
}

function playSound(name) {
  var v = vol();
  if (!AC || !v) return;
  var t = AC.currentTime;
  switch (name) {
    case "in":
      tone(660, t, 0.14, "sine", 0.12 * v);
      tone(880, t + 0.09, 0.16, "sine", 0.10 * v);
      break;
    case "out":
      tone(520, t, 0.13, "sine", 0.09 * v, 760);
      break;
    case "req":
      tone(523, t, 0.18, "sine", 0.10 * v);
      tone(784, t + 0.12, 0.20, "sine", 0.10 * v);
      tone(1046, t + 0.24, 0.26, "sine", 0.08 * v);
      break;
    case "pop":
      tone(950, t, 0.05, "sine", 0.06 * v);
      break;
    case "err":
      tone(150, t, 0.2, "square", 0.06 * v);
      break;
    case "hangup":
      tone(500, t, 0.28, "sine", 0.10 * v, 180);
      break;
    case "connect":
      tone(440, t, 0.10, "sine", 0.09 * v);
      tone(660, t + 0.10, 0.14, "sine", 0.09 * v);
      break;
    case "rec_start":
      tone(880, t, 0.07, "sine", 0.08 * v);
      break;
    case "rec_stop":
      tone(640, t, 0.07, "sine", 0.08 * v);
      break;
    case "send_file":
      tone(700, t, 0.08, "sine", 0.08 * v);
      tone(940, t + 0.08, 0.12, "sine", 0.08 * v);
      break;
  }
}

var ringTimer = null;
function startRing() {
  stopRing();
  var v = vol();
  if (!AC || !v) return;
  function ringOnce() {
    if (!AC) return;
    var t = AC.currentTime;
    tone(440, t, 0.7, "sine", 0.10 * v);
    tone(480, t, 0.7, "sine", 0.10 * v);
  }
  ringOnce();
  ringTimer = setInterval(ringOnce, 1600);
}
function stopRing() {
  if (ringTimer) { clearInterval(ringTimer); ringTimer = null; }
}

/* keep blip as an alias used in some places */
function blip(kind) {
  playSound(kind === "in" ? "in" : kind === "req" ? "req" : "out");
}

/* ---------------- toasts ---------------- */

function showToast(text, opts) {
  opts = opts || {};
  var box = $("#toasts");
  var t = el("div", "toast" + (opts.error ? " err" : ""), text);
  t.addEventListener("click", function () {
    if (opts.onClick) opts.onClick();
    t.remove();
  });
  box.appendChild(t);
  setTimeout(function () { if (t.parentNode) t.remove(); }, 4500);
  while (box.children.length > 5) box.removeChild(box.firstChild);
}

/* ---------------- modals ---------------- */

function closeModal() {
  var root = $("#modal-root");
  root.textContent = "";
  if (S.membersOpen) S.membersOpen = null;
}

function buildModal(title, noClose) {
  var root = $("#modal-root");
  root.textContent = "";
  var overlay = el("div", "overlay");
  var modal = el("div", "modal");
  var head = el("div", "modal-head");
  head.appendChild(el("h3", "", title));
  if (!noClose) {
    var x = el("button", "icon-btn", "✕");
    x.addEventListener("click", closeModal);
    head.appendChild(x);
  }
  var body = el("div", "modal-body");
  modal.appendChild(head);
  modal.appendChild(body);
  overlay.appendChild(modal);
  if (!noClose) {
    overlay.addEventListener("mousedown", function (e) {
      if (e.target === overlay) closeModal();
    });
  }
  root.appendChild(overlay);
  return { overlay: overlay, modal: modal, body: body };
}

function confirmDialog(title, text, confirmLabel) {
  return new Promise(function (resolve) {
    var m = buildModal(title);
    m.body.appendChild(el("p", "hint", text));
    var foot = el("div", "modal-foot");
    var cancel = el("button", "btn btn-ghost", "Cancel");
    var ok = el("button", "btn btn-danger", confirmLabel || "Confirm");
    cancel.addEventListener("click", function () { closeModal(); resolve(false); });
    ok.addEventListener("click", function () { closeModal(); resolve(true); });
    foot.appendChild(cancel); foot.appendChild(ok);
    m.modal.appendChild(foot);
  });
}

/* ---------------- avatars ---------------- */

function buildAvatar(u, cls, withDot) {
  var a = el("div", "avatar " + cls);
  var col = (u && u.avatar_color) || paletteFor(u ? u.id : 0);
  a.style.background = "radial-gradient(circle at 30% 25%, " + col + ", " +
    shade(col) + ")";
  if (u && u.avatar) {
    a.appendChild(el("span", "av-emoji", u.avatar));
  } else {
    a.appendChild(el("span", "av-initial",
      ((u && u.display_name) || "?").charAt(0).toUpperCase()));
  }
  if (withDot) {
    var on = u && u.id ? (S.online.has(u.id) ||
      (u.remote && shadowOnline[u.id] === true)) : false;
    a.appendChild(el("div", "dot" + (on ? " on" : "")));
  }
  return a;
}
function shade(hex) {
  var n = parseInt(hex.slice(1), 16);
  var r = Math.max(0, (n >> 16) - 90), g = Math.max(0, ((n >> 8) & 255) - 90),
    b = Math.max(0, (n & 255) - 90);
  return "rgb(" + r + "," + g + "," + b + ")";
}
/* shadow presence mirror (kept in sync from presence events) */
var shadowOnline = {};

function p2pBadge(u) {
  if (!u || !u.remote) return null;
  return el("span", "p2p-badge", "P2P");
}

function buildGroupAvatar(g, cls) {
  var a = el("div", "avatar " + cls + " group-av");
  var col = g.color || paletteFor(g.id);
  a.style.background = "radial-gradient(circle at 30% 25%, " + col + ", " +
    shade(col) + ")";
  a.appendChild(el("span", "av-initial",
    g.kind === "community" ? "🌐" : (g.name || "?").charAt(0).toUpperCase()));
  return a;
}

function renderMeCard() {
  if (!S.me) return;
  var av = $("#me-avatar");
  var fresh = buildAvatar(S.me, "avatar-md", false);
  fresh.id = "me-avatar";          /* keep the hook so re-renders still find it */
  if (av && av.parentNode) av.parentNode.replaceChild(fresh, av);
  $("#me-name").textContent = S.me.display_name;
  $("#me-user").textContent = "@" + S.me.username;
}

/* ---------------- rendering: sidebar ---------------- */

function renderSidebar() {
  renderRequests();
  renderDMList();
  renderGroupList();
}

function renderRequests() {
  var reqSection = $("#req-section");
  var reqList = $("#req-list");
  reqList.textContent = "";
  reqSection.classList.toggle("hidden", S.incoming.length === 0);
  $("#req-count").textContent = String(S.incoming.length);
  for (var i = 0; i < S.incoming.length; i++) {
    reqList.appendChild(buildRequestItem(S.incoming[i]));
  }
}

function convMatches(q, name, extra) {
  if (!q) return true;
  var hay = (name + " " + (extra || "")).toLowerCase();
  return hay.indexOf(q) !== -1;
}

function renderDMList() {
  var list = $("#friends-list");
  list.textContent = "";
  var q = S.filter;
  var shown = 0;
  for (var j = 0; j < S.friends.length; j++) {
    var it = S.friends[j];
    var u = it.user;
    if (!convMatches(q, u.display_name, u.username)) continue;
    shown++;
    list.appendChild(buildFriendItem(it));
  }
  $("#friends-empty").classList.toggle("hidden", S.friends.length !== 0);
}

function renderGroupList() {
  var list = $("#groups-list");
  if (!list) return;
  list.textContent = "";
  var q = S.filter;
  var shown = 0;
  for (var j = 0; j < S.groups.length; j++) {
    var g = S.groups[j];
    if (!convMatches(q, g.name)) continue;
    shown++;
    list.appendChild(buildGroupItem(g));
  }
  $("#groups-empty").classList.toggle("hidden", S.groups.length !== 0);
  $("#groups-head").classList.toggle("hidden", S.groups.length === 0);
}

function buildFriendItem(it) {
  var u = it.user;
  var key = "d" + u.id;
  var item = el("div", "friend-item" +
    (S.current && S.current.type === "d" && S.current.user.id === u.id ? " active" : ""));
  item.appendChild(buildAvatar(u, "avatar-sm", true));

  var main = el("div", "f-main");
  var nameRow = el("div", "f-name");
  nameRow.appendChild(document.createTextNode(u.display_name));
  var badge = p2pBadge(u);
  if (badge) nameRow.appendChild(badge);
  main.appendChild(nameRow);
  var typingMap = S.typingUntil[key] || {};
  var typing = false;
  for (var tk in typingMap) if (typingMap[tk] > Date.now()) typing = true;
  var unread = S.unread[key] || it.unread || 0;
  var prev;
  if (typing) prev = el("div", "f-preview typing", "typing…");
  else if (it.last_message) {
    var prefix = it.last_message.sender_id === (S.me && S.me.id) ? "You: " : "";
    prev = el("div", "f-preview" + (unread ? " unread" : ""),
      prefix + trunc(previewText(it.last_message), 34));
  } else prev = el("div", "f-preview", "Say hi ✦");
  main.appendChild(prev);
  item.appendChild(main);

  var meta = el("div", "f-meta");
  if (it.last_message) {
    meta.appendChild(el("div", "f-time", fmtSideTime(it.last_message.created_at)));
  }
  if (unread > 0) meta.appendChild(el("div", "f-badge", String(unread)));
  item.appendChild(meta);

  item.addEventListener("click", function () { openDM(u); });
  return item;
}

function buildGroupItem(g) {
  var key = "g" + g.id;
  var item = el("div", "friend-item" +
    (S.current && S.current.type === "g" && S.current.group.id === g.id ? " active" : ""));
  item.appendChild(buildGroupAvatar(g, "avatar-sm"));
  var main = el("div", "f-main");
  var nameRow = el("div", "f-name");
  nameRow.appendChild(document.createTextNode(g.name));
  nameRow.appendChild(el("span", "role-chip role-" + g.role,
    ROLE_LABELS[g.role] || g.role));
  main.appendChild(nameRow);
  var typingMap = S.typingUntil[key] || {};
  var typingNames = [];
  for (var tk in typingMap) {
    if (typingMap[tk] > Date.now()) {
      var uu = S.usersById[tk];
      typingNames.push(uu ? uu.display_name.split(" ")[0] : "someone");
    }
  }
  var unread = S.unread[key] || g.unread || 0;
  var prev;
  if (typingNames.length) {
    prev = el("div", "f-preview typing", typingNames.join(", ") + " typing…");
  } else if (g.last_message) {
    var prefix = g.last_message.sender_id === (S.me && S.me.id) ? "You: " : "";
    var snd = "";
    if (prefix === "" && g.last_message.sender) {
      snd = g.last_message.sender.display_name.split(" ")[0] + ": ";
    } else if (prefix === "" && S.usersById[g.last_message.sender_id]) {
      snd = S.usersById[g.last_message.sender_id].display_name.split(" ")[0] + ": ";
    }
    prev = el("div", "f-preview" + (unread ? " unread" : ""),
      snd + trunc(previewText(g.last_message), 30));
  } else {
    prev = el("div", "f-preview", g.kind === "community" ? "🌐 community" : "New group");
  }
  main.appendChild(prev);
  item.appendChild(main);
  var meta = el("div", "f-meta");
  if (g.last_message) {
    meta.appendChild(el("div", "f-time", fmtSideTime(g.last_message.created_at)));
  }
  if (unread > 0) meta.appendChild(el("div", "f-badge", String(unread)));
  item.appendChild(meta);
  item.addEventListener("click", function () { openGroup(g); });
  return item;
}

function buildRequestItem(req) {
  var u = req.user;
  var item = el("div", "request-item");
  item.appendChild(buildAvatar(u, "avatar-sm", false));
  var main = el("div", "f-main");
  main.appendChild(el("div", "f-name", u.display_name));
  main.appendChild(el("div", "f-preview", "@" + u.username + " wants to be your friend"));
  item.appendChild(main);
  var actions = el("div", "req-actions");
  var yes = el("button", "req-btn yes", "✓"); yes.title = "Accept";
  var no = el("button", "req-btn no", "✕"); no.title = "Decline";
  yes.addEventListener("click", function (e) {
    e.stopPropagation();
    api("/api/friends/respond", "POST", { request_id: req.request_id, accept: true })
      .then(function () { refreshFriends(); })
      .catch(function (err) { showToast(err.message, { error: true }); });
  });
  no.addEventListener("click", function (e) {
    e.stopPropagation();
    api("/api/friends/respond", "POST", { request_id: req.request_id, accept: false })
      .then(function () { refreshFriends(); })
      .catch(function (err) { showToast(err.message, { error: true }); });
  });
  actions.appendChild(yes); actions.appendChild(no);
  item.appendChild(actions);
  return item;
}

function updateTitle() {
  var total = 0;
  for (var k in S.unread) total += S.unread[k] || 0;
  document.title = total > 0 ? "(" + total + ") Firefly" : "Firefly";
}

/* ---------------- rendering: conversations ---------------- */

function openDM(user) {
  openConv({ type: "d", user: user });
}

function openGroup(g) {
  openConv({ type: "g", group: g });
  loadGroupMembers(g.id);
}

function openConv(c) {
  if (S.current && convKey(S.current) === convKey(c)) return;
  S.current = c;
  localStorage.setItem("ff.lastChat", JSON.stringify(
    { type: c.type, id: c.type === "g" ? c.group.id : c.user.id }));
  document.body.classList.add("chat-open");
  $("#empty").classList.add("hidden");
  $("#chat-view").classList.remove("hidden");
  hideMenus();
  renderHeader();
  renderChAvatar();
  var key = convKey(c);
  if (!S.msgs[key]) {
    var mEl = $("#messages");
    mEl.textContent = "";
    mEl.appendChild(el("div", "side-empty", "Loading messages…"));
    fetchMessages(key, null);
  } else {
    renderMessages(key);
  }
  markRead(c);
  updateComposerForConv();
  if (window.innerWidth > 860) $("#input").focus();
}

function closeConv() {
  S.current = null;
  localStorage.removeItem("ff.lastChat");
  document.body.classList.remove("chat-open");
  $("#chat-view").classList.add("hidden");
  $("#empty").classList.remove("hidden");
  hideMenus();
}

function updateComposerForConv() {
  var c = S.current;
  var canPost = true;
  if (c && c.type === "g" && c.group.role === "visitor") canPost = false;
  $("#composer").classList.toggle("read-only", !canPost);
  $("#input").placeholder = canPost ? "Message…" : "Visitors can only read — enjoy the show ✦";
  $("#btn-send").disabled = !canPost;
  $("#btn-attach").style.display = canPost ? "" : "none";
  $("#btn-mic").style.display = canPost ? "" : "none";
  var callBtn = $("#btn-call");
  callBtn.classList.toggle("hidden", !(c && c.type === "d"));
}

function renderChAvatar() {
  if (!S.current) return;
  var av = $("#ch-avatar");
  var fresh = S.current.type === "g"
    ? buildGroupAvatar(S.current.group, "avatar-sm")
    : buildAvatar(S.current.user, "avatar-sm", true);
  fresh.id = "ch-avatar";          /* keep the hook so re-renders still find it */
  if (av && av.parentNode) av.parentNode.replaceChild(fresh, av);
}

function renderHeader() {
  var c = S.current;
  if (!c) return;
  var nameEl = $("#ch-name");
  var sub = $("#ch-sub");
  sub.textContent = "";
  var key = convKey(c);
  var typingMap = S.typingUntil[key] || {};
  var typingNames = [];
  for (var tk in typingMap) {
    if (typingMap[tk] > Date.now()) {
      var uu = S.usersById[tk];
      typingNames.push(uu ? uu.display_name.split(" ")[0] : "someone");
    }
  }
  if (c.type === "g") {
    var g = c.group;
    nameEl.textContent = g.name;
    var oldBadge = nameEl.querySelector(".p2p-badge");
    if (oldBadge) oldBadge.remove();
    if (typingNames.length) {
      sub.appendChild(el("span", "typing-txt", typingNames.join(", ") + " typing…"));
    } else {
      sub.textContent = g.members + (g.members === 1 ? " member" : " members") +
        (g.kind === "community" ? " · community" : "") +
        " · you are " + (ROLE_LABELS[g.role] || g.role).toLowerCase();
    }
    return;
  }
  var u = c.user;
  nameEl.textContent = u.display_name;
  var badge = p2pBadge(u);
  if (badge) nameEl.appendChild(badge);
  if (typingNames.length) {
    sub.appendChild(el("span", "typing-txt", "typing…"));
  } else if (S.online.has(u.id)) {
    sub.textContent = u.status_text ? u.status_text : "online";
  } else {
    sub.textContent = fmtAgo(u.last_seen);
  }
  if (u.remote) {
    sub.appendChild(el("span", "p2p-host",
      " via " + (u.remote.server_name || (u.remote.host + ":" + u.remote.port))));
  }
}

function isNearBottom() {
  var m = $("#messages");
  return m.scrollHeight - m.scrollTop - m.clientHeight < 90;
}
function scrollToBottom() {
  var m = $("#messages");
  m.scrollTop = m.scrollHeight;
  $("#newmsg-pill").classList.add("hidden");
}

/* ---------------- syntax highlighting (tiny, offline) ---------------- */

var HL_KEYWORDS = {
  js: ["var", "let", "const", "function", "return", "if", "else", "for",
    "while", "do", "switch", "case", "break", "continue", "new", "this",
    "typeof", "instanceof", "true", "false", "null", "undefined", "try",
    "catch", "finally", "throw", "class", "extends", "import", "export",
    "from", "default", "async", "await", "of", "in", "delete", "void"],
  py: ["def", "class", "return", "if", "elif", "else", "for", "while", "in",
    "not", "and", "or", "import", "from", "as", "with", "try", "except",
    "finally", "raise", "lambda", "pass", "break", "continue", "yield",
    "global", "nonlocal", "assert", "del", "is", "True", "False", "None",
    "async", "await", "self"],
  css: ["important"],
  go: ["func", "package", "import", "type", "struct", "interface", "range",
    "go", "defer", "chan", "select", "map", "var", "const", "return",
    "if", "else", "for", "switch", "case", "default", "nil", "true", "false"]
};

function hlLang(name) {
  var ext = (name.match(/\.([a-z0-9]+)$/i) || ["", ""])[1].toLowerCase();
  if (["js", "ts", "jsx", "tsx", "json"].indexOf(ext) >= 0) return "js";
  if (ext === "py") return "py";
  if (ext === "css") return "css";
  if (["go"].indexOf(ext) >= 0) return "go";
  if (["html", "htm", "xml", "svg"].indexOf(ext) >= 0) return "html";
  if (["md", "txt", "sh", "bat", "yml", "yaml", "ini", "cfg", "toml"].indexOf(ext) >= 0) return "plain";
  if (["c", "cpp", "h", "hpp", "java", "kt", "cs", "php", "rs", "swift", "lua", "sql"].indexOf(ext) >= 0) return "c";
  return "plain";
}

function highlight(src, lang) {
  var out = "";
  var i = 0, n = src.length;
  function isWordChar(ch) {
    return /[A-Za-z0-9_$]/.test(ch);
  }
  while (i < n) {
    var ch = src[i];
    // comments
    var comment = null;
    if (lang === "py" || lang === "plain") {
      if (ch === "#") comment = "\n";
    }
    if (lang === "js" || lang === "c" || lang === "css") {
      if (ch === "/" && src[i + 1] === "/") comment = "\n";
      if (ch === "/" && src[i + 1] === "*") {
        var end2 = src.indexOf("*/", i + 2);
        var stop2 = end2 === -1 ? n : end2 + 2;
        out += '<span class="c-com">' + esc(src.slice(i, stop2)) + "</span>";
        i = stop2;
        continue;
      }
    }
    if (lang === "html") {
      if (ch === "<" && src.slice(i, i + 4) === "<!--") {
        var endc = src.indexOf("-->", i);
        var stopc = endc === -1 ? n : endc + 3;
        out += '<span class="c-com">' + esc(src.slice(i, stopc)) + "</span>";
        i = stopc;
        continue;
      }
      if (ch === "<") {
        var gt = src.indexOf(">", i);
        var stop = gt === -1 ? n : gt + 1;
        out += '<span class="c-tag">' + esc(src.slice(i, stop)) + "</span>";
        i = stop;
        continue;
      }
    }
    if (comment) {
      var eol = src.indexOf(comment, i);
      var stopN = eol === -1 ? n : eol;
      out += '<span class="c-com">' + esc(src.slice(i, stopN)) + "</span>";
      i = stopN;
      continue;
    }
    // strings
    if (ch === '"' || ch === "'" || (lang === "py" && ch === "`") || ch === "`") {
      var q = ch, j = i + 1, found = false;
      while (j < n) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === q) { found = true; break; }
        if (src[j] === "\n" && q !== "`") break;
        j++;
      }
      if (found) {
        out += '<span class="c-str">' + esc(src.slice(i, j + 1)) + "</span>";
        i = j + 1;
        continue;
      }
    }
    // numbers
    if (/[0-9]/.test(ch) && !isWordChar(src[i - 1] || " ")) {
      var k = i;
      while (k < n && /[0-9a-fx._]/i.test(src[k])) k++;
      out += '<span class="c-num">' + esc(src.slice(i, k)) + "</span>";
      i = k;
      continue;
    }
    // words
    if (isWordChar(ch)) {
      var w = i;
      while (w < n && isWordChar(src[w])) w++;
      var word = src.slice(i, w);
      var kw = HL_KEYWORDS[lang === "c" || lang === "plain" ? "js" : lang] || [];
      if (lang === "html") {
        out += esc(word);
      } else if (kw.indexOf(word) >= 0) {
        out += '<span class="c-kw">' + esc(word) + "</span>";
      } else if (src[w] === "(") {
        out += '<span class="c-fn">' + esc(word) + "</span>";
      } else {
        out += esc(word);
      }
      i = w;
      continue;
    }
    out += esc(ch);
    i++;
  }
  return out;
}

/* ---------------- attachments / previews ---------------- */

function fileIcon(kind) {
  return { image: "🖼", video: "🎬", audio: "🎵", pdf: "📕", code: "📜",
    doc: "📄", ppt: "📊", sheet: "📈", archive: "🗜", other: "📎" }[kind] || "📎";
}

/* kind is computed by the sender and stored in meta.fkind, so receivers
   (including P2P federated ones) can preview without guessing */

function buildAttachment(msg, bubble) {
  var meta = msg.meta || {};
  var fid = meta.file_id;
  var wrap = el("div", "att att-" + (meta.fkind || "other"));
  if (!fid) {
    wrap.appendChild(el("div", "att-fallback", fileIcon(meta.fkind) + " " +
      (meta.name || "Attachment")));
    return wrap;
  }
  var kind = meta.fkind || "other";
  var mime = meta.mime || "";

  if (kind === "image") {
    var img = el("img", "att-img");
    img.src = fileUrl(fid);
    img.alt = meta.name || "image";
    img.loading = "lazy";
    img.addEventListener("click", function () { openLightbox(fileUrl(fid), meta.name); });
    wrap.appendChild(img);
  } else if (kind === "video") {
    var vid = el("video", "att-video");
    vid.src = fileUrl(fid);
    vid.controls = true;
    vid.preload = "metadata";
    vid.maxWidth = "100%";
    wrap.appendChild(vid);
  } else if (kind === "audio" || msg.kind === "voice") {
    var aud = el("div", "att-audio");
    if (msg.kind === "voice") {
      var lab = el("div", "att-audio-label");
      lab.appendChild(el("span", "mic-ico", "🎤"));
      lab.appendChild(el("span", "", "Voice message" +
        (meta.dur ? " · " + fmtDur(meta.dur) : "")));
      aud.appendChild(lab);
    }
    var aEl = el("audio");
    aEl.src = fileUrl(fid);
    aEl.controls = true;
    aEl.preload = "metadata";
    aud.appendChild(aEl);
    wrap.appendChild(aud);
  } else if (kind === "pdf") {
    var pdfBox = el("div", "att-pdf");
    var ifr = el("iframe", "att-pdf-frame");
    ifr.src = fileUrl(fid);
    ifr.setAttribute("sandbox", "allow-same-origin allow-scripts allow-popups");
    pdfBox.appendChild(ifr);
    wrap.appendChild(pdfBox);
    wrap.appendChild(attBar(meta, fid));
    bubble.appendChild(wrap);
    return wrap;
  } else if (kind === "code") {
    var box = el("div", "att-code");
    var head = el("div", "att-code-head");
    head.appendChild(el("span", "att-code-name", (meta.name || "file")));
    var bodyEl = el("pre", "att-code-body");
    bodyEl.innerHTML = '<span class="c-com">loading…</span>';
    box.appendChild(head);
    box.appendChild(bodyEl);
    fetchFileText(fid).then(function (txt) {
      var lang = hlLang(meta.name || "");
      var lines = txt.split("\n");
      var capped = lines.length > 400;
      var shown = capped ? lines.slice(0, 400).join("\n") : txt;
      bodyEl.innerHTML = highlight(shown, lang) +
        (capped ? '\n<span class="c-com">… ' + (lines.length - 400) +
          ' more lines — download to see everything</span>' : "");
    }).catch(function () {
      bodyEl.textContent = "(preview unavailable — use the download button)";
    });
    if (/\.html?$/i.test(meta.name || "")) {
      var tabs = el("div", "att-code-tabs");
      var tSrc = el("button", "att-tab sel", "Source");
      var tRnd = el("button", "att-tab", "Rendered");
      var frame = el("iframe", "att-html-frame hidden");
      frame.setAttribute("sandbox", "allow-same-origin");
      frame.src = fileUrl(fid);
      tSrc.addEventListener("click", function () {
        tSrc.classList.add("sel"); tRnd.classList.remove("sel");
        bodyEl.classList.remove("hidden"); frame.classList.add("hidden");
      });
      tRnd.addEventListener("click", function () {
        tRnd.classList.add("sel"); tSrc.classList.remove("sel");
        bodyEl.classList.add("hidden"); frame.classList.remove("hidden");
      });
      tabs.appendChild(tSrc); tabs.appendChild(tRnd);
      head.appendChild(tabs);
      box.appendChild(frame);
    }
    wrap.appendChild(box);
    wrap.appendChild(attBar(meta, fid));
    bubble.appendChild(wrap);
    return wrap;
  } else {
    // doc / ppt / sheet / archive / other — file card
    var card = el("div", "att-card");
    var ic = el("div", "att-card-ic", fileIcon(kind));
    card.appendChild(ic);
    var info = el("div", "att-card-info");
    info.appendChild(el("div", "att-card-name", meta.name || "file"));
    info.appendChild(el("div", "att-card-sub",
      (kind === "ppt" ? "Presentation" : kind === "doc" ? "Document" :
       kind === "sheet" ? "Spreadsheet" : kind === "archive" ? "Archive" : "File") +
      (meta.size ? " · " + fmtSize(meta.size) : "")));
    card.appendChild(info);
    var dlBtn = el("a", "btn btn-ghost att-dl", "⬇ Download");
    dlBtn.href = fileUrl(fid, true);
    dlBtn.download = meta.name || "file";
    card.appendChild(dlBtn);
    wrap.appendChild(card);
    bubble.appendChild(wrap);
    return wrap;
  }
  wrap.appendChild(attBar(meta, fid));
  bubble.appendChild(wrap);
  return wrap;
}

function attBar(meta, fid) {
  var bar = el("div", "att-bar");
  bar.appendChild(el("span", "att-name", meta.name || "file"));
  if (meta.size) bar.appendChild(el("span", "att-size", fmtSize(meta.size)));
  var dl = el("a", "att-dl-mini", "⬇");
  dl.href = fileUrl(fid, true);
  dl.download = meta.name || "file";
  dl.title = "Download";
  bar.appendChild(dl);
  return bar;
}

/* ---------------- lightbox ---------------- */

function openLightbox(src, name) {
  var lb = $("#lightbox");
  lb.textContent = "";
  var img = el("img", "lightbox-img");
  img.src = src;
  img.alt = name || "";
  var cap = el("div", "lightbox-cap", name || "");
  var dl = el("a", "btn btn-ghost lightbox-dl", "⬇ Download");
  dl.href = src + "&dl=1";
  dl.download = name || "image";
  var capRow = el("div", "lightbox-row");
  capRow.appendChild(cap);
  capRow.appendChild(dl);
  lb.appendChild(img);
  lb.appendChild(capRow);
  lb.classList.remove("hidden");
  lb.onclick = function (e) {
    if (e.target === lb) lb.classList.add("hidden");
  };
  var x = el("button", "icon-btn lightbox-x", "✕");
  x.addEventListener("click", function () { lb.classList.add("hidden"); });
  lb.appendChild(x);
}

/* ---------------- message nodes ---------------- */

function buildDayDivider(ts) {
  return el("div", "msg-day", fmtDay(ts));
}

function senderOf(msg) {
  if (msg.sender) return msg.sender;
  return S.usersById[msg.sender_id] || null;
}

function buildMessageNode(msg, prev) {
  var c = S.current;
  var isGroup = c && c.type === "g";
  var mine = msg.sender_id === (S.me && S.me.id);
  var showAvatar = isGroup && !mine &&
    (!prev || prev.sender_id !== msg.sender_id ||
      msg.created_at - prev.created_at >= 300);
  var cont = prev && prev.sender_id === msg.sender_id &&
    msg.created_at - prev.created_at < 300 &&
    dayKey(msg.created_at) === dayKey(prev.created_at);

  if (msg.kind === "call_log") {
    var pill = el("div", "call-log-pill");
    pill.appendChild(el("span", "", "📞 Audio call · " +
      fmtDur((msg.meta || {}).dur || 0)));
    pill.appendChild(el("span", "msg-time", fmtTime(msg.created_at)));
    return pill;
  }

  var wrap = el("div", "msg " + (mine ? "mine" : "theirs") + (cont ? " cont" : ""));
  if (!cont && !prev) wrap.classList.add("first-of-day");
  if (isGroup && !mine) {
    if (showAvatar) {
      var snd = senderOf(msg);
      wrap.appendChild(buildAvatar(snd || { id: msg.sender_id, display_name: "?" },
        "avatar-xs", false));
    } else {
      wrap.appendChild(el("div", "avatar-spacer"));
    }
  }
  var col = el("div", "msg-col");
  if (isGroup && !mine && showAvatar) {
    var snd2 = senderOf(msg);
    col.appendChild(el("div", "sender-name",
      snd2 ? snd2.display_name : "?"));
  }
  var b = el("div", "bubble");
  var hasAtt = msg.kind === "file" || msg.kind === "voice";
  if (hasAtt) buildAttachment(msg, b);
  if (msg.body && msg.kind === "text") {
    b.appendChild(el("div", "bubble-text", msg.body));
  } else if (msg.body && hasAtt) {
    b.appendChild(el("div", "att-caption", msg.body));
  }
  if (!b.childNodes.length) b.appendChild(el("div", "bubble-text", ""));
  wrap.appendChild(col);
  col.appendChild(b);
  var timeRow = el("div", "msg-time", fmtTime(msg.created_at));
  col.appendChild(timeRow);
  return wrap;
}

function renderMessages(key) {
  var mEl = $("#messages");
  if (!S.current || convKey(S.current) !== key) return;
  mEl.textContent = "";
  var arr = S.msgs[key] || [];
  var prevDay = null, prev = null;
  for (var i = 0; i < arr.length; i++) {
    var msg = arr[i];
    var dk = dayKey(msg.created_at);
    if (dk !== prevDay) {
      mEl.appendChild(buildDayDivider(msg.created_at));
      prevDay = dk; prev = null;
    }
    mEl.appendChild(buildMessageNode(msg, prev));
    prev = msg;
  }
  appendSeen(mEl, arr, key);
  scrollToBottom();
}

function appendSeen(mEl, arr, key) {
  if (!S.current || S.current.type !== "d") return;
  var peerId = S.current.user.id;
  var upTo = S.peerRead[peerId] || 0;
  if (!upTo) return;
  for (var i = arr.length - 1; i >= 0; i--) {
    var msg = arr[i];
    if (msg.sender_id === S.me.id && typeof msg.id === "number") {
      if (msg.id <= upTo) mEl.appendChild(el("div", "seen", "✓✓ Seen"));
      break;
    }
  }
}

function appendMessageNode(msg) {
  var mEl = $("#messages");
  var key = convKey(S.current);
  var arr = S.msgs[key];
  var prev = arr.length > 1 ? arr[arr.length - 2] : null;
  var near = isNearBottom();
  var mine = msg.sender_id === S.me.id;
  if (!prev || dayKey(prev.created_at) !== dayKey(msg.created_at)) {
    mEl.appendChild(buildDayDivider(msg.created_at));
  }
  mEl.appendChild(buildMessageNode(msg, prev));
  if (mine || near) scrollToBottom();
  else $("#newmsg-pill").classList.remove("hidden");
}

function fetchMessages(key, before) {
  var c = S.current;
  var url;
  if (c.type === "g") {
    url = "/api/messages?group=" + c.group.id +
      (before ? "&before=" + before : "") + "&limit=50";
  } else {
    url = "/api/messages?peer=" + c.user.id +
      (before ? "&before=" + before : "") + "&limit=50";
  }
  return api(url).then(function (r) {
    var arr = r.messages || [];
    var i;
    for (i = 0; i < arr.length; i++) {
      if (arr[i].sender) S.usersById[arr[i].sender_id] = arr[i].sender;
    }
    S.hasMore[key] = arr.length >= 50;
    if (!before) {
      S.msgs[key] = arr;
      renderMessages(key);
    } else {
      var mEl = $("#messages");
      var oldHeight = mEl.scrollHeight, oldTop = mEl.scrollTop;
      var combined = arr.concat(S.msgs[key] || []);
      S.msgs[key] = combined;
      renderMessages(key);
      mEl.scrollTop = mEl.scrollHeight - oldHeight + oldTop;
    }
    S.loadingOlder[key] = false;
  }).catch(function (err) {
    S.loadingOlder[key] = false;
    if (!before) {
      var mEl2 = $("#messages");
      mEl2.textContent = "";
      mEl2.appendChild(el("div", "side-empty", err.message));
    }
  });
}

function markRead(c) {
  var key = convKey(c);
  S.unread[key] = 0;
  updateTitle();
  renderSidebar();
  if (!document.hasFocus()) return;
  var arr = S.msgs[key] || [];
  var last = arr.length ? arr[arr.length - 1] : null;
  if (!last || typeof last.id !== "number") return;
  if (S.lastReadSent[key] === last.id) return;
  S.lastReadSent[key] = last.id;
  if (c.type === "g") {
    api("/api/groups/read", "POST", { group_id: c.group.id, message_id: last.id })
      .catch(function () {});
  } else {
    api("/api/friends/read", "POST",
      { peer: c.user.id, message_id: last.id }).catch(function () {});
  }
}

/* ---------------- incoming messages ---------------- */

function replaceTmp(key, msg) {
  var arr = S.msgs[key] || [];
  for (var i = 0; i < arr.length; i++) {
    if (arr[i]._tmp && msg.body !== undefined && arr[i].body === msg.body &&
        (arr[i].kind || "text") === (msg.kind || "text")) {
      arr.splice(i, 1, msg);
      return true;
    }
  }
  return false;
}

function onIncoming(msg) {
  var peerId = msg.sender_id === S.me.id ? msg.recipient_id : msg.sender_id;
  var key = "d" + peerId;
  var arr = S.msgs[key] || (S.msgs[key] = []);
  for (var i = 0; i < arr.length; i++) {
    if (arr[i].id === msg.id) return;
  }
  var replaced = false;
  if (msg.sender_id === S.me.id) replaced = replaceTmp(key, msg);
  if (!replaced) {
    arr.push(msg);
    if (arr.length > 400) arr.splice(0, arr.length - 400);
  }
  var isCurrent = S.current && S.current.type === "d" && S.current.user.id === peerId;
  if (isCurrent) {
    appendMessageNode(msg);
    if (msg.sender_id !== S.me.id) markRead(S.current);
  } else if (msg.sender_id !== S.me.id) {
    S.unread[key] = (S.unread[key] || 0) + 1;
    var u = S.usersById[peerId];
    showToast("💬 " + (u ? u.display_name : "New message") + ": " +
      trunc(previewText(msg), 60));
    playSound("in");
    if (msg.sender) S.usersById[peerId] = msg.sender;
  }
  refreshSidebarLight();
  updateTitle();
}

function onGroupIncoming(gid, msg) {
  var key = "g" + gid;
  var arr = S.msgs[key] || (S.msgs[key] = []);
  for (var i = 0; i < arr.length; i++) {
    if (arr[i].id === msg.id) return;
  }
  if (msg.sender) S.usersById[msg.sender_id] = msg.sender;
  var replaced = false;
  if (msg.sender_id === S.me.id) replaced = replaceTmp(key, msg);
  if (!replaced) {
    arr.push(msg);
    if (arr.length > 400) arr.splice(0, arr.length - 400);
  }
  var isCurrent = S.current && S.current.type === "g" && S.current.group.id === gid;
  if (isCurrent) {
    appendMessageNode(msg);
    if (msg.sender_id !== S.me.id) markRead(S.current);
  } else if (msg.sender_id !== S.me.id) {
    S.unread[key] = (S.unread[key] || 0) + 1;
    var g = null;
    for (var j = 0; j < S.groups.length; j++) {
      if (S.groups[j].id === gid) g = S.groups[j];
    }
    showToast("👥 " + (g ? g.name : "Group") + " — " +
      (msg.sender ? msg.sender.display_name : "someone") + ": " +
      trunc(previewText(msg), 50));
    playSound("in");
  }
  refreshSidebarLight();
  updateTitle();
}

function refreshSidebarLight() {
  renderSidebar();
}

/* ---------------- sending + typing ---------------- */

var typingActive = false, typingStopTimer = null, lastTypingSent = 0;

function sendTypingSignal(state) {
  var c = S.current;
  if (!c) return;
  if (c.type === "g") wsSend({ type: "typing", group: c.group.id, typing: state });
  else wsSend({ type: "typing", peer: c.user.id, typing: state });
}

function onComposerInput() {
  var ta = $("#input");
  ta.style.height = "auto";
  ta.style.height = Math.min(ta.scrollHeight, 130) + "px";
  if (!S.current) return;
  var t = Date.now();
  if (!typingActive || t - lastTypingSent > 1800) {
    typingActive = true;
    lastTypingSent = t;
    sendTypingSignal(true);
  }
  clearTimeout(typingStopTimer);
  typingStopTimer = setTimeout(function () {
    typingActive = false;
    sendTypingSignal(false);
  }, 2200);
}

function buildTmp(key, body, kind, meta) {
  return {
    id: "tmp" + (++S.tmpSeq), _tmp: true,
    sender_id: S.me.id, body: body, kind: kind || "text",
    meta: meta || {}, created_at: Math.floor(Date.now() / 1000)
  };
}

function pushTmp(key, tmp) {
  var arr = S.msgs[key] || (S.msgs[key] = []);
  arr.push(tmp);
  if (S.current && convKey(S.current) === key) appendMessageNode(tmp);
}

function commitTmp(key, tmp, r) {
  var real = r.message;
  var a2 = S.msgs[key] || [];
  for (var i = 0; i < a2.length; i++) {
    if (a2[i] === tmp || a2[i].id === tmp.id) { a2.splice(i, 1, real); break; }
  }
  if (S.current && convKey(S.current) === key) renderMessages(key);
  renderSidebar();
}

function failTmp(key, tmp, err) {
  var a3 = S.msgs[key] || [];
  for (var j = 0; j < a3.length; j++) {
    if (a3[j] === tmp) { a3.splice(j, 1); break; }
  }
  if (S.current && convKey(S.current) === key) renderMessages(key);
  showToast(err.message, { error: true });
  playSound("err");
}

function postMessage(payload, key, tmp) {
  return api("/api/messages", "POST", payload).then(function (r) {
    commitTmp(key, tmp, r);
  }).catch(function (err) {
    failTmp(key, tmp, err);
  });
}

function sendMessage() {
  if (!S.current) return;
  var c = S.current;
  if (c.type === "g" && c.group.role === "visitor") return;
  var ta = $("#input");
  var body = ta.value.replace(/\s+$/, "").replace(/^\s+/, "");
  if (!body) return;
  var key = convKey(c);
  var tmp = buildTmp(key, body, "text");
  if (c.type === "g") tmp.sender = S.me;
  pushTmp(key, tmp);
  ta.value = "";
  ta.style.height = "auto";
  clearTimeout(typingStopTimer);
  typingActive = false;
  sendTypingSignal(false);
  playSound("out");
  var payload;
  if (c.type === "g") payload = { group: c.group.id, body: body };
  else payload = { peer: c.user.id, body: body };
  postMessage(payload, key, tmp);
}

/* ---------------- files: pick / drop / paste / upload ---------------- */

var MAX_UPLOAD = 25 * 1024 * 1024;

function clientKind(name, mime) {
  mime = (mime || "").toLowerCase();
  var ext = (name.match(/\.([a-z0-9]+)$/i) || ["", ""])[1].toLowerCase();
  if (mime.indexOf("image/") === 0) return "image";
  if (mime.indexOf("video/") === 0) return "video";
  if (mime.indexOf("audio/") === 0) return "audio";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  if (["py", "js", "ts", "jsx", "tsx", "html", "htm", "css", "json", "md",
    "txt", "sh", "bat", "c", "cpp", "h", "hpp", "java", "kt", "cs", "go",
    "rs", "rb", "php", "lua", "sql", "yml", "yaml", "xml", "ini", "cfg",
    "toml", "swift"].indexOf(ext) >= 0 || mime.indexOf("text/") === 0) return "code";
  if (["doc", "docx", "odt", "rtf"].indexOf(ext) >= 0) return "doc";
  if (["ppt", "pptx", "odp", "key"].indexOf(ext) >= 0) return "ppt";
  if (["xls", "xlsx", "ods", "csv"].indexOf(ext) >= 0) return "sheet";
  if (["zip", "rar", "7z", "tar", "gz"].indexOf(ext) >= 0) return "archive";
  return "other";
}

function showUploadChip(name, pct) {
  var chip = $("#up-chip");
  chip.classList.remove("hidden");
  chip.innerHTML = "";
  chip.appendChild(el("span", "up-name", "⬆ " + trunc(name, 28)));
  var bar = el("div", "up-bar");
  var fill = el("div", "up-fill");
  fill.style.width = (pct || 0) + "%";
  bar.appendChild(fill);
  chip.appendChild(bar);
}

function hideUploadChip() {
  $("#up-chip").classList.add("hidden");
}

function uploadFile(file, kind, extraMeta) {
  return new Promise(function (resolve, reject) {
    if (file.size > MAX_UPLOAD) {
      reject(new Error("File too large — the limit is 25 MB."));
      return;
    }
    showUploadChip(file.name, 0);
    var xhr = new XMLHttpRequest();
    var qs = "?name=" + encodeURIComponent(file.name) +
      "&mime=" + encodeURIComponent(file.type || "application/octet-stream");
    xhr.open("POST", "/api/upload" + qs, true);
    xhr.setRequestHeader("Authorization", "Bearer " + S.token);
    xhr.upload.onprogress = function (e) {
      if (e.lengthComputable) {
        showUploadChip(file.name, Math.round(e.loaded / e.total * 100));
      }
    };
    xhr.onload = function () {
      hideUploadChip();
      try {
        var r = JSON.parse(xhr.responseText);
        if (xhr.status === 200 && r.ok) resolve(r.file);
        else reject(new Error(r.error || "Upload failed (" + xhr.status + ")"));
      } catch (e) { reject(new Error("Upload failed")); }
    };
    xhr.onerror = function () {
      hideUploadChip();
      reject(new Error("Upload failed — is server.py running?"));
    };
    xhr.send(file);
  });
}

function sendFiles(files) {
  var c = S.current;
  if (!c) return;
  if (c.type === "g" && c.group.role === "visitor") {
    showToast("Visitors can only read in this group.", { error: true });
    return;
  }
  var ta = $("#input");
  var caption = ta.value.replace(/\s+$/, "").replace(/^\s+$/, "");
  var list = Array.prototype.slice.call(files);
  (function next(i) {
    if (i >= list.length) {
      ta.value = "";
      return;
    }
    var f = list[i];
    var kind = clientKind(f.name, f.type);
    uploadFile(f, kind).then(function (up) {
      var meta = { file_id: up.id, name: up.name, mime: up.mime,
        size: up.size, fkind: up.kind };
      var key = convKey(c);
      var body = (i === 0 ? caption : "");
      var tmp = buildTmp(key, body, "file", meta);
      if (c.type === "g") tmp.sender = S.me;
      pushTmp(key, tmp);
      playSound("send_file");
      var payload;
      if (c.type === "g") payload = { group: c.group.id, body: body,
        kind: "file", meta: meta };
      else payload = { peer: c.user.id, body: body, kind: "file", meta: meta };
      ta.value = "";
      return postMessage(payload, key, tmp);
    }).catch(function (err) {
      showToast(err.message, { error: true });
      playSound("err");
    }).then(function () { next(i + 1); });
  })(0);
}

/* ---------------- voice recorder ---------------- */

function startRecording() {
  if (S.rec) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia ||
      typeof MediaRecorder === "undefined") {
    showToast("Recording needs microphone access. If you're on http://<LAN-IP> " +
      "some browsers block it — open via localhost or allow the mic in the " +
      "browser settings.", { error: true });
    return;
  }
  navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
    var mime = "";
    var cands = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", ""];
    for (var i = 0; i < cands.length; i++) {
      if (!cands[i] || MediaRecorder.isTypeSupported(cands[i])) {
        mime = cands[i];
        break;
      }
    }
    var rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    var chunks = [];
    var startedAt = Date.now();
    rec.ondataavailable = function (e) {
      if (e.data && e.data.size) chunks.push(e.data);
    };
    rec.onstop = function () {
      stream.getTracks().forEach(function (t) { t.stop(); });
      var dur = Math.round((Date.now() - startedAt) / 1000);
      var blob = new Blob(chunks, { type: mime || "audio/webm" });
      if (S.rec && S.rec.cancelled) { S.rec = null; return; }
      var ext = (mime || "").indexOf("mp4") >= 0 ? ".m4a" : ".webm";
      S.rec = null;
      hideRecBar();
      playSound("rec_stop");
      var file = new File([blob], "voice" + ext,
        { type: mime || "audio/webm" });
      var c = S.current;
      if (!c || dur < 1) return;
      uploadFile(file, "voice").then(function (up) {
        var meta = { file_id: up.id, name: up.name, mime: up.mime,
          size: up.size, fkind: "audio", dur: dur };
        var key = convKey(c);
        var tmp = buildTmp(key, "", "voice", meta);
        if (c.type === "g") tmp.sender = S.me;
        pushTmp(key, tmp);
        var payload;
        if (c.type === "g") payload = { group: c.group.id, body: "",
          kind: "voice", meta: meta };
        else payload = { peer: c.user.id, body: "", kind: "voice", meta: meta };
        return postMessage(payload, key, tmp);
      }).catch(function (err) {
        showToast(err.message, { error: true });
      });
    };
    S.rec = { rec: rec, cancelled: false, timer: null, startedAt: startedAt };
    rec.start();
    playSound("rec_start");
    showRecBar();
    var tick = setInterval(function () {
      if (!S.rec) { clearInterval(tick); return; }
      $("#rec-time").textContent = fmtDur((Date.now() - S.rec.startedAt) / 1000);
    }, 500);
    S.rec.timer = tick;
  }).catch(function () {
    showToast("Couldn't access the microphone — check browser permissions.",
      { error: true });
  });
}

function cancelRecording() {
  if (!S.rec) return;
  S.rec.cancelled = true;
  try { S.rec.rec.stop(); } catch (e) {}
  hideRecBar();
  playSound("rec_stop");
}

function stopRecording(send) {
  if (!S.rec) return;
  if (!send) { cancelRecording(); return; }
  try { S.rec.rec.stop(); } catch (e) { hideRecBar(); }
}

function showRecBar() {
  $("#rec-bar").classList.remove("hidden");
  $("#composer-main").classList.add("hidden");
  $("#rec-time").textContent = "0:00";
}
function hideRecBar() {
  $("#rec-bar").classList.add("hidden");
  $("#composer-main").classList.remove("hidden");
}

/* ---------------- audio calls (WebRTC, signaling via Firefly) ---------------- */

var RTC_CFG = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }] };

function newCallId() {
  return "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

function startCall(peer) {
  if (S.call) { showToast("You're already in a call.", { error: true }); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("Calls need microphone access — open Firefly via localhost or " +
      "allow the mic in the browser (http LAN pages can block it).",
      { error: true });
    return;
  }
  var callId = newCallId();
  S.call = { id: callId, peer: peer, role: "caller", pc: null, stream: null,
    startedAt: null, timer: null, connected: false };
  renderCallOverlay("Calling " + peer.display_name + "…", true);
  navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
    if (!S.call || S.call.id !== callId) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      return;
    }
    S.call.stream = stream;
    var pc = new RTCPeerConnection(RTC_CFG);
    S.call.pc = pc;
    stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
    pc.onicecandidate = function (e) {
      if (e.candidate) {
        wsSend({ type: "call_ice", peer: peer.id, call_id: callId,
          cand: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
      }
    };
    pc.onconnectionstatechange = function () {
      if (!S.call || S.call.id !== callId) return;
      if (pc.connectionState === "connected" && !S.call.connected) {
        S.call.connected = true;
        S.call.startedAt = Date.now();
        renderCallOverlay("Connected", false);
        playSound("connect");
        startCallTimer();
      }
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        hangUp();
      }
    };
    pc.createOffer().then(function (offer) {
      return pc.setLocalDescription(offer);
    }).then(function () {
      wsSend({ type: "call_offer", peer: peer.id, call_id: callId,
        sdp: S.call.pc.localDescription.sdp });
    }).catch(function () { hangUp(); });
  }).catch(function () {
    cleanupCall();
    hideCallOverlay();
    showToast("Couldn't access the microphone — check permissions.", { error: true });
  });
}

function onCallInvite(m) {
  if (S.call) {
    wsSend({ type: "call_busy", peer: m.from, call_id: m.call_id });
    return;
  }
  var peer = S.usersById[m.from] || { id: m.from, display_name: "Someone" };
  S.call = { id: m.call_id, peer: peer, role: "callee", pc: null, stream: null,
    startedAt: null, timer: null, connected: false, from: m.from };
  S.pendingOffer = null;
  renderCallOverlay(peer.display_name + " is calling…", false, true);
  playSound("ringLoop");
  startRing();
}

function onCallOffer(m) {
  if (!S.call || S.call.id !== m.call_id) return;
  if (S.call.pc) {
    acceptRemoteOffer(m.sdp);
  } else {
    S.pendingOffer = m.sdp;   // still ringing — buffer until accepted
  }
}

function acceptRemoteOffer(sdp) {
  if (!S.call || !S.call.pc) return;
  var pc = S.call.pc;
  pc.setRemoteDescription({ type: "offer", sdp: sdp }).then(function () {
    return pc.createAnswer();
  }).then(function (answer) {
    return pc.setLocalDescription(answer);
  }).then(function () {
    wsSend({ type: "call_answer", peer: S.call.peer.id, call_id: S.call.id,
      sdp: S.call.pc.localDescription.sdp });
  }).catch(function () { hangUp(); });
}

function acceptIncomingCall() {
  if (!S.call) return;
  stopRing();
  $("#incoming-call").classList.add("hidden");
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    rejectIncomingCall(true);
    showToast("Calls need microphone access — open via localhost or allow " +
      "the mic in the browser.", { error: true });
    return;
  }
  var c = S.call;
  renderCallOverlay("Connecting to " + c.peer.display_name + "…", false);
  navigator.mediaDevices.getUserMedia({ audio: true }).then(function (stream) {
    if (!S.call || S.call.id !== c.id) {
      stream.getTracks().forEach(function (t) { t.stop(); });
      return;
    }
    S.call.stream = stream;
    var pc = new RTCPeerConnection(RTC_CFG);
    S.call.pc = pc;
    stream.getTracks().forEach(function (t) { pc.addTrack(t, stream); });
    pc.onicecandidate = function (e) {
      if (e.candidate) {
        wsSend({ type: "call_ice", peer: c.peer.id, call_id: c.id,
          cand: e.candidate.toJSON ? e.candidate.toJSON() : e.candidate });
      }
    };
    pc.onconnectionstatechange = function () {
      if (!S.call || S.call.id !== c.id) return;
      if (pc.connectionState === "connected" && !S.call.connected) {
        S.call.connected = true;
        S.call.startedAt = Date.now();
        renderCallOverlay("Connected", false);
        playSound("connect");
        startCallTimer();
      }
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        hangUp();
      }
    };
    if (S.pendingOffer) acceptRemoteOffer(S.pendingOffer);
    else renderCallOverlay("Waiting for " + c.peer.display_name + "…", false);
  }).catch(function () {
    rejectIncomingCall(true);
    showToast("Couldn't access the microphone.", { error: true });
  });
}

function rejectIncomingCall(silent) {
  if (!S.call) return;
  stopRing();
  $("#incoming-call").classList.add("hidden");
  wsSend({ type: "call_reject", peer: S.call.peer.id, call_id: S.call.id });
  cleanupCall();
  hideCallOverlay();
  if (!silent) playSound("hangup");
}

function onCallAnswer(m) {
  if (!S.call || S.call.id !== m.call_id || !S.call.pc) return;
  S.call.pc.setRemoteDescription({ type: "answer", sdp: m.sdp })
    .catch(function () {});
}

function onCallIce(m) {
  if (!S.call || S.call.id !== m.call_id || !S.call.pc) return;
  try {
    S.call.pc.addIceCandidate(m.cand).catch(function () {});
  } catch (e) {}
}

function onCallFail(m, why) {
  if (!S.call || S.call.id !== m.call_id) return;
  stopRing();
  cleanupCall();
  hideCallOverlay();
  playSound("err");
  var peer = S.usersById[m.from];
  showToast((peer ? peer.display_name : "They") + " " + why + ".");
}

function onCallEnd(m) {
  if (!S.call || S.call.id !== m.call_id) return;
  finishCallLog();
  stopRing();
  cleanupCall();
  hideCallOverlay();
  playSound("hangup");
}

function startCallTimer() {
  var c = S.call;
  if (!c) return;
  c.timer = setInterval(function () {
    if (!S.call || !S.call.startedAt) return;
    var st = $("#call-status");
    if (st) st.textContent = fmtDur((Date.now() - S.call.startedAt) / 1000);
  }, 1000);
}

function renderCallOverlay(status, showCancel, incoming) {
  var ov = $("#call-overlay");
  var c = S.call;
  if (!c) return;
  ov.innerHTML = "";
  var card = el("div", "call-card");
  var avWrap = el("div", "call-av-wrap");
  var av = buildAvatar(c.peer, "avatar-xl", false);
  avWrap.appendChild(av);
  avWrap.appendChild(el("div", "pulse-ring r1"));
  avWrap.appendChild(el("div", "pulse-ring r2"));
  card.appendChild(avWrap);
  card.appendChild(el("div", "call-name", c.peer.display_name));
  card.appendChild(el("div", "call-status", status));
  var row = el("div", "call-actions");
  var mute = el("button", "call-btn", "🎙");
  mute.title = "Mute / unmute";
  var muteState = false;
  mute.addEventListener("click", function () {
    muteState = !muteState;
    if (c.stream) {
      c.stream.getAudioTracks().forEach(function (t) { t.enabled = !muteState; });
    }
    mute.classList.toggle("muted", muteState);
    mute.textContent = muteState ? "🔇" : "🎙";
    playSound("pop");
  });
  row.appendChild(mute);
  var end = el("button", "call-btn call-end", "📞");
  end.title = incoming ? "Decline" : "Hang up";
  end.addEventListener("click", function () {
    if (incoming && !c.connected) rejectIncomingCall();
    else hangUp();
  });
  row.appendChild(end);
  if (incoming && !c.connected) {
    var acc = el("button", "call-btn call-accept", "📞");
    acc.title = "Accept";
    acc.addEventListener("click", acceptIncomingCall);
    row.appendChild(acc);
  }
  card.appendChild(row);
  ov.appendChild(card);
  ov.classList.remove("hidden");
  if (incoming && !c.connected) showIncomingModal(c.peer);
}

function showIncomingModal(peer) {
  var m = $("#incoming-call");
  m.innerHTML = "";
  var card = el("div", "incoming-card");
  card.appendChild(buildAvatar(peer, "avatar-lg", false));
  card.appendChild(el("div", "incoming-name", peer.display_name));
  card.appendChild(el("div", "incoming-sub", "📞 Incoming audio call"));
  var row = el("div", "incoming-actions");
  var no = el("button", "call-btn call-end", "📞");
  no.title = "Decline";
  no.addEventListener("click", function () { rejectIncomingCall(); });
  var yes = el("button", "call-btn call-accept", "📞");
  yes.title = "Accept";
  yes.addEventListener("click", acceptIncomingCall);
  row.appendChild(no); row.appendChild(yes);
  card.appendChild(row);
  m.appendChild(card);
  m.classList.remove("hidden");
}

function hangUp() {
  if (!S.call) return;
  finishCallLog();
  wsSend({ type: "call_end", peer: S.call.peer.id, call_id: S.call.id });
  stopRing();
  $("#incoming-call").classList.add("hidden");
  cleanupCall();
  hideCallOverlay();
  playSound("hangup");
}

function finishCallLog() {
  var c = S.call;
  if (!c || !c.connected || !c.startedAt) return;
  var dur = Math.round((Date.now() - c.startedAt) / 1000);
  if (dur < 5 || c.role !== "caller") return;
  var key = "d" + c.peer.id;
  var tmp = buildTmp(key, "", "call_log", { dur: dur });
  pushTmp(key, tmp);
  postMessage({ peer: c.peer.id, body: "", kind: "call_log",
    meta: { dur: dur } }, key, tmp);
}

function cleanupCall() {
  var c = S.call;
  S.call = null;
  S.pendingOffer = null;
  if (c) {
    if (c.timer) clearInterval(c.timer);
    if (c.pc) { try { c.pc.close(); } catch (e) {} }
    if (c.stream) c.stream.getTracks().forEach(function (t) { t.stop(); });
  }
}

function hideCallOverlay() {
  $("#call-overlay").classList.add("hidden");
  $("#call-overlay").innerHTML = "";
}

/* ---------------- add friend modal ---------------- */

function openAddFriend() {
  var m = buildModal("Add a friend");
  m.body.appendChild(el("p", "hint",
    "Same Wi-Fi or same computer? Just type their username. " +
    "On a different network? Also enter the address of THEIR Firefly server " +
    "(shown on their startup screen), like 192.168.1.20:8765 — the two servers " +
    "then chat directly, peer to peer."));

  var field = el("div", "field");
  var lbl = el("label", "", "Username");
  var inp = el("input", "");
  inp.placeholder = "e.g. glow_worm";
  inp.maxLength = 20;
  inp.spellcheck = false;
  field.appendChild(lbl); field.appendChild(inp);
  m.body.appendChild(field);

  var field2 = el("div", "field");
  var lbl2 = el("label", "", "Their server address (optional — for P2P)");
  var inp2 = el("input", "");
  inp2.placeholder = "e.g. 192.168.1.20:8765";
  inp2.spellcheck = false;
  field2.appendChild(lbl2); field2.appendChild(inp2);
  m.body.appendChild(field2);

  var result = el("div", "");
  m.body.appendChild(result);

  var foot = el("div", "modal-foot");
  var send = el("button", "btn btn-primary", "✦ Send request");
  foot.appendChild(send);
  m.modal.appendChild(foot);

  var pendingBox = el("div", "");
  m.body.appendChild(pendingBox);

  function renderPending() {
    pendingBox.textContent = "";
    if (!S.outgoing.length) return;
    pendingBox.appendChild(el("div", "list-head", "Pending requests you sent"));
    for (var i = 0; i < S.outgoing.length; i++) {
      (function (req) {
        var row = el("div", "request-item");
        row.appendChild(buildAvatar(req.user, "avatar-sm", false));
        var main = el("div", "f-main");
        main.appendChild(el("div", "f-name", req.user.display_name));
        main.appendChild(el("div", "f-preview", "waiting for @" + req.user.username + "…"));
        row.appendChild(main);
        var cancel = el("button", "btn btn-ghost", "Cancel");
        cancel.style.padding = "7px 12px";
        cancel.addEventListener("click", function () {
          api("/api/friends/remove", "POST", { user_id: req.user.id })
            .then(function () { refreshFriends(); renderPending(); })
            .catch(function (err) { showToast(err.message, { error: true }); });
        });
        row.appendChild(cancel);
        pendingBox.appendChild(row);
      })(S.outgoing[i]);
    }
  }
  renderPending();

  function submit() {
    var name = inp.value.trim();
    var addr = inp2.value.trim();
    result.textContent = "";
    result.className = "";
    if (!name) return;
    send.disabled = true;
    api("/api/friends/add", "POST", { username: name, server: addr })
      .then(function (r) {
      send.disabled = false;
      inp.value = "";
      inp2.value = "";
      var friendName = r.friend ? r.friend.display_name : name;
      if (r.state === "friends") {
        result.className = "form-ok";
        result.textContent = "✓ You and " + friendName + " are friends! Open their chat from the sidebar.";
        playSound("req");
      } else {
        result.className = "form-ok";
        result.textContent = (r.note || "Request sent") + " — they'll see it instantly.";
      }
      refreshFriends();
      renderPending();
    }).catch(function (err) {
      send.disabled = false;
      result.className = "form-error";
      result.textContent = err.message;
      playSound("err");
    });
  }
  send.addEventListener("click", submit);
  inp.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); submit(); }
  });
  inp2.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); submit(); }
  });
  setTimeout(function () { inp.focus(); }, 50);
}

/* ---------------- groups: create / join / discover / members ---------------- */

function openCreateGroup() {
  var m = buildModal("Create a group or community");
  m.body.appendChild(el("p", "hint",
    "Groups are for your crew on this server. Communities can be joined by " +
    "anyone with the join code (or from the Discover panel). You become the owner."));

  var f1 = el("div", "field");
  f1.appendChild(el("label", "", "Name"));
  var nameInp = el("input", "");
  nameInp.maxLength = 40;
  nameInp.placeholder = "e.g. Night Owls Grove";
  f1.appendChild(nameInp);
  m.body.appendChild(f1);

  var f2 = el("div", "field");
  f2.appendChild(el("label", "", "Description"));
  var descInp = el("input", "");
  descInp.maxLength = 160;
  descInp.placeholder = "What is this group about?";
  f2.appendChild(descInp);
  m.body.appendChild(f2);

  var f3 = el("div", "field");
  f3.appendChild(el("label", "", "Type"));
  f3.appendChild(chipRow([
    { id: "group", label: "👥 Group" },
    { id: "community", label: "🌐 Community" }
  ], "group", function (id) { kind = id; }));
  m.body.appendChild(f3);

  var f4 = el("div", "field");
  f4.appendChild(el("label", "", "Color"));
  var sw = el("div", "swatches");
  var color = GROUP_COLORS[0];
  for (var i = 0; i < GROUP_COLORS.length; i++) {
    (function (col) {
      var b = el("button", "swatch" + (col === color ? " sel" : ""));
      b.type = "button";
      b.style.background = col;
      b.addEventListener("click", function () {
        color = col;
        var kids = sw.children;
        for (var k = 0; k < kids.length; k++) kids[k].classList.remove("sel");
        b.classList.add("sel");
      });
      sw.appendChild(b);
    })(GROUP_COLORS[i]);
  }
  f4.appendChild(sw);
  m.body.appendChild(f4);

  var kind = "group";
  var msg = el("div", "");
  var create = el("button", "btn btn-primary", "✦ Create");
  create.type = "button";
  create.addEventListener("click", function () {
    if (!nameInp.value.trim()) return;
    create.disabled = true;
    api("/api/groups/create", "POST", {
      name: nameInp.value.trim(),
      description: descInp.value.trim(),
      kind: kind, color: color
    }).then(function (r) {
      closeModal();
      S.groups.push(r.group);
      renderSidebar();
      openGroup(r.group);
      playSound("req");
      showToast("✦ " + r.group.name + " created!" +
        (r.group.join_code ? " Join code: " + r.group.join_code : ""));
      if (r.group.join_code) openGroupMembers(r.group.id);
    }).catch(function (err) {
      create.disabled = false;
      msg.className = "form-error";
      msg.textContent = err.message;
    });
  });
  m.modal.appendChild(create);
  m.body.appendChild(msg);
}

function openJoinCommunity() {
  var m = buildModal("Join a community");
  m.body.appendChild(el("p", "hint",
    "Enter the join code a community owner shared with you, or browse the " +
    "public communities on this server below."));
  var f = el("div", "field");
  var inp = el("input", "");
  inp.placeholder = "e.g. G7KX2P";
  inp.maxLength = 6;
  inp.style.textTransform = "uppercase";
  f.appendChild(el("label", "", "Join code"));
  f.appendChild(inp);
  m.body.appendChild(f);
  var msg = el("div", "");
  m.body.appendChild(msg);

  var listWrap = el("div", "");
  m.body.appendChild(listWrap);
  api("/api/groups/discover").then(function (r) {
    if (!(r.communities || []).length) {
      listWrap.appendChild(el("p", "hint",
        "No public communities on this server yet — create one!"));
      return;
    }
    listWrap.appendChild(el("div", "list-head", "Public communities"));
    for (var i = 0; i < r.communities.length; i++) {
      (function (c) {
        var row = el("div", "community-row");
        row.appendChild(buildGroupAvatar(c, "avatar-sm"));
        var info = el("div", "f-main");
        info.appendChild(el("div", "f-name", c.name));
        info.appendChild(el("div", "f-preview",
          trunc(c.description || "No description", 60)));
        row.appendChild(info);
        row.appendChild(el("span", "count-chip", c.members + "👥"));
        var btn = el("button", "btn btn-primary", "Join");
        btn.type = "button";
        btn.addEventListener("click", function () {
          api("/api/groups/join", "POST", { group_id: c.id }).then(function (r) {
            closeModal();
            S.groups.push(r.group);
            renderSidebar();
            openGroup(r.group);
            playSound("req");
            showToast("🌐 Welcome to " + r.group.name + "!");
          }).catch(function (err) { showToast(err.message, { error: true }); });
        });
        row.appendChild(btn);
        listWrap.appendChild(row);
      })(r.communities[i]);
    }
  }).catch(function () {});

  function doJoin(code) {
    msg.textContent = "";
    msg.className = "";
    if (!code) return;
    api("/api/groups/join", "POST", { code: code }).then(function (r) {
      closeModal();
      S.groups.push(r.group);
      renderSidebar();
      openGroup(r.group);
      playSound("req");
      showToast("🌐 Welcome to " + r.group.name + "!");
    }).catch(function (err) {
      msg.className = "form-error";
      msg.textContent = err.message;
    });
  }
  var btn = el("button", "btn btn-primary", "Join");
  btn.type = "button";
  btn.addEventListener("click", function () { doJoin(inp.value.trim().toUpperCase()); });
  inp.addEventListener("keydown", function (e) {
    if (e.key === "Enter") { e.preventDefault(); doJoin(inp.value.trim().toUpperCase()); }
  });
  m.modal.appendChild(btn);
}

function openGroupMembers(gid, silent) {
  if (!silent) S.membersOpen = gid;
  var m = buildModal("Members & ranks", silent);
  if (silent) S.membersOpen = gid;
  var g = null;
  for (var i = 0; i < S.groups.length; i++) {
    if (S.groups[i].id === gid) g = S.groups[i];
  }
  if (!g) return;
  var myRole = g.role;

  var head = el("div", "gm-head");
  head.appendChild(buildGroupAvatar(g, "avatar-md"));
  var hinfo = el("div", "f-main");
  hinfo.appendChild(el("div", "f-name", g.name));
  hinfo.appendChild(el("div", "f-preview", (g.description || "") +
    (g.join_code ? " · Join code: " + g.join_code : "")));
  head.appendChild(hinfo);
  var copyBtn = el("button", "btn btn-ghost", "Copy code");
  copyBtn.type = "button";
  copyBtn.addEventListener("click", function () {
    copyText(g.join_code || "");
  });
  head.appendChild(copyBtn);
  m.body.appendChild(head);

  var listWrap = el("div", "gm-list");
  m.body.appendChild(listWrap);

  var fAdd = el("div", "field");
  var addInp = el("input", "");
  addInp.placeholder = "username — invite someone on this server";
  fAdd.appendChild(el("label", "", "Add member (admins only)"));
  var addRow = el("div", "add-row");
  var roleSel = el("select", "");
  var roleOpts = myRole === "owner" ? ["member", "visitor", "admin"] : ["member", "visitor"];
  for (var r0 = 0; r0 < roleOpts.length; r0++) {
    var opt = el("option", "", "as " + ROLE_LABELS[roleOpts[r0]].toLowerCase());
    opt.value = roleOpts[r0];
    roleSel.appendChild(opt);
  }
  var addBtn = el("button", "btn btn-primary", "Invite");
  addBtn.type = "button";
  addRow.appendChild(addInp);
  addRow.appendChild(roleSel);
  addRow.appendChild(addBtn);
  fAdd.appendChild(addRow);
  var addMsg = el("div", "");
  fAdd.appendChild(addMsg);
  if (ROLE_RANK_JS[myRole] >= 2) m.body.appendChild(fAdd);
  else m.body.appendChild(el("p", "hint",
    "Only admins can add members or change ranks."));

  addBtn.addEventListener("click", function () {
    var name = addInp.value.trim();
    if (!name) return;
    addBtn.disabled = true;
    api("/api/groups/invite", "POST", { group_id: gid, username: name,
      role: roleSel.value }).then(function (r) {
      addBtn.disabled = false;
      addInp.value = "";
      addMsg.className = "form-ok";
      addMsg.textContent = "✓ " + r.member.display_name + " joined as " +
        ROLE_LABELS[r.member.role].toLowerCase() + ".";
      playSound("req");
      loadGroupMembers(gid, m);
      refreshGroups();
    }).catch(function (err) {
      addBtn.disabled = false;
      addMsg.className = "form-error";
      addMsg.textContent = err.message;
    });
  });

  function renderMembers(list) {
    listWrap.textContent = "";
    for (var j = 0; j < list.length; j++) {
      (function (u) {
        var row = el("div", "request-item");
        row.appendChild(buildAvatar(u, "avatar-sm", true));
        var main = el("div", "f-main");
        var nameRow = el("div", "f-name");
        nameRow.appendChild(document.createTextNode(u.display_name));
        nameRow.appendChild(el("span", "role-chip role-" + u.role,
          ROLE_LABELS[u.role] || u.role));
        main.appendChild(nameRow);
        main.appendChild(el("div", "f-preview", "@" + u.username +
          (u.online ? " · online" : "")));
        row.appendChild(main);
        var actions = el("div", "req-actions");
        if (u.id !== S.me.id && ROLE_RANK_JS[myRole] >= 2 &&
            u.role !== "owner") {
          var roleBtn = el("button", "req-btn rank", "⛰");
          roleBtn.title = "Change rank";
          roleBtn.addEventListener("click", function (e) {
            e.stopPropagation();
            cycleRole(gid, u, m);
          });
          actions.appendChild(roleBtn);
          if (ROLE_RANK_JS[myRole] > ROLE_RANK_JS[u.role] || myRole === "owner") {
            var kick = el("button", "req-btn no", "⤫");
            kick.title = "Remove from group";
            kick.addEventListener("click", function (e) {
              e.stopPropagation();
              api("/api/groups/kick", "POST", { group_id: gid, user_id: u.id })
                .then(function () {
                  showToast(u.display_name + " was removed.");
                  loadGroupMembers(gid, m);
                  refreshGroups();
                })
                .catch(function (err) { showToast(err.message, { error: true }); });
            });
            actions.appendChild(kick);
          }
        }
        row.appendChild(actions);
        listWrap.appendChild(row);
      })(list[j]);
    }
  }
  S._membersRenderer = renderMembers;
  loadGroupMembers(gid, m, true);

  var foot = el("div", "modal-foot");
  if (myRole !== "owner") {
    var leave = el("button", "btn btn-danger", "Leave group");
    leave.type = "button";
    leave.addEventListener("click", function () {
      api("/api/groups/leave", "POST", { group_id: gid }).then(function () {
        closeModal();
        refreshGroups();
      }).catch(function (err) { showToast(err.message, { error: true }); });
    });
    foot.appendChild(leave);
  } else {
    var del = el("button", "btn btn-danger", "Delete group");
    del.type = "button";
    del.addEventListener("click", function () {
      confirmDialog("Delete " + g.name + "?",
        "This deletes the group and ALL its messages for everyone. There is no undo.",
        "Delete forever").then(function (yes) {
          if (!yes) return;
          api("/api/groups/remove", "POST", { group_id: gid }).then(function () {
            closeModal();
            refreshGroups();
            showToast("Group deleted.");
          }).catch(function (err) { showToast(err.message, { error: true }); });
        });
    });
    foot.appendChild(del);
  }
  var done = el("button", "btn btn-ghost", "Done");
  done.type = "button";
  done.addEventListener("click", closeModal);
  foot.appendChild(done);
  m.modal.appendChild(foot);
}

var ROLE_RANK_JS = { owner: 3, admin: 2, member: 1, visitor: 0 };

function loadGroupMembers(gid, modal, keepOpen) {
  api("/api/groups/members?group=" + gid).then(function (r) {
    S.groupMembers[gid] = r.members || [];
    for (var i = 0; i < r.members.length; i++) {
      S.usersById[r.members[i].id] = r.members[i];
    }
    if (modal && modal.isConnected === false && !document.body.contains(modal.body)) {
      return;
    }
    if (S._membersRenderer) S._membersRenderer(r.members || []);
  }).catch(function () {});
}

function cycleRole(gid, u, modal) {
  var order = ["visitor", "member", "admin"];
  var idx = order.indexOf(u.role);
  var next = order[(idx + 1) % order.length];
  api("/api/groups/role", "POST", { group_id: gid, user_id: u.id, role: next })
    .then(function () {
      showToast(u.display_name + " is now " + ROLE_LABELS[next].toLowerCase() + ".");
      playSound("pop");
      loadGroupMembers(gid, modal);
      refreshGroups();
    })
    .catch(function (err) { showToast(err.message, { error: true }); });
}

function copyText(text) {
  function fallback() {
    var ta = el("textarea", "");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand("copy"); } catch (e) {}
    ta.remove();
    showToast("📋 Copied: " + text);
  }
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(function () {
      showToast("📋 Copied: " + text);
    }, fallback);
  } else fallback();
}

/* ---------------- settings modal (mega customization) ---------------- */

function chipRow(options, current, onPick) {
  var row = el("div", "chips");
  for (var i = 0; i < options.length; i++) {
    (function (opt) {
      var c = el("button", "chip" + (opt.id === current ? " sel" : ""), opt.label);
      c.type = "button";
      c.addEventListener("click", function () {
        var kids = row.children;
        for (var k = 0; k < kids.length; k++) kids[k].classList.remove("sel");
        c.classList.add("sel");
        onPick(opt.id);
      });
      row.appendChild(c);
    })(options[i]);
  }
  return row;
}

function toggleRow(labelText, key) {
  var row = el("div", "set-row set-inline");
  var lbl = el("label", "", labelText);
  var t = el("div", "toggle" + (S.settings[key] ? " on" : ""));
  t.addEventListener("click", function () {
    S.settings[key] = !S.settings[key];
    t.classList.toggle("on", S.settings[key]);
    saveSettings();
    applySettings();
    playSound("pop");
  });
  row.appendChild(lbl); row.appendChild(t);
  return row;
}

function applySettings() {
  var b = document.body;
  b.classList.remove("theme-night", "theme-pitch", "theme-ocean", "theme-meadow",
    "accent-amber", "accent-lime", "accent-emerald", "accent-sky",
    "accent-rose", "accent-violet",
    "bubble-square", "bubble-pill", "no-anim", "bg-plain",
    "ff-few", "ff-none", "density-compact",
    "font-round", "font-serif", "font-mono");
  if (S.settings.theme === "night") b.classList.add("theme-night");
  if (S.settings.theme === "pitch") b.classList.add("theme-pitch");
  if (S.settings.theme === "ocean") b.classList.add("theme-ocean");
  if (S.settings.theme === "meadow") b.classList.add("theme-meadow");
  if (S.settings.accent !== "firefly") b.classList.add("accent-" + S.settings.accent);
  if (S.settings.bubble === "square") b.classList.add("bubble-square");
  if (S.settings.bubble === "pill") b.classList.add("bubble-pill");
  if (S.settings.anim === "off") b.classList.add("no-anim");
  if (S.settings.anim === "reduced") b.classList.add("anim-reduced");
  if (S.settings.bg === "plain") b.classList.add("bg-plain");
  if (S.settings.bg === "few") b.classList.add("ff-few");
  if (S.settings.bg === "none") b.classList.add("ff-none");
  if (S.settings.density === "compact") b.classList.add("density-compact");
  if (S.settings.fontfam === "round") b.classList.add("font-round");
  if (S.settings.fontfam === "serif") b.classList.add("font-serif");
  if (S.settings.fontfam === "mono") b.classList.add("font-mono");
  b.style.setProperty("--msg-size", S.settings.font + "px");
}

function openSettings() {
  var m = buildModal("Settings");
  var tabs = el("div", "set-tabs");
  var tProfile = el("button", "tab active", "Profile");
  var tLook = el("button", "tab", "Appearance");
  var tSound = el("button", "tab", "Sound & motion");
  var tServer = el("button", "tab", "This server");
  var tAcc = el("button", "tab", "Account");
  tabs.appendChild(tProfile); tabs.appendChild(tLook);
  tabs.appendChild(tSound); tabs.appendChild(tServer);
  tabs.appendChild(tAcc);
  m.body.appendChild(tabs);

  var panes = {};
  var ids = ["p", "l", "s", "v", "a"];
  for (var pi = 0; pi < ids.length; pi++) {
    panes[ids[pi]] = el("div", ids[pi] === "p" ? "" : "hidden");
    m.body.appendChild(panes[ids[pi]]);
  }
  function show(which) {
    for (var i = 0; i < ids.length; i++) {
      panes[ids[i]].classList.toggle("hidden", ids[i] !== which);
    }
    tProfile.classList.toggle("active", which === "p");
    tLook.classList.toggle("active", which === "l");
    tSound.classList.toggle("active", which === "s");
    tServer.classList.toggle("active", which === "v");
    tAcc.classList.toggle("active", which === "a");
  }
  tProfile.addEventListener("click", function () { show("p"); });
  tLook.addEventListener("click", function () { show("l"); });
  tSound.addEventListener("click", function () { show("s"); });
  tServer.addEventListener("click", function () { show("v"); });
  tAcc.addEventListener("click", function () { show("a"); });

  /* ----- profile tab ----- */
  var me = S.me;
  var preview = el("div", "preview-row");
  var pvTop = el("div", "set-inline");
  var pvAvatar = buildAvatar(me, "avatar-lg", false);
  pvTop.appendChild(pvAvatar);
  var pvInfo = el("div", "f-main");
  pvInfo.appendChild(el("div", "f-name", me.display_name));
  pvInfo.appendChild(el("div", "f-preview", "@" + me.username));
  pvTop.appendChild(pvInfo);
  preview.appendChild(pvTop);
  var pvBubble = el("div", "msg mine");
  var pvB = el("div", "bubble");
  pvB.appendChild(el("div", "bubble-text", "Hey! This is how your messages look ✦"));
  pvBubble.appendChild(pvB);
  preview.appendChild(pvBubble);
  panes.p.appendChild(preview);

  var f1 = el("div", "field");
  f1.appendChild(el("label", "", "Display name"));
  var nameInp = el("input", "");
  nameInp.value = me.display_name;
  nameInp.maxLength = 32;
  f1.appendChild(nameInp);
  panes.p.appendChild(f1);

  var f2 = el("div", "field");
  f2.appendChild(el("label", "", "Status / bio"));
  var statusInp = el("input", "");
  statusInp.value = me.status_text || "";
  statusInp.placeholder = "Feeling glowy today";
  statusInp.maxLength = 120;
  f2.appendChild(statusInp);
  panes.p.appendChild(f2);

  var pickedAvatar = me.avatar || "";
  var pickedColor = me.avatar_color || "";

  var f3 = el("div", "field");
  f3.appendChild(el("label", "", "Avatar — pick an emoji (or none for your initial)"));
  var eg = el("div", "emoji-grid");
  function renderEmojiGrid() {
    eg.textContent = "";
    for (var i = 0; i < AVATAR_EMOJIS.length; i++) {
      (function (em) {
        var bEl = el("button", em === pickedAvatar ? "sel" : "", em === "" ? "Aa" : em);
        bEl.type = "button";
        bEl.addEventListener("click", function () {
          pickedAvatar = em;
          renderEmojiGrid();
          updatePreview();
        });
        eg.appendChild(bEl);
      })(AVATAR_EMOJIS[i]);
    }
  }
  renderEmojiGrid();
  f3.appendChild(eg);
  panes.p.appendChild(f3);

  var f4 = el("div", "field");
  f4.appendChild(el("label", "", "Avatar glow color"));
  var sw = el("div", "swatches");
  function renderSwatches() {
    sw.textContent = "";
    for (var i = 0; i < AVATAR_COLORS.length; i++) {
      (function (col) {
        var bEl = el("button", "swatch" + (col === pickedColor ? " sel" : ""));
        bEl.type = "button";
        bEl.style.background = col;
        bEl.addEventListener("click", function () {
          pickedColor = col;
          renderSwatches();
          updatePreview();
        });
        sw.appendChild(bEl);
      })(AVATAR_COLORS[i]);
    }
  }
  renderSwatches();
  f4.appendChild(sw);
  panes.p.appendChild(f4);

  function updatePreview() {
    var tmpUser = {
      id: me.id, username: me.username,
      display_name: nameInp.value.trim() || me.username,
      avatar: pickedAvatar, avatar_color: pickedColor
    };
    var fresh = buildAvatar(tmpUser, "avatar-lg", false);
    pvAvatar.parentNode.replaceChild(fresh, pvAvatar);
    pvAvatar = fresh;
  }
  nameInp.addEventListener("input", updatePreview);

  var saveProfile = el("button", "btn btn-primary", "Save profile");
  saveProfile.type = "button";
  saveProfile.addEventListener("click", function () {
    api("/api/profile", "POST", {
      display_name: nameInp.value.trim(),
      status_text: statusInp.value.trim(),
      avatar: pickedAvatar,
      avatar_color: pickedColor
    }).then(function (r) {
      S.me = r.user;
      renderMeCard();
      playSound("req");
      showToast("✦ Profile saved — friends see it instantly.");
    }).catch(function (err) { showToast(err.message, { error: true }); });
  });
  panes.p.appendChild(saveProfile);

  /* ----- appearance tab ----- */
  function addRow(pane, labelText, widget) {
    var row = el("div", "set-row");
    row.appendChild(el("label", "", labelText));
    row.appendChild(widget);
    pane.appendChild(row);
  }
  addRow(panes.l, "Theme", chipRow(THEMES, S.settings.theme, function (id) {
    S.settings.theme = id; saveSettings(); applySettings();
  }));
  addRow(panes.l, "Glow color", chipRow(ACCENTS, S.settings.accent, function (id) {
    S.settings.accent = id; saveSettings(); applySettings();
  }));
  addRow(panes.l, "Message bubbles", chipRow([
    { id: "round", label: "Rounded" }, { id: "pill", label: "Pill" },
    { id: "square", label: "Sharp" }], S.settings.bubble, function (id) {
    S.settings.bubble = id; saveSettings(); applySettings();
  }));
  addRow(panes.l, "List density", chipRow(DENSITY, S.settings.density, function (id) {
    S.settings.density = id; saveSettings(); applySettings();
  }));
  addRow(panes.l, "Font style", chipRow(FONTS, S.settings.fontfam, function (id) {
    S.settings.fontfam = id; saveSettings(); applySettings();
  }));
  addRow(panes.l, "Background fireflies", chipRow([
    { id: "fireflies", label: "Glowing" }, { id: "few", label: "A few" },
    { id: "plain", label: "Plain" }, { id: "none", label: "None" }],
    S.settings.bg, function (id) {
    S.settings.bg = id; saveSettings(); applySettings(); makeFireflies();
  }));

  var rowF = el("div", "set-row set-inline");
  var lblF = el("label", "", "Message text size");
  var range = el("input", "");
  range.type = "range";
  range.min = "13"; range.max = "20"; range.step = "1";
  range.value = String(S.settings.font);
  var rangeVal = el("span", "range-val", S.settings.font + "px");
  range.addEventListener("input", function () {
    S.settings.font = parseInt(range.value, 10);
    rangeVal.textContent = S.settings.font + "px";
    saveSettings(); applySettings();
  });
  rowF.appendChild(lblF); rowF.appendChild(range); rowF.appendChild(rangeVal);
  panes.l.appendChild(rowF);
  panes.l.appendChild(el("p", "hint",
    "Everything here is saved on this device only."));

  /* ----- sound & motion tab ----- */
  addRow(panes.s, "Animations", chipRow(ANIM, S.settings.anim, function (id) {
    S.settings.anim = id; saveSettings(); applySettings();
  }));
  panes.s.appendChild(toggleRow("Sounds (messages, sends, requests)", "sound"));
  var rowV = el("div", "set-row set-inline");
  rowV.appendChild(el("label", "", "Sound volume"));
  var volR = el("input", "");
  volR.type = "range";
  volR.min = "0"; volR.max = "100"; volR.step = "5";
  volR.value = String(Math.round((S.settings.vol || 0.6) * 100));
  var volVal = el("span", "range-val", Math.round((S.settings.vol || 0.6) * 100) + "%");
  volR.addEventListener("input", function () {
    S.settings.vol = parseInt(volR.value, 10) / 100;
    volVal.textContent = volR.value + "%";
    saveSettings();
  });
  volR.addEventListener("change", function () { playSound("req"); });
  rowV.appendChild(volR); rowV.appendChild(volVal);
  panes.s.appendChild(rowV);
  panes.s.appendChild(toggleRow("Enter sends message", "enter"));
  var testSnd = el("button", "btn btn-ghost", "▶ Test sounds");
  testSnd.type = "button";
  testSnd.addEventListener("click", function () {
    ensureAC();
    playSound("in");
    setTimeout(function () { playSound("out"); }, 350);
    setTimeout(function () { playSound("req"); }, 700);
  });
  panes.s.appendChild(testSnd);

  /* ----- this server tab ----- */
  var info = S.serverinfo || {};
  var addrList = el("div", "server-cards");
  if (info.ips) {
    for (var ii = 0; ii < info.ips.length; ii++) {
      (function (ip) {
        var card = el("div", "server-card");
        card.appendChild(el("div", "server-ip", ip + ":" + info.port));
        card.appendChild(el("div", "server-sub",
          ip.indexOf("127.") === 0 ? "this computer only" :
          "share with friends on your network"));
        var cp = el("button", "btn btn-ghost", "Copy");
        cp.type = "button";
        cp.addEventListener("click", function () {
          copyText(ip + ":" + info.port);
        });
        card.appendChild(cp);
        addrList.appendChild(card);
      })(info.ips[ii]);
    }
  } else {
    addrList.appendChild(el("p", "hint", "Loading server info…"));
  }
  panes.v.appendChild(addrList);
  if (S.serverinfo) {
    panes.v.appendChild(el("p", "hint",
      "Server name: " + (S.serverinfo.server_name || "—") +
      " · Firefly v" + (S.serverinfo.version || "") + " · server id " +
      (S.serverinfo.server_id || "").slice(0, 8) + "…"));
  }
  panes.v.appendChild(el("p", "hint",
    "Friends on other Wi-Fi networks can add you by username + this address " +
    "(P2P). Across the internet, forward TCP port " + (info.port || 8765) +
    " on your router or use Tailscale — see README.md."));

  /* ----- account tab ----- */
  panes.a.appendChild(el("p", "hint",
    "Signed in as @" + me.username + ". Your account, friends, groups and " +
    "messages live only in the firefly_data folder on the computer running " +
    "server.py."));

  var f5 = el("div", "field");
  f5.appendChild(el("label", "", "Current password"));
  var curPw = el("input", "");
  curPw.type = "password";
  f5.appendChild(curPw);
  panes.a.appendChild(f5);

  var f6 = el("div", "field");
  f6.appendChild(el("label", "", "New password"));
  var newPw = el("input", "");
  newPw.type = "password";
  f6.appendChild(newPw);
  panes.a.appendChild(f6);

  var pwMsg = el("div", "");
  var changePw = el("button", "btn btn-ghost", "Change password");
  changePw.type = "button";
  changePw.addEventListener("click", function () {
    pwMsg.textContent = "";
    pwMsg.className = "";
    if (newPw.value.length < 4) {
      pwMsg.className = "form-error";
      pwMsg.textContent = "New password must be at least 4 characters.";
      return;
    }
    api("/api/password", "POST", { current: curPw.value, new: newPw.value })
      .then(function () {
        pwMsg.className = "form-ok";
        pwMsg.textContent = "✓ Password changed.";
        curPw.value = ""; newPw.value = "";
      })
      .catch(function (err) {
        pwMsg.className = "form-error";
        pwMsg.textContent = err.message;
      });
  });
  panes.a.appendChild(changePw);
  panes.a.appendChild(pwMsg);
}

/* ---------------- menus ---------------- */

function hideMenus() {
  $("#ch-menu").classList.add("hidden");
  $("#emoji-pop").classList.add("hidden");
}

function buildChatMenu() {
  var menu = $("#ch-menu");
  menu.textContent = "";
  var c = S.current;
  if (!c) return;
  var self = this;
  if (c.type === "d") {
    var miCall = el("button", "", "📞 Start audio call");
    miCall.addEventListener("click", function () {
      hideMenus();
      startCall(c.user);
    });
    var miRemove = el("button", "", "Remove friend");
    miRemove.addEventListener("click", function () {
      hideMenus();
      var u = c.user;
      confirmDialog("Remove friend",
        "Remove " + u.display_name + " (@" + u.username +
        ")? The chat history stays on the server, but you will not be able to " +
        "message each other anymore.", "Remove").then(function (yes) {
          if (!yes) return;
          api("/api/friends/remove", "POST", { user_id: u.id })
            .then(function () { closeConv(); refreshFriends(); })
            .catch(function (err) { showToast(err.message, { error: true }); });
        });
    });
    menu.appendChild(miCall);
    menu.appendChild(miRemove);
  } else {
    var g = c.group;
    var miMembers = el("button", "", "👥 Members & ranks");
    miMembers.addEventListener("click", function () {
      hideMenus();
      openGroupMembers(g.id);
    });
    var miMedia = el("button", "", "📎 Shared files");
    miMedia.addEventListener("click", function () {
      hideMenus();
      showToast("Tip: scroll up — every photo, video and file stays in the chat.");
    });
    menu.appendChild(miMembers);
    menu.appendChild(miMedia);
    if (ROLE_RANK_JS[g.role] >= 2) {
      var miEdit = el("button", "", "✏ Rename / edit");
      miEdit.addEventListener("click", function () {
        hideMenus();
        openGroupEdit(g.id);
      });
      menu.appendChild(miEdit);
    }
    if (g.role !== "owner") {
      var miLeave = el("button", "", "🚪 Leave group");
      miLeave.addEventListener("click", function () {
        hideMenus();
        confirmDialog("Leave " + g.name + "?", "You can re-join with the code " +
          "if someone invites you again.", "Leave").then(function (yes) {
            if (!yes) return;
            api("/api/groups/leave", "POST", { group_id: g.id })
              .then(function () { closeConv(); refreshGroups(); })
              .catch(function (err) { showToast(err.message, { error: true }); });
          });
      });
      menu.appendChild(miLeave);
    }
  }
}

function openGroupEdit(gid) {
  var g = null;
  for (var i = 0; i < S.groups.length; i++) {
    if (S.groups[i].id === gid) g = S.groups[i];
  }
  if (!g) return;
  var m = buildModal("Edit group");
  var f1 = el("div", "field");
  f1.appendChild(el("label", "", "Name"));
  var nameInp = el("input", "");
  nameInp.value = g.name;
  nameInp.maxLength = 40;
  f1.appendChild(nameInp);
  m.body.appendChild(f1);
  var f2 = el("div", "field");
  f2.appendChild(el("label", "", "Description"));
  var descInp = el("input", "");
  descInp.value = g.description || "";
  descInp.maxLength = 160;
  f2.appendChild(descInp);
  m.body.appendChild(f2);
  var save = el("button", "btn btn-primary", "Save");
  save.type = "button";
  save.addEventListener("click", function () {
    api("/api/groups/edit", "POST", { group_id: gid,
      name: nameInp.value.trim(), description: descInp.value.trim() })
      .then(function () {
        closeModal();
        refreshGroups();
        showToast("✦ Group updated.");
      })
      .catch(function (err) { showToast(err.message, { error: true }); });
  });
  m.modal.appendChild(save);
}

/* ---------------- fireflies background ---------------- */

function makeFireflies() {
  var box = $("#fireflies");
  if (!box) return;
  box.textContent = "";
  if (S.settings.bg === "none") return;
  var count = S.settings.bg === "few" ? 5 : 12;
  for (var i = 0; i < count; i++) {
    var f = el("span", "ff");
    f.style.left = (Math.random() * 100) + "%";
    f.style.top = (10 + Math.random() * 85) + "%";
    f.style.setProperty("--dx", (Math.random() * 160 - 80) + "px");
    f.style.setProperty("--dy", (-(60 + Math.random() * 140)) + "px");
    f.style.setProperty("--dur", (10 + Math.random() * 14) + "s");
    f.style.setProperty("--flick", (2.2 + Math.random() * 3) + "s");
    f.style.animationDelay = (Math.random() * -20) + "s";
    box.appendChild(f);
  }
}

/* ---------------- emoji picker ---------------- */

function buildEmojiPop() {
  var pop = $("#emoji-pop");
  pop.textContent = "";
  for (var i = 0; i < CHAT_EMOJIS.length; i++) {
    (function (em) {
      var b = el("button", "", em);
      b.type = "button";
      b.addEventListener("click", function () {
        var ta = $("#input");
        var start = ta.selectionStart || ta.value.length;
        var end = ta.selectionEnd || ta.value.length;
        ta.value = ta.value.slice(0, start) + em + ta.value.slice(end);
        var pos = start + em.length;
        ta.setSelectionRange(pos, pos);
        ta.focus();
        pop.classList.add("hidden");
        onComposerInput();
      });
      pop.appendChild(b);
    })(CHAT_EMOJIS[i]);
  }
}

/* ---------------- button ripple ---------------- */

document.addEventListener("click", function (e) {
  var t = e.target;
  if (!t || !t.classList) return;
  var btn = t.closest ? t.closest(".btn, .chip, .req-btn, .send-btn") : null;
  if (!btn) return;
  var r = btn.getBoundingClientRect();
  var d = Math.max(r.width, r.height);
  var rip = el("span", "ripple");
  rip.style.width = rip.style.height = d + "px";
  rip.style.left = (e.clientX - r.left - d / 2) + "px";
  rip.style.top = (e.clientY - r.top - d / 2) + "px";
  btn.appendChild(rip);
  setTimeout(function () { rip.remove(); }, 650);
}, true);

/* ---------------- auth events ---------------- */

function bindAuthEvents() {
  var mode = "login";
  var tabL = $("#tab-login"), tabR = $("#tab-register");
  var err = $("#auth-error");
  var confirmRow = $("#a-confirm-row");
  var submit = $("#auth-submit");

  function setMode(m) {
    mode = m;
    tabL.classList.toggle("active", m === "login");
    tabR.classList.toggle("active", m === "register");
    confirmRow.classList.toggle("hidden", m === "login");
    submit.textContent = m === "login" ? "Sign in" : "Create my account";
    err.classList.add("hidden");
  }
  tabL.addEventListener("click", function () { setMode("login"); });
  tabR.addEventListener("click", function () { setMode("register"); });

  $("#auth-form").addEventListener("submit", function (e) {
    e.preventDefault();
    err.classList.add("hidden");
    var username = $("#a-username").value.trim();
    var password = $("#a-password").value;
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
      err.textContent = "Username must be 3-20 letters, numbers or underscores.";
      err.classList.remove("hidden");
      return;
    }
    if (password.length < 4) {
      err.textContent = "Password must be at least 4 characters.";
      err.classList.remove("hidden");
      return;
    }
    if (mode === "register" && $("#a-confirm").value !== password) {
      err.textContent = "The two passwords don't match.";
      err.classList.remove("hidden");
      return;
    }
    submit.disabled = true;
    var path = mode === "login" ? "/api/login" : "/api/register";
    api(path, "POST", { username: username, password: password }).then(function (r) {
      submit.disabled = false;
      S.token = r.token;
      S.me = r.user;
      localStorage.setItem("ff.token", r.token);
      enterApp();
    }).catch(function (e2) {
      submit.disabled = false;
      err.textContent = e2.message;
      err.classList.remove("hidden");
      playSound("err");
    });
  });
}

/* ---------------- app events ---------------- */

function bindAppEvents() {
  $("#btn-add-friend").addEventListener("click", openAddFriend);
  $("#btn-add-friend-2").addEventListener("click", openAddFriend);
  $("#btn-settings").addEventListener("click", openSettings);
  $("#btn-logout").addEventListener("click", doLogout);
  $("#btn-groups").addEventListener("click", function () {
    showGroupChooser();
  });
  $("#btn-groups-2").addEventListener("click", function () {
    showGroupChooser();
  });
  $("#btn-discover").addEventListener("click", openJoinCommunity);
  $("#friend-filter").addEventListener("input", function (e) {
    S.filter = e.target.value.trim().toLowerCase();
    renderSidebar();
  });

  $("#btn-back").addEventListener("click", function () {
    if (S.rec) cancelRecording();
    closeConv();
  });
  $("#ch-menu-btn").addEventListener("click", function (e) {
    e.stopPropagation();
    buildChatMenu();
    $("#ch-menu").classList.toggle("hidden");
    $("#emoji-pop").classList.add("hidden");
  });

  $("#btn-call").addEventListener("click", function () {
    if (S.current && S.current.type === "d") startCall(S.current.user);
  });

  $("#btn-send").addEventListener("click", sendMessage);
  var ta = $("#input");
  ta.addEventListener("input", onComposerInput);
  ta.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey && S.settings.enter) {
      e.preventDefault();
      sendMessage();
    }
  });
  ta.addEventListener("paste", function (e) {
    var files = e.clipboardData && e.clipboardData.files;
    if (files && files.length) {
      e.preventDefault();
      sendFiles(files);
    }
  });

  $("#btn-attach").addEventListener("click", function () {
    $("#file-input").click();
  });
  $("#file-input").addEventListener("change", function () {
    var files = $("#file-input").files;
    if (files && files.length) sendFiles(files);
    $("#file-input").value = "";
  });

  $("#btn-mic").addEventListener("click", startRecording);
  $("#rec-send").addEventListener("click", function () { stopRecording(true); });
  $("#rec-cancel").addEventListener("click", cancelRecording);

  $("#btn-emoji").addEventListener("click", function (e) {
    e.stopPropagation();
    $("#ch-menu").classList.add("hidden");
    $("#emoji-pop").classList.toggle("hidden");
  });
  buildEmojiPop();

  document.addEventListener("click", function (e) {
    if (!e.target.closest || (!e.target.closest(".menu") &&
        e.target.id !== "ch-menu-btn")) {
      $("#ch-menu").classList.add("hidden");
    }
    if (!e.target.closest || (!e.target.closest(".emoji-pop") &&
        e.target.id !== "btn-emoji")) {
      $("#emoji-pop").classList.add("hidden");
    }
  });

  $("#newmsg-pill").addEventListener("click", scrollToBottom);
  $("#me-server").addEventListener("click", function () {
    if (S.serverinfo && S.serverinfo.ips && S.serverinfo.ips.length) {
      copyText(S.serverinfo.ips[0] + ":" + S.serverinfo.port);
    }
  });

  /* drag & drop files onto the chat */
  var dropCount = 0;
  document.addEventListener("dragenter", function (e) {
    if (!S.current || !e.dataTransfer || !e.dataTransfer.types ||
        e.dataTransfer.types.indexOf("Files") < 0) return;
    dropCount++;
    $("#drop-overlay").classList.remove("hidden");
  });
  document.addEventListener("dragleave", function () {
    dropCount = Math.max(0, dropCount - 1);
    if (!dropCount) $("#drop-overlay").classList.add("hidden");
  });
  document.addEventListener("dragover", function (e) { e.preventDefault(); });
  document.addEventListener("drop", function (e) {
    e.preventDefault();
    dropCount = 0;
    $("#drop-overlay").classList.add("hidden");
    if (e.dataTransfer && e.dataTransfer.files.length) sendFiles(e.dataTransfer.files);
  });

  $("#lightbox").addEventListener("click", function (e) {
    if (e.target === this) this.classList.add("hidden");
  });

  var mEl = $("#messages");
  mEl.addEventListener("scroll", function () {
    if (!S.current) return;
    var key = convKey(S.current);
    if (mEl.scrollTop < 60 && S.hasMore[key] && !S.loadingOlder[key] &&
        S.msgs[key] && S.msgs[key].length) {
      S.loadingOlder[key] = true;
      fetchMessages(key, S.msgs[key][0].id);
    }
    if (isNearBottom()) $("#newmsg-pill").classList.add("hidden");
  });

  window.addEventListener("focus", function () {
    if (S.current) markRead(S.current);
  });
  window.addEventListener("online", function () {
    if (!S.ws && S.me) wsConnect();
  });
}

function showGroupChooser() {
  var m = buildModal("Groups & communities");
  m.body.appendChild(el("p", "hint",
    "Create a group for your crew, join a community with a code, or browse " +
    "public communities on this server."));
  var foot = el("div", "modal-foot");
  var mk = el("button", "btn btn-primary", "✦ Create a group");
  mk.type = "button";
  mk.addEventListener("click", function () { closeModal(); openCreateGroup(); });
  var join = el("button", "btn btn-ghost", "🌐 Join / discover");
  join.type = "button";
  join.addEventListener("click", function () { closeModal(); openJoinCommunity(); });
  foot.appendChild(mk); foot.appendChild(join);
  m.modal.appendChild(foot);
}

/* ---------------- boot ---------------- */

function enterApp() {
  $("#auth").classList.add("hidden");
  $("#app").classList.remove("hidden");
  renderMeCard();
  refreshFriends();
  refreshGroups();
  loadServerinfo();
  wsConnect();
}

function showAuth() {
  $("#app").classList.add("hidden");
  $("#auth").classList.remove("hidden");
  $("#auth-server").textContent = location.host || "this machine";
}

function boot() {
  applySettings();
  makeFireflies();
  bindAuthEvents();
  bindAppEvents();
  if (S.token) {
    loadMe().then(function () {
      enterApp();
      /* reopen the last open conversation */
      try {
        var raw = localStorage.getItem("ff.lastChat");
        if (raw) {
          var lc = JSON.parse(raw);
          if (lc && lc.type === "g") {
            var t = setInterval(function () {
              var g = null;
              for (var i = 0; i < S.groups.length; i++) {
                if (S.groups[i].id === lc.id) g = S.groups[i];
              }
              if (g) { clearInterval(t); openGroup(g); }
            }, 300);
            setTimeout(function () { clearInterval(t); }, 5000);
          } else if (lc) {
            var t2 = setInterval(function () {
              var u = S.usersById[lc.id];
              if (u) { clearInterval(t2); openDM(u); }
            }, 300);
            setTimeout(function () { clearInterval(t2); }, 5000);
          }
        }
      } catch (e) {}
    }).catch(function (err) {
      /* only a real auth failure logs you out — a hiccup (server starting
         up, brief network blip) keeps the session, like Discord */
      if (err && err.status === 401) {
        S.token = null;
        localStorage.removeItem("ff.token");
        showAuth();
      } else {
        enterApp();              /* data fills in once the server responds */
      }
    });
  } else {
    showAuth();
  }
}

document.addEventListener("DOMContentLoaded", boot);
