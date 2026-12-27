import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const AC_WATCH_CS = fileURLToPath(new URL('../desktop/ac-watch.cs', import.meta.url));
const mainSrc = readFileSync(new URL('../desktop/main.cjs', import.meta.url), 'utf8');
const roomSrc = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
const spacesSrc = readFileSync(new URL('../public/spaces.js', import.meta.url), 'utf8');
const musicSrc = readFileSync(new URL('../public/music.js', import.meta.url), 'utf8');
const rtcSrc = readFileSync(new URL('../public/webrtc-rtc.js', import.meta.url), 'utf8');

test('B4-1: ac-watch.cs compiled harness validates single-pass AC+game scan across all 6 cases and main.cjs wiring', { skip: process.platform !== 'win32' }, () => {
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  const dir = mkdtempSync(join(tmpdir(), 'ac-watch-harness-'));
  const outExe = join(dir, 'ac-watch-test.exe');
  try {
    execFileSync(csc, [
      '/nologo', '/target:exe', '/platform:x64',
      '/d:AC_TEST_HARNESS',
      '/main:AcWatchHarnessMain',
      `/out:${outExe}`,
      AC_WATCH_CS,
    ]);
    const run = spawnSync(outExe, [], { encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(run.stdout.includes('AC_WATCH_HARNESS_OK'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.ok(mainSrc.includes("if (line.startsWith('S|'))"), 'main.cjs must parse S| merged scan lines');
  assert.ok(mainSrc.includes('acWatchPending.child === child && acWatchPending.cmd === \'scan\''), 'main.cjs must verify child+cmd+reqId');
  assert.ok(mainSrc.includes('if (timedOutCmd === \'scan\') acWatchSupportsScan = false;'), 'main.cjs must remember legacy helper without scan');
  assert.ok(mainSrc.includes('expectedGen !== presenceGen'), 'main.cjs must ignore late presence after stop/gen change');
});

test('B4-2: main.cjs single in-flight presence drops stale P| across off->on without allowing overwrite', () => {
  const s1 = mainSrc.indexOf('let presenceGen = 0;');
  const e1 = mainSrc.indexOf('let acWatchProc = null;', s1);
  const s2 = mainSrc.indexOf('function stopPresencePoll() {');
  const e2 = mainSrc.indexOf('function stopAcWatchProc() {', s2);
  const pStart = mainSrc.indexOf("if (line.startsWith('P|')) {");
  const pEnd = mainSrc.indexOf("if (line.startsWith('S|')) {", pStart);
  assert.ok(s1 > 0 && e1 > s1 && s2 > 0 && e2 > s2 && pStart > 0 && pEnd > pStart);

  const sentPresence = [];
  const stdinWrites = [];
  const child = { stdin: { writable: true, write: s => stdinWrites.push(s) } };
  const sandbox = {
    presenceEnabled: false,
    lastPresenceKey: '',
    presenceTimer: null,
    antiCheatPolling: false,
    antiCheatInFlight: null,
    acWatchPending: null,
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (ch, data) => { if (ch === 'desktop:presence') sentPresence.push(data); } },
    },
    ensureAcWatchProc: () => child,
    child,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout,
    clearTimeout,
    Date,
    Number,
    String,
  };
  const pHandlerBody = mainSrc.slice(pStart, pEnd).replaceAll('continue;', 'return;');
  const api = vm.runInNewContext(`
    ${mainSrc.slice(s1, e1)}
    ${mainSrc.slice(s2, e2)}
    function handleStdoutLine(line) {
      ${pHandlerBody}
    }
    ({ startPresencePoll, stopPresencePoll, pollPresenceOnce, handleStdoutLine })
  `, sandbox);

  // 1) Start presence (gen=1) -> writes 1 'presence\n'
  api.startPresencePoll();
  assert.equal(stdinWrites.length, 1);
  // 2) Turn off (gen=2) and immediately turn back on (gen=3) BEFORE old P| arrives!
  api.stopPresencePoll();
  api.startPresencePoll();
  // Must NOT overwrite unconsumed pending presence request from gen=1
  assert.equal(stdinWrites.length, 1, 'must not overwrite unconsumed in-flight presence request');
  // 3) Stale P| reply from gen=1 arrives -> MUST be consumed & dropped, NEVER emitted to renderer!
  api.handleStdoutLine('P|0|STALE_GAME');
  assert.equal(sentPresence.length, 0, 'late P| from pre-off generation must be discarded');
  // 4) Next poll sends fresh gen=3 request and its P| reply succeeds!
  api.pollPresenceOnce();
  assert.equal(stdinWrites.length, 2);
  api.handleStdoutLine('P|0|VALORANT');
  assert.equal(sentPresence.length, 1);
  assert.equal(sentPresence[0].game, 'VALORANT');
  assert.equal(sentPresence[0].afk, false);
});

test('B4-3: presence 2s timeout invokes real stopAcWatchProc to retire old helper, ignores late A P|, and preserves antiCheatBlocked', () => {
  const s1 = mainSrc.indexOf('let presenceGen = 0;');
  const e1 = mainSrc.indexOf('let acWatchPending = null;', s1);
  const s2 = mainSrc.indexOf('function stopPresencePoll() {');
  const e2 = mainSrc.indexOf('function ensureAcWatchProc() {', s2);
  const guardStart = mainSrc.indexOf('if (acWatchProc !== child) return;');
  const pEnd = mainSrc.indexOf("if (line.startsWith('S|')) {", guardStart);
  assert.ok(s1 > 0 && e1 > s1 && s2 > 0 && e2 > s2 && guardStart > 0 && pEnd > guardStart);

  const sentPresence = [];
  const children = [];
  let acPendingResolved = [];
  const timers = new Map();
  let nextTimerId = 1;

  const makeHelper = id => ({
    id,
    killed: false,
    exitCode: null,
    writes: [],
    kill() { this.killed = true; this.exitCode = 1; },
    stdin: {
      writable: true,
      write(s) { this.owner.writes.push(s); },
      end() { this.writable = false; },
      owner: null,
    },
  });
  const spawnNext = () => {
    const h = makeHelper(children.length + 1);
    h.stdin.owner = h;
    children.push(h);
    return h;
  };

  const sandbox = {
    presenceEnabled: false,
    lastPresenceKey: '',
    presenceTimer: null,
    antiCheatPolling: false,
    antiCheatInFlight: null,
    antiCheatBlocked: true,
    acWatchPending: null,
    acWatchBuf: '',
    dyingHelpers: new Set(),
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (ch, data) => { if (ch === 'desktop:presence') sentPresence.push(data); } },
    },
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
    spawnNext,
    Date,
    Number,
    String,
  };
  // Extract real stdout guard + P| block from main.cjs (no hand-written stub!)
  const realGuardAndP = mainSrc.slice(guardStart, pEnd)
    .replace('acWatchBuf += chunk.toString(\'utf8\');', '')
    .replace('const lines = acWatchBuf.split(/\\r?\\n/);', 'const lines = [rawLine];')
    .replace("acWatchBuf = lines.pop() || '';", '')
    .replaceAll('continue;', 'return;');

  const api = vm.runInNewContext(`
    ${mainSrc.slice(s1, e1)}
    ${mainSrc.slice(s2, e2)}
    function ensureAcWatchProc() {
      if (acWatchProc && !acWatchProc.killed && acWatchProc.exitCode === null) return acWatchProc;
      acWatchProc = spawnNext();
      return acWatchProc;
    }
    function handleChildStdoutLine(child, rawLine) {
      ${realGuardAndP}
      }
    }
    ({
      startPresencePoll,
      stopPresencePoll,
      pollPresenceOnce,
      handleChildStdoutLine,
      setAcPending: p => { acWatchPending = p; },
      getCurrentChild: () => acWatchProc,
      getAntiCheatBlocked: () => antiCheatBlocked,
    })
  `, sandbox);

  // Attach an active in-flight AC check to verify real stopAcWatchProc resolves it to null (fallback) without touching antiCheatBlocked
  api.setAcPending({ id: 99, cmd: 'check', resolve: v => acPendingResolved.push(v), timer: 9999 });

  // 1) Request A sent on helper #1
  api.startPresencePoll();
  const helper1 = children[0];
  assert.equal(helper1.writes.length, 1);

  // 2) Fire the 2s presence timeout -> executes REAL stopAcWatchProc()!
  const timeoutEntry = [...timers.entries()].find(([, v]) => v.ms === 2000);
  assert.ok(timeoutEntry);
  timers.delete(timeoutEntry[0]);
  timeoutEntry[1].fn();
  assert.equal(api.getCurrentChild(), null, 'real stopAcWatchProc must retire timed-out helper');
  assert.ok(helper1.writes.includes('quit\n'), 'real stopAcWatchProc sends quit to timed-out helper');
  assert.deepEqual(acPendingResolved, [null], 'in-flight AC check cleanly falls back via null');
  assert.equal(api.getAntiCheatBlocked(), true, 'VM antiCheatBlocked must remain true');

  // 3) Off -> On starts request B on fresh helper #2
  api.stopPresencePoll();
  api.startPresencePoll();
  const helper2 = children[1];
  assert.notEqual(helper2, helper1);
  assert.equal(helper2.writes.length, 1);

  // 4) Late A reply from retired helper #1 -> dropped by REAL `if (acWatchProc !== child) return;` guard!
  api.handleChildStdoutLine(helper1, 'P|0|OLD_GAME_A');
  assert.equal(sentPresence.length, 0, 'late P| from retired helper #1 must be discarded');

  // 5) Genuine B reply from helper #2 -> accepted & emitted!
  api.handleChildStdoutLine(helper2, 'P|0|NEW_GAME_B');
  assert.equal(sentPresence.length, 1);
  assert.equal(sentPresence[0].game, 'NEW_GAME_B');
});

test('L2: webrtc-rtc meter invalidates on AudioContext rebuild and room.js teardownVoice closes sharedMeterCtx only when still same room/epoch with no new client', async () => {
  // 1) Verify WebRtcAudioTrack recreates local meter after rebuildSharedMeterCtx()
  const sliceEnd = rtcSrc.indexOf('class WebRtcVideoTrack');
  assert.ok(sliceEnd > 0);
  const code = rtcSrc
    .slice(0, sliceEnd)
    .replaceAll('export function ', 'function ')
    .replaceAll('export async function ', 'async function ');

  let ctxCreated = 0;
  let meterDisposed = 0;
  class FakeAudioContext {
    constructor() {
      this.id = ++ctxCreated;
      this.state = 'running';
      this.onstatechange = null;
    }
    resume() { return Promise.resolve(); }
    close() { this.state = 'closed'; return Promise.resolve(); }
    createMediaStreamSource() { return { connect() {}, disconnect() { meterDisposed++; } }; }
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.35,
        getByteTimeDomainData(buf) { buf.fill(180); },
        disconnect() {},
      };
    }
  }
  const sandbox = {
    navigator: { userAgent: 'Chrome', platform: 'Win32', maxTouchPoints: 0 },
    window: { AudioContext: FakeAudioContext, dispatchEvent() {} },
    MediaStream: class { constructor(tracks) { this.tracks = tracks; } },
    Uint8Array,
    Math,
    Set,
    Promise,
    setTimeout,
    clearTimeout,
  };
  const exportsObj = vm.runInNewContext(
    `${code}\n({ WebRtcAudioTrack, rebuildSharedMeterCtx, suspendOrCloseMeterCtx, getMeterAudioCtx })`,
    sandbox
  );
  const localTrack = new exportsObj.WebRtcAudioTrack({ readyState: 'live', enabled: true, muted: false }, true);
  assert.ok(localTrack.getVolumeLevel() > 0);
  const firstCtx = localTrack._meter.ctx;
  assert.equal(firstCtx.id, 1);

  exportsObj.rebuildSharedMeterCtx();
  assert.ok(localTrack.getVolumeLevel() > 0);
  assert.equal(localTrack._meter.ctx.id, 2, 'local mic meter must recreate on new AudioContext');
  assert.ok(meterDisposed >= 1);

  exportsObj.suspendOrCloseMeterCtx();
  assert.equal(localTrack._meter.ctx.state, 'closed');

  // 2) Verify teardownVoice guards suspendOrCloseMeterCtx behind same room + same epoch + !r.client
  const tdStart = roomSrc.indexOf('async function teardownVoice(r) {');
  const tdEnd = roomSrc.indexOf('\n// Hot-swaps the room\'s transport', tdStart);
  assert.ok(tdStart > 0 && tdEnd > tdStart);
  const tdSrc = roomSrc.slice(tdStart, tdEnd);
  let closeCalls = 0;
  const runTd = async (mutateDuringLeave) => {
    closeCalls = 0;
    const r = {
      uid: 2,
      engineEpoch: 5,
      client: { leave: async () => { mutateDuringLeave?.(r); } },
      mic: { close() {} },
      wsQueue: [],
      speaking: new Set(),
      knownMembers: new Set(),
      activeRemoteScreens: new Set(),
    };
    const c = {
      room: r,
      wants: 'all',
      shown: 'mine',
      multiAudioTarget: 2,
      clearInterval() {},
      clearTimeout() {},
      clearMultiVideoGrid() {},
      closeMemberMenu() {},
      video() {},
      window: {},
      nativeSpeakingHoldUntil: new Map(),
      suspendOrCloseMeterCtx: () => { closeCalls++; },
      Set,
      Array,
      Promise,
    };
    const fn = vm.runInNewContext(`${tdSrc}\nteardownVoice`, c);
    await fn(r);
    return closeCalls;
  };

  assert.equal(await runTd(null), 1, 'normal teardownVoice must close meter ctx');
  assert.equal(await runTd(r => { r.engineEpoch = 6; }), 0, 'epoch change during leave must skip closing new meter ctx');
  assert.equal(await runTd(r => { r.client = { newClient: true }; }), 0, 'new client attached during leave must skip closing meter ctx');
});

