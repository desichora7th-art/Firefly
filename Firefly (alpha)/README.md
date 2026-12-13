# ✦ Firefly — chat that glows

A realtime chat app that is **100% local**: a tiny Python server runs on one computer
(or your own PC), everyone opens Firefly in their browser, and **every byte of data —
accounts, friends, messages, files — stays on that computer**. No internet service,
no email, no cloud. Just a username and a password.

Built for **Firefly's look**: deep dark-green grove, glowing firefly-yellow accents,
floating fireflies in the background, glowing bubbles and online dots — with smooth
animations and synthesized sound effects (no sound files needed).

## What's new in v2

- 📎 **Send any file up to 25 MB** — photos, videos, audio, PDFs, zips, documents —
  with **inline previews**: images (click for full-screen lightbox), video and audio
  players, embedded PDF viewer, and **syntax-highlighted source code** for
  `.py / .js / .html / .css` and 30+ more formats (HTML files get a
  **Source / Rendered** tab switch). One-click download for everything.
- 🎤 **Voice messages** — record straight in the app (waveform animation, cancel/send),
  play back inline.
- 📞 **Audio calls** — real WebRTC peer-to-peer calls with ringing, mute, call timer
  and call-log entries in the chat. Works with friends on your server **and P2P
  friends on other servers**.
- 👥 **Groups & communities with ranks** — Owner → Admin → Member → Visitor.
  Admins invite and manage members, visitors get read-only mode. Communities are
  joinable by **6-letter code** or from the **Discover** panel. Group chats have
  sender avatars, unread badges and typing indicators.
- 📡 **Your server address in the app** — the sidebar shows your IP:port with
  click-to-copy; the *This server* tab lists all addresses (for P2P friends).
- 🎨 **Deep customization** — 5 themes (including a light *Meadow Day*), 7 glow
  colors, 3 bubble shapes, list density, 4 font styles, firefly density,
  3 animation levels, message sounds with volume slider, text size, Enter-to-send.
  All saved per device.

---

## What's inside

| File | What it is |
|---|---|
| `server.py` | The whole backend — pure Python standard library (no pip installs): accounts, friends, groups, files, call signaling, P2P federation, a hand-rolled WebSocket for realtime, SQLite storage, PBKDF2-hashed passwords |
| `static/index.html` | The app page |
| `static/style.css` | The glowing theme system (5 themes × 7 accents, animations) |
| `static/app.js` | The chat client (vanilla JS — no frameworks, no CDN, works offline) |
| `start.bat` | Double-click launcher for Windows |
| `start.sh` | Launcher for Linux / macOS / Raspberry Pi |
| `firefly_data/` | Created on first run — **all your data lives here** (`firefly.db`) |

---

## Quick start (the computer that hosts the chat)

