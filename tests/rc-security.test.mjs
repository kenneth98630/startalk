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

const RC_HELPER_CS = fileURLToPath(new URL('../desktop/rc-helper.cs', import.meta.url));
const roomSource = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');

const require = createRequire(import.meta.url);
const {
  createRcController,
  resolveStrictRcDisplay,
  mapNormalizedToPhysicalPoint,
  RC_EMERGENCY_SHORTCUT,
} = require('../desktop/rc-controller.cjs');

function makeFakeChild({ autoExitOnEnd = false } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.killed = false;
  child.exitCode = null;
  child.killCount = 0;
  child.kill = () => {
    child.killCount++;
    child.killed = true;
    child.exitCode = 1;
    child.emit('exit', 1);
  };
  const stdin = new EventEmitter();
  stdin.writable = true;
  stdin.ended = false;
  stdin.writes = [];
  stdin.returnFalseNext = false;
  stdin.throwOnWrite = false;
  stdin.write = chunk => {
    if (stdin.throwOnWrite) throw new Error('EPIPE');
    stdin.writes.push(String(chunk));
    if (stdin.returnFalseNext) {
      stdin.returnFalseNext = false;
      return false;
    }
    return true;
  };
  stdin.end = () => {
    stdin.ended = true;
    stdin.writable = false;
    if (autoExitOnEnd && child.exitCode === null) {
      queueMicrotask(() => {
        if (child.exitCode === null) {
          child.exitCode = 0;
          child.emit('exit', 0);
        }
      });
    }
  };
  child.stdin = stdin;
  return child;
}

function makeScreen(displays) {
  let list = displays.slice();
  return {
    setDisplays(next) { list = next.slice(); },
    getAllDisplays: () => list,
    // Realistic multi-monitor DIP -> physical conversion using display scaleFactor without double-scaling
    dipToScreenPoint(pt) {
      const d = list.find(x =>
        pt.x >= x.bounds.x && pt.x < x.bounds.x + x.bounds.width &&
        pt.y >= x.bounds.y && pt.y < x.bounds.y + x.bounds.height
      ) || list[0];
      const sf = d.scaleFactor || 1;
      return {
        x: d.physOriginX + Math.round((pt.x - d.bounds.x) * sf),
        y: d.physOriginY + Math.round((pt.y - d.bounds.y) * sf),
      };
    },
  };
}

