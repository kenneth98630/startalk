const { app, BrowserWindow, Menu, Notification, Tray, desktopCapturer, globalShortcut, ipcMain, nativeImage, screen, session, shell } = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SERVER_URL = (process.env.TIDE_SERVER_URL || 'http://127.0.0.1:8790').replace(/\/$/, '');

// Strict anti-cheat & competitive game processes — ONLY active runtime processes (never 24/7 idle tray icons like vgtray/ace-tray)
const STRICT_ANTICHEAT_PROCS = new Set([
  'sguard64.exe',
  'anticheatexpert.exe',
  'deltaforceclient-win64-shipping.exe',
  'valorant-win64-shipping.exe',
  'league of legends.exe',
  'easyanticheat.exe',
  'easyanticheat_eos.exe',
  'beclient_x64.exe',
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
let stageOverlayWindow = null;
let tray = null;
let closeBehavior = 'tray'; // 'tray' | 'quit'
let isQuitting = false;
let pendingCapture = null;
let antiCheatBlocked = false;
let antiCheatNotified = false;
let lastOverlayPayload = null;
let antiCheatTimer = null;
let antiCheatChecked = false;
let overlayPendingSend = false;
let rcHelper = null;
let rcActive = null; // { sourceId, displayId }
let rcShortcutRegistered = false;
const RC_EMERGENCY_SHORTCUT = 'CommandOrControl+Alt+Backspace';
let audioLoopbackProc = null;
let audioLoopbackIsolated = false;
let micHotkey = '';
const ALLOWED_MIC_HOTKEYS = new Set(['', 'F8', 'F9', 'CommandOrControl+Alt+M', 'CommandOrControl+Shift+M']);

const ALLOWED_ORIGINS = new Set(['http://127.0.0.1:8790', 'http://localhost:8790']);
try { ALLOWED_ORIGINS.add(new URL(SERVER_URL).origin); } catch {}
function isTrustedUrl(rawUrl) {
  try { return ALLOWED_ORIGINS.has(new URL(String(rawUrl || '')).origin); } catch { return false; }
}

app.on('before-quit', () => {
  isQuitting = true;
  destroyStageOverlayWindow();
  stopRcHelper(null);
  stopAudioLoopback();
  if (micHotkey) {
    try { globalShortcut.unregister(micHotkey); } catch {}
    micHotkey = '';
  }
});

function getAudioLoopbackPath() {
  const unpacked = path.join(__dirname.replace(/app\.asar([\\/]|$)/i, 'app.asar.unpacked$1'), 'audio-loopback.exe');
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, 'audio-loopback.exe');
}

function stopAudioLoopback() {
  audioLoopbackIsolated = false;
  const child = audioLoopbackProc;
  audioLoopbackProc = null;
  if (child && !child.killed && child.exitCode === null) {
    try { child.kill(); } catch {}
  }
}

function unregisterMicHotkey() {
  if (micHotkey) {
    try { globalShortcut.unregister(micHotkey); } catch {}
    micHotkey = '';
  }
}

function getRcHelperPath() {
  const unpacked = path.join(__dirname.replace(/app\.asar([\\/]|$)/i, 'app.asar.unpacked$1'), 'rc-helper.exe');
  if (fs.existsSync(unpacked)) return unpacked;
  return path.join(__dirname, 'rc-helper.exe');
}

function resolveDisplayForRc(sourceId, displayId) {
  const displays = screen.getAllDisplays();
  if (displayId) {
    const byDisplayId = displays.find(d => String(d.id) === String(displayId));
    if (byDisplayId) return byDisplayId;
  }
  if (sourceId && String(sourceId).startsWith('screen:')) {
    const parts = String(sourceId).split(':');
    const byPart = displays.find(d => String(d.id) === parts[1]);
    if (byPart) return byPart;
    const idx = Number(parts[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < displays.length) return displays[idx];
  }
  return screen.getPrimaryDisplay();
}

function startRcHelper() {
  if (rcHelper && !rcHelper.killed && rcHelper.exitCode === null) return rcHelper;
  const exePath = getRcHelperPath();
  if (!fs.existsSync(exePath)) return null;
  const child = spawn(exePath, ['--parent-pid', String(process.pid)], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  child.on('exit', () => {
    if (rcHelper === child) rcHelper = null;
  });
  child.on('error', () => {
    if (rcHelper === child) rcHelper = null;
  });
  rcHelper = child;
  return child;
}

function stopRcHelper(notifyReason) {
  rcActive = null;
  if (rcShortcutRegistered) {
    try { globalShortcut.unregister(RC_EMERGENCY_SHORTCUT); } catch {}
    rcShortcutRegistered = false;
  }
  const child = rcHelper;
  rcHelper = null;
  if (child && !child.killed && child.exitCode === null) {
    try {
      child.stdin.write('{"kind":"releaseAll"}\n');
      child.stdin.end();
    } catch {}
    setTimeout(() => {
      try { if (child.exitCode === null) child.kill(); } catch {}
    }, 300);
  }
  if (notifyReason && mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('rc:revoked', notifyReason); } catch {}
  }
}

function destroyOverlayWindow() {
  overlayPendingSend = false;
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
  }
  overlayWindow = null;
}

function destroyStageOverlayWindow() {
  if (stageOverlayWindow && !stageOverlayWindow.isDestroyed()) {
    stageOverlayWindow.destroy();
  }
  stageOverlayWindow = null;
}

function ensureStageOverlayWindow(disp) {
  const b = disp?.bounds || screen.getPrimaryDisplay().bounds;
  if (stageOverlayWindow && !stageOverlayWindow.isDestroyed()) {
    stageOverlayWindow.setBounds(b);
    return stageOverlayWindow;
  }
  stageOverlayWindow = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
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
    title: '星语直播叠加层',
    webPreferences: {
      preload: path.join(__dirname, 'stage-overlay-preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  stageOverlayWindow.setAlwaysOnTop(true, 'screen-saver');
  stageOverlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  stageOverlayWindow.setIgnoreMouseEvents(true, { forward: true });
  stageOverlayWindow.loadFile(path.join(__dirname, 'stage-overlay.html'));
  stageOverlayWindow.once('ready-to-show', () => {
    if (stageOverlayWindow && !stageOverlayWindow.isDestroyed() && !antiCheatBlocked) {
      stageOverlayWindow.showInactive();
    }
  });
  return stageOverlayWindow;
}

let antiCheatInFlight = null;
function checkStrictAntiCheat() {
  if (antiCheatInFlight) return antiCheatInFlight;
  antiCheatInFlight = new Promise(resolve => {
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      antiCheatInFlight = null;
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
  return antiCheatInFlight;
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
      backgroundThrottling: false,
    },
  });

  const cleanupRendererSession = () => {
    if (antiCheatTimer) { clearInterval(antiCheatTimer); antiCheatTimer = null; }
    lastOverlayPayload = null;
    antiCheatChecked = false;
    destroyOverlayWindow();
    destroyStageOverlayWindow();
    stopRcHelper(null);
    stopAudioLoopback();
    unregisterMicHotkey();
  };

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  mainWindow.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) cleanupRendererSession();
  });

  mainWindow.webContents.on('render-process-gone', () => {
    cleanupRendererSession();
  });

  mainWindow.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isMainFrame || errorCode === -3) return;
    if (validatedURL.startsWith('data:')) return;
    cleanupRendererSession();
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
    cleanupRendererSession();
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

  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const reqUrl = details?.requestingUrl || webContents?.getURL?.();
    if (!isTrustedUrl(reqUrl)) { callback(false); return; }
    const allowed = ['media', 'audioCapture', 'videoCapture', 'display-capture', 'fullscreen', 'clipboard-read', 'clipboard-sanitized-write'];
    callback(allowed.includes(permission));
  });

  let lastCapture = null;
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      if (request?.frame?.url && !isTrustedUrl(request.frame.url)) {
        callback({});
        return;
      }
      const validPending = pendingCapture && (Date.now() - pendingCapture.ts < 15000) ? pendingCapture : null;
      const choice = validPending || (lastCapture && Date.now() - lastCapture.ts < 5000 ? lastCapture : null);
      if (validPending) lastCapture = validPending;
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
      .filter(s => s.name && s.name !== '同频' && s.name !== '星语' && s.name !== '星语悬浮窗' && s.name !== '星语直播叠加层')
      .map(s => ({
        id: s.id,
        displayId: s.display_id || '',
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
      if (!rcActive && !audioLoopbackIsolated && !stageOverlayWindow && antiCheatTimer) { clearInterval(antiCheatTimer); antiCheatTimer = null; }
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
      ensureAntiCheatPoll();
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

  function notifyAntiCheatChanged(detected) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try { mainWindow.webContents.send('ac:status', Boolean(detected)); } catch {}
    }
    if (detected && !antiCheatNotified) {
      antiCheatNotified = true;
      if (Notification.isSupported()) {
        try {
          new Notification({
            title: '星语 · 反作弊保护已开启',
            body: '已自动暂停悬浮窗、桌面画笔/弹幕与远程操控，语音与直播正常进行。',
            icon: path.join(__dirname, 'icon.png'),
            silent: true,
          }).show();
        } catch {}
      }
    } else if (!detected) {
      antiCheatNotified = false;
    }
  }

  function ensureAntiCheatPoll() {
    if (antiCheatTimer) return;
    const poll = async () => {
      if (!mainWindow || mainWindow.isDestroyed()) {
        clearInterval(antiCheatTimer);
        antiCheatTimer = null;
        return;
      }
      const detected = await checkStrictAntiCheat();
      if (detected !== antiCheatBlocked) {
        antiCheatBlocked = detected;
        notifyAntiCheatChanged(detected);
        if (detected) {
          destroyOverlayWindow();
          destroyStageOverlayWindow();
          if (rcActive) stopRcHelper('anticheat');
          if (audioLoopbackIsolated) {
            stopAudioLoopback();
            if (mainWindow && !mainWindow.isDestroyed()) {
              try { mainWindow.webContents.send('audio:ended', 'anticheat'); } catch {}
            }
          }
        } else if (lastOverlayPayload && mainWindow && !mainWindow.isDestroyed()) {
          applyOverlayPayload(lastOverlayPayload);
        }
      }
    };
    antiCheatTimer = setInterval(poll, 4000);
  }

  ipcMain.handle('tide:ac-status', async event => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    const detected = await checkStrictAntiCheat();
    const changed = detected !== antiCheatBlocked;
    antiCheatBlocked = detected;
    antiCheatChecked = true;
    if (detected) ensureAntiCheatPoll();
    if (changed || detected) notifyAntiCheatChanged(detected);
    return detected;
  });

  ipcMain.handle('tide:audio-loopback-stop', event => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    stopAudioLoopback();
    return true;
  });

  ipcMain.handle('tide:audio-loopback-start', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return { ok: false, reason: 'untrusted' };
    stopAudioLoopback();
    const exePath = getAudioLoopbackPath();
    if (!fs.existsSync(exePath)) return { ok: false, reason: 'missing-helper' };

    const sourceId = String(payload?.sourceId || '');
    const isolateWindow = Boolean(payload?.isolateWindow);
    if (isolateWindow) {
      const detected = await checkStrictAntiCheat();
      antiCheatBlocked = detected;
      antiCheatChecked = true;
      if (detected) {
        return { ok: false, reason: 'anticheat' };
      }
    }
    let args;
    const winMatch = isolateWindow ? sourceId.match(/^window:(\d+):/) : null;
    if (isolateWindow && !winMatch) {
      return { ok: false, reason: 'invalid-window' };
    }
    if (winMatch) {
      args = ['--hwnd', winMatch[1], '--parent-pid', String(process.pid), '--mode', 'include'];
    } else {
      args = ['--pid', String(process.pid), '--parent-pid', String(process.pid), '--mode', 'exclude'];
    }

    return new Promise(resolve => {
      let settled = false;
      let errBuf = '';
      let pcmCarry = Buffer.alloc(0);
      const CHUNK_BYTES = 1920; // 10ms @ 48kHz stereo 16-bit PCM (exact WASAPI period)

      const child = spawn(exePath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      audioLoopbackProc = child;

      const finish = res => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!res.ok) stopAudioLoopback();
        resolve(res);
      };

      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), 2500);

      child.stderr.on('data', data => {
        errBuf += data.toString('utf8');
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('READY ')) {
            audioLoopbackIsolated = Boolean(winMatch);
            if (audioLoopbackIsolated) ensureAntiCheatPoll();
            finish({ ok: true, sampleRate: 48000, channels: 2, mode: winMatch ? 'include' : 'exclude' });
          } else if (line.startsWith('ERROR ')) {
            finish({ ok: false, reason: line.slice(6).trim() || 'helper-error' });
          }
        }
      });

      child.stdout.on('data', data => {
        if (audioLoopbackProc !== child || !mainWindow || mainWindow.isDestroyed()) {
          stopAudioLoopback();
          return;
        }
        pcmCarry = pcmCarry.length ? Buffer.concat([pcmCarry, data]) : data;
        while (pcmCarry.length >= CHUNK_BYTES) {
          const slice = pcmCarry.subarray(0, CHUNK_BYTES);
          pcmCarry = pcmCarry.subarray(CHUNK_BYTES);
          try {
            mainWindow.webContents.send('audio:chunk', new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
          } catch {
            stopAudioLoopback();
            return;
          }
        }
      });

      child.on('error', err => finish({ ok: false, reason: err?.message || 'spawn-error' }));
      child.on('exit', code => {
        const wasActive = audioLoopbackProc === child;
        if (wasActive) audioLoopbackProc = null;
        if (!settled) {
          finish({ ok: false, reason: 'exit-' + code });
        } else if (wasActive && mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('audio:ended', 'exit-' + code); } catch {}
        }
      });
    });
  });

  ipcMain.handle('tide:rc-set-active', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return { ok: false, reason: 'untrusted' };
    if (!payload?.active) {
      stopRcHelper(null);
      const wantOverlay = Boolean(lastOverlayPayload?.enabled && lastOverlayPayload?.joined && lastOverlayPayload?.members?.length);
      if (!wantOverlay && antiCheatTimer) { clearInterval(antiCheatTimer); antiCheatTimer = null; }
      return { ok: true };
    }
    const detected = await checkStrictAntiCheat();
    antiCheatBlocked = detected;
    antiCheatChecked = true;
    if (detected) {
      stopRcHelper(null);
      return { ok: false, reason: 'anticheat' };
    }
    rcActive = {
      sourceId: String(payload.sourceId || ''),
      displayId: String(payload.displayId || ''),
    };
    startRcHelper();
    ensureAntiCheatPoll();
    if (!rcShortcutRegistered) {
      try {
        rcShortcutRegistered = globalShortcut.register(RC_EMERGENCY_SHORTCUT, () => {
          stopRcHelper('hotkey');
        });
      } catch {
        rcShortcutRegistered = false;
      }
    }
    return { ok: true };
  });

  ipcMain.on('tide:rc-input', (event, ev) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    if (!rcActive || antiCheatBlocked || !ev || typeof ev !== 'object') return;
    const child = startRcHelper();
    if (!child || !child.stdin || !child.stdin.writable) return;
    const kind = String(ev.kind || '');
    const out = { kind };
    if (kind === 'move' || kind === 'down' || kind === 'up' || kind === 'wheel') {
      const disp = resolveDisplayForRc(rcActive.sourceId, rcActive.displayId);
      const b = disp.bounds;
      const nx = Math.max(0, Math.min(1, Number(ev.x)));
      const ny = Math.max(0, Math.min(1, Number(ev.y)));
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) return;
      const dipPt = {
        x: Math.round(b.x + nx * Math.max(1, b.width - 1)),
        y: Math.round(b.y + ny * Math.max(1, b.height - 1)),
      };
      const phys = screen.dipToScreenPoint(dipPt);
      out.px = phys.x;
      out.py = phys.y;
      if (kind === 'down' || kind === 'up') {
        out.btn = ev.btn === 1 || ev.btn === 2 ? ev.btn : 0;
      } else if (kind === 'wheel') {
        out.dx = Math.max(-1200, Math.min(1200, Math.round(Number(ev.dx) || 0)));
        out.dy = Math.max(-1200, Math.min(1200, Math.round(Number(ev.dy) || 0)));
      }
    } else if (kind === 'keydown' || kind === 'keyup') {
      const vk = Math.round(Number(ev.vk));
      if (!Number.isInteger(vk) || vk < 1 || vk > 254) return;
      out.vk = vk;
    } else if (kind === 'text') {
      const text = [...String(ev.text || '')].slice(0, 64).join('');
      if (!text) return;
      out.text = text;
    } else if (kind !== 'releaseAll') {
      return;
    }
    try { child.stdin.write(JSON.stringify(out) + '\n'); } catch {}
  });

  ipcMain.on('tide:overlay-update', (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    applyOverlayPayload(payload);
  });

  ipcMain.on('tide:set-close-behavior', (event, mode) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    closeBehavior = mode === 'quit' ? 'quit' : 'tray';
  });

  ipcMain.handle('tide:set-mic-hotkey', (event, accel) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    const next = typeof accel === 'string' && ALLOWED_MIC_HOTKEYS.has(accel) ? accel : '';
    if (micHotkey) {
      try { globalShortcut.unregister(micHotkey); } catch {}
      micHotkey = '';
    }
    if (!next) return true;
    try {
      const ok = globalShortcut.register(next, () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('mic:toggle'); } catch {}
        }
      });
      if (ok) micHotkey = next;
      return ok;
    } catch {
      return false;
    }
  });

  ipcMain.handle('tide:stage-overlay-set', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    if (!payload?.active) {
      destroyStageOverlayWindow();
      const wantOverlay = Boolean(lastOverlayPayload?.enabled && lastOverlayPayload?.joined && lastOverlayPayload?.members?.length);
      if (!wantOverlay && !rcActive && !audioLoopbackIsolated && !antiCheatBlocked && antiCheatTimer) {
        clearInterval(antiCheatTimer);
        antiCheatTimer = null;
      }
      return true;
    }
    const detected = await checkStrictAntiCheat();
    const changed = detected !== antiCheatBlocked;
    antiCheatBlocked = detected;
    antiCheatChecked = true;
    if (changed || detected) notifyAntiCheatChanged(detected);
    if (detected) {
      destroyStageOverlayWindow();
      return false;
    }
    const disp = resolveDisplayForRc(payload.sourceId || '', payload.displayId || '');
    const win = ensureStageOverlayWindow(disp);
    if (win && !win.isDestroyed() && !win.webContents.isLoading() && !win.isVisible()) {
      win.showInactive();
    }
    ensureAntiCheatPoll();
    return true;
  });

  ipcMain.on('tide:stage-overlay-draw', (event, data) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    if (antiCheatBlocked || !stageOverlayWindow || stageOverlayWindow.isDestroyed()) return;
    try { stageOverlayWindow.webContents.send('stage-overlay:draw', data); } catch {}
  });

  ipcMain.on('tide:stage-overlay-danmaku', (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    if (antiCheatBlocked || !stageOverlayWindow || stageOverlayWindow.isDestroyed()) return;
    try {
      const isObj = payload && typeof payload === 'object';
      stageOverlayWindow.webContents.send('stage-overlay:danmaku', {
        origin: SERVER_URL,
        name: isObj ? String(payload.name || '').slice(0, 24) : '',
        text: String(isObj ? payload.text : payload || '').slice(0, 80),
      });
    } catch {}
  });

  ipcMain.on('tide:rc-notify', (event, fromName) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    if (!Notification.isSupported()) return;
    try {
      const safeName = String(fromName || '房间成员').slice(0, 32);
      const n = new Notification({
        title: '星语 · 远程操控申请',
        body: `${safeName} 申请远程操控你的屏幕，点击返回星语处理`,
        icon: path.join(__dirname, 'icon.png'),
        silent: true, // renderer plays custom sfx.rcRequest() chime
      });
      n.on('click', () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          if (!mainWindow.isVisible()) mainWindow.show();
          mainWindow.focus();
        }
      });
      n.show();
    } catch {}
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