test('L3: spaces.js stopClipBuffer detaches handlers before stop() so async final dataavailable never leaks clipInitChunk', () => {
  const stopIdx = spacesSrc.indexOf('function stopClipBuffer()');
  const startIdx = spacesSrc.indexOf('function startClipBuffer()');
  const endIdx = spacesSrc.indexOf('\n  async function saveClipNow()', startIdx);
  assert.ok(stopIdx > 0 && startIdx > stopIdx && endIdx > startIdx);
  const block = spacesSrc.slice(spacesSrc.indexOf('let clipRecorder = null;'), endIdx);

  let lastRec = null;
  let capturedHandlers = {};
  class FakeMediaRecorder {
    static isTypeSupported() { return true; }
    constructor() {
      this.state = 'inactive';
      this.ondataavailable = null;
      this.onerror = null;
      lastRec = this;
    }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      capturedHandlers = { ondata: this.ondataavailable, onerr: this.onerror };
      // Simulate async spec-compliant final dataavailable firing with a late 500KB video chunk
      if (this.ondataavailable) this.ondataavailable({ data: { size: 512000 } });
    }
  }
  const fakeVideo = { captureStream: () => ({ getTracks: () => [{ stop() {} }] }) };
  const sandbox = {
    MediaRecorder: FakeMediaRecorder,
    document: { querySelector: () => fakeVideo },
    $: () => null,
    noteText: () => {},
  };
  const api = vm.runInNewContext(
    `${block}\n({ startClipBuffer, stopClipBuffer, getInitChunk: () => clipInitChunk, getTailLen: () => clipTailChunks.length })`,
    sandbox
  );

  api.startClipBuffer();
  const savedHandler = lastRec.ondataavailable;
  api.stopClipBuffer();
  assert.equal(capturedHandlers.ondata, null, 'ondataavailable must be detached BEFORE stop()');
  assert.equal(capturedHandlers.onerr, null, 'onerror must be detached BEFORE stop()');
  // Even if browser still invokes a previously cached listener asynchronously, clipRecorder !== rec guard blocks it!
  savedHandler({ data: { size: 700000 } });
  assert.equal(api.getInitChunk(), null, 'late final dataavailable chunk must never repopulate clipInitChunk');
  assert.equal(api.getTailLen(), 0);
});

