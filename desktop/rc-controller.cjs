'use strict';

// Strict display-pinned Remote Control controller for Electron main process.
// Enforces:
// 1. Exact display.id pinning (never silently falls back to primary/index on unknown or unplugged monitor).
// 2. Monotonic rcSetGen invalidation on EVERY stop reason (hotkey, helper-error, anticheat, display-removed, backpressure, pipe-error).
// 3. Bounded stdin backpressure queue: write(false) never re-sends accepted chunk, consecutive moves coalesce,
//    non-move events preserve order, overflow/timeout/EPIPE revoke immediately with priority releaseAll + end,
//    and old child drain/exit events never wake or disturb a newer session.
// 4. Graceful shutdown tracking so will-quit gives rc-helper a short bounded window to finish releaseAll.

const MAX_PENDING_INPUTS = 64;
const DRAIN_TIMEOUT_MS = 1000;
const GRACEFUL_KILL_MS = 300;
const PREV_EXIT_WAIT_MS = 400;
const RC_EMERGENCY_SHORTCUT = 'CommandOrControl+Alt+Backspace';

function resolveStrictRcDisplay(displays, sourceId, displayId) {
  if (!Array.isArray(displays) || !displays.length) return null;
  const targetId = String(displayId || '').trim();
  if (targetId) {
    return displays.find(d => d && String(d.id) === targetId) || null;
  }
  const src = String(sourceId || '').trim();
  if (src.startsWith('screen:')) {
    const parts = src.split(':');
    const idPart = String(parts[1] || '').trim();
    if (idPart) {
      return displays.find(d => d && String(d.id) === idPart) || null;
    }
  }
  return null;
}

function mapNormalizedToPhysicalPoint(display, screenApi, rawX, rawY) {
  if (!display || !display.bounds) return null;
  const nx = Number(rawX);
  const ny = Number(rawY);
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
  const cx = Math.max(0, Math.min(1, nx));
  const cy = Math.max(0, Math.min(1, ny));
  const b = display.bounds;
  const dipPt = {
    x: Math.round(b.x + cx * Math.max(1, b.width - 1)),
    y: Math.round(b.y + cy * Math.max(1, b.height - 1)),
  };
  return screenApi.dipToScreenPoint(dipPt);
}