test('B2-1: strict display.id pinning, multi-DPI negative-origin coordinates (corners + center), and unplug immediate revocation', async () => {
  const displays = [
    { id: 101, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, physOriginX: 0, physOriginY: 0 },
    { id: 202, bounds: { x: -1280, y: 0, width: 1280, height: 720 }, scaleFactor: 1.5, physOriginX: -1920, physOriginY: 0 },
    { id: 303, bounds: { x: 0, y: -1080, width: 1920, height: 1080 }, scaleFactor: 2.0, physOriginX: 0, physOriginY: -2160 },
  ];
  const screen = makeScreen(displays);
  const children = [];
  const revoked = [];
  const shortcuts = new Map();
  const ctrl = createRcController({
    screen,
    globalShortcut: {
      register: (k, cb) => { shortcuts.set(k, cb); return true; },
      unregister: k => shortcuts.delete(k),
    },
    spawnHelper: () => { const c = makeFakeChild({ autoExitOnEnd: true }); children.push(c); return c; },
    checkAndApplyAntiCheat: async () => false,
    isAntiCheatBlocked: () => false,
    onRevoked: reason => revoked.push(reason),
  });

  // Unknown displayId or ambiguous index MUST fail closed (never guess primary!)
  assert.equal(resolveStrictRcDisplay(displays, 'screen:999:0', ''), null);
  assert.equal(resolveStrictRcDisplay(displays, 'screen:0:0', ''), null);
  const badRes = await ctrl.setActive({ active: true, sourceId: 'screen:0:0', displayId: '' });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, 'display-not-found');
  assert.equal(children.length, 0);

  // Pin left negative-origin 150% DPI display (id=202)
  const okLeft = await ctrl.setActive({ active: true, sourceId: 'screen:202:0', displayId: '202' });
  assert.equal(okLeft.ok, true);
  assert.equal(ctrl.getPinnedDisplayId(), '202');

  // Verify all 4 corners + center on left 150% monitor (-1920..0 physical)
  const ptsLeft = [
    mapNormalizedToPhysicalPoint(displays[1], screen, 0, 0),
    mapNormalizedToPhysicalPoint(displays[1], screen, 1, 0),
    mapNormalizedToPhysicalPoint(displays[1], screen, 0, 1),
    mapNormalizedToPhysicalPoint(displays[1], screen, 1, 1),
    mapNormalizedToPhysicalPoint(displays[1], screen, 0.5, 0.5),
  ];
  assert.deepEqual(ptsLeft[0], { x: -1920, y: 0 });
  assert.deepEqual(ptsLeft[1], { x: -1, y: 0 });
  assert.deepEqual(ptsLeft[2], { x: -1920, y: 1079 });
  assert.deepEqual(ptsLeft[3], { x: -1, y: 1079 });
  assert.deepEqual(ptsLeft[4], { x: -960, y: 540 });

  // Verify top negative-origin 200% DPI monitor (id=303, y=-2160..0 physical)
  assert.deepEqual(mapNormalizedToPhysicalPoint(displays[2], screen, 0, 0), { x: 0, y: -2160 });
  assert.deepEqual(mapNormalizedToPhysicalPoint(displays[2], screen, 1, 1), { x: 3838, y: -2 });

  // Unplug secondary monitor 202 -> MUST immediately revoke, releaseAll, and NEVER redirect to primary 101!
  screen.setDisplays([displays[0], displays[2]]);
  ctrl.syncDisplay();
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(revoked, ['display-removed']);
  assert.ok(children[0].stdin.writes.some(w => w.includes('"releaseAll"')));
  assert.equal(children[0].stdin.ended, true);
  assert.equal(ctrl.sendInput({ kind: 'down', x: 0.5, y: 0.5, btn: 0 }), false);
});

