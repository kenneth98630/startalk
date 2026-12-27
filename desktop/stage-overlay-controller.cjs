'use strict';

// Deterministic per-window lifecycle controller for the transparent full-screen
// stage overlay (live draw + danmaku). Ensures callers only see `true` after
// stage-overlay.html has registered its IPC listeners, prevents stale closures
// or rapid stop/start races from mutating a newer window, and emits a single
// scoped invalidation notice if an already-ready window crashes or fails to send.
function createStageOverlayController({
  BrowserWindow,
  ipcMain,
  screen,
  preloadPath,
  htmlPath,
  checkAndApplyAntiCheat,
  resolveDisplayForRc,
  isAntiCheatBlocked,
  ensureAntiCheatPoll,
  maybeStopAntiCheatPoll,
  onInvalidated = null,
  readyTimeoutMs = 3000,
}) {
  let winRef = null;
  let stateRef = null;
  let targetRef = null;
  let gen = 0;

  function removeListenerSafe(emitter, event, fn) {
    if (!emitter || !fn) return;
    try {
      if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
      else if (typeof emitter.off === 'function') emitter.off(event, fn);
    } catch {}
  }

  function destroy() {
    gen++;
    targetRef = null;
    const prevState = stateRef;
    const prevWin = winRef;
    stateRef = null;
    winRef = null;
    if (prevState) prevState.dispose();
    if (prevWin && !prevWin.isDestroyed()) {
      try { prevWin.destroy(); } catch {}
    }
  }

  function ensureWindow(disp) {
    const b = disp?.bounds || screen.getPrimaryDisplay().bounds;
    if (winRef && !winRef.isDestroyed() && stateRef && stateRef.win === winRef) {
      stateRef.bounds = b;
      try { winRef.setBounds(b); } catch {}
      return stateRef;
    }

    if (stateRef) {
      const stale = stateRef;
      stateRef = null;
      stale.dispose();
    }
    if (winRef && !winRef.isDestroyed()) {
      const staleWin = winRef;
      winRef = null;
      try { staleWin.destroy(); } catch {}
    }

    const win = new BrowserWindow({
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
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    const wc = win.webContents;
    winRef = win;

    let resolveReady;
    const promise = new Promise(resolve => { resolveReady = resolve; });

    const state = {
      win,
      wc,
      bounds: b,
      ready: false,
      wasReady: false,
      settled: false,
      disposed: false,
      requestId: 0,
      requester: null,
      invalidatedSent: false,
      promise,
      dispose: null,
      invalidateOnSendFailure: null,
    };
    stateRef = state;

    let timer = null;

    const cleanupLoadListeners = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      removeListenerSafe(ipcMain, 'tide:stage-overlay-ready', onReadyIpc);
      removeListenerSafe(wc, 'did-fail-load', onDidFailLoad);
    };

    const cleanupLifetimeListeners = () => {
      removeListenerSafe(wc, 'render-process-gone', onRenderGone);
      removeListenerSafe(wc, 'destroyed', onDestroyed);
      removeListenerSafe(win, 'closed', onClosed);
    };

    const notifyInvalidatedOnce = () => {
      if (state.invalidatedSent || !state.wasReady || state.disposed) return;
      state.invalidatedSent = true;
      if (onInvalidated && state.requestId) {
        try { onInvalidated(state.requestId, state.requester); } catch {}
      }
    };

    const settle = ok => {
      if (state.settled) return;
      state.settled = true;
      cleanupLoadListeners();
      const stillOwned = winRef === win && stateRef === state && !win.isDestroyed() && !isAntiCheatBlocked();
      if (ok && stillOwned) {
        state.ready = true;
        state.wasReady = true;
        try { win.setBounds(state.bounds); } catch {}
        if (!win.isVisible()) {
          try { win.showInactive(); } catch {}
        }
        resolveReady(true);
        return;
      }
      state.ready = false;
      cleanupLifetimeListeners();
      if (stateRef === state) stateRef = null;
      if (winRef === win) {
        winRef = null;
        targetRef = null;
      }
      if (!win.isDestroyed()) {
        try { win.destroy(); } catch {}
      }
      try { maybeStopAntiCheatPoll(); } catch {}
      resolveReady(false);
    };

    const onReadyIpc = event => {
      if (event?.sender !== wc) return;
      settle(true);
    };

    const onDidFailLoad = (_ev, _code, _desc, _url, isMainFrame) => {
      if (isMainFrame === false) return;
      settle(false);
    };

    const handleTerminal = shouldDestroy => {
      const wasActiveReady = Boolean(state.ready && state.wasReady && !state.disposed);
      state.ready = false;
      cleanupLoadListeners();
      cleanupLifetimeListeners();
      if (stateRef === state) stateRef = null;
      if (winRef === win) {
        winRef = null;
        targetRef = null;
      }
      if (!state.settled) {
        state.settled = true;
        resolveReady(false);
      }
      if (shouldDestroy && !win.isDestroyed()) {
        try { win.destroy(); } catch {}
      }
      try { maybeStopAntiCheatPoll(); } catch {}
      if (wasActiveReady) notifyInvalidatedOnce();
    };

    const onRenderGone = () => handleTerminal(true);
    const onClosed = () => handleTerminal(false);
    const onDestroyed = () => handleTerminal(false);

    state.invalidateOnSendFailure = () => handleTerminal(true);

    state.dispose = () => {
      if (state.disposed) return;
      state.disposed = true;
      state.ready = false;
      cleanupLoadListeners();
      cleanupLifetimeListeners();
      if (!state.settled) {
        state.settled = true;
        resolveReady(false);
      }
    };

    // Attach EVERY listener BEFORE calling loadFile() so fast synchronous/early events are never missed.
    // Deliberately do NOT auto-show on `ready-to-show` before explicit ready ACK.
    ipcMain.on('tide:stage-overlay-ready', onReadyIpc);
    wc.on('did-fail-load', onDidFailLoad);
    wc.on('render-process-gone', onRenderGone);
    wc.once('destroyed', onDestroyed);
    win.once('closed', onClosed);
    timer = setTimeout(() => settle(false), readyTimeoutMs);

    try { win.setBounds(b); } catch {}
    try { win.setAlwaysOnTop(true, 'screen-saver'); } catch {}
    try { win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch {}
    try { win.setIgnoreMouseEvents(true); } catch {}
    try {
      Promise.resolve(win.loadFile(htmlPath)).catch(() => settle(false));
    } catch {
      settle(false);
    }

    return state;
  }

  async function set(payload, requester = null) {
    const myGen = ++gen;
    if (!payload?.active) {
      destroy();
      maybeStopAntiCheatPoll();
      return true;
    }
    const reqId = Number(payload.requestId) || 0;
    const blocked = await checkAndApplyAntiCheat();
    if (myGen !== gen || blocked || isAntiCheatBlocked()) {
      return false;
    }
    const nextTarget = {
      sourceId: String(payload.sourceId || ''),
      displayId: String(payload.displayId || ''),
    };
    targetRef = nextTarget;
    const disp = resolveDisplayForRc(nextTarget.sourceId, nextTarget.displayId);
    const state = ensureWindow(disp);
    const win = state.win;
    state.requestId = reqId;
    state.requester = requester;
    state.invalidatedSent = false;
    const ok = state.ready ? true : await state.promise;
    if (
      !ok ||
      myGen !== gen ||
      winRef !== win ||
      stateRef !== state ||
      !state.ready ||
      !win ||
      win.isDestroyed() ||
      isAntiCheatBlocked() ||
      !targetRef ||
      targetRef.sourceId !== nextTarget.sourceId ||
      targetRef.displayId !== nextTarget.displayId
    ) {
      return false;
    }
    state.requestId = reqId;
    state.requester = requester;
    state.invalidatedSent = false;
    try { win.setBounds(state.bounds); } catch {}
    if (!win.isVisible()) {
      try { win.showInactive(); } catch {}
    }
    ensureAntiCheatPoll();
    return true;
  }

  function isReady() {
    return Boolean(
      !isAntiCheatBlocked() &&
      winRef &&
      !winRef.isDestroyed() &&
      stateRef &&
      stateRef.win === winRef &&
      stateRef.ready
    );
  }

  function sendToOverlay(channel, payload) {
    if (isAntiCheatBlocked()) return false;
    if (!stateRef || stateRef.win !== winRef || !stateRef.ready) return false;
    if (!winRef || winRef.isDestroyed()) {
      stateRef.invalidateOnSendFailure?.();
      return false;
    }
    try {
      winRef.webContents.send(channel, payload);
      return true;
    } catch {
      stateRef.invalidateOnSendFailure?.();
      return false;
    }
  }

  function sendDraw(data) {
    return sendToOverlay('stage-overlay:draw', data);
  }

  function sendDanmaku(payload) {
    return sendToOverlay('stage-overlay:danmaku', payload);
  }

  function syncBounds() {
    if (!winRef || winRef.isDestroyed() || !targetRef) return;
    const disp = resolveDisplayForRc(targetRef.sourceId, targetRef.displayId);
    if (disp?.bounds) {
      if (stateRef && stateRef.win === winRef) stateRef.bounds = disp.bounds;
      try { winRef.setBounds(disp.bounds); } catch {}
    }
  }

  function restoreAfterWake() {
    if (isAntiCheatBlocked() || !winRef || winRef.isDestroyed()) return;
    try { winRef.setAlwaysOnTop(true, 'screen-saver'); } catch {}
  }

  return {
    set,
    destroy,
    sendDraw,
    sendDanmaku,
    syncBounds,
    restoreAfterWake,
    isReady,
    hasWindow: () => Boolean(winRef && !winRef.isDestroyed()),
    getWindow: () => winRef,
  };
}

module.exports = { createStageOverlayController };
