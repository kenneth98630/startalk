const { app, BrowserWindow, Menu, Notification, Tray, desktopCapturer, globalShortcut, ipcMain, nativeImage, powerMonitor, screen, session, shell } = require('electron');
const { execFile, spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { createStageOverlayController } = require('./stage-overlay-controller.cjs');
const { createRcController } = require('./rc-controller.cjs');
const { createAudioLoopbackController } = require('./audio-loopback-controller.cjs');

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

// Use Chromium's default GPU blocklist & safe compositing (forcing ignore-gpu-blocklist /
// enable-zero-copy on Windows Electron 34 causes GPU/renderer black-screen crashes during
// fullscreen D3D11 game Alt+Tab and hardware H.264 MediaFoundation encoding).
// Fix Windows 11 WASAPI loopback "Could not start audio source" caused by Chromium audio utility sandbox
app.commandLine.appendSwitch('disable-features', 'AudioServiceSandbox,AudioServiceOutOfProcess');

let crashReloadTimer = null;
const crashReloadStamps = [];
const gpuCrashStamps = [];
let gpuHealthCheckInFlight = false;

function appendCrashLog(kind, details) {
  try {
    const logPath = path.join(app.getPath('userData'), 'crash.log');
    const line = [
      new Date().toISOString(),
      `v${app.getVersion()}`,
      String(kind || 'unknown'),
      `reason=${details?.reason || 'unknown'}`,
      `exitCode=${details?.exitCode ?? ''}`,
      details?.type ? `type=${details.type}` : '',
      details?.serviceName ? `service=${details.serviceName}` : '',
    ].filter(Boolean).join(' | ') + '\n';
    try {
      const st = fs.statSync(logPath);
      if (st.size > 32768) {
        const tail = fs.readFileSync(logPath, 'utf8').slice(-16384);
        fs.writeFileSync(logPath, tail, 'utf8');
      }
    } catch {}
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {}
}

function crashHtml(url, reason) {
  const safeReason = String(reason || 'unknown').replace(/[<>&"]/g, '');
  const safeUrl = String(url || '').replace(/[<>&"']/g, '');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    body{margin:0;height:100vh;display:grid;place-items:center;background:#0f1012;color:#ecedef;font:14px/1.6 "Segoe UI","Microsoft YaHei UI",sans-serif;-webkit-app-region:drag}
    .card{width:min(400px,90vw);padding:22px;border-radius:10px;border:1px solid #22252b;background:#131518;-webkit-app-region:no-drag}
    h1{margin:0 0 8px;font-size:16px}
    p{margin:0 0 14px;color:#8b909a;font-size:13px;word-break:break-all}
    .row{display:flex;gap:8px}
    button{height:36px;padding:0 14px;border-radius:6px;border:1px solid #2d3139;background:#1d2025;color:#ecedef;font:inherit;cursor:pointer}
    button.primary{background:#2563eb;border-color:#3875f6;color:#fff}
    button:hover{filter:brightness(1.1)}
  </style></head><body><div class="card">
    <h1>渲染进程多次异常中断</h1>
    <p>检测到显卡或渲染进程短时间内多次崩溃（${safeReason}），已暂停自动重载以防反复闪屏。</p>
    <div class="row">
      <button class="primary" onclick="location.href='${safeUrl}'">重新载入星语</button>
    </div>
  </div></body></html>`;
}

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
let stageOverlay = null;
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
let presenceGen = 0;
let lastPresenceScanAt = 0;
let acWatchSupportsScan = true;
let acWatchPendingPresence = null; // { child, gen, timer }
let acWatchProc = null;
let acWatchBuf = '';
let acWatchPending = null;
let acWatchReqSeq = 0;
let presenceEnabled = false;
let presenceTimer = null;
let lastPresenceKey = '';
let overlayPendingSend = false;
let rcController = null;
let rcQuitGraceDone = false;
const dyingHelpers = new Set();
let audioLoopbackController = null;
let micHotkey = '';
const ALLOWED_MIC_HOTKEYS = new Set(['', 'F8', 'F9', 'CommandOrControl+Alt+M', 'CommandOrControl+Shift+M']);

const ALLOWED_ORIGINS = new Set(['http://127.0.0.1:8790', 'http://localhost:8790']);
try { ALLOWED_ORIGINS.add(new URL(SERVER_URL).origin); } catch {}
function isTrustedUrl(rawUrl) {
  try { return ALLOWED_ORIGINS.has(new URL(String(rawUrl || '')).origin); } catch { return false; }
}

function isMainWindowMainFrame(event) {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  const wc = mainWindow.webContents;
  if (!wc || event?.sender !== wc) return false;
  if (wc.mainFrame && event?.senderFrame !== wc.mainFrame) return false;
  return isTrustedUrl(event?.senderFrame?.url);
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

app.on('will-quit', event => {
  if (!rcQuitGraceDone && rcController?.hasPendingGracefulExit?.()) {
    rcQuitGraceDone = true;
    event.preventDefault();
    rcController.waitForGracefulExit(250).finally(() => {
      app.quit();
    });
    return;
  }
  try { globalShortcut.unregisterAll(); } catch {}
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

function stopAudioLoopback(payload) {
  return audioLoopbackController ? audioLoopbackController.stop(payload) : false;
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

function stopRcHelper(notifyReason) {
  rcController?.stop(notifyReason);
}

function destroyOverlayWindow() {
  overlayPendingSend = false;
  if (overlayWindow && !overlayWindow.isDestroyed()) {
    overlayWindow.destroy();
  }
  overlayWindow = null;
}

function destroyStageOverlayWindow() {
  stageOverlay?.destroy();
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
  presenceGen++;
  lastPresenceKey = '';
  lastPresenceScanAt = 0;
  if (presenceTimer) {
    clearInterval(presenceTimer);
    presenceTimer = null;
  }
}

function applyPresenceSnapshot(idleSec, game, expectedGen = presenceGen) {
  if (!presenceEnabled || expectedGen !== presenceGen || !mainWindow || mainWindow.isDestroyed()) return;
  const afk = (Number(idleSec) || 0) >= 300;
  const cleanGame = String(game || '').trim();
  const key = `${afk ? 1 : 0}|${cleanGame}`;
  lastPresenceScanAt = Date.now();
  if (key !== lastPresenceKey) {
    lastPresenceKey = key;
    try { mainWindow.webContents.send('desktop:presence', { game: cleanGame, afk }); } catch {}
  }
}

function clearPendingPresence(child = null) {
  if (!acWatchPendingPresence) return;
  if (child && acWatchPendingPresence.child !== child) return;
  clearTimeout(acWatchPendingPresence.timer);
  acWatchPendingPresence = null;
}

function pollPresenceOnce() {
  if (!presenceEnabled || !mainWindow || mainWindow.isDestroyed()) return;
  // When AC polling is active and merged scan is supported, skip redundant full-process snapshots
  // if a scan is already in flight or updated presence within the last 4.5s.
  if (antiCheatPolling && acWatchSupportsScan) {
    if (antiCheatInFlight && acWatchPending?.cmd === 'scan') return;
    if (lastPresenceScanAt && (Date.now() - lastPresenceScanAt) < 4500) return;
  }
  const helper = ensureAcWatchProc();
  if (!helper || !helper.stdin || !helper.stdin.writable) return;
  // Single in-flight presence request per child: never overwrite an unconsumed older request,
  // so an off->on late P| reply is consumed & dropped instead of contaminating the new generation.
  if (acWatchPendingPresence && acWatchPendingPresence.child === helper) return;
  clearPendingPresence();
  const sentGen = presenceGen;
  const timer = setTimeout(() => {
    if (acWatchPendingPresence && acWatchPendingPresence.timer === timer) {
      const staleChild = acWatchPendingPresence.child;
      acWatchPendingPresence = null;
      // Retire the timed-out helper so an un-ID'd late P| reply can never phase-shift into a newer request on the same child.
      // Preserves antiCheatBlocked state; in-flight AC check resolves via tasklist fallback cleanly.
      if (acWatchProc === staleChild) {
        stopAcWatchProc();
      }
    }
  }, 2000);
  acWatchPendingPresence = { child: helper, gen: sentGen, timer };
  try {
    helper.stdin.write('presence\n');
  } catch {
    clearPendingPresence(helper);
  }
}

function startPresencePoll() {
  presenceEnabled = true;
  presenceGen++;
  if (!presenceTimer) {
    presenceTimer = setInterval(pollPresenceOnce, 5000);
  }
  pollPresenceOnce();
}

function stopAcWatchProc() {
  clearPendingPresence();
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
          const pendingP = (acWatchPendingPresence && acWatchPendingPresence.child === child)
            ? acWatchPendingPresence
            : null;
          if (pendingP) {
            clearTimeout(pendingP.timer);
            acWatchPendingPresence = null;
          }
          // Consume & discard late P| replies whose send-time generation no longer matches (e.g. off->on).
          if (!pendingP || !presenceEnabled || pendingP.gen !== presenceGen) continue;
          const parts = line.split('|');
          const idleSec = Number(parts[1]) || 0;
          const game = parts.slice(2).join('|').trim();
          applyPresenceSnapshot(idleSec, game, pendingP.gen);
          continue;
        }
        if (line.startsWith('S|')) {
          const parts = line.split('|');
          const reqId = parts[1];
          const val = parts[2];
          const idleSec = Number(parts[3]) || 0;
          const game = parts.slice(4).join('|').trim();
          if (acWatchPending && acWatchPending.child === child && acWatchPending.cmd === 'scan' && String(acWatchPending.id) === reqId) {
            const p = acWatchPending;
            acWatchPending = null;
            clearTimeout(p.timer);
            if (val === '1' || val === '0') {
              applyPresenceSnapshot(idleSec, game, p.presenceGen);
              p.resolve(val === '1');
            } else {
              p.resolve(null);
            }
          }
          continue;
        }
        if (line.startsWith('C|')) {
          const parts = line.split('|');
          const reqId = parts[1];
          const val = parts[2];
          if (acWatchPending && acWatchPending.child === child && acWatchPending.cmd === 'check' && String(acWatchPending.id) === reqId) {
            const p = acWatchPending;
            acWatchPending = null;
            clearTimeout(p.timer);
            if (val === '1') p.resolve(true);
            else if (val === '0') p.resolve(false);
            else p.resolve(null);
          }
          continue;
        }
        if (acWatchPending && acWatchPending.child === child && acWatchPending.id == null) {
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
        clearPendingPresence(child);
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
      const wantScan = Boolean(presenceEnabled && acWatchSupportsScan);
      const cmd = wantScan ? 'scan' : 'check';
      const reqId = ++acWatchReqSeq;
      const pGen = presenceGen;
      const res = await new Promise(resolve => {
        const timer = setTimeout(() => {
          if (acWatchPending && acWatchPending.timer === timer) {
            const timedOutCmd = acWatchPending.cmd;
            acWatchPending = null;
            // Remember legacy helper lacking 'scan' so we don't pay a 2s timeout on every poll.
            if (timedOutCmd === 'scan') acWatchSupportsScan = false;
            // Restart hung helper so late replies can never phase-shift future checks.
            stopAcWatchProc();
          }
          resolve(null);
        }, 2000);
        acWatchPending = { id: reqId, cmd, child: helper, presenceGen: pGen, resolve, timer };
        try {
          helper.stdin.write(`${cmd} ${reqId}\n`);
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

  const recoverFromCrash = (kind, details) => {
    appendCrashLog(kind, details);
    cleanupRendererSession();
    if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    const now = Date.now();
    while (crashReloadStamps.length && now - crashReloadStamps[0] > 60000) {
      crashReloadStamps.shift();
    }
    crashReloadStamps.push(now);
    clearTimeout(crashReloadTimer);
    if (crashReloadStamps.length > 3) {
      mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(crashHtml(SERVER_URL, details?.reason || kind)));
      return;
    }
    crashReloadTimer = setTimeout(() => {
      crashReloadTimer = null;
      if (isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
      const sep = SERVER_URL.includes('?') ? '&' : '?';
      mainWindow.loadURL(`${SERVER_URL}${sep}rejoin=1`);
    }, 600);
  };
  mainWindow.__recoverFromCrash = recoverFromCrash;

  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (isQuitting || details?.reason === 'clean-exit') {
      cleanupRendererSession();
      return;
    }
    recoverFromCrash('render-process-gone', details);
  });

  mainWindow.on('unresponsive', () => {
    appendCrashLog('window-unresponsive', { reason: 'unresponsive' });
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
    clearTimeout(crashReloadTimer);
    crashReloadTimer = null;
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
      if (rcController?.isActive?.() || rcController?.hasHelper?.()) stopRcHelper('anticheat');
      audioLoopbackController?.revokeForAntiCheat();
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
    if (!wantOverlay && !rcController?.isActive?.() && !audioLoopbackController?.isIsolatedActive?.() && !stageOverlay?.hasWindow?.() && !antiCheatBlocked) {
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

  audioLoopbackController = createAudioLoopbackController({
    hasHelper: () => {
      const exePath = getAudioLoopbackPath();
      return Boolean(exePath && fs.existsSync(exePath));
    },
    spawnHelper: args => {
      const exePath = getAudioLoopbackPath();
      if (!exePath || !fs.existsSync(exePath)) return null;
      return spawn(exePath, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
    checkAndApplyAntiCheat,
    isAntiCheatBlocked: () => antiCheatBlocked,
    ensureAntiCheatPoll,
    maybeStopAntiCheatPoll,
    onChunk: (chunk, sessionId) => {
      if (!mainWindow || mainWindow.isDestroyed()) return false;
      try {
        mainWindow.webContents.send('audio:chunk', chunk, sessionId);
        return true;
      } catch {
        return false;
      }
    },
    onEnded: (reason, sessionId) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try { mainWindow.webContents.send('audio:ended', reason, sessionId); } catch {}
    },
  });

  ipcMain.handle('tide:audio-loopback-stop', (event, payload) => {
    if (!isMainWindowMainFrame(event)) return false;
    return audioLoopbackController.stop(payload);
  });

  ipcMain.handle('tide:audio-loopback-start', async (event, payload) => {
    if (!isMainWindowMainFrame(event)) return { ok: false, reason: 'untrusted' };
    return audioLoopbackController.start(payload);
  });

  rcController = createRcController({
    screen,
    globalShortcut,
    spawnHelper: () => {
      const exePath = getRcHelperPath();
      if (!exePath || !fs.existsSync(exePath)) return null;
      return spawn(exePath, ['--parent-pid', String(process.pid)], {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      });
    },
    checkAndApplyAntiCheat,
    isAntiCheatBlocked: () => antiCheatBlocked,
    ensureAntiCheatPoll,
    maybeStopAntiCheatPoll,
    dyingHelpers,
    onRevoked: reason => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('rc:revoked', reason); } catch {}
      }
    },
  });

  ipcMain.handle('tide:rc-set-active', async (event, payload) => {
    if (!isMainWindowMainFrame(event)) return { ok: false, reason: 'untrusted' };
    return rcController.setActive(payload);
  });

  ipcMain.on('tide:rc-input', (event, ev) => {
    if (!isMainWindowMainFrame(event)) return;
    rcController.sendInput(ev);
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

  stageOverlay = createStageOverlayController({
    BrowserWindow,
    ipcMain,
    screen,
    preloadPath: path.join(__dirname, 'stage-overlay-preload.cjs'),
    htmlPath: path.join(__dirname, 'stage-overlay.html'),
    checkAndApplyAntiCheat,
    resolveDisplayForRc,
    isAntiCheatBlocked: () => antiCheatBlocked,
    ensureAntiCheatPoll,
    maybeStopAntiCheatPoll,
    onInvalidated: (requestId, sender) => {
      if (sender && !sender.isDestroyed()) {
        try { sender.send('stage-overlay:invalidated', requestId); } catch {}
      }
    },
    readyTimeoutMs: 3000,
  });

  ipcMain.handle('tide:stage-overlay-set', async (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return false;
    return stageOverlay.set(payload, event?.sender || null);
  });

  ipcMain.on('tide:stage-overlay-draw', (event, data) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    stageOverlay.sendDraw(data);
  });

  ipcMain.on('tide:stage-overlay-danmaku', (event, payload) => {
    if (!isTrustedUrl(event?.senderFrame?.url)) return;
    const isObj = payload && typeof payload === 'object';
    stageOverlay.sendDanmaku({
      origin: getSenderOrigin(event),
      name: isObj ? String(payload.name || '').slice(0, 24) : '',
      text: String(isObj ? payload.text : payload || '').slice(0, 80),
    });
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
    rcController?.syncDisplay();
    stageOverlay?.syncBounds();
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
    stageOverlay?.restoreAfterWake();
    if (overlayWindow && !overlayWindow.isDestroyed()) {
      try { overlayWindow.setAlwaysOnTop(true, 'screen-saver'); } catch {}
      syncOverlayVisibility();
    }
  };
  powerMonitor.on('resume', restoreOverlaysAfterWake);
  powerMonitor.on('unlock-screen', restoreOverlaysAfterWake);

  app.on('child-process-gone', (_event, details) => {
    if (isQuitting || !details || details.reason === 'clean-exit') return;
    if (details.type !== 'GPU') return;
    appendCrashLog('gpu-process-gone', details);
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.webContents.isCrashed()) {
      mainWindow.__recoverFromCrash?.('gpu-process-gone', details);
      return;
    }
    const now = Date.now();
    while (gpuCrashStamps.length && now - gpuCrashStamps[0] > 30000) {
      gpuCrashStamps.shift();
    }
    gpuCrashStamps.push(now);
    if (gpuCrashStamps.length >= 3) {
      mainWindow.__recoverFromCrash?.('gpu-crash-loop', details);
      return;
    }
    if (gpuHealthCheckInFlight) return;
    gpuHealthCheckInFlight = true;
    setTimeout(() => {
      if (isQuitting || !mainWindow || mainWindow.isDestroyed()) {
        gpuHealthCheckInFlight = false;
        return;
      }
      Promise.race([
        mainWindow.webContents.executeJavaScript('1', true),
        new Promise((_, reject) => setTimeout(() => reject(new Error('gpu-probe-timeout')), 2500)),
      ]).then(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          try { mainWindow.webContents.invalidate(); } catch {}
        }
      }).catch(() => {
        if (!isQuitting && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.__recoverFromCrash?.('gpu-renderer-frozen', details);
        }
      }).finally(() => {
        gpuHealthCheckInFlight = false;
      });
    }, 450);
  });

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