function createRcController({
  screen,
  globalShortcut,
  spawnHelper,
  checkAndApplyAntiCheat,
  isAntiCheatBlocked,
  ensureAntiCheatPoll,
  maybeStopAntiCheatPoll,
  onRevoked,
  dyingHelpers = new Set(),
  maxPendingInputs = MAX_PENDING_INPUTS,
  drainTimeoutMs = DRAIN_TIMEOUT_MS,
  gracefulKillMs = GRACEFUL_KILL_MS,
  prevExitWaitMs = PREV_EXIT_WAIT_MS,
}) {
  let rcSetGen = 0;
  let rcSessionSeq = 0;
  let rcActive = null; // { sourceId, pinnedDisplayId, display, sessionId }
  let currentSession = null; // { sessionId, child, waitingDrain, pending, drainTimer, closed }
  let shortcutRegistered = false;
  const gracefulExiting = new Set();
  const trackedChildren = new Map(); // child -> { exited: boolean, exitResolvers: Set<Function> }

  function isChildExited(child) {
    if (!child) return true;
    const info = trackedChildren.get(child);
    if (info?.exited) return true;
    return child.exitCode !== null && child.exitCode !== undefined;
  }

  function markChildExited(child) {
    const info = trackedChildren.get(child);
    if (info && !info.exited) {
      info.exited = true;
      for (const fn of info.exitResolvers) {
        try { fn(true); } catch {}
      }
      info.exitResolvers.clear();
    }
    trackedChildren.delete(child);
    gracefulExiting.delete(child);
    dyingHelpers.delete(child);
  }

  function registerTrackedChild(child) {
    if (!child || trackedChildren.has(child)) return;
    const exited = child.exitCode !== null && child.exitCode !== undefined;
    const info = { exited, exitResolvers: new Set() };
    trackedChildren.set(child, info);
    if (exited) {
      markChildExited(child);
      return;
    }
    if (typeof child.once === 'function') {
      // Only 'exit' (NOT 'error' or 'killed') confirms the OS process actually terminated.
      child.once('exit', () => markChildExited(child));
    }
  }

  function waitForAllPreviousChildrenExit(maxWaitMs = prevExitWaitMs) {
    const alive = [...trackedChildren.keys()].filter(c => !isChildExited(c));
    if (!alive.length) return Promise.resolve(true);
    return new Promise(resolve => {
      let remaining = alive.length;
      let settled = false;
      const cleanups = [];
      const finish = ok => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const fn of cleanups) { try { fn(); } catch {} }
        resolve(ok);
      };
      const timer = setTimeout(() => {
        for (const c of alive) {
          if (!isChildExited(c)) {
            try { c.kill(); } catch {}
          }
        }
        finish(alive.every(c => isChildExited(c)));
      }, maxWaitMs);
      for (const c of alive) {
        if (isChildExited(c)) {
          remaining--;
          if (remaining <= 0) { finish(true); return; }
          continue;
        }
        const info = trackedChildren.get(c);
        if (!info) {
          remaining--;
          if (remaining <= 0) { finish(true); return; }
          continue;
        }
        let childDone = false;
        const onExit = () => {
          if (childDone) return;
          childDone = true;
          remaining--;
          if (remaining <= 0) finish(true);
        };
        info.exitResolvers.add(onExit);
        cleanups.push(() => info.exitResolvers.delete(onExit));
      }
    });
  }

  function unregisterShortcut() {
    if (shortcutRegistered) {
      try { globalShortcut.unregister(RC_EMERGENCY_SHORTCUT); } catch {}
      shortcutRegistered = false;
    }
  }

  function clearSessionTimers(sess) {
    if (!sess) return;
    if (sess.drainTimer) {
      clearTimeout(sess.drainTimer);
      sess.drainTimer = null;
    }
  }

  function retireChildSession(sess) {
    if (!sess || sess.closed) return;
    sess.closed = true;
    clearSessionTimers(sess);
    sess.pending.length = 0;
    sess.waitingDrain = false;
    const child = sess.child;
    if (!child || isChildExited(child)) return;

    dyingHelpers.add(child);
    gracefulExiting.add(child);
    let killTimer = null;
    const clearKillTimer = () => {
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    if (typeof child.once === 'function') {
      child.once('exit', clearKillTimer);
    }
    try {
      if (child.stdin && child.stdin.writable && !child.stdin.destroyed) {
        child.stdin.write('{"kind":"releaseAll"}\n');
        child.stdin.end();
      } else {
        try { child.kill(); } catch {}
      }
    } catch {
      try { child.kill(); } catch {}
    }
    killTimer = setTimeout(() => {
      killTimer = null;
      if (!isChildExited(child)) {
        try { child.kill(); } catch {}
      }
    }, gracefulKillMs);
    if (typeof killTimer?.unref === 'function') killTimer.unref();
  }

  function stop(notifyReason = null) {
    // Always bump generation on EVERY stop reason (including hotkey, helper-error, display-removed,
    // backpressure, pipe-error, anticheat) so any in-flight setActive await can never resurrect RC.
    rcSetGen++;
    const wasActive = Boolean(rcActive);
    rcActive = null;
    unregisterShortcut();
    const sess = currentSession;
    currentSession = null;
    if (sess) retireChildSession(sess);
    if (notifyReason !== 'anticheat') {
      try { maybeStopAntiCheatPoll?.(); } catch {}
    }
    if (notifyReason && wasActive) {
      try { onRevoked?.(notifyReason); } catch {}
    }
  }

  function armDrainTimer(sess) {
    if (!sess || sess.closed || currentSession !== sess) return;
    clearSessionTimers(sess);
    sess.drainTimer = setTimeout(() => {
      sess.drainTimer = null;
      if (sess.closed || currentSession !== sess) return;
      stop('backpressure');
    }, drainTimeoutMs);
  }

  function flushPending(sess) {
    if (!sess || sess.closed || currentSession !== sess) return;
    const stdin = sess.child?.stdin;
    if (!stdin || !stdin.writable || stdin.destroyed || stdin.writableEnded) {
      stop('pipe-error');
      return;
    }
    while (sess.pending.length > 0 && !sess.waitingDrain) {
      if (sess.closed || currentSession !== sess) return;
      const next = sess.pending.shift();
      let ok;
      try {
        ok = stdin.write(next.line);
      } catch {
        stop('pipe-error');
        return;
      }
      if (sess.closed || currentSession !== sess) return;
      if (!ok) {
        // Node.js Writable contract: write(false) means this line WAS buffered; never re-enqueue it!
        sess.waitingDrain = true;
        armDrainTimer(sess);
        return;
      }
    }
  }

  function startSession(sessionId) {
    if (currentSession && !currentSession.closed && !isChildExited(currentSession.child)) {
      return currentSession;
    }
    let child = null;
    try {
      child = spawnHelper();
    } catch {
      return null;
    }
    if (!child) return null;
    registerTrackedChild(child);
    const sess = {
      sessionId,
      child,
      waitingDrain: false,
      pending: [],
      drainTimer: null,
      closed: false,
    };
    currentSession = sess;

    if (child.stdin) {
      child.stdin.on('drain', () => {
        // Ignore stale drain events from retired/previous helpers so they can never wake a new session.
        if (sess.closed || currentSession !== sess) return;
        clearSessionTimers(sess);
        sess.waitingDrain = false;
        flushPending(sess);
      });
      child.stdin.on('error', () => {
        if (sess.closed || currentSession !== sess) return;
        stop('pipe-error');
      });
      child.stdin.on('close', () => {
        if (sess.closed || currentSession !== sess) return;
        stop('pipe-error');
      });
    }
    const onHelperExit = () => {
      if (sess.closed || currentSession !== sess) return;
      sess.closed = true;
      clearSessionTimers(sess);
      currentSession = null;
      if (rcActive) stop('helper-error');
    };
    const onHelperError = () => {
      // Spawn failure (no pid) never emits 'exit'; only clear tracking if no OS process was spawned.
      if (!child.pid) markChildExited(child);
      if (sess.closed || currentSession !== sess) return;
      stop('helper-error');
    };
    child.on('exit', onHelperExit);
    child.on('error', onHelperError);
    return sess;
  }

  async function setActive(payload) {
    if (!payload?.active) {
      if (payload && Object.prototype.hasOwnProperty.call(payload, 'sessionId')) {
        const sid = Number(payload.sessionId);
        if (!Number.isSafeInteger(sid) || sid <= 0) return { ok: false, reason: 'invalid-session' };
        if (!rcActive || rcActive.sessionId !== sid) return { ok: true, ignored: true };
      }
      stop(null);
      return { ok: true };
    }
    const gen = ++rcSetGen;
    const blocked = await checkAndApplyAntiCheat();
    if (gen !== rcSetGen) return { ok: false, reason: 'cancelled' };
    if (blocked || isAntiCheatBlocked?.()) return { ok: false, reason: 'anticheat' };

    // Revoke any active input and wait for every previous helper to confirm OS exit before
    // authorizing a new helper, so old releaseAll can never release keys held by the new session.
    if (rcActive || currentSession) {
      rcActive = null;
      const prev = currentSession;
      currentSession = null;
      if (prev) retireChildSession(prev);
    }
    const prevExited = await waitForAllPreviousChildrenExit(prevExitWaitMs);
    if (gen !== rcSetGen) return { ok: false, reason: 'cancelled' };
    if (!prevExited) {
      unregisterShortcut();
      try { maybeStopAntiCheatPoll?.(); } catch {}
      return { ok: false, reason: 'previous-helper-exiting' };
    }
    if (isAntiCheatBlocked?.()) {
      unregisterShortcut();
      try { maybeStopAntiCheatPoll?.(); } catch {}
      return { ok: false, reason: 'anticheat' };
    }

    const sourceId = String(payload.sourceId || '');
    const displayId = String(payload.displayId || '');
    const displays = screen.getAllDisplays();
    const matched = resolveStrictRcDisplay(displays, sourceId, displayId);
    if (!matched) {
      stop(null);
      return { ok: false, reason: 'display-not-found' };
    }

    const sessionId = ++rcSessionSeq;
    rcActive = {
      sourceId,
      pinnedDisplayId: String(matched.id),
      display: matched,
      sessionId,
    };
    const sess = startSession(sessionId);
    if (!sess) {
      stop(null);
      return { ok: false, reason: 'missing-helper' };
    }
    ensureAntiCheatPoll?.();
    if (!shortcutRegistered) {
      try {
        shortcutRegistered = Boolean(globalShortcut.register(RC_EMERGENCY_SHORTCUT, () => {
          stop('hotkey');
        }));
      } catch {
        shortcutRegistered = false;
      }
    }
    return { ok: true, sessionId, shortcutRegistered, pinnedDisplayId: rcActive.pinnedDisplayId };
  }

  function syncDisplay() {
    if (!rcActive) return;
    const displays = screen.getAllDisplays();
    const updated = displays.find(d => d && String(d.id) === rcActive.pinnedDisplayId) || null;
    if (!updated) {
      // Target monitor unplugged or disappeared: revoke immediately instead of redirecting to primary monitor!
      stop('display-removed');
      return;
    }
    rcActive.display = updated;
  }

  function sendInput(ev) {
    if (!rcActive || !ev || typeof ev !== 'object') return false;
    if (isAntiCheatBlocked?.()) {
      stop('anticheat');
      return false;
    }
    const sess = currentSession;
    if (!sess || sess.closed) return false;
    const child = sess.child;
    if (!child || isChildExited(child)) {
      stop('helper-error');
      return false;
    }
    if (!child.stdin || !child.stdin.writable || child.stdin.destroyed || child.stdin.writableEnded) {
      stop('pipe-error');
      return false;
    }

    const kind = String(ev.kind || '');
    const out = { kind };
    if (kind === 'move' || kind === 'down' || kind === 'up' || kind === 'wheel') {
      const phys = mapNormalizedToPhysicalPoint(rcActive.display, screen, ev.x, ev.y);
      if (!phys) return false;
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
      if (!Number.isInteger(vk) || vk < 1 || vk > 254) return false;
      out.vk = vk;
    } else if (kind === 'text') {
      const text = [...String(ev.text || '')].slice(0, 64).join('');
      if (!text) return false;
      out.text = text;
    } else if (kind !== 'releaseAll') {
      return false;
    }

    const line = JSON.stringify(out) + '\n';
    if (!sess.waitingDrain) {
      let ok;
      try {
        ok = child.stdin.write(line);
      } catch {
        stop('pipe-error');
        return false;
      }
      if (!ok) {
        if (sess.closed || currentSession !== sess) return false;
        sess.waitingDrain = true;
        armDrainTimer(sess);
      }
      return true;
    }

    // Backpressure active: coalesce ONLY consecutive 'move' events; keep key/button/wheel/text strictly ordered.
    const last = sess.pending[sess.pending.length - 1];
    if (kind === 'move' && last && last.kind === 'move') {
      last.line = line;
      return true;
    }
    if (sess.pending.length >= maxPendingInputs) {
      stop('backpressure');
      return false;
    }
    sess.pending.push({ kind, line });
    return true;
  }

  function hasPendingGracefulExit() {
    for (const child of gracefulExiting) {
      if (child && !isChildExited(child)) return true;
    }
    return false;
  }

  function waitForGracefulExit(maxWaitMs = 250) {
    const alive = [...gracefulExiting].filter(c => c && !isChildExited(c));
    if (!alive.length) return Promise.resolve();
    return new Promise(resolve => {
      let remaining = alive.length;
      let done = false;
      const cleanups = [];
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const fn of cleanups) { try { fn(); } catch {} }
        resolve();
      };
      const timer = setTimeout(() => {
        for (const c of alive) {
          if (!isChildExited(c)) {
            try { c.kill(); } catch {}
          }
          gracefulExiting.delete(c);
          dyingHelpers.delete(c);
        }
        finish();
      }, maxWaitMs);
      for (const c of alive) {
        let childEnded = false;
        const onEnd = () => {
          if (childEnded) return;
          childEnded = true;
          remaining--;
          if (remaining <= 0) finish();
        };
        const info = trackedChildren.get(c);
        if (info && !info.exited) {
          info.exitResolvers.add(onEnd);
          cleanups.push(() => info.exitResolvers.delete(onEnd));
        } else if (typeof c.once === 'function') {
          c.once('exit', onEnd);
          c.once('error', onEnd);
        } else {
          onEnd();
        }
      }
    });
  }

  return {
    setActive,
    stop,
    syncDisplay,
    sendInput,
    isActive: () => Boolean(rcActive),
    hasHelper: () => Boolean((currentSession && !currentSession.closed && !isChildExited(currentSession.child)) || hasPendingGracefulExit()),
    getPinnedDisplayId: () => rcActive?.pinnedDisplayId || '',
    getPendingCount: () => currentSession?.pending?.length || 0,
    hasPendingGracefulExit,
    waitForGracefulExit,
  };
}

module.exports = {
  createRcController,
  resolveStrictRcDisplay,
  mapNormalizedToPhysicalPoint,
  RC_EMERGENCY_SHORTCUT,
};