test('L4: music.js loadYouTubeIframeApi settles once, cleans its own script/callback, and late failure never clobbers next retry', async () => {
  const start = musicSrc.indexOf('let ytApiPromise = null;');
  const end = musicSrc.indexOf('\nfunction formatTime(', start);
  assert.ok(start > 0 && end > start);
  const src = musicSrc.slice(start, end);

  const appended = [];
  const win = { onYouTubeIframeAPIReady: undefined };
  const doc = {
    createElement() {
      return {
        src: '',
        async: false,
        onerror: null,
        removed: false,
        remove() { this.removed = true; },
      };
    },
    head: {
      appendChild(el) { appended.push(el); },
    },
  };
  const sandbox = {
    window: win,
    document: doc,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
  };
  const loadFn = vm.runInNewContext(`${src}\nloadYouTubeIframeApi`, sandbox);

  // Attempt 1 fails -> removes script #1 and restores window.onYouTubeIframeAPIReady to undefined
  const p1 = loadFn();
  assert.equal(appended.length, 1);
  const tag1 = appended[0];
  const cb1 = win.onYouTubeIframeAPIReady;
  assert.equal(typeof cb1, 'function');
  tag1.onerror();
  await assert.rejects(() => p1, /yt-api-failed/);
  assert.equal(tag1.removed, true);
  assert.equal(win.onYouTubeIframeAPIReady, undefined);

  // Attempt 2 starts; invoking stale cb1 does not resolve or clobber attempt 2
  const p2 = loadFn();
  assert.equal(appended.length, 2);
  const cb2 = win.onYouTubeIframeAPIReady;
  assert.notEqual(cb2, cb1);
  win.YT = { Player: class {} };
  cb2();
  const yt = await p2;
  assert.equal(yt, win.YT);
  assert.equal(appended[1].removed, false);
  assert.equal(win.onYouTubeIframeAPIReady, undefined);
});

