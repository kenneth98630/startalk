<p align="right"><strong>English</strong> | <a href="./README.zh-TW.md">繁體中文</a> | <a href="./README.zh-CN.md">简体中文</a></p>

# StarTalk (星語) — Private Voice, 1080p60 Screen Share & Real-Time Chat Room

> A lightweight, self-hosted private voice & screen-sharing room powered by **Cloudflare Workers + Durable Objects**.  
> **No VPS or external database required** — deploy in 5 minutes, configure engines via the built-in web UI, and hot-switch between **Cloudflare SFU**, **WebRTC P2P + TURN**, and **Agora RTC** without leaving the room.

---

## Interface Preview (v2.3.1)

| Pastel Light Lobby | Monochrome Dark Lobby |
| :---: | :---: |
| ![StarTalk Light Lobby](./docs/screenshots/lobby-light.jpg) | ![StarTalk Dark Lobby](./docs/screenshots/lobby-dark.jpg) |

| 4-Person Voice Room, Live Chat & Stickers | 1080p60 Screen-Share Stage |
| :---: | :---: |
| ![StarTalk Voice Room & Chat](./docs/screenshots/room-chat-dark.jpg) | ![StarTalk Screen-Share Stage](./docs/screenshots/room-stage-light.jpg) |

| Full-Page Audio/Video Settings & Mic Test | Mobile 2-Row Topbar & 16:9 Stage |
| :---: | :---: |
| ![StarTalk Settings](./docs/screenshots/settings-dark.jpg) | <img src="./docs/screenshots/mobile-room-dark.jpg" alt="StarTalk Mobile Live Stage" width="240" /> |

---

## 1. Features (v2.3.1)

- **New v2.3.1 Redesigned UI & 18 Dual-State Anime Avatars**: Unified split-card lobby, full-width transparent topbar, 4-tier settings typography, and 18 built-in dual-state anime avatars (circular + pop-out stage portraits) with 12 built-in vector chat stickers across Pastel Light and Pure Graphite Dark themes.
- **Local GTCRN AI Noise Suppression & Game Low-Resource Mode**: Runs neural speech enhancement locally in AudioWorklet WASM (auto-released when muted); includes **Game Low-Resource Mode** (pauses heavy effects & drops idle background screen-share to 5 FPS when unwatched) and **Background Audio-Only** mode for low-spec PCs.
- **Discord-Style Live Network Health Indicator**: Always-visible topbar signal icon (green / amber / red / offline) with instant hover/tap breakdown of server RTT, media route RTT, jitter, and recent voice packet loss.
- **Room-Synced Music Bot, Ambient Soundscapes & Interactive Spaces**: Paste YouTube or Bilibili links for room-synchronized playback with automatic voice ducking, toggleable ambient soundscapes, **2D Spatial Voice Seating**, and a shared **Tactical Board / Mini Gomoku** while waiting for matchmaking.
- **Hardened Native Desktop & 147 Automated Tests**: Full session-scoped isolation for WASAPI per-window audio loopback, remote control (`rc-helper`), single-pass anti-cheat process scanner (`ac-watch`), GPU black-screen recovery, crash-recovery state sync, and 147 passing automated tests.

- **New v1.4.0 iOS Native Hybrid Client (Free Apple ID Sideloadable)**: Keeps UI, chat, and screen-watching in `WKWebView` while offloading Agora voice to native Swift (`AgoraAudio_iOS` / `RtcBasic`) so you can **stay in voice chat while watching TikTok, YouTube, or Bilibili** without audio cutoff. Includes call/Siri/AirPods/background recovery; public builds prompt for your self-hosted server URL on every launch (zero hardcoded domains).
- **Cross-Platform Quick Audio Device Switcher**: Right-click (desktop) or long-press (mobile) the Mic / Deafen buttons for both volume sliders and instant input/output switching (opens native iOS `AVRoutePickerView` & `availableInputs` on iPhone) without dropping microphone publish state.
- **Host Moderation & Chat Upgrades**: Host right-click **Server Mute / Server Deafen** (persists across reconnects), **12 built-in anime avatar presets**, chat **Reply quoting**, and image stickers in host desktop danmaku overlays.
- **Full-Platform v1.4.0 Performance & Stability Overhaul**:
  - **Web & Worker**: On-demand lazy-loading of the 1.63 MB Agora SDK, non-blocking fonts, mobile GPU blur cleanup, 3-second Wi-Fi/5G half-open reconnect & ICE Restart, 8 SQLite secondary indexes, and throttled 60Hz remote-control/laser-pen state persistence.
  - **Windows Desktop**: Persistent native C# anti-cheat watcher (`ac-watch.exe` via `CreateToolhelp32Snapshot`, eliminating 1.5s `tasklist.exe` micro-stutters in games), incremental DOM-diff voice overlay, idle 4K Canvas VRAM release, and automatic DoH fallback.
