import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { createAudioLoopbackController } = require('../desktop/audio-loopback-controller.cjs');
const LOOPBACK_CS = fileURLToPath(new URL('../desktop/audio-loopback.cs', import.meta.url));
const roomSource = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');

function makeFakeLoopbackChild(args) {
  const child = new EventEmitter();
  child.args = args;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.exitCode = null;
  child.killCount = 0;
  child.kill = () => {
    child.killCount++;
    child.killed = true;
    if (child.exitCode === null) {
      child.exitCode = 1;
      child.emit('exit', 1);
    }
  };
  child.emitReady = () => {
    child.stderr.emit('data', Buffer.from('READY pid=123 mode=include rate=48000 ch=2 bits=16\n'));
  };
  child.emitExit = code => {
    if (child.exitCode !== null) return;
    child.exitCode = code;
    child.emit('exit', code);
  };
  return child;
}

test('B1-1: audio-loopback.cs compiled harness enforces Copy -> ReleaseBuffer(once) -> Write, S_BUFFER_EMPTY, 0-frame, silent, DEVICE_INVALIDATED & broken pipe', { skip: process.platform !== 'win32' }, () => {
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  const dir = mkdtempSync(join(tmpdir(), 'loopback-harness-'));
  const outExe = join(dir, 'audio-loopback-test.exe');
  try {
    execFileSync(csc, [
      '/nologo', '/target:exe', '/platform:x64',
      '/d:LOOPBACK_TEST_HARNESS',
      '/main:StarTalkAudio.LoopbackHarnessMain',
      `/out:${outExe}`,
      LOOPBACK_CS,
    ]);
    const run = spawnSync(outExe, [], { encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.ok(run.stdout.includes('LOOPBACK_HARNESS_OK'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B1-2: audio-loopback-controller isolates sessionId, blocks stale retry from killing B, rejects empty/wrong stop, and enforces AC from pending through READY', async () => {
  const children = [];
  const chunks = [];
  const ended = [];
  let acBlocked = false;
  let acGate = null;

  const ctrl = createAudioLoopbackController({
    hasHelper: () => true,
    spawnHelper: args => {
      const c = makeFakeLoopbackChild(args);
      children.push(c);
      return c;
    },
    checkAndApplyAntiCheat: () => acGate ? acGate.promise : Promise.resolve(acBlocked),
    isAntiCheatBlocked: () => acBlocked,
    ensureAntiCheatPoll: () => {},
    maybeStopAntiCheatPoll: () => {},
    onChunk: (buf, sid) => { chunks.push({ len: buf.byteLength, sid }); return true; },
    onEnded: (reason, sid) => { ended.push({ reason, sid }); },
    chunkBytes: 8,
    readyTimeoutMs: 500,
  });

  // 1) Start session A (isolated)
  const pA = ctrl.start({ sourceId: 'window:100:0', isolateWindow: true });
  await Promise.resolve();
  assert.equal(children.length, 1);
  children[0].emitReady();
  const rA = await pA;
  assert.equal(rA.ok, true);
  assert.equal(rA.sessionId, 1);
  assert.equal(ctrl.isIsolatedActive(), true);

  children[0].stdout.emit('data', Buffer.alloc(8, 7));
  assert.deepEqual(chunks, [{ len: 8, sid: 1 }]);

  // 2) Empty object {} or mismatched sessionId MUST NOT degrade to stop-all!
  assert.equal(ctrl.stop({}), false);
  assert.equal(ctrl.stop({ sessionId: 999 }), false);
  assert.equal(ctrl.stop({ sessionId: 'bad' }), false);
  assert.equal(ctrl.getActiveSessionId(), 1);
  assert.equal(children[0].killed, false);

  // 3) Session A exits with code 20 (device-invalidated) -> becomes retryable
  children[0].emitExit(20);
  assert.deepEqual(ended, [{ reason: 'device-invalidated', sid: 1 }]);
  assert.equal(ctrl.getRetryableSessionId(), 1);

  // 4) New session B starts before A's retry fires -> stale retry for A MUST be rejected WITHOUT killing B!
  const pB = ctrl.start({ sourceId: 'window:200:0', isolateWindow: true });
  await Promise.resolve();
  children[1].emitReady();
  const rB = await pB;
  assert.equal(rB.ok, true);
  assert.equal(rB.sessionId, 2);

  const staleRetry = await ctrl.start({ sourceId: 'window:100:0', isolateWindow: true, expectedPreviousId: 1 });
  assert.equal(staleRetry.ok, false);
  assert.equal(staleRetry.reason, 'stale-retry');
  assert.equal(ctrl.getActiveSessionId(), 2);
  assert.equal(children[1].killed, false);

  // 5) Session B exits with code 20 -> valid retry with expectedPreviousId=2 succeeds once; duplicate fails
  children[1].emitExit(20);
  const pB2 = ctrl.start({ sourceId: 'window:200:0', isolateWindow: true, expectedPreviousId: 2 });
  const dupRetry = await ctrl.start({ sourceId: 'window:200:0', isolateWindow: true, expectedPreviousId: 2 });
  assert.equal(dupRetry.ok, false);
  assert.equal(dupRetry.reason, 'stale-retry');
  await Promise.resolve();
  children[2].emitReady();
  const rB2 = await pB2;
  assert.equal(rB2.ok, true);
  assert.equal(rB2.sessionId, 3);

  // 6) Scoped stop with matching ID stops session 3; legacy no-arg stop works too
  assert.equal(ctrl.stop({ sessionId: 2 }), false);
  assert.equal(ctrl.stop({ sessionId: 3 }), true);
  assert.equal(ctrl.getActiveSessionId(), null);

  // 7) AC detected during pending phase (before child spawn) aborts isolated start
  acGate = Promise.withResolvers();
  const pPendingAc = ctrl.start({ sourceId: 'window:300:0', isolateWindow: true });
  assert.equal(ctrl.isIsolatedActive(), true, 'pending isolated start must already count as isolated for AC');
  acBlocked = true;
  ctrl.revokeForAntiCheat();
  acGate.resolve(true);
  const rPendingAc = await pPendingAc;
  assert.equal(rPendingAc.ok, false);
  assert.ok(rPendingAc.reason === 'anticheat' || rPendingAc.reason === 'cancelled');

  // 8) AC becomes blocked AFTER spawn but BEFORE READY -> rejected right before READY, never leaks system audio
  acGate = null;
  acBlocked = false;
  const pPreReadyAc = ctrl.start({ sourceId: 'window:400:0', isolateWindow: true });
  await Promise.resolve();
  const preReadyChild = children[children.length - 1];
  acBlocked = true;
  preReadyChild.emitReady();
  const rPreReadyAc = await pPreReadyAc;
  assert.equal(rPreReadyAc.ok, false);
  assert.equal(rPreReadyAc.reason, 'anticheat');
  assert.equal(preReadyChild.killed, true);
});

test('B1-3: room.js createDesktopLoopbackAudioTrack handles early ended in await window, sessionId chunk/stop isolation, and legacy exe ownerGen guard', async () => {
  const startIdx = roomSource.indexOf('let localLoopbackOwnerGen = 0;');
  const endIdx = roomSource.indexOf('\nasync function chooseElectronSource()', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'could not locate createDesktopLoopbackAudioTrack in room.js');
  const fnSrc = roomSource.slice(startIdx, endIdx);

  let chunkListeners = new Set();
  let endedListeners = new Set();
  const startCalls = [];
  const stopCalls = [];
  const notes = [];
  const postedToWorklet = [];
  let startResponder = null;
  let addModuleGate = null;

  const desktopApp = {
    startAudioLoopback: payload => {
      startCalls.push(payload);
      return startResponder(payload);
    },
    stopAudioLoopback: payload => {
      stopCalls.push(payload);
      return Promise.resolve(true);
    },
    onAudioLoopbackChunk: cb => {
      chunkListeners.add(cb);
      return () => chunkListeners.delete(cb);
    },
    onAudioLoopbackEnded: cb => {
      endedListeners.add(cb);
      return () => endedListeners.delete(cb);
    },
  };

  class FakeAudioContext {
    constructor() {
      this.state = 'running';
      this.audioWorklet = {
        addModule: async () => {
          if (addModuleGate) await addModuleGate.promise;
        },
      };
    }
    resume() { return Promise.resolve(); }
    close() { return Promise.resolve(); }
    createMediaStreamDestination() {
      return { stream: { getAudioTracks: () => [{ id: 'ms-audio', stop() {} }] } };
    }
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = {
        postMessage: data => postedToWorklet.push(new Int16Array(data)),
      };
    }
    connect() {}
    disconnect() {}
  }

  const roomObj = { screen: { audio: null } };
  const ctx = {
    desktopApp,
    window: { AudioContext: FakeAudioContext },
    AudioWorkletNode: FakeAudioWorkletNode,
    Blob,
    URL: { createObjectURL: () => 'blob:mock', revokeObjectURL: () => {} },
    Uint8Array,
    Int16Array,
    Map,
    Promise,
    queueMicrotask,
    setTimeout,
    clearTimeout,
    console: { warn() {} },
    activeLoopbackCtx: null,
    activeStreamGainNode: null,
    room: roomObj,
    createStreamSoftLimiter: () => ({ gain: { connect() {}, disconnect() {} }, comp: { connect() {}, disconnect() {} } }),
    wrapLocalAudioTrack: tr => ({ tr, closed: false, close() { this.closed = true; } }),
    noteKey: k => notes.push(k),
  };

  const createFn = vm.runInNewContext(`${fnSrc}\ncreateDesktopLoopbackAudioTrack`, ctx);

  // Case 1: ended('device-invalidated', 10) arrives DURING addModule await -> MUST replay & retry with expectedPreviousId=10!
  addModuleGate = Promise.withResolvers();
  startResponder = async p => {
    if (p.expectedPreviousId === 10) return { ok: true, sessionId: 11, sampleRate: 48000, channels: 2 };
    return { ok: true, sessionId: 10, sampleRate: 48000, channels: 2 };
  };
  const pTrack1 = createFn('p2p', 'window:10:0', true);
  await new Promise(r => setTimeout(r, 10));
  for (const cb of endedListeners) cb('device-invalidated', 10);
  addModuleGate.resolve();
  const track1 = await pTrack1;
  assert.ok(track1);
  roomObj.screen.audio = track1;

  // Wait for 450ms retry timer -> should call startAudioLoopback with expectedPreviousId: 10
  await new Promise(r => setTimeout(r, 520));
  assert.equal(startCalls.length, 2);
  assert.equal(startCalls[1].expectedPreviousId, 10);

  // Stale chunk from session 10 is ignored; chunk from active session 11 is forwarded
  for (const cb of chunkListeners) cb(new Uint8Array([1, 0, 2, 0]), 10);
  assert.equal(postedToWorklet.length, 0);
  for (const cb of chunkListeners) cb(new Uint8Array([3, 0, 4, 0]), 11);
  assert.equal(postedToWorklet.length, 1);

  // Closing track1 stops ONLY session 11
  track1.close();
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0]?.sessionId, 11);

  // Case 2: Retry await window — new sessionId=12 emits ended('device-invalidated', 12) BEFORE retry startAudioLoopback resolves!
  let retryGate = Promise.withResolvers();
  startCalls.length = 0;
  stopCalls.length = 0;
  addModuleGate = null;
  startResponder = async p => {
    if (p.expectedPreviousId === 10) {
      await retryGate.promise;
      return { ok: true, sessionId: 12, sampleRate: 48000, channels: 2 };
    }
    if (p.expectedPreviousId === 12) {
      return { ok: true, sessionId: 13, sampleRate: 48000, channels: 2 };
    }
    return { ok: true, sessionId: 10, sampleRate: 48000, channels: 2 };
  };
  const trackRetry = await createFn('p2p', 'window:15:0', true);
  roomObj.screen.audio = trackRetry;
  // Trigger retry #1 (10 -> 12); while retry #1 is awaiting, new sessionId=12 emits early ended!
  for (const cb of endedListeners) cb('device-invalidated', 10);
  await new Promise(r => setTimeout(r, 490));
  assert.equal(startCalls.length, 2);
  assert.equal(startCalls[1].expectedPreviousId, 10);
  for (const cb of endedListeners) cb('device-invalidated', 12);
  retryGate.resolve();
  // Replayed early ended for 12 should schedule retry #2 (expectedPreviousId=12 -> sessionId=13)
  await new Promise(r => setTimeout(r, 520));
  assert.equal(startCalls.length, 3);
  assert.equal(startCalls[2].expectedPreviousId, 12);
  trackRetry.close();
  assert.equal(stopCalls[0]?.sessionId, 13);

  // Case 3: Legacy exe (no sessionId) -> PCM MUST reach AudioWorklet, device-invalidated retries, and A superseded by B never disturbs B!
  addModuleGate = null;
  startCalls.length = 0;
  stopCalls.length = 0;
  postedToWorklet.length = 0;
  startResponder = async () => ({ ok: true, sampleRate: 48000, channels: 2 });
  const legacyA = await createFn('p2p', 'window:20:0', true);
  roomObj.screen.audio = legacyA;
  for (const cb of chunkListeners) cb(new Uint8Array([9, 0, 10, 0]), undefined);
  assert.equal(postedToWorklet.length, 1, 'legacy exe PCM MUST reach worklet (never muted!)');

  // Legacy device-invalidated triggers automatic retry
  for (const cb of endedListeners) cb('device-invalidated', undefined);
  await new Promise(r => setTimeout(r, 520));
  assert.equal(startCalls.length, 2, 'legacy exe device-invalidated must trigger retry');

  // Legacy B supersedes legacy A -> A late PCM and A.close() MUST NOT feed or stop B
  const legacyB = await createFn('p2p', 'window:30:0', true);
  roomObj.screen.audio = legacyB;
  postedToWorklet.length = 0;
  for (const cb of chunkListeners) cb(new Uint8Array([11, 0, 12, 0]), undefined);
  assert.equal(postedToWorklet.length, 1, 'only active legacy B receives PCM');
  legacyA.close();
  assert.equal(stopCalls.length, 0, 'superseded legacy track A must not invoke unscoped stopAudioLoopback()');
  legacyB.close();
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0], undefined);

  roomObj.screen.audio = null;
  startResponder = async () => ({ok:true, sessionId:80, sampleRate:48000});
  const stopped = await createFn('p2p','window:20:0',true);
  roomObj.screen.audio = stopped;
  for(const cb of endedListeners) cb('pipe-error',80);
  assert.equal(roomObj.screen.audio,null);
  assert.ok(stopped.closed);
  assert.equal(chunkListeners.size,0);
  assert.equal(endedListeners.size,0);
  assert.equal(stopCalls.at(-1).sessionId,80);
});