1. Install **Python 3** if you don't have it:
   - **Windows 7** → install [Python 3.8.10](https://www.python.org/downloads/release/python-3810/)
     (the last Python that runs on Windows 7). Firefly is tested against 3.8 syntax.
   - **Windows 10/11** → any Python 3.9+ from python.org ("Add to PATH" during install).
   - **Linux/macOS** → `python3` is usually already there.
2. **Windows:** double-click `start.bat`  **Linux/macOS:** run `./start.sh` (or `python3 server.py`).
3. Your browser opens `http://127.0.0.1:8765` automatically.
4. Create an account (username + password only — no email) and start glowing.

Friends on **other devices** (phone, another PC) open the address the server prints on
startup, e.g. `http://192.168.1.20:8765`, in any modern browser (Chrome, Edge, Firefox,
Supermium on Windows 7 — the UI is plain HTML5 + JS and needs nothing installed).

> First run on Windows may pop a firewall prompt — click **Allow** so other devices can connect.

## Adding friends

1. Click **✦ Add friend** in the sidebar.
2. Type their **username** (that's all you need — no email, no phone).
3. They get the request **instantly** (a toast + a request card with ✓ / ✕).
   - If they already sent *you* a request, you become friends immediately.
4. Click their name in **Chats** and talk — messages arrive in real time, with typing
   indicators, ✓✓ Seen receipts, unread badges and online dots.

"**No user called … exists on this server**" means that person hasn't registered on
*your* server yet. Either they open your server's address and register there, or —
for someone running their **own** Firefly server — see the next section.

## P2P mode: add a friend by username + their server address (new in v1.1)

Every Firefly server is independent, and two of them can now talk **directly,
peer to peer** — no shared server, no accounts moving anywhere. Both sides keep
their accounts and message history on their own machine.

1. Each person runs `server.py` on their own computer (each machine is its own server).
2. Click **✦ Add friend**, type their **username**, and in
   **"Their server address"** enter the address printed on *their* startup screen,
   e.g. `192.168.1.20:8765`.
   - On the same Wi-Fi, use their LAN IP (no router setup needed).
   - Across the internet, that address must be reachable: either the friend
     port-forwards TCP `8765`, or both of you run
     [Tailscale](https://tailscale.com) (free) and use the Tailscale IP
     (e.g. `100.x.x.x:8765`).
3. The two servers do a **Diffie-Hellman handshake** and then relay friend requests,
   messages, typing indicators, read receipts and presence to each other. Messages
   sent while the other server is offline are queued and delivered automatically
   when it comes back.
4. Remote friends are marked with a glowing **P2P** badge.

How it works under the hood: each server has a random permanent ID; peers
authenticate every request with HMAC-SHA256 using a key agreed by a DH handshake,
and payloads are encrypted in transit with a keystream cipher derived from that
key. Only public profile info (display name, avatar, status) and message bodies
travel between servers — never passwords, never your user database. The transport
cryptography is lightweight and self-implemented: prefer trusted networks or a VPN
for sensitive conversations.

## Groups, files, voice & calls

- **Groups:** sidebar → *New group* → create, then open the chat's ⋮ menu →
  *Members & ranks* to invite people and set roles. Only the Owner can promote
  Admins or delete the group; Admins can invite, demote and remove Members and
  Visitors. Visitors see everything but can't post. Groups live on one server
  (members must be registered there); direct chats and calls also work across
  servers via P2P.
- **Communities:** create with type *Community* — you get a 6-letter join code to
  share. Anyone on this server can join via *New group → Join / discover*.
- **Files:** click 📎 in the composer, or drag & drop files onto the chat, or paste
  a screenshot with Ctrl+V. Max 25 MB per file.
- **Voice notes:** click 🎢 🎤, talk, then Send (or Cancel). The recording bar shows
  a live timer and waveform.
- **Calls:** open a friend's chat and click 📞 (or use the ⋮ menu). The other side
  gets an incoming-call popup with a ringtone.

> 🎙 **Microphone note (voice notes & calls):** browsers only allow microphone access
> on `https://…` pages or `http://localhost`. On the host computer (localhost) it
> works out of the box. On other devices opening `http://<LAN-IP>:8765`, Chrome may
> block the mic — either accept the "not secure" warning once, launch Chrome with
> `--unsafely-treat-insecure-origin-as-secure=http://<server-ip>:8765`, or serve
> Firefly behind an HTTPS proxy.

## Chatting from anywhere in the world

Firefly's server is local, but friends don't have to be on your Wi-Fi:

- **Same network (home/office):** friends just open `http://<server-IP>:8765`.
- **Across the world — port forwarding:** on your router, forward TCP port `8765`
  to the server computer's IP, then friends open `http://<your-public-IP>:8765`
  (find your public IP by searching "what is my ip"). Set a **strong password** —
  anyone with the address can register on your server.
- **Across the world — no router access:** run a VPN mesh like
  [Tailscale](https://tailscale.com) (free) on the server and on friends' devices;
  everyone then uses the server's Tailscale IP (e.g. `http://100.x.x.x:8765`).

Your Firefly, your rules: the data never leaves the machine running `server.py`.

## Profile & app customization

- **⚙ Profile:** display name, status/bio, avatar emoji + glow color (or your initial) —
  friends see changes instantly.
- **⚙ Appearance (saved per device):** three green themes (Deep Forest / Night Moss /
  Pitch Black), five glow colors, rounded or sharp bubbles, background fireflies on/off,
  message text size, animations, sounds, Enter-to-send.
- Small extras: unread counter in the tab title, "new messages" pill, WebAudio blips
  (no sound files needed), searchable friend list.

## Options

```
python server.py --port 8765        # change the port
python server.py --host 127.0.0.1   # only allow connections from this PC
python server.py --name "Sharma's server"  # friendly name shown to P2P friends
python server.py --no-browser       # don't auto-open the browser
```

## Data & backup

Everything Firefly knows is in **one folder**: `firefly_data/` next to `server.py`.
Back it up = copy the folder. Delete it = fresh start. Nothing is ever uploaded anywhere.

## Performance notes (why it doesn't lag)

- Zero frameworks: one HTML file, one CSS file, one JS file (~60 KB total, no downloads at runtime).
- WebSocket push instead of polling — messages appear the instant they're sent.
- The client keeps at most 400 messages per chat in memory and trims the DOM; older
  history loads on scroll-up only when you ask for it.
- Typing indicators are throttled; list re-renders are coalesced.

## Troubleshooting

| Problem | Fix |
|---|---|
| Port already in use | Run with `--port 12345` and use that port in the URL |
| Browser didn't open | Open `http://127.0.0.1:8765` manually |
| Friend can't connect | Same Wi-Fi? Use the server's IP. Internet? Port-forward 8765 or use Tailscale. Check the firewall prompt was accepted |
| `python` not recognized (Windows) | Reinstall Python with "Add to PATH" checked, or use `py -3 server.py` |
| Forgot a password | That account can't log in — create a new one, or delete `firefly_data/` to reset the whole server |

---

Firefly v2.0 — glow responsibly ✦
