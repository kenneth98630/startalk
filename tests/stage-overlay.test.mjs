import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { createStageOverlayController } = require('../desktop/stage-overlay-controller.cjs');

const roomSrc = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
const preloadSrc = readFileSync(new URL('../desktop/preload.cjs', import.meta.url), 'utf8');
const overlayPreloadSrc = readFileSync(new URL('../desktop/stage-overlay-preload.cjs', import.meta.url), 'utf8');
const overlayHtmlSrc = readFileSync(new URL('../desktop/stage-overlay.html', import.meta.url), 'utf8');
const desktopPkg = JSON.parse(readFileSync(new URL('../desktop/package.json', import.meta.url), 'utf8'));

function sliceFn(source, signature) {
  const start = source.indexOf(signature);
  assert.notEqual(start, -1, `missing ${signature}`);
  let i = source.indexOf('{', start);
  let depth = 0;
  let inStr = '';
  let esc = false;
  for (; i < source.length; i++) {
    const ch = source[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      inStr = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed ${signature}`);
}

function loadFrontendOverlayHelpers(desktopApp) {
  const snippet = [
    'let stageOverlayRequestSeq = 0;',
    sliceFn(roomSrc, 'function clearDesktopStageOverlay(r)'),
    sliceFn(roomSrc, 'function handleDesktopStageOverlayInvalidated(requestId)'),
    sliceFn(roomSrc, 'function pushDesktopStageOverlayLazy(r, pushFn)'),
    'if (desktopApp?.onStageOverlayInvalidated) desktopApp.onStageOverlayInvalidated(id => handleDesktopStageOverlayInvalidated(id));',
    '({ clearDesktopStageOverlay, handleDesktopStageOverlayInvalidated, pushDesktopStageOverlayLazy, setRoom(v) { room = v; }, getRoom() { return room; } })',
  ].join('\n\n');
  const sandbox = {
    room: null,
    desktopApp,
    setTimeout,
    clearTimeout,
  };
  return vm.runInNewContext(snippet, sandbox);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createMockMainEnv(opts = {}) {
  const ipcMain = new EventEmitter();
  const windows = [];
  const invalidatedEvents = [];
  let antiCheatBlocked = Boolean(opts.antiCheatBlocked);
  let acCheckImpl = opts.checkAndApplyAntiCheat || (async () => antiCheatBlocked);
  let pollEnsureCount = 0;
  let pollStopCount = 0;

  class FakeWebContents extends EventEmitter {
    constructor() {
      super();
      this.sent = [];
      this.throwOnSend = false;
    }
    send(channel, payload) {
      if (this.throwOnSend) throw new Error('send-failed');
      this.sent.push({ channel, payload });
    }
  }

  class FakeBrowserWindow extends EventEmitter {
    constructor(config) {
      super();
      this.id = windows.length + 1;
      this.config = config;
      this.webContents = new FakeWebContents();
      this.bounds = { x: config.x, y: config.y, width: config.width, height: config.height };
      this.boundsHistory = [];
      this.destroyed = false;
      this.visible = false;
      this.showCalls = 0;
      this.loadFileCalls = [];
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible; }
    setBounds(b) { this.bounds = { ...b }; this.boundsHistory.push({ ...b }); }
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    showInactive() {
      if (this.destroyed) throw new Error('destroyed');
      this.visible = true;
      this.showCalls++;
    }
    loadFile(filePath) {
      this.loadFileCalls.push(filePath);
      if (opts.onLoadFile) return opts.onLoadFile(this, filePath);
      return Promise.resolve();
    }
    destroy() {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.webContents.emit('destroyed');
      this.emit('closed');
    }
  }

  const displays = opts.displays || {
    '1': { bounds: { x: 0, y: 0, width: 1920, height: 1080 } },
    '2': { bounds: { x: 1920, y: 0, width: 2560, height: 1440 } },
  };

  const controller = createStageOverlayController({
    BrowserWindow: FakeBrowserWindow,
    ipcMain,
    screen: { getPrimaryDisplay: () => displays['1'] },
    preloadPath: 'stage-overlay-preload.cjs',
    htmlPath: 'stage-overlay.html',
    checkAndApplyAntiCheat: () => acCheckImpl(),
    resolveDisplayForRc: (_src, dispId) => displays[dispId] || displays['1'],
    isAntiCheatBlocked: () => antiCheatBlocked,
    ensureAntiCheatPoll: () => { pollEnsureCount++; },
    maybeStopAntiCheatPoll: () => { pollStopCount++; },
    onInvalidated: (requestId, sender) => {
      invalidatedEvents.push({ requestId, sender });
      opts.onInvalidated?.(requestId, sender);
    },
    readyTimeoutMs: opts.readyTimeoutMs ?? 3000,
  });

  return {
    ipcMain,
    windows,
    invalidatedEvents,
    controller,
    setAntiCheatBlocked(v) { antiCheatBlocked = Boolean(v); },
    setAcCheck(fn) { acCheckImpl = fn; },
    getStats: () => ({ pollEnsureCount, pollStopCount }),
  };
}

test('B3-FE-1: cold start >160ms with stageOverlayReadyAck drains first event & burst (cap 24) in order once without blind 160ms wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const d1 = deferred();
  const h = loadFrontendOverlayHelpers({
    stageOverlayReadyAck: true,
    setStageOverlay: payload => {
      calls.push({ ...payload });
      return payload.active ? d1.promise : Promise.resolve(true);
    },
  });
  const screenA = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:1:0', displayId: '1' } };
  const r = { screen: screenA, selfAcBlocked: false };
  h.setRoom(r);

  const delivered = [];
  for (let i = 0; i < 30; i++) {
    h.pushDesktopStageOverlayLazy(r, () => delivered.push(i));
  }
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { active: true, requestId: 1, sourceId: 'screen:1:0', displayId: '1' });
  assert.equal(delivered.length, 0);

  t.mock.timers.tick(600);
  assert.equal(delivered.length, 0);
  d1.resolve(true);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(r.stageOverlayReady, true);
  assert.deepEqual(delivered, Array.from({ length: 24 }, (_, i) => i));

  h.pushDesktopStageOverlayLazy(r, () => delivered.push(99));
  assert.equal(calls.length, 1);
  assert.equal(delivered.at(-1), 99);

  t.mock.timers.tick(7500);
  assert.equal(r.stageOverlayReady, false);
  assert.equal(r.stageOverlayAwake, false);
  assert.equal(calls.at(-1).active, false);
});

test('B3-FE-2: rapid A-stop -> B-start ignores late A promise and drains only B queue on B ready', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = [];
  const h = loadFrontendOverlayHelpers({
    stageOverlayReadyAck: true,
    setStageOverlay: payload => {
      if (!payload.active) return Promise.resolve(true);
      const d = deferred();
      pending.push({ payload: { ...payload }, d });
      return d.promise;
    },
  });
  const screenA = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:A', displayId: '1' } };
  const screenB = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:B', displayId: '2' } };
  const r = { screen: screenA, selfAcBlocked: false };
  h.setRoom(r);

  const delivered = [];
  h.pushDesktopStageOverlayLazy(r, () => delivered.push('A1'));
  assert.equal(pending.length, 1);

  r.screen = null;
  h.clearDesktopStageOverlay(r);
  r.screen = screenB;
  h.pushDesktopStageOverlayLazy(r, () => delivered.push('B1'));
  assert.equal(pending.length, 2);
  assert.notEqual(pending[0].payload.requestId, pending[1].payload.requestId);

  pending[0].d.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, false);
  assert.deepEqual(delivered, []);

  pending[1].d.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, true);
  assert.deepEqual(delivered, ['B1']);
});

test('B3-FE-3: false return (AC-blocked/timeout/fail) or reject never marks ready and allows clean retry; mid-flight AC clears state', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const results = [
    () => Promise.resolve(false),
    () => Promise.reject(new Error('ipc-boom')),
    () => Promise.resolve(true),
  ];
  let idx = 0;
  const h = loadFrontendOverlayHelpers({
    stageOverlayReadyAck: true,
    setStageOverlay: payload => payload.active ? results[idx++]() : Promise.resolve(true),
  });
  const screenA = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:1', displayId: '1' } };
  const r = { screen: screenA, selfAcBlocked: false };
  h.setRoom(r);

  const delivered = [];
  h.pushDesktopStageOverlayLazy(r, () => delivered.push('drop1'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, false);
  assert.equal(r.stageOverlayAwake, false);
  assert.equal(r.stageOverlayQueue.length, 0);
  assert.deepEqual(delivered, []);

  h.pushDesktopStageOverlayLazy(r, () => delivered.push('drop2'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, false);
  assert.equal(r.stageOverlayAwake, false);
  assert.equal(r.stageOverlayQueue.length, 0);

  h.pushDesktopStageOverlayLazy(r, () => delivered.push('ok3'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, true);
  assert.deepEqual(delivered, ['ok3']);

  const dAc = deferred();
  const h2 = loadFrontendOverlayHelpers({
    stageOverlayReadyAck: true,
    setStageOverlay: payload => payload.active ? dAc.promise : Promise.resolve(true),
  });
  const r2 = { screen: screenA, selfAcBlocked: false };
  h2.setRoom(r2);
  const delivered2 = [];
  h2.pushDesktopStageOverlayLazy(r2, () => delivered2.push('acDrop'));
  r2.selfAcBlocked = true;
  h2.clearDesktopStageOverlay(r2);
  dAc.resolve(true);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r2.stageOverlayReady, false);
  assert.deepEqual(delivered2, []);
});

test('B3-FE-4: legacy desktop without stageOverlayReadyAck preserves 160ms fallback on true and still rejects false', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let ret = false;
  const h = loadFrontendOverlayHelpers({
    setStageOverlay: payload => Promise.resolve(payload.active ? ret : true),
  });
  const screenA = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:1', displayId: '1' } };
  const r = { screen: screenA, selfAcBlocked: false };
  h.setRoom(r);

  const delivered = [];
  h.pushDesktopStageOverlayLazy(r, () => delivered.push('blocked'));
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(200);
  assert.equal(r.stageOverlayReady, false);
  assert.deepEqual(delivered, []);

  ret = true;
  h.pushDesktopStageOverlayLazy(r, () => delivered.push('legacy-ok'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, false);
  assert.deepEqual(delivered, []);
  t.mock.timers.tick(160);
  assert.equal(r.stageOverlayReady, true);
  assert.deepEqual(delivered, ['legacy-ok']);
});

test('B3-Main-1: awaits exact webContents ready IPC (>160ms), ignores pre-ACK ready-to-show, rejects spoofed sender, reuses ready window', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = createMockMainEnv();

  const p1 = env.controller.set({ active: true, requestId: 11, sourceId: 'screen:1', displayId: '1' });
  await Promise.resolve();
  assert.equal(env.windows.length, 1);
  const win = env.windows[0];
  assert.equal(env.controller.isReady(), false);
  assert.equal(env.controller.sendDraw({ strokeId: 'early' }), false);

  // Pre-ACK ready-to-show must NOT show the window prematurely
  win.emit('ready-to-show');
  assert.equal(win.isVisible(), false);
  assert.equal(win.showCalls, 0);

  // Spoofed ready IPC from another sender must be ignored
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: {} });
  t.mock.timers.tick(500);
  assert.equal(env.controller.isReady(), false);

  // Genuine ready IPC from win.webContents resolves true and shows window
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: win.webContents });
  assert.equal(await p1, true);
  assert.equal(env.controller.isReady(), true);
  assert.equal(win.isVisible(), true);
  assert.equal(env.ipcMain.listenerCount('tide:stage-overlay-ready'), 0);

  assert.equal(env.controller.sendDraw({ strokeId: 's1' }), true);
  assert.equal(env.controller.sendDanmaku({ text: 'hi' }), true);
  assert.equal(win.webContents.sent.length, 2);

  assert.equal(await env.controller.set({ active: true, requestId: 12, sourceId: 'screen:2', displayId: '2' }), true);
  assert.equal(env.windows.length, 1);
  assert.deepEqual(win.bounds, { x: 1920, y: 0, width: 2560, height: 1440 });
});

test('B3-Main-2: destroyed window A cannot touch recreated window B and does not emit spurious invalidated on normal stop', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = createMockMainEnv();

  const pA = env.controller.set({ active: true, requestId: 1, sourceId: 'screen:A', displayId: '1' });
  await Promise.resolve();
  const winA = env.windows[0];
  assert.equal(await env.controller.set({ active: false }), true);
  assert.equal(await pA, false);
  assert.equal(winA.isDestroyed(), true);
  assert.equal(env.invalidatedEvents.length, 0);

  const pB = env.controller.set({ active: true, requestId: 2, sourceId: 'screen:B', displayId: '2' });
  await Promise.resolve();
  const winB = env.windows[1];
  assert.equal(winB.isVisible(), false);

  winA.emit('ready-to-show');
  assert.equal(winB.isVisible(), false);
  assert.equal(winB.showCalls, 0);
  assert.deepEqual(winB.bounds, { x: 1920, y: 0, width: 2560, height: 1440 });

  env.ipcMain.emit('tide:stage-overlay-ready', { sender: winB.webContents });
  assert.equal(await pB, true);
  assert.equal(winB.isVisible(), true);
});

test('B3-Main-3: anti-cheat mid-flight blocks activation and destroys loading window cleanly without invalidated', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = createMockMainEnv();

  const acWait = deferred();
  env.setAcCheck(() => acWait.promise);
  const p1 = env.controller.set({ active: true, requestId: 1, sourceId: 'screen:1', displayId: '1' });
  env.setAntiCheatBlocked(true);
  acWait.resolve(true);
  assert.equal(await p1, false);
  assert.equal(env.windows.length, 0);

  env.setAntiCheatBlocked(false);
  env.setAcCheck(async () => false);
  const p2 = env.controller.set({ active: true, requestId: 2, sourceId: 'screen:1', displayId: '1' });
  await Promise.resolve();
  const win2 = env.windows[0];
  env.setAntiCheatBlocked(true);
  env.controller.destroy();
  assert.equal(await p2, false);
  assert.equal(win2.isDestroyed(), true);
  assert.equal(env.invalidatedEvents.length, 0);

  env.setAntiCheatBlocked(false);
  const p3 = env.controller.set({ active: true, requestId: 3, sourceId: 'screen:1', displayId: '1' });
  await Promise.resolve();
  const win3 = env.windows[1];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: win3.webContents });
  assert.equal(await p3, true);
  assert.equal(env.controller.isReady(), true);
});

test('B3-Main-4: did-fail-load, 3s timeout, and post-ready crash emit invalidated once ONLY for post-ready failures', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = createMockMainEnv({ readyTimeoutMs: 3000 });
  const senderA = { id: 'main-page-A', isDestroyed: () => false };

  const p1 = env.controller.set({ active: true, requestId: 1, sourceId: 'screen:1', displayId: '1' }, senderA);
  await Promise.resolve();
  const w1 = env.windows[0];
  w1.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'sub', false);
  assert.equal(w1.isDestroyed(), false);
  w1.webContents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'main', true);
  assert.equal(await p1, false);
  assert.equal(w1.isDestroyed(), true);
  assert.equal(env.invalidatedEvents.length, 0);

  const p2 = env.controller.set({ active: true, requestId: 2, sourceId: 'screen:1', displayId: '1' }, senderA);
  await Promise.resolve();
  const w2 = env.windows[1];
  t.mock.timers.tick(2999);
  assert.equal(w2.isDestroyed(), false);
  t.mock.timers.tick(1);
  assert.equal(await p2, false);
  assert.equal(w2.isDestroyed(), true);
  assert.equal(env.invalidatedEvents.length, 0);

  const p3 = env.controller.set({ active: true, requestId: 3, sourceId: 'screen:1', displayId: '1' }, senderA);
  await Promise.resolve();
  const w3 = env.windows[2];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: w3.webContents });
  assert.equal(await p3, true);

  // Post-ready crash emits invalidated(3) to senderA ONCE even though destroy also triggers closed/destroyed
  w3.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(env.controller.isReady(), false);
  assert.equal(w3.isDestroyed(), true);
  assert.equal(env.invalidatedEvents.length, 1);
  assert.equal(env.invalidatedEvents[0].requestId, 3);
  assert.equal(env.invalidatedEvents[0].sender, senderA);
});

test('B3-Main-5: concurrent active:true calls share one window while only latest gen resolves true', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const env = createMockMainEnv();

  const p1 = env.controller.set({ active: true, requestId: 1, sourceId: 'screen:1', displayId: '1' });
  const p2 = env.controller.set({ active: true, requestId: 2, sourceId: 'screen:2', displayId: '2' });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.windows.length, 1);
  const win = env.windows[0];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: win.webContents });

  assert.equal(await p1, false);
  assert.equal(await p2, true);
  assert.deepEqual(win.bounds, { x: 1920, y: 0, width: 2560, height: 1440 });
});

test('B3-Int-1: integrated frontend + controller recovers automatically from post-ready crash & send error under continuous input without 7.5s silence', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = [];
  const mainSender = { id: 'main-win', isDestroyed: () => false };
  const setCalls = [];
  const env = createMockMainEnv({
    onInvalidated: (requestId, sender) => {
      if (sender === mainSender) {
        for (const fn of listeners) fn(requestId);
      }
    },
  });
  const desktopApp = {
    stageOverlayReadyAck: true,
    setStageOverlay: payload => {
      setCalls.push({ ...payload });
      return env.controller.set(payload, mainSender);
    },
    pushStageOverlayDraw: data => env.controller.sendDraw(data),
    pushStageOverlayDanmaku: text => env.controller.sendDanmaku({ text }),
    onStageOverlayInvalidated: cb => {
      listeners.push(cb);
      return () => {
        const idx = listeners.indexOf(cb);
        if (idx !== -1) listeners.splice(idx, 1);
      };
    },
  };
  const h = loadFrontendOverlayHelpers(desktopApp);
  const screenA = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:1', displayId: '1' } };
  const r = { screen: screenA, selfAcBlocked: false };
  h.setRoom(r);

  // 1) Initial cold start -> ACK -> delivered to win1
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 's1' }));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.windows.length, 1);
  const w1 = env.windows[0];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: w1.webContents });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, true);
  assert.deepEqual(w1.webContents.sent.map(x => x.payload.strokeId), ['s1']);

  // 2) Post-ready crash while continuous events arrive every 100ms (NO 7.5s silence, NO manual controller.set)
  w1.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  assert.equal(env.windows.length, 1); // main process MUST NOT auto-reopen
  assert.equal(r.stageOverlayReady, false);
  assert.equal(r.stageOverlayAwake, false);

  t.mock.timers.tick(100);
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 's2' }));
  t.mock.timers.tick(100);
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDanmaku('dm3'));
  await Promise.resolve();
  await Promise.resolve();
  // First post-invalidated input triggered ONE rebuild (requestId: 2); second queued behind it
  assert.equal(env.windows.length, 2);
  assert.equal(setCalls.filter(c => c.active).length, 2);
  assert.notEqual(setCalls[0].requestId, setCalls[1].requestId);
  const w2 = env.windows[1];
  assert.equal(w2.webContents.sent.length, 0);

  env.ipcMain.emit('tide:stage-overlay-ready', { sender: w2.webContents });
  await Promise.resolve();
  await Promise.resolve();
  // Queued items drained in exact FIFO order ONCE
  assert.equal(r.stageOverlayReady, true);
  assert.deepEqual(w2.webContents.sent, [
    { channel: 'stage-overlay:draw', payload: { strokeId: 's2' } },
    { channel: 'stage-overlay:danmaku', payload: { text: 'dm3' } },
  ]);

  // 3) Send exception on ready win2 also invalidates ONCE and next event triggers clean rebuild
  w2.webContents.throwOnSend = true;
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'boom' }));
  assert.equal(r.stageOverlayReady, false);
  assert.equal(w2.isDestroyed(), true);
  assert.equal(env.invalidatedEvents.length, 2);

  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 's4' }));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(env.windows.length, 3);
  const w3 = env.windows[2];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: w3.webContents });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(w3.webContents.sent.map(x => x.payload.strokeId), ['s4']);
});

test('B3-Int-2: late invalidated from A cannot harm B, normal stop never reopens, anti-cheat forbids reopen', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const listeners = [];
  const mainSender = { id: 'main-win', isDestroyed: () => false };
  const setCalls = [];
  const env = createMockMainEnv({
    onInvalidated: (requestId, sender) => {
      if (sender === mainSender) {
        for (const fn of listeners) fn(requestId);
      }
    },
  });
  const desktopApp = {
    stageOverlayReadyAck: true,
    setStageOverlay: payload => {
      setCalls.push({ ...payload });
      return env.controller.set(payload, mainSender);
    },
    pushStageOverlayDraw: data => env.controller.sendDraw(data),
    onStageOverlayInvalidated: cb => {
      listeners.push(cb);
      return () => {};
    },
  };
  const h = loadFrontendOverlayHelpers(desktopApp);
  const screenA = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:A', displayId: '1' } };
  const screenB = { published: true, rcMeta: { kind: 'screen', sourceId: 'screen:B', displayId: '2' } };
  const r = { screen: screenA, selfAcBlocked: false };
  h.setRoom(r);

  // Start A -> ready (requestId 1)
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'A1' }));
  await Promise.resolve();
  await Promise.resolve();
  const reqA = r.stageOverlayRequestId;
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: env.windows[0].webContents });
  await Promise.resolve();
  await Promise.resolve();

  // Normal stop A -> start B -> ready (requestId 2)
  r.screen = null;
  h.clearDesktopStageOverlay(r);
  await Promise.resolve();
  assert.equal(env.invalidatedEvents.length, 0);
  assert.equal(env.windows.length, 1);

  r.screen = screenB;
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'B1' }));
  await Promise.resolve();
  await Promise.resolve();
  const wB = env.windows[1];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: wB.webContents });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(r.stageOverlayReady, true);

  // Late invalidated(reqA) arrives -> MUST NOT clear B's state or close wB
  h.handleDesktopStageOverlayInvalidated(reqA);
  assert.equal(r.stageOverlayReady, true);
  assert.equal(wB.isDestroyed(), false);
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'B2' }));
  assert.deepEqual(wB.webContents.sent.map(x => x.payload.strokeId), ['B1', 'B2']);

  // Normal stop B: no reopen even if stray push attempts while screen is null
  r.screen = null;
  h.clearDesktopStageOverlay(r);
  await Promise.resolve();
  const winCountAfterStop = env.windows.length;
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'after-stop' }));
  assert.equal(env.windows.length, winCountAfterStop);

  // Anti-cheat active: crash/invalidate followed by continuous inputs MUST NOT reopen
  r.screen = screenB;
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'B3' }));
  await Promise.resolve();
  await Promise.resolve();
  const wB2 = env.windows[2];
  env.ipcMain.emit('tide:stage-overlay-ready', { sender: wB2.webContents });
  await Promise.resolve();
  await Promise.resolve();

  env.setAntiCheatBlocked(true);
  r.selfAcBlocked = true;
  wB2.webContents.emit('render-process-gone', {}, { reason: 'crashed' });
  const winCountBeforeAcPush = env.windows.length;
  h.pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw({ strokeId: 'blocked' }));
  await Promise.resolve();
  assert.equal(env.windows.length, winCountBeforeAcPush);
  assert.equal(r.stageOverlayReady, false);
});

test('B3-contract: desktop preload, stage-overlay preload/html, room.js and package.json wire deterministic ready ack + invalidation', () => {
  assert.match(preloadSrc, /stageOverlayReadyAck:\s*true/);
  assert.match(preloadSrc, /onStageOverlayInvalidated\s*:/);
  assert.match(preloadSrc, /stage-overlay:invalidated/);
  assert.match(overlayPreloadSrc, /notifyReady\s*:/);
  assert.match(overlayPreloadSrc, /tide:stage-overlay-ready/);
  const drawPos = overlayHtmlSrc.indexOf('onDraw(');
  const dmPos = overlayHtmlSrc.indexOf('onDanmaku(');
  const readyPos = overlayHtmlSrc.indexOf('notifyReady');
  assert.ok(drawPos > 0 && dmPos > 0 && readyPos > drawPos && readyPos > dmPos, 'notifyReady must run after onDraw & onDanmaku');
  assert.equal((roomSrc.match(/onStageOverlayInvalidated\(/g) || []).length, 1, 'room.js must register onStageOverlayInvalidated once');
  assert.ok(desktopPkg.build.files.includes('stage-overlay-controller.cjs'), 'package.json must pack stage-overlay-controller.cjs');
});
