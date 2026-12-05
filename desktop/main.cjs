const { app, BrowserWindow, Menu, Tray, desktopCapturer, ipcMain, nativeImage, screen, session, shell } = require('electron');
const { execFile } = require('node:child_process');
const path = require('node:path');

const SERVER_URL = (process.env.TIDE_SERVER_URL || 'http://127.0.0.1:8790').replace(/\/$/, '');

// Strict anti-cheat & competitive game processes — auto-destroy transparent overlay when any is running
const STRICT_ANTICHEAT_PROCS = new Set([
  'sguard64.exe',
  'sguardsvc64.exe',
  'ace-tray.exe',
  'anticheatexpert.exe',
  'tesservice.exe',
  'deltaforceclient-win64-shipping.exe',
  'valorant-win64-shipping.exe',
  'league of legends.exe',
  'easyanticheat.exe',
  'easyanticheat_eos.exe',
  'beservice.exe',
  'faceitclient.exe',
]);

// Prefer GPU hardware acceleration for H.264 / AV1 screen encoding & decoding
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-gpu-rasterization');
app.commandLine.appendSwitch('enable-zero-copy');
// Fix Windows 11 WASAPI loopback "Could not start audio source" caused by Chromium audio utility sandbox
app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox,AudioServiceOutOfProcess');

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
  });
}

let mainWindow = null;
let overlayWindow = null;
let tray = null;
let closeBehavior = 'tray'; // 'tray' | 'quit'
let isQuitting = false;
let pendingCapture = null;
let antiCheatBlocked = false;
let lastOverlayPayload = null;
let antiCheatTimer = null;
let antiCheatChecked = false;
let overlayPendingSend = false;

const ALLOWED_ORIGINS = new Set(['http://127.0.0.1:8790', 'http://localhost:8790']);
try { ALLOWED_ORIGINS.add(new URL(SERVER_URL).origin); } catch {}
function isTrustedUrl(rawUrl) {
  try { return ALLOWED_ORIGINS.has(new URL(String(rawUrl || '')).origin); } catch { return false; }
}

app.on('before-quit', () => {
  isQuitting = true;
});

function destroyOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
  }
  overlayWindow = null;
}

function checkStrictAntiCheat() {
  return new Promise(resolve => {
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err || !stdout) { resolve(false); return; }
      const lines = stdout.split(/\r?\n/);
      for (const line of lines) {
        const m = line.match(/^"([^"]+)"/);
        if (m && STRICT_ANTICHEAT_PROCS.has(m[1].toLowerCase())) {
          resolve(true);
          return;
        }
      }
      resolve(false);
    });
  });
}