test('B2-2: stop() bumps rcSetGen on hotkey & helper-error so in-flight setActive cannot resurrect RC', async () => {
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1, physOriginX: 0, physOriginY: 0 }];
  const screen = makeScreen(displays);
  const children = [];
  const shortcuts = new Map();
  const revoked = [];
  let acGate = null;

  const ctrl = createRcController({
    screen,
    globalShortcut: {
      register: (k, cb) => { shortcuts.set(k, cb); return true; },
      unregister: k => shortcuts.delete(k),
    },
    spawnHelper: () => { const c = makeFakeChild({ autoExitOnEnd: true }); children.push(c); return c; },
    checkAndApplyAntiCheat: () => acGate ? acGate.promise : Promise.resolve(false),
    isAntiCheatBlocked: () => false,
    onRevoked: r => revoked.push(r),
  });

  // Start active session so hotkey is registered
  assert.equal((await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' })).ok, true);

  // Start second setActive that awaits AC check, then press emergency hotkey mid-await!
  acGate = Promise.withResolvers();
  const pendingStart = ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  shortcuts.get(RC_EMERGENCY_SHORTCUT)();
  assert.deepEqual(revoked, ['hotkey']);
  acGate.resolve(false);
  const res = await pendingStart;
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'cancelled');
  assert.equal(ctrl.isActive(), false);

  // Repeat with helper-error during pending setActive
  acGate = null;
  assert.equal((await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' })).ok, true);
  const helper2 = children[children.length - 1];
  acGate = Promise.withResolvers();
  const pending2 = ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  helper2.emit('exit', 1);
  acGate.resolve(false);
  const res2 = await pending2;
  assert.equal(res2.ok, false);
  assert.equal(res2.reason, 'cancelled');
  assert.equal(ctrl.isActive(), false);
});

test('B2-3: stdin backpressure never re-sends write(false) chunk, coalesces moves while ordering keys, revokes on overflow/timeout/EPIPE, and isolates old drain', async () => {
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1000, height: 1000 }, scaleFactor: 1, physOriginX: 0, physOriginY: 0 }];
  const screen = makeScreen(displays);
  const children = [];
  const revoked = [];
  const ctrl = createRcController({
    screen,
    globalShortcut: { register: () => true, unregister() {} },
    spawnHelper: () => { const c = makeFakeChild({ autoExitOnEnd: true }); children.push(c); return c; },
    checkAndApplyAntiCheat: async () => false,
    isAntiCheatBlocked: () => false,
    onRevoked: r => revoked.push(r),
    maxPendingInputs: 4,
    drainTimeoutMs: 40,
  });

  await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  const c1 = children[0];
  c1.stdin.returnFalseNext = true;

  // 1) First move triggers write(false) -> accepted by stream, MUST NOT be duplicated on drain!
  ctrl.sendInput({ kind: 'move', x: 0.1, y: 0.1 });
  // Consecutive moves while waiting drain coalesce into latest move (0.3)
  ctrl.sendInput({ kind: 'move', x: 0.2, y: 0.2 });
  ctrl.sendInput({ kind: 'move', x: 0.3, y: 0.3 });
  // Non-move keydown preserves order, followed by another move
  ctrl.sendInput({ kind: 'keydown', vk: 65 });
  ctrl.sendInput({ kind: 'move', x: 0.4, y: 0.4 });
  assert.equal(ctrl.getPendingCount(), 3); // [move 0.3, keydown 65, move 0.4]

  c1.stdin.emit('drain');
  assert.equal(ctrl.getPendingCount(), 0);
  const parsed = c1.stdin.writes.map(l => JSON.parse(l));
  assert.deepEqual(parsed.map(p => [p.kind, p.px ?? p.vk]), [
    ['move', 100], // accepted on write(false) once!
    ['move', 300], // coalesced 0.2+0.3 -> 0.3
    ['keydown', 65],
    ['move', 400],
  ]);

  // 2) Queue overflow (> maxPendingInputs=4) revokes immediately, discards pending, sends releaseAll + end
  c1.stdin.returnFalseNext = true;
  ctrl.sendInput({ kind: 'keydown', vk: 66 });
  for (let i = 0; i < 5; i++) ctrl.sendInput({ kind: 'keydown', vk: 67 + i });
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(revoked, ['backpressure']);
  assert.ok(c1.stdin.writes[c1.stdin.writes.length - 1].includes('"releaseAll"'));
  assert.equal(c1.stdin.ended, true);

  // 3) Start session 2 -> old c1 emitting 'drain' MUST NOT disturb session 2; EPIPE on c2 revokes cleanly
  await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  const c2 = children[1];
  c2.stdin.returnFalseNext = true;
  ctrl.sendInput({ kind: 'keydown', vk: 70 });
  ctrl.sendInput({ kind: 'keydown', vk: 71 });
  c1.stdin.emit('drain'); // stale child!
  assert.equal(ctrl.getPendingCount(), 1, 'old child drain must never wake new session');

  c2.stdin.emit('error', new Error('EPIPE'));
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(revoked, ['backpressure', 'pipe-error']);

  // 4) Drain timeout (40ms) actually revokes with 'backpressure' and sends releaseAll + end
  assert.equal((await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' })).ok, true);
  const c3 = children[2];
  c3.stdin.returnFalseNext = true;
  ctrl.sendInput({ kind: 'keydown', vk: 72 });
  await new Promise(r => setTimeout(r, 70));
  assert.equal(ctrl.isActive(), false);
  assert.deepEqual(revoked, ['backpressure', 'pipe-error', 'backpressure']);
  assert.ok(c3.stdin.writes[c3.stdin.writes.length - 1].includes('"releaseAll"'));
  assert.equal(c3.stdin.ended, true);
});

