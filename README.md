<p align="right"><strong>English</strong> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.zh-CN.md">简体中文</a></p>

# StarTalk (星語) — Private Voice, 1080p60 Screen Share & Hangout Room

> A lightweight, self-hosted private voice, 1080p60 screen-sharing, and hangout room built on **Cloudflare Workers + Durable Objects** (zero VPS, zero external database).  
> Deploy in 5 minutes, configure engines in the browser via `/setup.html`, and hot-switch between **Cloudflare SFU**, **WebRTC P2P + TURN**, and **Agora RTC** without leaving the room.

---

## Interface Preview (`v2.3.1`)

| Pastel Light Lobby | Pure Graphite Dark Lobby |
| :---: | :---: |
| ![StarTalk Light Lobby](./docs/screenshots/lobby-light.jpg) | ![StarTalk Dark Lobby](./docs/screenshots/lobby-dark.jpg) |

| 4-Person Voice Room, Live Chat & Stickers | 1080p60 Screen-Share Stage |
| :---: | :---: |
| ![StarTalk Voice Room & Chat](./docs/screenshots/room-chat-dark.jpg) | ![StarTalk Screen-Share Stage](./docs/screenshots/room-stage-light.jpg) |

| Full-Page Settings, AI Denoise & Mic Test | Mobile Compact Topbar & 16:9 Stage |
| :---: | :---: |
| ![StarTalk Settings](./docs/screenshots/settings-dark.jpg) | <img src="./docs/screenshots/mobile-room-dark.jpg" alt="StarTalk Mobile Live Stage" width="240" /> |

---

## 1. Key Features

### Voice, Audio & AI Noise Suppression
- **Three Hot-Switchable Media Engines**: Pick on room creation or let the host hot-switch mid-call without dropping chat:
  - **Cloudflare SFU (`cf`)**: Free **1,000 GB/month** tier; publisher uploads one stream for all viewers.
  - **WebRTC P2P + TURN (`p2p`)**: Ultra-low latency mesh for 2–4 people with fixed-slot transceiver reuse, on-demand stream subscription, and Cloudflare TURN fallback.
  - **Agora RTC (`agora`, optional)**: Free **10,000 minutes/month** regional edge fallback for challenging cross-network routes; SDK is lazy-loaded on demand.
- **Local GTCRN AI Deep Noise Suppression**: Runs neural speech enhancement locally in AudioWorklet WASM to strip keyboard clicks and background noise, automatically releasing resources when muted.
- **Discord-Style Network Signal Indicator**: Always-visible topbar signal icon (green / amber / red / offline) with hover or tap breakdown of server RTT, media route RTT, voice jitter, and recent packet loss.
- **Fast Audio Control & Mic Test**: Split bottom Mic / Deafen pills with dedicated dropdown arrows (plus right-click / long-press) for instant volume sliders and input/output switching; built-in loopback mic test in Settings auto-mutes room voice while testing.

### 1080p60 Screen Sharing & Gaming Performance
- **4-Stream Multi-View & Hardware Encoding**: Watch up to 4 concurrent screen shares (480p–1080p60, H.264 hardware encoding preferred) with independent audio focus, hover-to-expand, **live viewer avatars badge**, **Picture-in-Picture**, **cursor-centered zoom (1×–4×)**, **1-click clipboard screenshot**, and **15-second highlight clip buffer**.
- **Game Low-Resource Mode & Background Audio-Only**: Built for low-spec PCs gaming while in voice chat — pauses heavy visual effects, reduces background sampling, drops unwatched P2P background capture to 5 FPS, and optionally parks incoming video decode while keeping voice and stream audio active.
- **Adaptive Quality & Viewer Tools**: Optional weak-network auto quality step-down/recovery, multi-color live **laser pen annotations**, floating **named danmaku**, and **Remote Control** with host approval, IME input, mobile quick keys, and instant `Ctrl+Alt+Backspace` abort.

### Hangout Spaces, Music & Chat
- **Room-Synced Music Bot & Ambient Soundscapes**: Paste YouTube or Bilibili links for room-synchronized listening (queue persisted in SQLite across Worker hibernation) with **automatic voice ducking**, plus toggleable ambient soundscapes.
- **2D Spatial Voice & Mini-Games**: Switch into **2D Spatial Seating** (drag avatars for stereo distance attenuation & shout mode) or open the shared **Tactical Board / Mini Gomoku** while waiting for matchmaking.
- **Cross-Device Handoff**: Generate a 30-second silent handoff token to move your active session seamlessly between PC and phone.
- **Rich Real-Time Chat**: WebSocket chat with `@mention` autocomplete, **reply quoting**, 12 built-in vector stickers, drag/paste image & file uploads (up to 10 MB with atomic staging and lightbox preview), and windowed rendering for long sessions.
- **Dual-Theme Design & Avatars**: Pastel Light and Pure Graphite Dark themes, unified split-card lobby, full-width seamless topbar, **18 dual-state anime avatar presets** (circular + pop-out portraits), custom avatar upload, and Web Audio UI sound effects.