function offlineHtml(url, reason) {
  const safeReason = String(reason || '').replace(/[<>&"]/g, '');
  const safeUrl = String(url || '').replace(/[<>&"']/g, '');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    body{margin:0;height:100vh;display:grid;place-items:center;background:#0f1012;color:#ecedef;font:14px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif;-webkit-app-region:drag}
    .card{width:min(380px,90vw);padding:22px;border-radius:10px;border:1px solid #22252b;background:#131518;-webkit-app-region:no-drag}
    h1{margin:0 0 8px;font-size:16px}
    p{margin:0 0 14px;color:#8b909a;font-size:13px;word-break:break-all}
    .row{display:flex;gap:8px}
    button{height:36px;padding:0 14px;border-radius:6px;border:1px solid #2d3139;background:#1d2025;color:#ecedef;font:inherit;cursor:pointer}
    button.primary{background:#2563eb;border-color:#3875f6;color:#fff}
    button:hover{filter:brightness(1.1)}
  </style></head><body><div class="card">
    <h1>暂时无法连接房间服务</h1>
    <p>${safeUrl}<br>${safeReason}</p>
    <div class="row">
      <button class="primary" onclick="location.href='${safeUrl}'">重试连接</button>
      <button onclick="location.href='http://127.0.0.1:8790/'">连接本机备用</button>
    </div>
  </div></body></html>`;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 420,
    minHeight: 560,
    backgroundColor: '#0d0f1d',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#14172a',
      symbolColor: '#f4f3ff',
      height: 44,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (validatedURL.startsWith('data:')) return;
    mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(offlineHtml(SERVER_URL, errorDescription)));
  });

  mainWindow.on('close', event => {
    if (!isQuitting && closeBehavior === 'tray' && tray && !tray.isDestroyed()) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    if (antiCheatTimer) { clearInterval(antiCheatTimer); antiCheatTimer = null; }
    lastOverlayPayload = null;
    antiCheatChecked = false;
    destroyOverlayWindow();
  });

  mainWindow.loadURL(SERVER_URL);
}

function createTray() {
  if (tray) return tray;
  try {
    const iconImg = nativeImage.createFromPath(path.join(__dirname, 'icon.png')).resize({ width: 16, height: 16 });
    tray = new Tray(iconImg);
    tray.setToolTip('星语 · StarTalk');
    const restoreMain = () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        createWindow();
        return;
      }
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    };
    tray.on('click', restoreMain);
    tray.on('double-click', restoreMain);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示星语主窗口', click: restoreMain },
      { type: 'separator' },
      { label: '完全退出星语', click: () => { isQuitting = true; app.quit(); } },
    ]));
  } catch {}
  return tray;
}

function ensureOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) return overlayWindow;
  const wa = screen.getPrimaryDisplay().workArea;
  overlayWindow = new BrowserWindow({
    width: 260,
    height: 540,
    x: wa.x + 14,
    y: wa.y + Math.round(wa.height * 0.18),
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    title: '星语悬浮窗',
    webPreferences: {
      preload: path.join(__dirname, 'overlay-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.setIgnoreMouseEvents(true, { forward: true });
  overlayWindow.loadFile(path.join(__dirname, 'overlay.html'));
  return overlayWindow;
}

if (gotSingleInstanceLock) app.whenReady().then(() => {
  // Use DoH (Cloudflare + AliDNS by IP) so stale router DNS caches or ISP DNS never cause ERR_NAME_NOT_RESOLVED
  try {
    app.configureHostResolver({
      secureDnsMode: 'secure',
      secureDnsServers: [
        'https://1.1.1.1/dns-query',
        'https://223.5.5.5/dns-query',
      ],
    });
  } catch {}

  const ses = session.defaultSession;

  ses.setPermissionRequestHandler((webContents, permission, callback) => {
    if (!isTrustedUrl(webContents?.getURL?.())) { callback(false); return; }
    const allowed = ['media', 'audioCapture', 'videoCapture', 'display-capture', 'fullscreen', 'clipboard-read', 'clipboard-sanitized-write'];
    callback(allowed.includes(permission));
  });

  let lastCapture = null;
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const choice = pendingCapture || (lastCapture && Date.now() - lastCapture.ts < 5000 ? lastCapture : null);
      if (pendingCapture) lastCapture = pendingCapture;
      pendingCapture = null;
      if (!choice?.id) {
        callback({});
        return;
      }
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const picked = sources.find(s => s.id === choice.id);
      if (!picked) {
        callback({});
        return;
      }
      const wantsAudio = request?.audioRequested !== false;
      const shareAudio = wantsAudio && Boolean(choice.audio);
      callback({
        video: picked,
        audio: shareAudio ? 'loopback' : undefined,
      });
    } catch {
      callback({});
    }
  });

  ipcMain.handle('tide:list-sources', async event => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return [];
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 480, height: 270 },
      fetchWindowIcons: true,
    });
    return sources
      .filter(s => s.name && s.name !== '同频' && s.name !== '星语' && s.name !== '星语悬浮窗')
      .map(s => ({
        id: s.id,
        name: s.name,
        kind: s.id.startsWith('screen:') ? 'screen' : 'window',
        thumbnail: s.thumbnail.toDataURL(),
        appIcon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : '',
      }));
  });

  ipcMain.handle('tide:prepare-capture', (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    pendingCapture = {
      id: String(payload?.id || ''),
      audio: Boolean(payload?.audio),
      ts: Date.now(),
    };
    return true;
  });

  async function applyOverlayPayload(payload) {
    lastOverlayPayload = payload;
    const wantShow = Boolean(
      mainWindow &&
      !mainWindow.isDestroyed() &&
      payload?.enabled &&
      payload?.joined &&
      Array.isArray(payload?.members) &&
      payload.members.length > 0
    );

    if (!wantShow) {
      if (antiCheatTimer) { clearInterval(antiCheatTimer); antiCheatTimer = null; }
      antiCheatChecked = false;
      destroyOverlayWindow();
      return;
    }

    if (!antiCheatChecked) {
      antiCheatBlocked = await checkStrictAntiCheat();
      antiCheatChecked = true;
      if (!mainWindow || mainWindow.isDestroyed() || lastOverlayPayload !== payload) return;
    }

    if (!antiCheatTimer) {
      const poll = async () => {
        if (!mainWindow || mainWindow.isDestroyed()) {
          clearInterval(antiCheatTimer);
          antiCheatTimer = null;
          return;
        }
        const detected = await checkStrictAntiCheat();
        if (detected !== antiCheatBlocked) {
          antiCheatBlocked = detected;
          if (detected) {
            destroyOverlayWindow();
          } else if (lastOverlayPayload && mainWindow && !mainWindow.isDestroyed()) {
            applyOverlayPayload(lastOverlayPayload);
          }
        }
      };
      antiCheatTimer = setInterval(poll, 4000);
    }

    if (antiCheatBlocked) {
      destroyOverlayWindow();
      return;
    }

    const win = ensureOverlayWindow();
    const sendLatest = () => {
      overlayPendingSend = false;
      const latest = lastOverlayPayload;
      if (!win.isDestroyed() && !antiCheatBlocked && latest?.enabled && latest?.joined && latest.members?.length) {
        win.webContents.send('overlay:data', { origin: SERVER_URL, members: latest.members });
        if (!win.isVisible()) win.showInactive();
      }
    };
    if (win.webContents.isLoading()) {
      if (!overlayPendingSend) {
        overlayPendingSend = true;
        win.webContents.once('did-finish-load', sendLatest);
      }
    } else {
      sendLatest();
    }
  }

  ipcMain.on('tide:overlay-update', (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    applyOverlayPayload(payload);
  });

  ipcMain.on('tide:set-close-behavior', (event, mode) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    closeBehavior = mode === 'quit' ? 'quit' : 'tray';
  });

  createTray();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (isQuitting || closeBehavior === 'quit') {
    if (process.platform !== 'darwin') app.quit();
  }
});