test('loopback waits for real exit despite killed=true; late pending starts cannot replace a newer share',async()=>{
  const children=[];
  const ctrl=createAudioLoopbackController({
    hasHelper:()=>true, spawnHelper:args=>{
      const c=makeFakeLoopbackChild(args);
      c.kill=()=>{c.killed=true;};
      children.push(c);return c;
    },
  });
  const first=ctrl.start({});
  children[0].emitReady();
  ctrl.stop((await first).sessionId);
  const next=ctrl.start({});
  const last=ctrl.start({});
  assert.equal(children.length,1);
  children[0].emitExit(1);
  assert.equal((await next).reason,'cancelled');
  assert.equal(children.length,2);
  children[1].emitReady();
  const res=await last;
  assert.ok(res.ok);
  ctrl.stop(res.sessionId);
  children[1].emitExit(0);
});

test('loopback pipe failure during PCM handoff stops once and permits the next start',async()=>{
  const ended=[],children=[];
  const ctrl=createAudioLoopbackController({
    hasHelper:()=>true,spawnHelper:args=>{const c=makeFakeLoopbackChild(args);children.push(c);return c;},
    onChunk:()=>{throw Error('renderer gone');},onEnded:(...args)=>ended.push(args),
  });
  const start=ctrl.start({});
  children[0].emitReady();
  const a=await start;
  children[0].stdout.emit('data',Buffer.alloc(1920));
  children[0].stderr.emit('error',Error('late'));
  assert.deepEqual(ended,[['pipe-error',a.sessionId]]);
  assert.equal(ctrl.getActiveSessionId(),null);
  const b=ctrl.start({});
  children[1].emitReady();
  assert.ok((await b).ok);
  ctrl.stop();
});
