const { app, BrowserWindow, Menu, Notification, Tray, desktopCapturer, globalShortcut, ipcMain, nativeImage, powerMonitor, screen, session, shell } = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const SERVER_URL = (process.env.TIDE_SERVER_URL || 'http://127.0.0.1:8790').replace(/\/$/, '');

// Strict anti-cheat & competitive game processes — ONLY active game/runtime processes (excludes always-on background services like vgc/ea/faceit services)
const STRICT_ANTICHEAT_PROCS = new Set([
  'sguard64.exe',
  'anticheatexpert.exe',
  'deltaforceclient-win64-shipping.exe',
  'valorant.exe',
  'valorant-win64-shipping.exe',
  'league of legends.exe',
  'easyanticheat.exe',
  'easyanticheat_eos.exe',
  'beclient_x64.exe',
  'beclient2.exe',
  'eaanticheat.gameservicelauncher.exe',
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
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });
}

let mainWindow = null;
let overlayWindow = null;
let stageOverlayWindow = null;
let stageOverlayTarget = null;
let lastOverlayOrigin = SERVER_URL;
let currentOverlayTheme = 'light';
let tray = null;
let closeBehavior = 'tray'; // 'tray' | 'quit'
let isQuitting = false;
let pendingCapture = null;
let antiCheatBlocked = false;
let antiCheatNotified = false;
let lastOverlayPayload = null;
let antiCheatTimer = null;
let antiCheatPolling = false;
let antiCheatChecked = false;
let antiCheatClearStreak = 0;
let acWatchProc = null;
let acWatchBuf = '';
let acWatchPending = null;
let acWatchReqSeq = 0;
let presenceEnabled = false;
let presenceTimer = null;
let lastPresenceKey = '';
let overlayPendingSend = false;
let rcHelper = null;
let rcActive = null; // { sourceId, displayId, display }
let rcShortcutRegistered = false;
let rcSetGen = 0;
let stageOverlayGen = 0;
const dyingHelpers = new Set();
const RC_EMERGENCY_SHORTCUT = 'CommandOrControl+Alt+Backspace';
let audioLoopbackProc = null;
let audioLoopbackIsolated = false;
let audioLoopbackGen = 0;
let micHotkey = '';
const ALLOWED_MIC_HOTKEYS = new Set(['', 'F8', 'F9', 'CommandOrControl+Alt+M', 'CommandOrControl+Shift+M']);

const ALLOWED_ORIGINS = new Set(['http://127.0.0.1:8790', 'http://localhost:8790']);
try { ALLOWED_ORIGINS.add(new URL(SERVER_URL).origin); } catch {}
function isTrustedUrl(rawUrl) {
  try { return ALLOWED_ORIGINS.has(new URL(String(rawUrl || '')).origin); } catch { return false; }
}

function getSenderOrigin(event) {
  try { return new URL(String(event?.senderFrame?.url || '')).origin; } catch { return SERVER_URL; }
}

app.on('before-quit', () => {
  isQuitting = true;
  stopPresencePoll();
  stopAntiCheatPoll();
  destroyOverlayWindow();
  destroyStageOverlayWindow();
  stopRcHelper(null);
  stopAudioLoopback();
  stopAcWatchProc();
  if (micHotkey) {
    try { globalShortcut.unregister(micHotkey); } catch {}
    micHotkey = '';
  }
});

app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch {}
  if (rcHelper && !rcHelper.killed && rcHelper.exitCode === null) {
    try { rcHelper.kill(); } catch {}
  }
  stopAudioLoopback();
  stopAcWatchProc();
  for (const child of dyingHelpers) {
    if (child && !child.killed && child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }
  dyingHelpers.clear();
});

function getAudioLoopbackPath() {
  const unpacked = path.join(__dirname.replace(/app\.asar([\\/]|$)/i, 'app.asar.unpacked$1'), 'audio-loopback.exe');
  if (fs.existsSync(unpacked)) return unpacked;
  // Never fall back inside app.asar (fs.existsSync is true but spawn always fails).
  if (/app\.asar([\\/]|$)/i.test(__dirname)) return null;
  return path.join(__dirname, 'audio-loopback.exe');
}