### Cross-Platform Clients & Native Safety
- **Windows Desktop (`desktop/`, Electron)**:
  - **WASAPI Per-Window Audio Isolation (`audio-loopback.exe`)**: Captures audio only from the shared game/app window (isolating voice chat) with fail-closed privacy protection so system audio never leaks on failure.
  - **Single-Pass Anti-Cheat Safe Mode (`ac-watch.exe`)**: Persistent native process scanner (`CreateToolhelp32Snapshot`) that detects anti-cheat games without micro-stutters, automatically pausing remote control, desktop overlays, and per-process audio hooks while also reporting foreground game presence.
  - **Sandboxed Desktop Overlays & GPU Recovery**: Click-through desktop voice HUD and danmaku/laser overlay with deterministic ready ACK and crash self-recovery, global mic hotkey, and automatic GPU black-screen recovery.
- **iOS Native Hybrid Client (`ios/`, Free Apple ID Sideloadable)**: Keeps UI, chat, and screen watching in `WKWebView` while running Agora voice natively in Swift (`AgoraAudio_iOS` / `RtcBasic`) so voice stays alive while browsing TikTok, YouTube, or Bilibili. Public builds prompt for your server URL on launch (zero hardcoded domains).
- **Android Client (`android/`)** & **Mobile PWA**: Responsive `100dvh` mobile layout with compact topbar and native audio route switching.

### Architecture, Moderation & Reliability
- **Host Controls & Resilient Sessions**: 6-digit invite codes, one-click invite links, **Lock Room**, **Server Mute / Server Deafen** (persisted across reconnects), **Kick Member**, and **Close Room**; same-device `clientId` takeover, crash-recovery state sync, and 3-second network switch self-healing.
- **Built-in Visual Setup Wizard (`/setup.html`)** & **147 Automated Tests**: Configure Cloudflare SFU, TURN, and Agora credentials in your browser; backed by 147 automated tests covering Worker SQLite storage, RTC races, native C# helpers, and long-session memory bounds.

---

## System Architecture

```mermaid
%%{init: {'flowchart': {'htmlLabels': false, 'nodeSpacing': 34, 'rankSpacing': 50, 'padding': 16}}}%%
flowchart TB
  subgraph Clients["Cross-Platform Clients"]
    direction LR
    WEB["Web / Mobile PWA\nNative ESM · GTCRN AI WASM\n4-Stream · Music · 2D Spatial"]
    WIN["Windows Desktop (Electron)\nrc-controller · loopback-controller\nstage-overlay · ac-watch"]
    IOS["iOS Native Hybrid\nWKWebView UI & Watch\nNative AgoraAudio_iOS\nBackground Voice Mix"]
  end

  subgraph Edge["Cloudflare Edge"]
    direction TB
    WORKER["Cloudflare Worker\nStatic Assets · Token & Proxy API\n/setup.html Setup Wizard"]
    DO["Durable Object: RoomHub\nWS Hibernation · Session Cache\nSignaling · Chat · Music · RC"]
    SQLITE[("Embedded SQLite\nRooms · Sessions · Mod · Music\nMessages · Atomic 10MB Files")]
    WORKER --> DO
    DO <--> SQLITE
  end

  subgraph Media["Hot-Switchable Media Engines"]
    direction TB
    SFU["Cloudflare Calls SFU\n1,000 GB/mo Free\nMulti-Viewer Stream"]
    P2P["WebRTC P2P + TURN\nFixed-Slot Reuse · On-Demand\nLow-Latency Mesh"]
    AGORA["Agora RTC (Optional)\n10,000 min/mo Free\niOS Native Voice"]
  end

  WEB <-->|"HTTPS / WSS"| WORKER
  WIN <-->|"HTTPS / WSS"| WORKER
  IOS <-->|"HTTPS / WSS\n(watchOnly UID)"| WORKER

  WEB <-->|"WebRTC / Agora"| Media
  WIN <-->|"WebRTC / Agora"| Media
  IOS <-->|"Native Audio\n(Voice UID)"| AGORA
  IOS -.->|"WKWebView\nScreen Watch"| Media
```