test('B2-5: delayed previous helper exit gates new authorization; timeout rejects; sync spawn throw leaves rcActive clean', async () => {
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1000, height: 1000 }, scaleFactor: 1, physOriginX: 0, physOriginY: 0 }];
  const screen = makeScreen(displays);
  const children = [];
  let spawnMode = 'manual';
  const ctrl = createRcController({
    screen,
    globalShortcut: { register: () => true, unregister() {} },
    spawnHelper: () => {
      if (spawnMode === 'throw') throw new Error('EACCES');
      const c = makeFakeChild({ autoExitOnEnd: false });
      if (spawnMode === 'stubborn') {
        // Simulates OS process refusing to confirm exit even after kill()
        c.kill = () => { c.killCount++; c.killed = true; };
      }
      children.push(c);
      return c;
    },
    checkAndApplyAntiCheat: async () => false,
    isAntiCheatBlocked: () => false,
    prevExitWaitMs: 60,
    gracefulKillMs: 500,
  });

  // 1) Session A active -> start B while A has NOT exited yet -> B must wait until A emits 'exit'
  const rA = await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  assert.equal(rA.ok, true);
  const childA = children[0];
  let bSettled = false;
  const pB = ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' }).then(r => { bSettled = true; return r; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(bSettled, false, 'session B must not start before A confirms exit');
  assert.equal(children.length, 1);
  // Emitting 'error' alone must NOT count as exit!
  childA.emit('error', new Error('transient'));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(bSettled, false, 'error alone must not unblock new authorization');
  childA.exitCode = 0;
  childA.emit('exit', 0);
  const rB = await pB;
  assert.equal(rB.ok, true);
  assert.equal(children.length, 2);

  // Cleanly exit B, then test stubborn helper timeout rejection
  const childB = children[1];
  ctrl.stop(null);
  childB.exitCode = 0;
  childB.emit('exit', 0);

  spawnMode = 'stubborn';
  assert.equal((await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' })).ok, true);
  const stubborn = children[2];
  const rC = await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  assert.equal(rC.ok, false);
  assert.equal(rC.reason, 'previous-helper-exiting');
  assert.equal(ctrl.isActive(), false);
  stubborn.exitCode = 1;
  stubborn.emit('exit', 1);

  // Sync spawn throw must leave rcActive clean
  spawnMode = 'throw';
  const rD = await ctrl.setActive({ active: true, sourceId: 'screen:1:0', displayId: '1' });
  assert.equal(rD.ok, false);
  assert.equal(rD.reason, 'missing-helper');
  assert.equal(ctrl.isActive(), false);
});