function stopAudioLoopback() {
  audioLoopbackGen++;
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
  if (/app\.asar([\\/]|$)/i.test(__dirname)) return null;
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
  if (!exePath || !fs.existsSync(exePath)) return null;
  const child = spawn(exePath, ['--parent-pid', String(process.pid)], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  if (child.stdin) child.stdin.on('error', () => {});
  child.on('exit', () => {
    dyingHelpers.delete(child);
    if (rcHelper === child) {
      rcHelper = null;
      if (rcActive) stopRcHelper('helper-error');
    }
  });
  child.on('error', () => {
    dyingHelpers.delete(child);
    if (rcHelper === child) {
      rcHelper = null;
      if (rcActive) stopRcHelper('helper-error');
    }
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
    dyingHelpers.add(child);
    try {
      child.stdin.write('{"kind":"releaseAll"}\n');
      child.stdin.end();
    } catch {}
    setTimeout(() => {
      try { if (child.exitCode === null) child.kill(); } catch {}
      dyingHelpers.delete(child);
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
  stageOverlayTarget = null;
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
    // Keep resizable: true so setBounds() updates width/height across mixed-DPI displays on Windows.
    resizable: true,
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
      sandbox: true,
    },
  });
  stageOverlayWindow.setBounds(b);
  stageOverlayWindow.setAlwaysOnTop(true, 'screen-saver');
  stageOverlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  stageOverlayWindow.setIgnoreMouseEvents(true);
  stageOverlayWindow.loadFile(path.join(__dirname, 'stage-overlay.html'));
  stageOverlayWindow.once('ready-to-show', () => {
    if (stageOverlayWindow && !stageOverlayWindow.isDestroyed() && !antiCheatBlocked) {
      try { stageOverlayWindow.setBounds(b); } catch {}
      stageOverlayWindow.showInactive();
    }
  });
  return stageOverlayWindow;
}

function getAcWatchPath() {
  const unpacked = path.join(__dirname.replace(/app\.asar([\\/]|$)/i, 'app.asar.unpacked$1'), 'ac-watch.exe');
  if (fs.existsSync(unpacked)) return unpacked;
  if (/app\.asar([\\/]|$)/i.test(__dirname)) return null;
  return path.join(__dirname, 'ac-watch.exe');
}

function stopAntiCheatPoll() {
  antiCheatPolling = false;
  if (antiCheatTimer) {
    clearTimeout(antiCheatTimer);
    antiCheatTimer = null;
  }
}

function stopPresencePoll() {
  presenceEnabled = false;
  lastPresenceKey = '';
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = null;
  }
}

function pollPresenceOnce() {
  if (!presenceEnabled || !mainWindow || mainWindow.isDestroyed()) return;
  const helper = ensureAcWatchProc();
  if (helper && helper.stdin && helper.stdin.writable) {
    try { helper.stdin.write('presence\n'); } catch {}
  }
}

function startPresencePoll() {
  presenceEnabled = true;
  if (!presenceTimer) {
    presenceTimer = setInterval(pollPresenceOnce, 5000);
  }
  pollPresenceOnce();
}

function stopAcWatchProc() {
  if (acWatchPending) {
    const p = acWatchPending;
    acWatchPending = null;
    clearTimeout(p.timer);
    p.resolve(null);
  }
  const child = acWatchProc;
  acWatchProc = null;
  acWatchBuf = '';
  if (child && !child.killed && child.exitCode === null) {
    dyingHelpers.add(child);
    try { child.stdin.write('quit\n'); child.stdin.end(); } catch {}
    setTimeout(() => {
      try { if (child.exitCode === null) child.kill(); } catch {}
      dyingHelpers.delete(child);
    }, 250);
  }
}

function ensureAcWatchProc() {
  if (acWatchProc && !acWatchProc.killed && acWatchProc.exitCode === null) return acWatchProc;
  const exePath = getAcWatchPath();
  if (!exePath || !fs.existsSync(exePath)) return null;
  try {
    const child = spawn(exePath, ['--parent-pid', String(process.pid)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    if (child.stdin) child.stdin.on('error', () => {});
    acWatchBuf = '';
    child.stdout.on('data', chunk => {
      if (acWatchProc !== child) return;
      acWatchBuf += chunk.toString('utf8');
      const lines = acWatchBuf.split(/\r?\n/);
      acWatchBuf = lines.pop() || '';
      for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith('P|')) {
          const parts = line.split('|');
          const idleSec = Number(parts[1]) || 0;
          const game = parts.slice(2).join('|').trim();
          const afk = idleSec >= 300;
          const key = `${afk ? 1 : 0}|${game}`;
          if (key !== lastPresenceKey) {
            lastPresenceKey = key;
            if (mainWindow && !mainWindow.isDestroyed()) {
              try { mainWindow.webContents.send('desktop:presence', { game, afk }); } catch {}
            }
          }
          continue;
        }
        if (line.startsWith('C|')) {
          const parts = line.split('|');
          const reqId = parts[1];
          const val = parts[2];
          if (acWatchPending && String(acWatchPending.id) === reqId) {
            const p = acWatchPending;
            acWatchPending = null;
            clearTimeout(p.timer);
            if (val === '1') p.resolve(true);
            else if (val === '0') p.resolve(false);
            else p.resolve(null);
          }
          continue;
        }
        if (acWatchPending && acWatchPending.id == null) {
          const p = acWatchPending;
          acWatchPending = null;
          clearTimeout(p.timer);
          if (line === '1') p.resolve(true);
          else if (line === '0') p.resolve(false);
          else p.resolve(null);
        }
      }
    });
    const onDead = () => {
      dyingHelpers.delete(child);
      if (acWatchProc === child) {
        acWatchProc = null;
        acWatchBuf = '';
        if (acWatchPending) {
          const p = acWatchPending;
          acWatchPending = null;
          clearTimeout(p.timer);
          p.resolve(null);
        }
      }
    };
    child.on('exit', onDead);
    child.on('error', onDead);
    acWatchProc = child;
    return child;
  } catch {
    return null;
  }
}

function checkStrictAntiCheatViaTasklist() {
  return new Promise(resolve => {
    execFile('tasklist', ['/FO', 'CSV', '/NH'], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      // Fail-safe: return null (indeterminate) on timeout/error so we never falsely unblock during an anti-cheat game.
      if (err || !stdout) { resolve(null); return; }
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

let antiCheatInFlight = null;
function checkStrictAntiCheat() {
  if (antiCheatInFlight) return antiCheatInFlight;
  const run = async () => {
    const helper = ensureAcWatchProc();
    if (helper && helper.stdin && helper.stdin.writable) {
      const reqId = ++acWatchReqSeq;
      const res = await new Promise(resolve => {
        const timer = setTimeout(() => {
          if (acWatchPending && acWatchPending.timer === timer) {
            acWatchPending = null;
            // Restart hung helper so late replies can never phase-shift future checks.
            stopAcWatchProc();
          }
          resolve(null);
        }, 2000);
        acWatchPending = { id: reqId, resolve, timer };
        try {
          helper.stdin.write(`check ${reqId}\n`);
        } catch {
          clearTimeout(timer);
          if (acWatchPending && acWatchPending.timer === timer) acWatchPending = null;
          resolve(null);
        }
      });
      if (res !== null) return res;
    }
    return checkStrictAntiCheatViaTasklist();
  };
  antiCheatInFlight = run().finally(() => { antiCheatInFlight = null; });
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
    <p id="retryHint" style="color:#60a5fa;margin-top:-6px">5 秒后自动重试连接...</p>
    <div class="row">
      <button class="primary" onclick="location.href='${safeUrl}'">立即重试</button>
      <button onclick="location.href='http://127.0.0.1:8790/'">连接本机备用</button>
    </div>
  </div><script>
    (function(){
      var sec = 5, el = document.getElementById('retryHint');
      var t = setInterval(function(){
        sec--;
        if (sec <= 0) { clearInterval(t); location.href = '${safeUrl}'; }
        else if (el) el.textContent = sec + ' 秒后自动重试连接...';
      }, 1000);
    })();
  </script></body></html>`;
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
      color: '#00000000',
      symbolColor: '#3B4B64',
      height: 56,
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
    rcSetGen++;
    stageOverlayGen++;
    stopPresencePoll();
    stopAntiCheatPoll();
    stopAcWatchProc();
    lastOverlayPayload = null;
    antiCheatChecked = false;
    antiCheatBlocked = false;
    antiCheatNotified = false;
    antiCheatClearStreak = 0;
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

  mainWindow.on('focus', syncOverlayVisibility);
  mainWindow.on('blur', syncOverlayVisibility);
  mainWindow.on('minimize', syncOverlayVisibility);
  mainWindow.on('restore', syncOverlayVisibility);
  mainWindow.on('hide', syncOverlayVisibility);
  mainWindow.on('show', syncOverlayVisibility);

  mainWindow.on('close', event => {
    if (!isQuitting && closeBehavior === 'tray' && tray && !tray.isDestroyed()) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    cleanupRendererSession();
    destroyOverlayWindow();
    destroyStageOverlayWindow();
    if (isQuitting || closeBehavior === 'quit' || !tray || tray.isDestroyed()) {
      if (process.platform !== 'darwin') app.quit();
    }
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
      {
        label: '静音 / 取消静音',
        click: () => {
          if (mainWindow && !mainWindow.isDestroyed()) {
            try { mainWindow.webContents.send('mic:toggle'); } catch {}
          }
        },
      },
      { type: 'separator' },
      { label: '完全退出星语', click: () => { isQuitting = true; app.quit(); } },
    ]));
  } catch {}
  return tray;
}

function computeOverlayBounds() {
  const wa = screen.getPrimaryDisplay().workArea;
  const h = Math.min(540, Math.max(220, wa.height - 40));
  const y = Math.min(wa.y + Math.round(wa.height * 0.18), wa.y + wa.height - h - 12);
  return { x: wa.x + 14, y: Math.max(wa.y + 8, y), width: 260, height: h };
}

function ensureOverlayWindow() {
  if (overlayWindow && !overlayWindow.isDestroyed()) return overlayWindow;
  const ob = computeOverlayBounds();
  overlayWindow = new BrowserWindow({
    width: ob.width,
    height: ob.height,
    x: ob.x,
    y: ob.y,
    transparent: true,
    frame: false,
    // Keep resizable: true so setBounds() handles mixed-DPI display changes cleanly on Windows.
    resizable: true,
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
      sandbox: true,
    },
  });
  overlayWindow.setAlwaysOnTop(true, 'screen-saver');
  overlayWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  overlayWindow.setIgnoreMouseEvents(true);
  overlayWindow.loadFile(path.join(__dirname, 'overlay.html'));
  return overlayWindow;
}

function shouldHideOverlayForForeground() {
  return Boolean(
    mainWindow &&
    !mainWindow.isDestroyed() &&
    mainWindow.isVisible() &&
    !mainWindow.isMinimized() &&
    mainWindow.isFocused()
  );
}

function syncOverlayVisibility() {
  if (!overlayWindow || overlayWindow.isDestroyed()) return;
  if (shouldHideOverlayForForeground() || antiCheatBlocked) {
    if (overlayWindow.isVisible()) overlayWindow.hide();
    return;
  }
  const latest = lastOverlayPayload;
  if (latest?.enabled && latest?.joined && Array.isArray(latest.members) && latest.members.length > 0) {
    if (!overlayWindow.isVisible()) {
      if (overlayWindow.webContents.isLoading()) {
        if (!overlayPendingSend) {
          overlayPendingSend = true;
          overlayWindow.webContents.once('did-finish-load', () => {
            overlayPendingSend = false;
            syncOverlayVisibility();
          });
        }
        return;
      }
      try {
        overlayWindow.webContents.send('overlay:data', {
          origin: lastOverlayOrigin || SERVER_URL,
          theme: currentOverlayTheme,
          members: latest.members,
        });
      } catch {}
      overlayWindow.showInactive();
    }
  }
}

if (gotSingleInstanceLock) app.whenReady().then(() => {
  // Use automatic DoH upgrade so corporate/campus/VPN DNS keeps working while ISP DNS falls back cleanly
  try {
    app.configureHostResolver({
      secureDnsMode: 'automatic',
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
      // Fail-closed: reject if frame URL is missing or untrusted.
      if (!isTrustedUrl(request?.frame?.url)) {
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
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true,
    });
    const selfMediaId = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getMediaSourceId() : '';
    const selfTitle = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getTitle() : '';
    const SELF_TITLES = new Set(['同频', '星语', '星語', '星语悬浮窗', '星语直播叠加层', '星语 · StarTalk', '星語 · StarTalk', 'StarTalk · Screen Room']);
    return sources
      .filter(s => s.name && s.id !== selfMediaId && s.name !== selfTitle && !SELF_TITLES.has(s.name))
      .map(s => ({
        id: s.id,
        displayId: s.display_id || '',
        name: s.name,
        kind: s.id.startsWith('screen:') ? 'screen' : 'window',
        thumbnail: s.thumbnail.isEmpty() ? '' : ('data:image/jpeg;base64,' + s.thumbnail.toJPEG(72).toString('base64')),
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
      antiCheatChecked = false;
      destroyOverlayWindow();
      maybeStopAntiCheatPoll();
      return;
    }

    if (!antiCheatChecked) {
      await checkAndApplyAntiCheat();
      if (!mainWindow || mainWindow.isDestroyed() || lastOverlayPayload !== payload) return;
    }

    ensureAntiCheatPoll();

    if (antiCheatBlocked) {
      destroyOverlayWindow();
      return;
    }

    const win = ensureOverlayWindow();
    if (shouldHideOverlayForForeground()) {
      if (win.isVisible()) win.hide();
      return;
    }
    const sendLatest = () => {
      overlayPendingSend = false;
      const latest = lastOverlayPayload;
      if (!win.isDestroyed() && !antiCheatBlocked && !shouldHideOverlayForForeground() && latest?.enabled && latest?.joined && latest.members?.length) {
        win.webContents.send('overlay:data', {
          origin: lastOverlayOrigin || SERVER_URL,
          theme: currentOverlayTheme,
          members: latest.members,
        });
        syncOverlayVisibility();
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

  // Single idempotent anti-cheat state machine used by all 6 IPC/poll entry points.
  function applyAntiCheatState(detected) {
    if (detected === null || detected === undefined) {
      // Indeterminate tasklist timeout/error: preserve current state and reset clear streak.
      antiCheatClearStreak = 0;
      return antiCheatBlocked;
    }
    antiCheatChecked = true;
    if (detected) {
      antiCheatClearStreak = 0;
      const changed = !antiCheatBlocked;
      antiCheatBlocked = true;
      // Unconditionally tear down every sensitive feature whenever anti-cheat is detected.
      destroyOverlayWindow();
      destroyStageOverlayWindow();
      if (rcActive || rcHelper) stopRcHelper('anticheat');
      if (audioLoopbackIsolated) {
        stopAudioLoopback();
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('audio:ended', 'anticheat'); } catch {}
        }
      }
      ensureAntiCheatPoll();
      if (changed || !antiCheatNotified) notifyAntiCheatChanged(true);
      return true;
    }
    // detected === false: require 2 consecutive clean checks before unblocking (prevents launcher handoff flicker).
    if (antiCheatBlocked) {
      antiCheatClearStreak += 1;
      if (antiCheatClearStreak < 2) return true;
      antiCheatClearStreak = 0;
      antiCheatBlocked = false;
      notifyAntiCheatChanged(false);
      if (lastOverlayPayload && mainWindow && !mainWindow.isDestroyed()) {
        applyOverlayPayload(lastOverlayPayload);
      }
    } else {
      antiCheatClearStreak = 0;
    }
    return false;
  }

  let antiCheatApplyFlight = null;
  function checkAndApplyAntiCheat() {
    if (antiCheatApplyFlight) return antiCheatApplyFlight;
    antiCheatApplyFlight = checkStrictAntiCheat()
      .then(detected => applyAntiCheatState(detected))
      .finally(() => { antiCheatApplyFlight = null; });
    return antiCheatApplyFlight;
  }

  function maybeStopAntiCheatPoll() {
    const wantOverlay = Boolean(lastOverlayPayload?.enabled && lastOverlayPayload?.joined && lastOverlayPayload?.members?.length);
    if (!wantOverlay && !rcActive && !audioLoopbackIsolated && !stageOverlayWindow && !antiCheatBlocked) {
      stopAntiCheatPoll();
      if (!presenceEnabled) stopAcWatchProc();
    }
  }

  function scheduleNextAntiCheatPoll() {
    if (!antiCheatPolling || antiCheatTimer) return;
    antiCheatTimer = setTimeout(async () => {
      antiCheatTimer = null;
      if (!antiCheatPolling || !mainWindow || mainWindow.isDestroyed()) {
        stopAntiCheatPoll();
        return;
      }
      await checkAndApplyAntiCheat();
      if (antiCheatPolling) scheduleNextAntiCheatPoll();
    }, antiCheatBlocked ? 6000 : 2500);
  }

  function ensureAntiCheatPoll() {
    if (antiCheatPolling) return;
    antiCheatPolling = true;
    scheduleNextAntiCheatPoll();
  }

  ipcMain.handle('tide:ac-status', async event => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    const blocked = await checkAndApplyAntiCheat();
    // Keep polling active whenever renderer queries AC status (e.g. starting screen share).
    ensureAntiCheatPoll();
    if (blocked) notifyAntiCheatChanged(true);
    return blocked;
  });

  ipcMain.on('tide:set-presence-enabled', (event, on) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    if (on) {
      startPresencePoll();
    } else {
      stopPresencePoll();
      maybeStopAntiCheatPoll();
    }
  });

  ipcMain.handle('tide:audio-loopback-stop', event => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    stopAudioLoopback();
    maybeStopAntiCheatPoll();
    return true;
  });

  ipcMain.handle('tide:audio-loopback-start', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return { ok: false, reason: 'untrusted' };
    stopAudioLoopback();
    const myGen = audioLoopbackGen;
    const exePath = getAudioLoopbackPath();
    if (!exePath || !fs.existsSync(exePath)) return { ok: false, reason: 'missing-helper' };

    const sourceId = String(payload?.sourceId || '');
    const isolateWindow = Boolean(payload?.isolateWindow);
    if (isolateWindow) {
      const blocked = await checkAndApplyAntiCheat();
      if (myGen !== audioLoopbackGen) return { ok: false, reason: 'cancelled' };
      if (blocked) {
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

    if (myGen !== audioLoopbackGen) return { ok: false, reason: 'cancelled' };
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

      const killSelf = () => {
        if (audioLoopbackProc === child) {
          stopAudioLoopback();
        } else if (!child.killed && child.exitCode === null) {
          try { child.kill(); } catch {}
        }
      };

      const finish = res => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!res.ok) killSelf();
        resolve(res);
      };

      const timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), 2500);

      child.stderr.on('data', data => {
        errBuf += data.toString('utf8');
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('READY ')) {
            if (audioLoopbackProc !== child) {
              finish({ ok: false, reason: 'cancelled' });
              return;
            }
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
          killSelf();
          return;
        }
        pcmCarry = pcmCarry.length ? Buffer.concat([pcmCarry, data]) : data;
        while (pcmCarry.length >= CHUNK_BYTES) {
          const slice = pcmCarry.subarray(0, CHUNK_BYTES);
          pcmCarry = pcmCarry.subarray(CHUNK_BYTES);
          try {
            mainWindow.webContents.send('audio:chunk', new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength));
          } catch {
            killSelf();
            return;
          }
        }
      });

      child.on('error', err => finish({ ok: false, reason: err?.message || 'spawn-error' }));
      child.on('exit', code => {
        const wasActive = audioLoopbackProc === child;
        if (wasActive) {
          audioLoopbackProc = null;
          audioLoopbackIsolated = false;
          maybeStopAntiCheatPoll();
        }
        const reason = code === 20 ? 'device-invalidated' : ('exit-' + code);
        if (!settled) {
          finish({ ok: false, reason });
        } else if (wasActive && mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.send('audio:ended', reason); } catch {}
        }
      });
    });
  });

  ipcMain.handle('tide:rc-set-active', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return { ok: false, reason: 'untrusted' };
    const gen = ++rcSetGen;
    if (!payload?.active) {
      stopRcHelper(null);
      maybeStopAntiCheatPoll();
      return { ok: true };
    }
    const blocked = await checkAndApplyAntiCheat();
    if (gen !== rcSetGen) return { ok: false, reason: 'cancelled' };
    if (blocked) {
      return { ok: false, reason: 'anticheat' };
    }
    const rcSourceId = String(payload.sourceId || '');
    const rcDisplayId = String(payload.displayId || '');
    rcActive = {
      sourceId: rcSourceId,
      displayId: rcDisplayId,
      display: resolveDisplayForRc(rcSourceId, rcDisplayId),
    };
    const child = startRcHelper();
    if (!child) {
      stopRcHelper(null);
      return { ok: false, reason: 'missing-helper' };
    }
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
    return { ok: true, shortcutRegistered: rcShortcutRegistered };
  });

  ipcMain.on('tide:rc-input', (event, ev) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    if (!rcActive || antiCheatBlocked || !ev || typeof ev !== 'object') return;
    // Never respawn rc-helper in the 60Hz input hot path; rely on tide:rc-set-active lifecycle.
    const child = rcHelper;
    if (!child || child.killed || child.exitCode !== null || !child.stdin || !child.stdin.writable) return;
    const kind = String(ev.kind || '');
    const out = { kind };
    if (kind === 'move' || kind === 'down' || kind === 'up' || kind === 'wheel') {
      const disp = rcActive.display || resolveDisplayForRc(rcActive.sourceId, rcActive.displayId);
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
    lastOverlayOrigin = getSenderOrigin(event);
    applyOverlayPayload(payload);
  });

  // Keep native min/max/close buttons & voice overlay colour-matched with the web theme (light / dark)
  ipcMain.on('tide:set-titlebar-theme', (event, theme) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    const dark = theme === 'dark';
    currentOverlayTheme = dark ? 'dark' : 'light';
    if (overlayWindow && !overlayWindow.isDestroyed() && overlayWindow.isVisible() && lastOverlayPayload?.members?.length) {
      try {
        overlayWindow.webContents.send('overlay:data', {
          origin: lastOverlayOrigin || SERVER_URL,
          theme: currentOverlayTheme,
          members: lastOverlayPayload.members,
        });
      } catch {}
    }
    if (!mainWindow || mainWindow.isDestroyed() || typeof mainWindow.setTitleBarOverlay !== 'function') return;
    try {
      mainWindow.setTitleBarOverlay({
        color: '#00000000',
        symbolColor: dark ? '#F2F3F5' : '#3B4B64',
        height: 56,
      });
    } catch {}
  });

  ipcMain.on('tide:set-close-behavior', (event, mode) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    closeBehavior = mode === 'quit' ? 'quit' : 'tray';
  });

  ipcMain.handle('tide:set-mic-hotkey', (event, accel) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    const next = typeof accel === 'string' && ALLOWED_MIC_HOTKEYS.has(accel) ? accel : '';
    const prev = micHotkey;
    if (prev) {
      try { globalShortcut.unregister(prev); } catch {}
      micHotkey = '';
    }
    if (!next) return true;
    const registerKey = key => globalShortcut.register(key, () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('mic:toggle'); } catch {}
      }
    });
    try {
      const ok = registerKey(next);
      if (ok) {
        micHotkey = next;
        return true;
      }
    } catch {}
    // Roll back to previous working hotkey if the new accelerator failed to register.
    if (prev) {
      try { if (registerKey(prev)) micHotkey = prev; } catch {}
    }
    return false;
  });

  ipcMain.handle('tide:stage-overlay-set', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    const gen = ++stageOverlayGen;
    if (!payload?.active) {
      destroyStageOverlayWindow();
      maybeStopAntiCheatPoll();
      return true;
    }
    const blocked = await checkAndApplyAntiCheat();
    if (gen !== stageOverlayGen) return false;
    if (blocked) {
      return false;
    }
    stageOverlayTarget = { sourceId: String(payload.sourceId || ''), displayId: String(payload.displayId || '') };
    const disp = resolveDisplayForRc(stageOverlayTarget.sourceId, stageOverlayTarget.displayId);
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
        origin: getSenderOrigin(event),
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

  const syncOverlayBoundsOnDisplayChange = () => {
    if (rcActive) {
      rcActive.display = resolveDisplayForRc(rcActive.sourceId, rcActive.displayId);
    }
    if (stageOverlayWindow && !stageOverlayWindow.isDestroyed() && stageOverlayTarget) {
      const disp = resolveDisplayForRc(stageOverlayTarget.sourceId, stageOverlayTarget.displayId);
      if (disp?.bounds) try { stageOverlayWindow.setBounds(disp.bounds); } catch {}
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      try {
        overlayWindow.setBounds(computeOverlayBounds());
      } catch {}
    }
  };
  screen.on('display-metrics-changed', syncOverlayBoundsOnDisplayChange);
  screen.on('display-removed', syncOverlayBoundsOnDisplayChange);
  screen.on('display-added', syncOverlayBoundsOnDisplayChange);

  const restoreOverlaysAfterWake = () => {
    if (antiCheatBlocked) return;
    if (stageOverlayWindow && !stageOverlayWindow.isDestroyed()) {
      try { stageOverlayWindow.setAlwaysOnTop(true, 'screen-saver'); } catch {}
    }
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      try { overlayWindow.setAlwaysOnTop(true, 'screen-saver'); } catch {}
      syncOverlayVisibility();
    }
  };
  powerMonitor.on('resume', restoreOverlaysAfterWake);
  powerMonitor.on('unlock-screen', restoreOverlaysAfterWake);

  createTray();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (isQuitting || closeBehavior === 'quit' || !tray || tray.isDestroyed()) {
    if (process.platform !== 'darwin') app.quit();
  }
});