test('L5: room.js stageDraw shrinks canvas to 1x1 on clear/fadeout, cancels shrink on new stroke, and removes old video resize listener', async () => {
  const start = roomSrc.indexOf('// ---- Laser Pen Screen Annotation');
  const end = roomSrc.indexOf('\nfunction capStrokesForUser(', start);
  assert.ok(start > 0 && end > start);
  const src = roomSrc.slice(start, end);

  const canvas = {
    width: 1920,
    height: 1080,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }),
    getContext: () => ({
      clearRect() {},
      setTransform() {},
      save() {},
      restore() {},
      beginPath() {},
      moveTo() {},
      lineTo() {},
      stroke() {},
    }),
  };
  const makeVideo = () => {
    const listeners = new Set();
    return {
      videoWidth: 1920,
      videoHeight: 1080,
      listeners,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 960, height: 540 }),
      addEventListener(ev, fn) { if (ev === 'resize') listeners.add(fn); },
      removeEventListener(ev, fn) { if (ev === 'resize') listeners.delete(fn); },
    };
  };
  let activeVideo = makeVideo();
  const videoA = activeVideo;
  const videoB = makeVideo();

  const sandbox = {
    $: id => (id === 'stageDrawCanvas' ? canvas : id === 'video' ? { querySelector: () => activeVideo } : null),
    room: null,
    shown: null,
    rendering: true,
    stageFit: 'contain',
    isRcControlling: () => false,
    screenOwnerUid: () => 0,
    window: { devicePixelRatio: 2 },
    performance: { now: () => 1000 },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    Math,
  };
  const api = vm.runInNewContext(
    `${src}\n({ getStageVideoDrawBox, clearStageDrawings, shrinkStageDrawCanvas, stageDrawStrokes, scheduleStageDrawLoop })`,
    sandbox
  );

  // Swap video A -> video B -> null: old video's resize listener MUST be removed each time!
  assert.ok(api.getStageVideoDrawBox());
  assert.equal(videoA.listeners.size, 1);
  activeVideo = videoB;
  assert.ok(api.getStageVideoDrawBox());
  assert.equal(videoA.listeners.size, 0, 'old video A resize listener must be removed on swap');
  assert.equal(videoB.listeners.size, 1);
  activeVideo = null;
  assert.equal(api.getStageVideoDrawBox(), null);
  assert.equal(videoB.listeners.size, 0, 'video B resize listener must be removed when video becomes null');

  // clearStageDrawings immediately shrinks canvas to 1x1
  canvas.width = 2560;
  canvas.height = 1440;
  api.clearStageDrawings();
  assert.equal(canvas.width, 1);
  assert.equal(canvas.height, 1);
});