- **Dual-Theme UI & Custom SFX**: Pastel Light and Monochrome Graphite Dark modes with bidirectional drawer/popover transitions, monochrome Sound Lab waveform, custom Web Audio SFX, and a universal `100dvh` mobile layout with single-row remote-control bar placed cleanly below the 16:9 stream.

- **Three Interchangeable WebRTC Engines (selectable on room creation & hot-switchable in-room by host)**:
  - **Cloudflare SFU (`cf`)**: Free **1,000 GB/month** tier; publisher uploads once regardless of viewer count.
  - **WebRTC P2P + TURN (`p2p`)**: Ultra-low latency direct mesh for 2–4 people with on-demand stream subscription and Cloudflare TURN fallback.
  - **Agora RTC (`agora`, optional)**: Free **10,000 minutes/month** regional edge fallback for challenging networks.
- **4-Stream Multi-View Grid & On-Demand Watching**: Watch up to 4 concurrent screen shares side-by-side (auto-centered 3-stream layout) with independent per-tile audio focus and hover-to-expand.
- **Discord-Style Mic Test & Quick Volume Popovers**: Built-in loopback mic test with live level meter (auto-mutes room mic while testing); right-click or long-press the bottom Mic / Deafen pills for frosted volume sliders.
- **Resilient Sessions & iOS PWA Polish**: Same-device `clientId` takeover (preserves host status with `4009` anti-reconnect loop), 65s WebSocket heartbeat zombie pruning, and iOS Safari/PWA Web Audio `GainNode` volume control & background keep-alive.
- **Remote Control**: Viewers can request remote control of the host's screen (with explicit host approval), supporting mouse/keyboard input, IME text input, and mobile quick-key controls. Hosts can instantly abort anytime with `Ctrl+Alt+Backspace`.
- **WASAPI Per-Window Audio Isolation (Windows Desktop)**: Capture audio from **only the shared game or application window** (isolating voice chat and other apps), complete with stream audio gain control.
- **Live Laser Pen & Named Danmaku Overlay**: Viewers can draw multi-color laser pointer annotations on the stream (right-click / long-press to switch colors) and send named floating danmaku—optionally rendered as a click-through overlay directly on the host's desktop.
- **Anti-Cheat Safe Mode**: Automatically detects active anti-cheat games and pauses remote control, click-through desktop overlays, and per-process audio hooks so gaming stays safe; automatically resumes once the game closes.
- **Viewer & Voice Controls**: 480p–1080p60 presets, **Picture-in-Picture (PiP)**, **cursor-centered mouse wheel zoom** (1x–4x with drag-to-pan), Fit/Fill toggle, **1-click screenshot to clipboard**, and **Global Mic Toggle Hotkey**.
- **Host Controls & Real-Time Chat**: 6-digit invite codes, one-click direct invite links, **Lock/Unlock Room**, **Kick Member**, and **Close Room**; WebSocket text chat with `@mention` autocomplete, 12 built-in vector stickers, drag-and-drop / paste image & file sharing (up to 10 MB), and full-screen image lightbox.
- **Built-in Visual Setup Wizard (`/setup.html`)**: Configure Cloudflare SFU, TURN, and Agora credentials directly in your browser—no manual secret commands needed.

---

## System Architecture

```mermaid
%%{init: {'flowchart': {'htmlLabels': false, 'nodeSpacing': 36, 'rankSpacing': 54, 'padding': 16}}}%%
flowchart TB
  subgraph Clients["Cross-Platform Clients"]
    direction LR
    WEB["Web / Mobile PWA\nES Modules · 100dvh\n4-Stream Multi-View"]
    WIN["Windows Desktop\nElectron · WASAPI Loopback\nrc-helper · ac-watch\nSandboxed Overlays"]
    IOS["iOS Native Hybrid\nWKWebView UI & Watch\nNative AgoraAudio_iOS\nBackground Voice Mix"]
  end

  subgraph Edge["Cloudflare Edge"]
    direction TB
    WORKER["Cloudflare Worker\nStatic Assets · Token API\n/setup.html Wizard"]
    DO["Durable Object: RoomHub\nWS Hibernation\nSignaling · Chat · RC"]
    SQLITE[("Embedded SQLite\nRooms · Sessions · Mod\nMessages · 10MB Files")]
    WORKER --> DO
    DO <--> SQLITE
  end

  subgraph Media["Hot-Switchable Media Engines"]
    direction TB
    SFU["Cloudflare Calls SFU\n1,000 GB/mo Free\nMulti-Viewer Stream"]
    P2P["WebRTC P2P + TURN\nUltra-Low Latency\nOn-Demand Subscribe"]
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

## 2. Deployment Guide (Pick Either Option)

### Option A (Recommended): Deploy to Cloudflare Workers (24/7 Cloud Hosting)

#### Prerequisites
1. A free [Cloudflare account](https://dash.cloudflare.com/sign-up).
2. [Node.js (v20+ recommended)](https://nodejs.org/) installed on your computer.

#### Step 1: Clone & Deploy
Run these commands in your terminal:
```bash
git clone https://github.com/kenneth98630/startalk.git
cd startalk
npm install
npx wrangler login
npx wrangler deploy
```
> Wrangler will open your browser to authorize Cloudflare, then print your live HTTPS URL (e.g., `https://startalk.<your-subdomain>.workers.dev`).

