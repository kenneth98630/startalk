'use strict';

const DEFAULT_CHUNK_BYTES = 1920; // 10ms @ 48kHz stereo 16-bit PCM (exact WASAPI period)
const DEFAULT_READY_TIMEOUT_MS = 2500;

function createAudioLoopbackController(deps) {
  const {
    spawnHelper,
    hasHelper,
    checkAndApplyAntiCheat,
    isAntiCheatBlocked,
    ensureAntiCheatPoll,
    maybeStopAntiCheatPoll,
    onChunk,
    onEnded,
    chunkBytes = DEFAULT_CHUNK_BYTES,
    readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS,
    exitTimeoutMs = 800,
  } = deps;

  let sessionSeq = 0;
  let startGen = 0;
  let current = null; // { sessionId, child, isolated, ready, settled, finish, timer, pcmCarry }
  let pendingIsolatedGen = 0; // non-zero while an isolated start is awaiting AC/spawn before child is created
  let retryableEndedSessionId = null; // ONLY set on unexpected code===20 device-invalidated of the active session

  // kill() requests termination. WASAPI is not free until the Windows process actually exits.
  let retiring = null;
  function retireChild(child) {
    if (!child || child.exitCode != null || child.signalCode != null || retiring?.child === child) return;
    const waiters = new Set();
    retiring = { child, waiters };
    const done = () => {
      child.removeListener('exit', done);
      child.removeListener('close', done);
      if (retiring?.child === child) retiring = null;
      for (const wake of waiters) wake(true);
    };
    child.once('exit', done);
    child.once('close', done);
    killChild(child);
  }

  function waitForRelease(prev) {
    return new Promise(resolve => {
      const wake = ok => {
        clearTimeout(timer);
        prev.waiters.delete(wake);
        resolve(ok);
      };
      const timer = setTimeout(() => wake(false), exitTimeoutMs);
      prev.waiters.add(wake);
    });
  }

  function killChild(child) {
    if (!child || child.killed || child.exitCode !== null) return;
    try { child.kill(); } catch {}
  }

  function clearCurrentSession(reasonForPending = 'cancelled') {
    startGen++;
    pendingIsolatedGen = 0;
    const prev = current;
    current = null;
    if (prev) {
      if (prev.timer) { clearTimeout(prev.timer); prev.timer = null; }
      prev.pcmCarry = Buffer.alloc(0);
      if (!prev.settled && prev.finish) {
        prev.finish({ ok: false, reason: reasonForPending });
      }
      retireChild(prev.child);
    }
    return prev;
  }

  /**
   * Stop loopback.
   * - Legacy no-arg call (`payload === undefined`): stops whatever is active.
   * - Scoped call (`{ sessionId: N }` or number `N`): ONLY stops if `sessionId` matches current session
   *   (and clears retry eligibility if matching); empty object `{}` or invalid/mismatched ID NEVER degrades to stop-all!
   */
  function stop(payload) {
    if (payload === undefined) {
      retryableEndedSessionId = null;
      clearCurrentSession('cancelled');
      try { maybeStopAntiCheatPoll?.(); } catch {}
      return true;
    }
    const sid = (typeof payload === 'number')
      ? payload
      : (payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'sessionId'))
        ? Number(payload.sessionId)
        : NaN;
    if (!Number.isSafeInteger(sid) || sid <= 0) {
      return false;
    }
    if (retryableEndedSessionId === sid) {
      retryableEndedSessionId = null;
    }
    if (!current || current.sessionId !== sid) {
      return false;
    }
    retryableEndedSessionId = null;
    clearCurrentSession('cancelled');
    try { maybeStopAntiCheatPoll?.(); } catch {}
    return true;
  }

  /**
   * Called by main process when anti-cheat is detected.
   * Tears down both active AND pending isolated loopback sessions, clears retry eligibility,
   * and notifies renderer with the exact sessionId if an isolated session was already ready.
   */
  function revokeForAntiCheat() {
    retryableEndedSessionId = null;
    const hadPendingIsolated = pendingIsolatedGen !== 0;
    const prev = current;
    if (!hadPendingIsolated && !(prev && prev.isolated)) return false;
    const prevSid = prev?.sessionId ?? null;
    const wasReady = Boolean(prev?.ready);
    clearCurrentSession('anticheat');
    if (wasReady && prevSid !== null) {
      try { onEnded?.('anticheat', prevSid); } catch {}
    }
    return true;
  }

  async function start(payload) {
    if (!hasHelper?.()) return { ok: false, reason: 'missing-helper' };

    const sourceId = String(payload?.sourceId || '');
    const isolateWindow = Boolean(payload?.isolateWindow);
    const hasExpectedPrev = Boolean(payload && typeof payload === 'object' && Object.prototype.hasOwnProperty.call(payload, 'expectedPreviousId') && payload.expectedPreviousId !== undefined && payload.expectedPreviousId !== null);

    // Retry path: validate expectedPreviousId BEFORE stopping any live child!
    // Prevents a stale retry for session A from ever killing newly started session B.
    if (hasExpectedPrev) {
      const expected = Number(payload.expectedPreviousId);
      if (!Number.isSafeInteger(expected) || expected <= 0 || current || retryableEndedSessionId !== expected) {
        return { ok: false, reason: 'stale-retry' };
      }
      // Consume retry ticket immediately so concurrent duplicate retries cannot both proceed.
      retryableEndedSessionId = null;
    } else {
      // Fresh start clears any previous retry eligibility and tears down any prior session.
      retryableEndedSessionId = null;
      clearCurrentSession('cancelled');
    }

    const myGen = ++startGen;
    const winMatch = isolateWindow ? sourceId.match(/^window:(\d+):/) : null;
    if (isolateWindow && !winMatch) {
      return { ok: false, reason: 'invalid-window' };
    }

    if (isolateWindow) {
      // Isolated mode is subject to anti-cheat enforcement from the pending phase onward.
      pendingIsolatedGen = myGen;
      ensureAntiCheatPoll?.();
      let blocked;
      try { blocked = await checkAndApplyAntiCheat(); }
      catch { blocked = true; }
      if (myGen !== startGen) {
        if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;
        return { ok: false, reason: 'cancelled' };
      }
      if (blocked || isAntiCheatBlocked?.()) {
        if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;
        try { maybeStopAntiCheatPoll?.(); } catch {}
        return { ok: false, reason: 'anticheat' };
      }
    }

    if (retiring) {
      const released = await waitForRelease(retiring);
      if (myGen !== startGen) return { ok: false, reason: 'cancelled' };
      if (!released || (isolateWindow && isAntiCheatBlocked?.())) {
        if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;
        try { maybeStopAntiCheatPoll?.(); } catch {}
        return { ok: false, reason: released ? 'anticheat' : 'previous-helper-exiting' };
      }
    }

    const args = winMatch
      ? ['--hwnd', winMatch[1], '--parent-pid', String(process.pid), '--mode', 'include']
      : ['--pid', String(process.pid), '--parent-pid', String(process.pid), '--mode', 'exclude'];

    if (myGen !== startGen) {
      if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;
      return { ok: false, reason: 'cancelled' };
    }

    const sessionId = ++sessionSeq;
    let child = null;
    try {
      child = spawnHelper(args);
    } catch (err) {
      if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;
      try { maybeStopAntiCheatPoll?.(); } catch {}
      return { ok: false, reason: err?.message || 'spawn-error' };
    }
    if (!child) {
      if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;
      try { maybeStopAntiCheatPoll?.(); } catch {}
      return { ok: false, reason: 'missing-helper' };
    }

    return new Promise(resolve => {
      let errBuf = '';
      const sess = {
        sessionId,
        child,
        isolated: Boolean(winMatch),
        ready: false,
        settled: false,
        timer: null,
        pcmCarry: Buffer.alloc(0),
        finish: null,
      };
      current = sess;
      if (pendingIsolatedGen === myGen) pendingIsolatedGen = 0;

      const killSelf = () => {
        if (current === sess) {
          current = null;
          try { maybeStopAntiCheatPoll?.(); } catch {}
        }
        sess.pcmCarry = Buffer.alloc(0);
        retireChild(child);
      };

      const finish = res => {
        if (sess.settled) return;
        sess.settled = true;
        if (sess.timer) { clearTimeout(sess.timer); sess.timer = null; }
        if (!res.ok) killSelf();
        resolve(res);
      };
      sess.finish = finish;
      const pipeFailed = () => {
        if (current !== sess) return;
        if (!sess.ready) return finish({ ok: false, reason: 'pipe-error' });
        killSelf();
        try { onEnded?.('pipe-error', sessionId); } catch {}
      };
      child.stdout?.on('error', pipeFailed);
      child.stderr?.on('error', pipeFailed);

      sess.timer = setTimeout(() => finish({ ok: false, reason: 'timeout' }), readyTimeoutMs);

      child.stderr?.on('data', data => {
        errBuf += data.toString('utf8');
        const lines = errBuf.split(/\r?\n/);
        errBuf = lines.pop() || '';
        for (const line of lines) {
          if (line.startsWith('READY ')) {
            if (current !== sess) {
              finish({ ok: false, reason: 'cancelled' });
              return;
            }
            // Re-verify anti-cheat right before declaring isolated READY (never falls back to system loopback).
            if (sess.isolated && isAntiCheatBlocked?.()) {
              finish({ ok: false, reason: 'anticheat' });
              return;
            }
            sess.ready = true;
            if (sess.isolated) ensureAntiCheatPoll?.();
            finish({
              ok: true,
              sessionId,
              sampleRate: 48000,
              channels: 2,
              mode: winMatch ? 'include' : 'exclude',
            });
          } else if (line.startsWith('ERROR ')) {
            finish({ ok: false, reason: line.slice(6).trim() || 'helper-error' });
          }
        }
      });

      child.stdout?.on('data', data => {
        if (current !== sess) {
          killChild(child);
          return;
        }
        sess.pcmCarry = sess.pcmCarry.length ? Buffer.concat([sess.pcmCarry, data]) : data;
        while (sess.pcmCarry.length >= chunkBytes) {
          const slice = sess.pcmCarry.subarray(0, chunkBytes);
          sess.pcmCarry = sess.pcmCarry.subarray(chunkBytes);
          try {
            if (onChunk?.(new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength), sessionId) === false) return pipeFailed();
          } catch { return pipeFailed(); }
        }
      });

      child.on('error', err => {
        if (sess.ready) pipeFailed();
        else finish({ ok: false, reason: err?.message || 'spawn-error' });
      });
      child.on('exit', code => {
        const wasCurrent = current === sess;
        if (wasCurrent) {
          current = null;
          sess.pcmCarry = Buffer.alloc(0);
          try { maybeStopAntiCheatPoll?.(); } catch {}
        }
        const reason = code === 20 ? 'device-invalidated' : ('exit-' + code);
        if (!sess.settled) {
          finish({ ok: false, reason });
        } else if (wasCurrent) {
          if (code === 20) {
            retryableEndedSessionId = sessionId;
          }
          try { onEnded?.(reason, sessionId); } catch {}
        }
      });
    });
  }

  return {
    start,
    stop,
    revokeForAntiCheat,
    isIsolatedActive: () => Boolean(pendingIsolatedGen !== 0 || (current && current.isolated)),
    getActiveSessionId: () => current ? current.sessionId : null,
    getRetryableSessionId: () => retryableEndedSessionId,
  };
}

module.exports = {
  createAudioLoopbackController,
};