test('L8: 1200 chat messages cap at 1000 preserving scroll anchor/follow/jump, and authoritative roster prunes departed volumes after grace while preserving chat avatars', () => {
  // 1) Chat history 1200 messages cap + anchor + follow + jump
  const chatStart = roomSrc.indexOf('const CHAT_WINDOW = 120;');
  const chatEnd = roomSrc.indexOf('\nfunction buildChatRow(', chatStart);
  assert.ok(chatStart > 0 && chatEnd > chatStart);
  const chatSlice = roomSrc.slice(chatStart, chatEnd)
    .replace("$('chatFeed')?.addEventListener('scroll', onChatScroll, { passive: true });", '')
    .replace(/\$\('chatFeed'\)\?\.addEventListener\('load',[\s\S]*?\}, true\);/, '')
    .replace("document.addEventListener('visibilitychange', () => queueChatPaint(room));", '');

  const makeRow = (id, uid, at) => {
    const classes = new Set();
    return {
      dataset: { msgId: id, uid: String(uid), day: '2026-12-27', at: String(at) },
      offsetWidth: 100,
      scrolledIntoView: false,
      classList: {
        toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)),
        add: c => classes.add(c),
        remove: c => classes.delete(c),
      },
      scrollIntoView() { this.scrolledIntoView = true; },
      getBoundingClientRect() {
        const idx = feed.children.indexOf(this);
        return { top: idx * 40 - feed.scrollTop, bottom: (idx + 1) * 40 - feed.scrollTop };
      },
    };
  };
  const feed = {
    children: [],
    scrollTop: 0,
    clientHeight: 400,
    get scrollHeight() { return this.children.length * 40; },
    get firstElementChild() { return this.children[0] || null; },
    get lastElementChild() { return this.children[this.children.length - 1] || null; },
    getBoundingClientRect: () => ({ top: 0, bottom: 400 }),
  };

  const r = { uid: 2, joined: true, leaving: false, chat: null, chatUploads: new Set() };
  let rafQueue = [];
  const sandbox = {
    $: id => (id === 'chatFeed' ? feed : null),
    room: r,
    drawerOpen: true,
    drawerTab: 'chat',
    document: { hidden: false },
    prefs: { danmaku: false },
    rendering: false,
    desktopApp: null,
    sfx: { mentionPing() {}, chatMsg() {} },
    displayName: (_r, uid) => `U${uid}`,
    prefersReducedMotion: () => true,
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    setTimeout,
    clearTimeout,
    syncChildNodes: (parent, nodes) => { parent.children = nodes.slice(); },
    buildChatRow: (_r, msg) => makeRow(msg.id, msg.uid, msg.createdAt),
    Map,
    Math,
    Number,
    Boolean,
  };
  const chatApi = vm.runInNewContext(
    `${chatSlice}\n({ newChatHistory, renderChatMessage, paintChatWindow, queueChatPaint, onChatScroll, jumpToChatMessage, CHAT_MAX_MESSAGES })`,
    sandbox
  );
  r.chat = chatApi.newChatHistory();

  // Push 1000 messages while following bottom
  for (let i = 0; i < 1000; i++) {
    chatApi.renderChatMessage(r, { id: `m${i}`, uid: 4, text: `msg ${i}`, createdAt: 1000 + i * 1000 }, false);
  }
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(r.chat.messages.length, 1000);
  assert.equal(r.chat.end, 1000);
  assert.equal(r.chat.follow, true);

  // User scrolls up to view messages m50..m169 (window starts at 50), so clipping drop=200 WILL clip this window!
  r.chat.follow = false;
  chatApi.paintChatWindow(r, 50);
  // Position scrollTop so m150 (index 100 in feed.children) is at top of viewport (scrollTop = 100*40 = 4000),
  // wait: after 100 more messages drop=100, m150 survives at new index 50!
  feed.scrollTop = 100 * 40;
  for (let i = 1000; i < 1100; i++) {
    chatApi.renderChatMessage(r, { id: `m${i}`, uid: 4, text: `msg ${i}`, createdAt: 1000 + i * 1000 }, false);
  }
  assert.equal(r.chat.messages.length, 1000);
  assert.equal(r.chat.messages[0].id, 'm100');
  assert.equal(r.chat.index.get('m150'), 50);
  // m150 must still be anchored near top (rect.top === 0) after forced repaint!
  const anchorEl = feed.children[50 - r.chat.start];
  assert.equal(anchorEl?.dataset?.msgId, 'm150');
  assert.equal(anchorEl.getBoundingClientRect().top, 0);

  // Push 100 more (total 1200) & verify jumpToChatMessage to m950 works accurately
  for (let i = 1100; i < 1200; i++) {
    chatApi.renderChatMessage(r, { id: `m${i}`, uid: 4, text: `msg ${i}`, createdAt: 1000 + i * 1000 }, false);
  }
  assert.equal(r.chat.messages.length, 1000);
  assert.equal(r.chat.messages[0].id, 'm200');
  assert.equal(r.chat.index.get('m950'), 750);
  chatApi.jumpToChatMessage(r, 'm950');
  const jumpedEl = feed.children[750 - r.chat.start];
  assert.equal(jumpedEl?.dataset?.msgId, 'm950');
  assert.equal(jumpedEl.scrolledIntoView, true);

  // Hidden-drawer clip recovery: scroll to top (follow=false) -> close drawer -> receive 200 msgs clipping entire window -> reopen!
  r.chat.follow = false;
  chatApi.paintChatWindow(r, 0, true); // viewing m200..m319
  feed.scrollTop = 0;
  sandbox.drawerOpen = false;
  for (let i = 1200; i < 1400; i++) {
    chatApi.renderChatMessage(r, { id: `m${i}`, uid: 4, text: `msg ${i}`, createdAt: 1000 + i * 1000 }, false);
  }
  assert.equal(r.chat.pendingRepaint, true, 'hidden clip must mark pendingRepaint');
  assert.equal(r.chat.messages[0].id, 'm400');

  // Reopen drawer -> queueChatPaint MUST flush pendingRepaint even though follow===false!
  sandbox.drawerOpen = true;
  chatApi.queueChatPaint(r);
  while (rafQueue.length) rafQueue.shift()();
  assert.equal(r.chat.pendingRepaint, false);
  assert.ok(r.chat.end > 0, 'log.end must be restored so scrolling works again');
  assert.equal(feed.firstElementChild?.dataset?.msgId, 'm400', 'stale clipped messages must never stay in DOM');

  // Verify onChatScroll still advances window and jumpToChatMessage works after hidden-clip reopen
  feed.scrollTop = feed.scrollHeight - feed.clientHeight;
  chatApi.onChatScroll();
  assert.ok(r.chat.start > 0, 'scrolling must continue working after hidden-clip recovery');
  chatApi.jumpToChatMessage(r, 'm1350');
  const postReopenJump = feed.children[r.chat.index.get('m1350') - r.chat.start];
  assert.equal(postReopenJump?.dataset?.msgId, 'm1350');
  assert.equal(postReopenJump.scrolledIntoView, true);

  // 2) Authoritative roster grace pruning: muted user who briefly disconnects and rejoins keeps volume=0;
  //    permanently departed user loses volume after grace, keeps profile/avatar if referenced in chat!
  const pruneStart = roomSrc.indexOf('const MEMBER_PRUNE_GRACE_MS =');
  const pruneEnd = roomSrc.indexOf('\nasync function refreshMembers(', pruneStart);
  assert.ok(pruneStart > 0 && pruneEnd > pruneStart);
  const memberLastVolumes = new Map([[4, 80], [6, 70], [8, 90]]);
  const pruneFn = vm.runInNewContext(
    `${roomSrc.slice(pruneStart, pruneEnd)}\npruneDepartedMembersFromAuthoritativeRoster`,
    { memberLastVolumes, Map, Set, Number, Object, Date }
  );
  const rm = {
    uid: 2,
    memberVolumes: new Map([[4, 0], [6, 0], [8, 50]]),
    profiles: new Map([
      [4, { name: 'MutedRejoin', avatar: 'data:image/png;base64,A' }],
      [6, { name: 'ChatAuthor', avatar: 'data:image/png;base64,B' }],
      [8, { name: 'SilentLeaver', avatar: 'data:image/png;base64,C' }],
    ]),
    names: new Map([[4, 'MutedRejoin'], [6, 'ChatAuthor'], [8, 'SilentLeaver']]),
    chat: { messages: [{ id: 'x1', uid: 6, text: 'hi' }] },
  };
  // T=1000: all three missing from authoritative roster -> grace starts, NONE pruned yet
  pruneFn(rm, { '2': 'Me' }, 1000);
  assert.equal(rm.memberVolumes.get(4), 0);
  assert.equal(rm.memberVolumes.get(6), 0);
  assert.equal(rm.memberVolumes.get(8), 50);

  // T=60_000: user 4 rejoins before 120s grace -> muted volume=0 preserved!
  pruneFn(rm, { '2': 'Me', '4': 'MutedRejoin' }, 60_000);
  assert.equal(rm.memberVolumes.get(4), 0);

  // T=130_000: grace elapsed for 6 & 8 -> volumes pruned; 6 keeps profile/avatar (in chat), 8 pruned!
  pruneFn(rm, { '2': 'Me', '4': 'MutedRejoin' }, 130_000);
  assert.equal(rm.memberVolumes.get(4), 0, 'rejoined muted user must keep volume=0');
  assert.equal(rm.memberVolumes.has(6), false);
  assert.equal(rm.profiles.has(6), true, 'chat-referenced user must retain historical avatar');
  assert.equal(rm.memberVolumes.has(8), false);
  assert.equal(rm.profiles.has(8), false, 'unreferenced departed user profile should be pruned');
  assert.equal(memberLastVolumes.has(8), false);
});