#### Step 2: Configure Engine Credentials (`/setup.html`, Optional but Recommended)
You can create a P2P room immediately after deploying with **no password required**. To enable **Cloudflare SFU** (multi-viewer streaming) and **Cloudflare TURN** (mobile / cross-network P2P), open `https://<your-worker>.workers.dev/setup.html` (or click **"Setup"** from the lobby):

1. **Cloudflare SFU (Recommended · 1,000 GB/month free)**:
   - Open [Cloudflare Dashboard](https://dash.cloudflare.com) → **Realtime → Calls** → click **Create**.
   - Paste `App ID` and `App Secret` into section 1.
2. **Cloudflare TURN (Recommended for P2P across NAT/mobile)**:
   - In the same **Realtime** menu → **TURN** → click **Create**.
   - Paste `TURN Key ID` and `API Token` into section 2.
3. **Agora RTC (Optional)**:
   - Create a project in [Agora Console](https://console.agora.io) with App Certificate enabled and paste the 32-char hex `App ID` and `App Certificate` into section 3, or leave blank.
4. Click **Save**, then return to `/`!

*(Prefer CLI secrets? You can also set `CF_SFU_APP_ID`, `CF_SFU_APP_SECRET`, `CF_TURN_KEY_ID`, `CF_TURN_KEY_SECRET`, `AGORA_APP_ID`, and `AGORA_APP_CERTIFICATE` via `npx wrangler secret put <KEY>`.)*

#### Step 3: Create a Room & Invite Friends
1. Switch to **Create Room**, enter a nickname, pick a route, and click **Create & Join**.
2. Click the `#123456` room badge in the top bar → **Copy Link**, and send it to your friends.
3. Need to switch routes mid-call? As host, click the engine pill in the top bar to hot-switch between `SFU`, `P2P`, and `Agora` without disconnecting chat or closing the room.

---

### Option B (Zero-Account Local Mode): One-Click Windows Launch + Free Public Link

Want to try it without registering any Cloudflare account?

1. Install [Node.js](https://nodejs.org/) and `cloudflared` (free quick tunnel, no login required):
   ```powershell
   winget install Cloudflare.cloudflared
   ```
2. Double-click **`Start-Room.cmd`** in the project root (it auto-runs `npm install` on first launch and opens `http://127.0.0.1:8790`).
3. Wait 3–5 seconds for the terminal to print `https://xxxx.trycloudflare.com`.
4. Create a room and click **Copy Link** — StarTalk will automatically copy the public HTTPS tunnel link so phones and friends can join right away!

> Note: Option B stops when you close your terminal or PC. Use **Option A** for 24/7 availability.

---

## 3. FAQ

- **Why can't my phone see P2P video or connect to my PC?**  
  Configure **Cloudflare TURN** in `/setup.html` (STUN-only P2P often cannot traverse mobile carrier NATs).
- **How do I bind my own custom domain?**  
  In Cloudflare Dashboard → **Workers & Pages** → `startalk` → **Settings → Domains & Routes → Add → Custom Domain**. No code edits needed.
- **How do I run unit tests?**  
  ```bash
  npm test
  ```

---

## 4. Optional: Desktop (.exe), iOS (.ipa) & Android Clients

- **Windows Desktop (Electron, `desktop/`)**:
  ```bash
  cd desktop
  npm install
  set TIDE_SERVER_URL=https://your-worker.workers.dev && npm start
  # Or build portable Windows .exe (bundles rc-helper, audio-loopback & ac-watch):
  npm run build
  ```
- **iOS Native Hybrid Client (`ios/`, Free Apple ID Compatible)**:
  - Run **Actions → Build iOS Unsigned IPA → Run workflow** ([build-ios-ipa.yml](./.github/workflows/build-ios-ipa.yml)) to compile an unsigned `.ipa` (or download from GitHub Releases).
  - Leaving `server_url` blank builds the open-source mode that prompts for your server URL on launch; providing your own `https://...` URL bakes it in.
  - Sideload with **Sideloadly**, **AltStore**, or **SideStore** using a free personal Apple ID (zero paid entitlements, single Bundle ID).
- **Android (`android/`)**:
  Update `ROOM_URL` in `android/src/app/startalk/client/MainActivity.java` to your deployed HTTPS URL and build with the Android SDK.