test('B2-4: rc-helper.cs (compiled with fake SendInput harness, zero desktop injection) tracks held state accurately and preserves local yield on releaseAll', { skip: process.platform !== 'win32' }, () => {
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe';
  const dir = mkdtempSync(join(tmpdir(), 'rc-harness-'));
  const outExe = join(dir, 'rc-helper-test.exe');
  try {
    execFileSync(csc, [
      '/nologo', '/target:exe', '/platform:x64',
      '/d:RC_TEST_HARNESS',
      '/r:System.Web.Extensions.dll',
      `/out:${outExe}`,
      RC_HELPER_CS,
    ]);
    const script = [
      // 1) Failed keydown (SendInput==0) MUST NOT record vk 65 in heldKeys, so subsequent keyup 65 does NOT inject KEYUP!
      { kind: '_testFailNext', count: 1 },
      { kind: 'keydown', vk: 65 },
      { kind: '_testDump' },
      { kind: 'keyup', vk: 65 },
      // 2) Successful keydown 66 records vk 66; keyup fails once then retries and succeeds!
      { kind: 'keydown', vk: 66 },
      { kind: '_testDump' },
      { kind: '_testFailNext', count: 1 },
      { kind: 'keyup', vk: 66 },
      { kind: '_testDump' },
      // 3) Local user takeover releases held key 67 & sets 1500ms yield; late remote keyup 67 does NOT re-inject KEYUP;
      //    ordinary releaseAll MUST NOT clear localYieldUntilMs!
      { kind: 'move', px: 100, py: 100 },
      { kind: 'keydown', vk: 67 },
      { kind: '_testAdvanceMs', ms: 120 },
      { kind: '_testSetCursor', x: 500, y: 500 }, // local user grabbed mouse!
      { kind: 'keydown', vk: 68 }, // triggers local yield -> releases 67, blocks 68!
      { kind: 'keyup', vk: 67 },   // late remote keyup -> MUST NOT inject second KEYUP!
      { kind: 'releaseAll' },      // MUST preserve 1500ms yield!
      { kind: '_testDump' },
      { kind: 'keydown', vk: 69 }, // still inside 1500ms yield -> MUST be blocked!
      // 4) Remote mouse drag interrupted by local user takeover -> late remote mouse up MUST NOT inject second LEFTUP!
      { kind: '_testAdvanceMs', ms: 2000 },
      { kind: 'down', btn: 0, px: 500, py: 500 },
      { kind: '_testAdvanceMs', ms: 120 },
      { kind: '_testSetCursor', x: 700, y: 700 }, // local user grabs mouse during drag!
      { kind: 'up', btn: 0, px: 500, py: 500 },   // takeover releases left once; MUST NOT inject second LEFTUP!
    ].map(x => JSON.stringify(x)).join('\n') + '\n';

    const run = spawnSync(outExe, [], { input: script, encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 0, run.stderr);
    const lines = run.stdout.trim().split(/\r?\n/);

    // After failed keydown 65 -> keys=0, and NO INJECT_OK|KEY|UP|65 anywhere!
    assert.ok(lines.includes('INJECT_FAIL|KEY|DOWN|65'));
    assert.equal(lines.some(l => l === 'INJECT_OK|KEY|UP|65'), false, 'unheld key 65 must never inject KEYUP');

    // key 66 failed once on up then succeeded on retry -> keys=0
    assert.ok(lines.includes('INJECT_FAIL|KEY|UP|66'));
    assert.ok(lines.includes('INJECT_OK|KEY|UP|66'));

    // key 67 released EXACTLY ONCE during local takeover (late keyup did NOT inject a second KEYUP)
    assert.equal(lines.filter(l => l === 'INJECT_OK|KEY|UP|67').length, 1);

    // key 68 and key 69 (even after ordinary releaseAll!) were blocked during 1500ms local yield
    assert.equal(lines.some(l => l.includes('KEY|DOWN|68')), false);
    assert.equal(lines.some(l => l.includes('KEY|DOWN|69')), false);
    assert.ok(lines.some(l => l.includes('yieldUntil=1620|now=120')), 'releaseAll must preserve localYieldUntilMs');

    // Mouse left button held during takeover was released EXACTLY ONCE (MOUSEEVENTF_LEFTUP = 0x4, no duplicate LEFTUP!)
    assert.equal(lines.filter(l => l === 'INJECT_OK|MOUSE|4').length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B2-6: room.js cancelPendingRcAllow synchronously invalidates legacy/new allow without killing newer B (including same UID)', async () => {
  const cancelStart = roomSource.indexOf('let globalRcAllowOwnerSeq = 0;');
  const cancelEnd = roomSource.indexOf('\nfunction stopRemoteControl(', cancelStart);
  const allowStart = roomSource.indexOf("if ($('rcAllowBtn')) {");
  const allowEnd = roomSource.indexOf("\nif ($('rcDenyBtn')) {", allowStart);
  assert.ok(cancelStart > 0 && cancelEnd > cancelStart && allowStart > 0 && allowEnd > allowStart);

  const rcAllowBtn = { onclick: null };
  const setActiveCalls = [];
  const wsSent = [];
  const pendingResolvers = [];
  const desktopApp = {
    rcSetActive: payload => {
      setActiveCalls.push({ ...payload });
      if (!payload.active) return Promise.resolve({ ok: true });
      const d = Promise.withResolvers();
      pendingResolvers.push(d);
      return d.promise;
    },
  };
  const screenObj = { published: true, rcMeta: { sourceId: 'screen:1:0', displayId: '1' } };
  const r = {
    joined: true,
    screen: screenObj,
    rcPendingIn: null,
    rcAllowing: false,
    rcAllowingUid: 0,
    rcAllowingSeq: 0,
    rcAllowingGlobalSeq: 0,
    rcAllowingScreen: null,
    rcAllowSeq: 0,
    rcState: null,
  };
  const sandbox = {
    $: id => (id === 'rcAllowBtn' ? rcAllowBtn : null),
    room: r,
    desktopApp,
    renderRcUi() {},
    sendRoomWs: (_r, msg) => wsSent.push(msg),
    noteKey() {},
    Boolean,
    Promise,
  };
  const api = vm.runInNewContext(
    `${roomSource.slice(cancelStart, cancelEnd)}\n${roomSource.slice(allowStart, allowEnd)}\n({ cancelPendingRcAllow })`,
    sandbox
  );

  // Case 1: Legacy exe (no sessionId), cancel pending A when NO B exists -> sync active:false sent immediately AND late A reply cleans up safely
  r.rcPendingIn = { fromUid: 4, fromName: 'Alice' };
  const pA1 = rcAllowBtn.onclick();
  assert.equal(r.rcAllowing, true);
  assert.equal(setActiveCalls.length, 1);
  assert.equal(setActiveCalls[0].active, true);

  api.cancelPendingRcAllow(r, { expectedUid: 4, sendActiveFalse: true });
  assert.equal(r.rcAllowing, false);
  assert.equal(setActiveCalls.length, 2, 'cancelPendingRcAllow must synchronously send active:false');
  assert.equal(setActiveCalls[1].active, false);

  // Late legacy reply { ok: true } (no sessionId) arrives with NO newer B -> defensive stop allowed, state stays inactive
  pendingResolvers.shift().resolve({ ok: true });
  await pA1;
  assert.equal(r.rcState, null);
  assert.equal(setActiveCalls.length, 3);
  assert.equal(setActiveCalls[2].active, false);

  // Case 2: Same UID (4) request #1 cancelled, immediately followed by request #2 (same UID 4!)
  //         Late reply from #1 (legacy OR new) MUST NOT clear #2's rcAllowing OR send unscoped active:false!
  setActiveCalls.length = 0;
  r.rcPendingIn = { fromUid: 4, fromName: 'Alice' };
  const pSame1 = rcAllowBtn.onclick();
  api.cancelPendingRcAllow(r, { expectedUid: 4, sendActiveFalse: true }); // sync invalidates #1
  assert.equal(setActiveCalls.length, 2); // [true(#1), false(#1)]

  // Now immediately allow request #2 from SAME UID 4
  r.rcPendingIn = { fromUid: 4, fromName: 'Alice' };
  const pSame2 = rcAllowBtn.onclick();
  assert.equal(r.rcAllowing, true);
  assert.equal(setActiveCalls.length, 3); // [true(#1), false(#1), true(#2)]

  // Late reply for #1 arrives (legacy: no sessionId) -> MUST NOT touch #2 or send active:false!
  pendingResolvers.shift().resolve({ ok: true });
  await pSame1;
  assert.equal(r.rcAllowing, true, 'stale #1 reply must NEVER clear #2 rcAllowing even for same UID');
  assert.equal(setActiveCalls.length, 3, 'stale legacy #1 must NEVER blindly send active:false while #2 is active');

  // Now #2 resolves (new exe with sessionId=77) -> activates cleanly
  pendingResolvers.shift().resolve({ ok: true, sessionId: 77 });
  await pSame2;
  assert.equal(r.rcState?.peerUid, 4);
  assert.equal(r.rcState?.sessionId, 77);

  // Case 3: New exe request #3 superseded by #4 -> late #3 with sessionId=80 sends ONLY scoped { active: false, sessionId: 80 }
  r.rcState = null;
  setActiveCalls.length = 0;
  r.rcPendingIn = { fromUid: 6, fromName: 'Bob' };
  const pNew3 = rcAllowBtn.onclick();
  api.cancelPendingRcAllow(r, { expectedUid: 6, sendActiveFalse: true });
  r.rcPendingIn = { fromUid: 8, fromName: 'Carol' };
  const pNew4 = rcAllowBtn.onclick();
  pendingResolvers.shift().resolve({ ok: true, sessionId: 80 });
  await pNew3;
  assert.equal(r.rcAllowing, true);
  assert.equal(r.rcAllowingUid, 8);
  assert.deepEqual(setActiveCalls[setActiveCalls.length - 1], { active: false, sessionId: 80 });
  pendingResolvers.shift().resolve({ ok: true, sessionId: 81 });
  await pNew4;
  assert.equal(r.rcState?.peerUid, 8);
  assert.equal(r.rcState?.sessionId, 81);
});