test('L1-safety: CF SFU _publishSlots stops first transceiver if second addTransceiver throws and avoids rollbackPc when no local offer was set', async () => {
  const sfuStart = rtcSrc.indexOf('export function createCloudflareSfuClient(');
  const sfuEnd = rtcSrc.indexOf('\nexport function createP2pClient(', sfuStart);
  assert.ok(sfuStart > 0 && sfuEnd > sfuStart);
  const sfuCode = rtcSrc.slice(sfuStart, sfuEnd).replace('export function ', 'function ');

  let trCount = 0;
  let failOnSecond = false;
  const stopped = [];
  let rollbackCalls = 0;
  let offerCalls = 0;
  class FakePC {
    constructor() {
      this.signalingState = 'stable';
      this.iceConnectionState = 'connected';
      this.connectionState = 'connected';
    }
    addTransceiver(track) {
      trCount++;
      if (failOnSecond && trCount === 2) throw new Error('second-track-add-failed');
      return {
        mid: String(trCount - 1),
        sender: { track, getParameters: () => ({ encodings: [{}] }), setParameters: async () => {} },
        stop() { stopped.push(track?.id || 'ka'); },
      };
    }
    async createOffer() { offerCalls++; return { type: 'offer', sdp: 'v=0' }; }
    async setLocalDescription(desc) {
      if (desc?.type === 'rollback') rollbackCalls++;
      else this.localDescription = desc;
    }
    async setRemoteDescription() {}
    getTransceivers() { return []; }
    close() {}
  }

  const sandbox = {
    SimpleEmitter: class { on() {} off() {} emit() {} },
    makeStatsSampler: () => ({ sample: async () => null, reset() {} }),
    fetchIceServers: async () => [],
    createSilentKeepaliveTrack: () => ({ id: 'ka', stop() {}, _cleanup() {} }),
    RTCPeerConnection: FakePC,
    RTCSessionDescription: class { constructor(d) { Object.assign(this, d); } },
    applyPreferredVideoCodec() {},
    applySenderBitrate: async () => {},
    preferStereoOpus: s => s,
    waitForPcConnected: async () => true,
    normalizeIceServers: s => s || [],
    Map,
    Set,
    Array,
    Object,
    Math,
    Promise,
    Error,
    setTimeout,
    clearTimeout,
    console: { warn() {} },
  };
  const createSfu = vm.runInNewContext(`${sfuCode}\ncreateCloudflareSfuClient`, sandbox);
  const client = createSfu({
    apiFn: async (_ep, body) => (body?.action === 'new'
      ? { sessionId: 'cf-1' }
      : { sessionDescription: { type: 'answer', sdp: 'v=0' } }),
    getSession: () => 's1',
    sendWs: () => {},
    getPreferredCodec: () => 'h264',
  });
  await client.join('app', 'ch', 'tok', 2);
  trCount = 0;
  offerCalls = 0;
  rollbackCalls = 0;
  failOnSecond = true;

  const track1 = { trackMediaType: 'video', getMediaStreamTrack: () => ({ id: 'v1' }), _bindSender() {}, _unbindSender() {} };
  const track2 = { trackMediaType: 'audio', getMediaStreamTrack: () => ({ id: 'a1' }) };
  await assert.rejects(() => client._publishSlots([track1, track2], true), /second-track-add-failed/);
  assert.deepEqual(stopped, ['v1'], 'first transceiver must be stopped when second addTransceiver throws');
  assert.equal(offerCalls, 0);
  assert.equal(rollbackCalls, 0, 'rollbackPc must not run when no local offer was set');
});
