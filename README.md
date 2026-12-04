# StarTalk (星语) — Private Voice, 1080p60 Screen Share & Chat Room

A lightweight, self-hosted private voice & screen-sharing web app powered by **Cloudflare Workers + Durable Objects**, supporting **three interchangeable WebRTC engines** with **hot in-room route switching** (no room restart required).

## Features

- **Three WebRTC Engines (selectable on room creation & hot-switchable in-room by host)**:
  - **Cloudflare SFU (`cf`, default)**: Powered by Cloudflare Calls SFU (1,000 GB/month free tier; publisher uploads once regardless of viewer count).
  - **WebRTC P2P + TURN (`p2p`)**: Direct P2P mesh with Cloudflare TURN fallback (zero SFU quota, ultra-low latency for 2–4 people).
  - **Agora RTC (`agora`, optional)**: Low-latency regional edge fallback (10,000 free minutes/month).
- **Host Room Management**: 6-digit invite codes, one-click direct invite links, **Lock/Unlock Room**, **Kick Member**, and **Close Room**.
- **Voice & Screen Share**: Per-member volume & mute, deafen, AEC/ANS/AGC mic toggles, 480p–1080p60 stream presets, cursor-centered wheel zoom & drag-pan, fit/fill toggle, and 1-click screenshot to clipboard.
- **Real-Time Chat**: WebSocket text chat, `@mention` autocomplete, 12 built-in vector stickers, drag-and-drop / paste image & file sharing (up to 10 MB), and full-screen image lightbox.
- **Built-in Visual Setup Wizard (`/setup.html`)**: Configure your Host PIN, Cloudflare SFU, Cloudflare TURN, and Agora credentials directly in the browser—no manual secret CLI required.

---

## Quick Start: Deploy to Cloudflare Workers (Recommended)

### 1. Deploy the Worker
```bash
git clone <your-repo-url>
cd startalk
npm install
npx wrangler login
npx wrangler deploy
```
> Wrangler will print your deployed URL (e.g. `https://startalk.<your-subdomain>.workers.dev`).

### 2. Initialize via the Visual Setup UI (`/setup.html`)
Open `https://startalk.<your-subdomain>.workers.dev/setup.html` (or click the **Setup Wizard** banner on the home page):
1. **Host PIN (Required)**: Set your room-creation password (at least 4 characters). Only people with this PIN can create rooms or edit `/setup.html`.
2. **Cloudflare Calls SFU (Recommended)**: In [Cloudflare Dashboard](https://dash.cloudflare.com) → **Realtime → Calls**, create an app and paste `CF_SFU_APP_ID` + `CF_SFU_APP_SECRET`.
3. **Cloudflare TURN (Recommended for P2P)**: In **Realtime → TURN**, create a key and paste `CF_TURN_KEY_ID` + `CF_TURN_KEY_SECRET`.
4. **Agora RTC (Optional)**: In [Agora Console](https://console.agora.io), create a project with App Certificate enabled and paste `AGORA_APP_ID` + `AGORA_APP_CERTIFICATE`.

*(Prefer CLI secrets? You can also set `HOST_PIN`, `CF_SFU_APP_ID`, `CF_SFU_APP_SECRET`, `CF_TURN_KEY_ID`, `CF_TURN_KEY_SECRET`, `AGORA_APP_ID`, and `AGORA_APP_CERTIFICATE` via `npx wrangler secret put <KEY>`.)*

---

## Local Development (`server.mjs`)

```bash
npm install
HOST_PIN=yourpin npm start
```
Then open `http://127.0.0.1:8790` (or visit `http://127.0.0.1:8790/setup.html` to set the PIN & Agora keys in-browser).

Run tests:
```bash
npm test
```

---

## Optional: Desktop & Android Wrappers

- **Desktop (Electron, `desktop/`)**:
  ```bash
  cd desktop
  npm install
  # Point to your deployed Worker URL:
  TIDE_SERVER_URL=https://your-worker.workers.dev npm start
  # Or build portable Windows exe:
  npm run build
  ```
- **Android (`android/`)**:
  Update `ROOM_URL` in `android/src/app/startalk/client/MainActivity.java` to your deployed HTTPS URL and build with the Android SDK.