---

## 2. Quick Deployment

### Option A (Recommended): Deploy to Cloudflare Workers (24/7 Cloud)

#### Prerequisites
1. A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
2. [Node.js v22+](https://nodejs.org/) installed locally.

#### Step 1: Clone & Deploy
```bash
git clone https://github.com/kenneth98630/startalk.git
cd startalk
npm install
npx wrangler login
npx wrangler deploy
```
> Wrangler opens your browser for authorization and outputs your live HTTPS URL (e.g. `https://startalk.<your-subdomain>.workers.dev`).

#### Step 2: Configure Engines via `/setup.html` (Recommended)
You can create a P2P room immediately after deployment with no password required. To unlock **Cloudflare SFU** and **Cloudflare TURN**, open `https://<your-worker>.workers.dev/setup.html`:

1. **Cloudflare SFU (Recommended · 1,000 GB/mo free)**: Cloudflare Dashboard → **Realtime → Calls → Create** → paste `App ID` & `App Secret`.
2. **Cloudflare TURN (Recommended for mobile / NAT P2P)**: **Realtime → TURN → Create** → paste `TURN Key ID` & `API Token`.
3. **Agora RTC (Optional)**: Create a project in [Agora Console](https://console.agora.io) with App Certificate enabled and paste `App ID` & `App Certificate`, or leave blank.
4. Click **Save** and return to `/`.

*(Optional CLI secrets via `npx wrangler secret put <KEY>`: `CF_SFU_APP_ID`, `CF_SFU_APP_SECRET`, `CF_TURN_KEY_ID`, `CF_TURN_KEY_SECRET`, `AGORA_APP_ID`, `AGORA_APP_CERTIFICATE`, `HOST_PIN` for host room-creation password, and `BILI_SESSDATA` for higher-quality Bilibili music streams.)*

#### Step 3: Create a Room & Invite Friends
1. Switch to **Create Room**, enter a nickname, pick an avatar & route, and click **Create & Join**.
2. Click the `#123456` invite badge in the top bar → **Copy Link** to invite friends directly.
3. Need to switch routes mid-call? As host, click the topbar signal/engine pill to hot-switch between `SFU`, `P2P`, and `Agora`.

For a full walkthrough of in-room controls and settings, see **[GUIDE.md](./GUIDE.md)**.

---

### Option B (Zero-Account Local Mode): Windows One-Click + Free Quick Tunnel

1. Install [Node.js v22+](https://nodejs.org/) and `cloudflared`:
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. Double-click **`Start-Room.cmd`** in the project root (opens `http://127.0.0.1:8790` and prints a temporary `https://xxxx.trycloudflare.com` public link).
3. Create a room and click **Copy Link** to share the public HTTPS link.

> Note: Option B stops when your terminal closes. Use **Option A** for 24/7 hosting.

---

## 3. FAQ

- **Why can't my phone connect or see video in P2P mode?**  
  Configure **Cloudflare TURN** in `/setup.html` so mobile carrier NATs can relay WebRTC traffic.
- **How do I bind a custom domain?**  
  Cloudflare Dashboard → **Workers & Pages** → `startalk` → **Settings → Domains & Routes → Add → Custom Domain**. No code edits required.
- **How do I run the automated test suite (147 tests)?**  
  ```bash
  npm test
  ```

---

## 4. Building Desktop (.exe), iOS (.ipa) & Android Clients

- **Windows Desktop (Electron, `desktop/`)**:
  ```bash
  cd desktop
  npm install
  set TIDE_SERVER_URL=https://your-worker.workers.dev && npm start
  # Build portable Windows .exe (auto-compiles rc-helper, audio-loopback & ac-watch):
  npm run build
  ```
- **iOS Native Hybrid Client (`ios/`, Free Apple ID Compatible)**:
  - Run **Actions → Build iOS Unsigned IPA → Run workflow** ([build-ios-ipa.yml](./.github/workflows/build-ios-ipa.yml)) to compile an unsigned `.ipa`.
  - Leave `server_url` empty for the open-source prompt-on-launch mode, or pass your own `https://...` URL to bake it in.
  - Sideload via **Sideloadly**, **AltStore**, or **SideStore** with a free personal Apple ID (single Bundle ID, zero paid entitlements).
- **Android (`android/`)**:
  Update `ROOM_URL` in `android/src/app/startalk/client/MainActivity.java` to your deployed HTTPS URL and build with the Android SDK.
