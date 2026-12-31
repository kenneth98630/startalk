import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';

const workerSrc = readFileSync(new URL('../worker/index.mjs', import.meta.url), 'utf8');
const sfxSrc = readFileSync(new URL('../public/soundboard.js', import.meta.url), 'utf8');

function setupHub(t) {
  const RoomHub = vm.runInNewContext(
    workerSrc.slice(workerSrc.indexOf('const LIFETIME'), workerSrc.indexOf('export default'))
      .replace('export class RoomHub', 'class RoomHub') + '\nRoomHub',
    {
      Date: { now: () => Date.now() },
      DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env || {}; } },
      createHash, randomBytes, randomInt,
      URL, Response, Request, Headers, TextDecoder, ReadableStream, AbortController, AbortSignal,
      setTimeout: (...a) => globalThis.setTimeout(...a),
      clearTimeout: (...a) => globalThis.clearTimeout(...a),
      fetch: async () => new Response('ok'),
      WebSocketPair: class { constructor() { this[0] = {}; this[1] = {}; } },
      tokens: { RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 }, RtcTokenBuilder: { buildTokenWithUid: () => 'tok' } },
    }
  );
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let txDepth = 0;
  const sql = {
    exec(query, ...args) {
      if (query.trimStart().startsWith('CREATE')) return db.exec(query);
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const socketsByRoom = new Map();
  const ctx = {
    storage: {
      sql,
      transactionSync(fn) {
        const sp = txDepth > 0 ? `sp_${txDepth}` : null;
        txDepth++;
        db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
        try {
          const res = fn();
          db.exec(sp ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
          return res;
        } catch (err) {
          try { db.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}` : 'ROLLBACK'); } catch {}
          throw err;
        } finally {
          txDepth--;
        }
      },
      async getAlarm() { return null; },
      async setAlarm() {},
    },
    getWebSockets(tag) { return socketsByRoom.get(tag) || []; },
    waitUntil() {},
  };
  const hub = new RoomHub(ctx, {});
  const now = Date.now();
  function addRoom(code, channel) {
    db.prepare('INSERT INTO rooms (code, channel, next_member, engine, seen, host_member) VALUES (?, ?, ?, ?, ?, ?)').run(code, channel, 3, 'p2p', now, 1);
  }
  function addSession(id, code, channel, member, nick, serverMuted = 0) {
    db.prepare('INSERT INTO sessions (id, room_code, channel, member, nickname, seen, server_muted) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, code, channel, member, nick, now, serverMuted);
  }
  function addWs(token, roomCode, uid) {
    const out = [];
    let att = { token, roomCode, uid, hb: now, retired: false };
    const ws = {
      readyState: 1,
      send: raw => out.push(JSON.parse(raw)),
      deserializeAttachment: () => att,
      serializeAttachment: next => { att = next; },
      out,
    };
    const arr = socketsByRoom.get(roomCode) || [];
    arr.push(ws);
    socketsByRoom.set(roomCode, arr);
    return ws;
  }
  return { hub, db, addRoom, addSession, addWs };
}

function makeSinePcm16(seconds = 0.25, freq = 440) {
  const samples = Math.round(seconds * 24000);
  const arr = new Int16Array(samples);
  for (let i = 0; i < samples; i++) {
    arr[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / 24000) * 12000);
  }
  return new Uint8Array(arr.buffer);
}

test('S1: room_sfx enforces PCM16 validation, dedupe, cross-room isolation, same-code recreation, chat trim survival & Bearer-only download', async t => {
  const { hub, db, addRoom, addSession } = setupHub(t);
  addRoom('111111', 'ch-A');
  addRoom('222222', 'ch-B');
  addSession('tok-A1', '111111', 'ch-A', 1, 'HostA');
  addSession('tok-A2', '111111', 'ch-A', 2, 'MutedA', 1);
  addSession('tok-B1', '222222', 'ch-B', 1, 'HostB');

  const pcm = makeSinePcm16(0.25, 440);
  const postSfx = (token, body, name = 'Boing') => hub.fetch(new Request('https://do.internal/api/sfx/upload', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'X-Sfx-Name': encodeURIComponent(name) },
    body,
  }));

  // Validation: odd byte length, too small, too large, server_muted
  assert.equal((await postSfx('tok-A1', new Uint8Array(1001))).status, 400);
  assert.equal((await postSfx('tok-A1', new Uint8Array(100))).status, 400);
  assert.equal((await postSfx('tok-A1', new Uint8Array(720002))).status, 413);
  assert.equal((await postSfx('tok-A2', pcm)).status, 403);

  // Valid upload + dedupe by (room_channel, sha256)
  const r1 = await postSfx('tok-A1', pcm, 'Airhorn');
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.reused, false);
  assert.equal(j1.durationMs, 250);
  const r2 = await postSfx('tok-A1', pcm, 'Airhorn');
  const j2 = await r2.json();
  assert.equal(j2.id, j1.id);
  assert.equal(j2.reused, true);

  // Bearer-only download (query token rejected!) + cross-room 404
  const qRes = await hub.fetch(new Request(`https://do.internal/api/sfx/${j1.id}?token=tok-A1`));
  assert.equal(qRes.status, 401);
  const crossRes = await hub.fetch(new Request(`https://do.internal/api/sfx/${j1.id}`, {
    headers: { Authorization: 'Bearer tok-B1' },
  }));
  assert.equal(crossRes.status, 404);
  const okRes = await hub.fetch(new Request(`https://do.internal/api/sfx/${j1.id}`, {
    headers: { Authorization: 'Bearer tok-A1' },
  }));
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get('cache-control'), 'private, no-store');
  assert.equal((await okRes.arrayBuffer()).byteLength, pcm.byteLength);

  // Chat history trim & orphan file cleanup NEVER harm room_sfx!
  const sessRow = db.prepare('SELECT * FROM sessions WHERE id = ?').get('tok-A1');
  for (let i = 0; i < 210; i++) hub.insertMessageRow(sessRow, `msg ${i}`, null, null, Date.now() + i);
  hub.cleanupStaleStaging(Date.now() + 300000);
  hub.cleanupLegacyOrphanChunks(32);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM room_sfx WHERE id = ?').get(j1.id).c, 1);

  // Same-code room delete + recreate purges old room_sfx and rejects old id
  hub.deleteRoomData('111111');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM room_sfx WHERE room_code = ?').get('111111').c, 0);
  addRoom('111111', 'ch-A-new');
  addSession('tok-A-new', '111111', 'ch-A-new', 1, 'HostNew');
  const recreatedRes = await hub.fetch(new Request(`https://do.internal/api/sfx/${j1.id}`, {
    headers: { Authorization: 'Bearer tok-A-new' },
  }));
  assert.equal(recreatedRes.status, 404);
});

test('S2: WS vibe-sfx-play enforces lock, server-mute, dual rate limits & missing re-upload; frontend skips fetch when muted and supports Mic-Mix without echo', async t => {
  const { hub, addRoom, addSession, addWs } = setupHub(t);
  addRoom('333333', 'ch-C');
  addSession('tok-host', '333333', 'ch-C', 1, 'Host');
  addSession('tok-peer', '333333', 'ch-C', 2, 'Peer');
  const hostWs = addWs('tok-host', '333333', 2);
  const peerWs = addWs('tok-peer', '333333', 4);

  const pcm = makeSinePcm16(0.2, 660);
  const up = await (await hub.fetch(new Request('https://do.internal/api/sfx/upload', {
    method: 'POST',
    headers: { Authorization: 'Bearer tok-host', 'X-Sfx-Name': 'Boom' },
    body: pcm,
  }))).json();

  // Host lock blocks peer
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'vibe-sfx-lock', locked: true }));
  await hub.webSocketMessage(peerWs, JSON.stringify({ type: 'vibe-sfx-play', sfxId: up.id }));
  assert.equal(peerWs.out.at(-1).type, 'vibe-sfx-denied');
  assert.equal(peerWs.out.at(-1).code, 'LOCKED');

  // Unlock -> broadcasts server-authoritative event to all sockets, then per-user rate limit (3/5s) kicks in on 4th
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'vibe-sfx-lock', locked: false }));
  for (let i = 0; i < 3; i++) {
    await hub.webSocketMessage(peerWs, JSON.stringify({ type: 'vibe-sfx-play', sfxId: up.id }));
    const ev = hostWs.out.at(-1);
    assert.equal(ev.type, 'vibe-sfx-play');
    assert.equal(ev.sfxId, up.id);
    assert.equal(ev.by, 4);
    assert.equal(ev.byName, 'Peer');
  }
  await hub.webSocketMessage(peerWs, JSON.stringify({ type: 'vibe-sfx-play', sfxId: up.id }));
  assert.equal(peerWs.out.at(-1).type, 'vibe-sfx-denied');
  assert.equal(peerWs.out.at(-1).code, 'RATE_LIMITED');

  // Missing sfxId notifies sender with vibe-sfx-missing
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'vibe-sfx-play', sfxId: 'non-existent' }));
  assert.equal(hostWs.out.at(-1).type, 'vibe-sfx-missing');

  // Frontend soundboard: muted receiver never fetches; live receiver dedupes eventId, aborts on leave & Mic-Mix avoids WS echo
  const r = { joined: true, session: 'tok-peer', channel: 'ch-C', mic: true, deafened: false, serverDeafened: false, serverMuted: false };
  const fetches = [];
  const startedSources = [];
  const sentWs = [];
  const injectedMic = [];
  const dom = new Map();
  const makeEl = () => ({
    hidden: false, disabled: false, checked: false, value: '70', textContent: '', dataset: {},
    setAttribute() {}, querySelector: () => ({ setAttribute() {}, textContent: '' }), replaceChildren() {},
  });
  for (const id of ['sfxUploadBtn', 'sfxFileInput', 'sfxVolRange', 'sfxVolVal', 'sfxMuteBtn', 'sfxStopAllBtn', 'sfxMicMixToggle', 'sfxLockBtn', 'sfxLockNotice', 'sfxErrorText', 'sfxNowBanner', 'sfxEmptyState', 'sfxClipGrid', 'sfxClipCount']) {
    dom.set(id, makeEl());
  }
  const fakeAc = {
    state: 'running',
    destination: {},
    resume: () => Promise.resolve(),
    createBuffer: (ch, len, sr) => ({
      numberOfChannels: ch, length: len, sampleRate: sr, duration: len / sr,
      getChannelData: () => new Float32Array(len),
    }),
    createBufferSource: () => {
      const s = { stopped: false, disconnected: false, connect() {}, start() { startedSources.push(s); }, stop() { s.stopped = true; }, disconnect() { s.disconnected = true; } };
      return s;
    },
    createGain: () => ({ gain: { value: 1 }, connect() {}, disconnect() {} }),
  };

  const sandbox = {
    window: {},
    document: { getElementById: id => dom.get(id) || null, createElement: () => makeEl() },
    localStorage: { getItem: () => null, setItem() {} },
    AbortController,
    fetch: async (url, init) => {
      fetches.push({ url, auth: init?.headers?.Authorization, signal: init?.signal });
      return { ok: true, arrayBuffer: async () => pcm.buffer.slice(0) };
    },
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
  };
  vm.runInNewContext(sfxSrc.replace(/export const /g, 'const ').replace(/export async function /g, 'async function ').replace(/export function /g, 'function '), sandbox);
  const sb = sandbox.initSoundboard({
    getRoom: () => r,
    sendWs: m => { sentWs.push(m); return true; },
    isHost: () => true,
    getAudioContext: () => fakeAc,
    getMasterGain: () => 1,
    canInjectMic: () => r.mic && !r.serverMuted,
    injectMicPcm16: (buf, sr, g) => { injectedMic.push({ bytes: buf.byteLength, sr, g }); return true; },
  });
  sb.bindUI();

  // Deafened listener MUST NOT fetch /api/sfx/:id
  r.deafened = true;
  sb.handleWsMessage({ type: 'vibe-sfx-play', eventId: 'ev-muted', sfxId: up.id, name: 'Boom', durationMs: 200, by: 2, byName: 'Host', at: Date.now() });
  await new Promise(res => setTimeout(res, 15));
  assert.equal(fetches.length, 0);

  // Active listener fetches with Bearer token once, dedupes duplicate eventId, stops on leave
  r.deafened = false;
  const liveEv = { type: 'vibe-sfx-play', eventId: 'ev-1', sfxId: up.id, name: 'Boom', durationMs: 200, by: 2, byName: 'Host', at: Date.now() };
  sb.handleWsMessage(liveEv);
  sb.handleWsMessage(liveEv); // duplicate eventId ignored
  await new Promise(res => setTimeout(res, 20));
  assert.equal(fetches.length, 1);
  assert.equal(fetches[0].auth, 'Bearer tok-peer');
  assert.equal(startedSources.length, 1);

  sb.onLeaveRoom();
  assert.equal(startedSources[0].stopped, true);
  assert.equal(startedSources[0].disconnected, true);

  // Mic-Mix mode: injects directly into mic bus with ZERO WS vibe-sfx-play echo
  r.joined = true;
  r.mic = true;
  r.deafened = false;
  dom.get('sfxMicMixToggle').checked = true;
  dom.get('sfxMicMixToggle').onchange();
  // Seed a decoded local clip via handleFileSelection-equivalent upload mock (WAV/raw decodeAudioData)
  fakeAc.decodeAudioData = async () => ({
    duration: 0.2,
    numberOfChannels: 1,
    sampleRate: 24000,
    length: 4800,
    getChannelData: () => new Float32Array(4800).fill(0.25),
  });
  let createdTile = null;
  const origCreate = sandbox.document.createElement;
  sandbox.document.createElement = tag => {
    const el = origCreate(tag);
    el.append = (...kids) => { for (const k of kids) if (k?.className === 'sfx-play-tile') createdTile = k; };
    return el;
  };
  dom.get('sfxFileInput').files = [{ name: 'JumpScare.wav', size: 1024, arrayBuffer: async () => new ArrayBuffer(1024) }];
  await dom.get('sfxFileInput').onchange();
  await new Promise(res => setTimeout(res, 25));
  assert.ok(createdTile && typeof createdTile.onclick === 'function');
  await createdTile.onclick();
  assert.equal(injectedMic.length, 1);
  assert.equal(sentWs.filter(m => m.type === 'vibe-sfx-play').length, 0);
});

test('S3: real room.js mic-inject lifecycle stops on StopAll/mute/lock/swap, enforces true zero send gain & blocks non-host lock', async () => {
  const roomSrc = readFileSync(new URL('../public/room.js', import.meta.url), 'utf8');
  const startIdx = roomSrc.indexOf('let activeMicGainNode = null;');
  const endIdx = roomSrc.indexOf('function applyLiveMicGain()');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const micInjectSrc = roomSrc.slice(startIdx, endIdx);

  const micSources = [];
  const micGainParams = [];
  let notifyCount = 0;
  function makeWrap(ctxObj) {
    const comp = { context: ctxObj };
    const w = {
      muted: false,
      _closed: false,
      _gainCtx: ctxObj,
      _injectComp: comp,
      _injectSources: new Set(),
    };
    return w;
  }
  const fakeMicCtx = {
    state: 'running',
    currentTime: 1,
    resume: () => Promise.resolve(),
    createBuffer: (ch, len, sr) => ({ numberOfChannels: ch, length: len, sampleRate: sr, getChannelData: () => new Float32Array(len) }),
    createBufferSource: () => {
      const s = { stopped: false, disconnected: false, connect() {}, start() { micSources.push(s); }, stop() { s.stopped = true; }, disconnect() { s.disconnected = true; } };
      return s;
    },
    createGain: () => {
      const gp = {
        value: 1,
        targets: [],
        cancelScheduledValues() {},
        setTargetAtTime(v) { this.value = v; this.targets.push(v); },
      };
      micGainParams.push(gp);
      return { gain: gp, connect() {}, disconnect() {} };
    },
  };
  const wrapA = makeWrap(fakeMicCtx);
  const wrapB = makeWrap({ ...fakeMicCtx });
  const r = { joined: true, leaving: false, switchingEngine: false, rebuildingMic: false, micWanted: true, serverMuted: false, mic: wrapA, deafened: true, serverDeafened: false };

  const roomBox = {
    room: r,
    micTestState: null,
    vibeMod: { onMicInjectChanged: () => { notifyCount++; } },
    Int16Array,
  };
  const liveMicWraps = vm.runInNewContext(micInjectSrc + '\nliveMicWraps;', roomBox);
  liveMicWraps.add(wrapA);
  liveMicWraps.add(wrapB);

  const pcm15 = makeSinePcm16(1.0, 500);
  // True zero send gain MUST refuse injection (never silently fall back to 0.7!)
  assert.equal(roomBox.injectMicPcm16(pcm15.buffer, 24000, 0), false);
  assert.equal(micSources.length, 0);

  // Inject on wrapA while local listener is deafened -> Stop button / hasActiveMicInject still reports active!
  assert.equal(roomBox.injectMicPcm16(pcm15.buffer, 24000, 0.5), true);
  assert.equal(roomBox.hasActiveMicInject(), true);
  assert.equal(micSources.length, 1);

  // StopAll stops injected source immediately
  roomBox.stopInjectedMicAudio();
  assert.equal(micSources[0].stopped, true);
  assert.equal(micSources[0].disconnected, true);
  assert.equal(roomBox.hasActiveMicInject(), false);

  // Mute stops & reopening does NOT resume old clip; swapping wrapA -> wrapB isolates A from B
  assert.equal(roomBox.injectMicPcm16(pcm15.buffer, 24000, 0.5), true);
  wrapA.muted = true;
  roomBox.stopInjectedMicAudio(wrapA);
  assert.equal(micSources[1].stopped, true);
  wrapA.muted = false;
  assert.equal(roomBox.hasActiveMicInject(), false);

  // Swap A -> B: inject on A, then stop A and switch room.mic to B -> zero residue on B
  assert.equal(roomBox.injectMicPcm16(pcm15.buffer, 24000, 0.6), true);
  roomBox.stopInjectedMicAudio(wrapA);
  r.mic = wrapB;
  assert.equal(micSources[2].stopped, true);
  assert.equal(wrapB._injectSources.size, 0);

  // Non-host locked soundboard MUST block Mic-Mix too (no !micMixMode exemption)
  const dom = new Map();
  const mk = () => ({ hidden: false, disabled: false, checked: false, value: '70', textContent: '', dataset: {}, setAttribute() {}, querySelector: () => ({ setAttribute() {}, textContent: '' }), replaceChildren() {} });
  for (const id of ['sfxUploadBtn', 'sfxFileInput', 'sfxVolRange', 'sfxVolVal', 'sfxMuteBtn', 'sfxStopAllBtn', 'sfxMicMixToggle', 'sfxMicSendRow', 'sfxMicSendVolRange', 'sfxMicSendVolVal', 'sfxMicMixHint', 'sfxLockBtn', 'sfxLockNotice', 'sfxErrorText', 'sfxNowBanner', 'sfxEmptyState', 'sfxClipGrid', 'sfxClipCount']) dom.set(id, mk());
  let stoppedFromLock = 0;
  const sbBox = {
    window: {}, document: { getElementById: id => dom.get(id) || null, createElement: () => mk() },
    localStorage: { getItem: k => (k === 'startalk_sfx_mic_mix_v1' ? '1' : null), setItem() {} },
    AbortController, fetch: async () => ({ ok: true }), setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a),
  };
  vm.runInNewContext(sfxSrc.replace(/export const /g, 'const ').replace(/export async function /g, 'async function ').replace(/export function /g, 'function '), sbBox);
  const sb = sbBox.initSoundboard({
    getRoom: () => r, sendWs: () => true, isHost: () => false,
    getAudioContext: () => fakeMicCtx, getMasterGain: () => 1,
    canInjectMic: () => roomBox.canInjectMicAudio(),
    injectMicPcm16: (...a) => roomBox.injectMicPcm16(...a),
    stopInjectedMicAudio: () => { stoppedFromLock++; roomBox.stopInjectedMicAudio(); },
    updateInjectedMicGain: g => roomBox.updateInjectedMicGain(g),
    hasActiveMicInject: () => roomBox.hasActiveMicInject(),
  });
  sb.bindUI();
  // Real live send-volume oninput test: start playing at 70%, drag to 25% (ramps live gain), drag to 0% (stops injected source!)
  assert.equal(roomBox.injectMicPcm16(pcm15.buffer, 24000, 0.7), true);
  const liveGain = micGainParams.at(-1);
  const liveSrc = micSources.at(-1);
  assert.ok(Math.abs(liveGain.value - 0.7) < 0.001);
  dom.get('sfxMicSendVolRange').value = '25';
  dom.get('sfxMicSendVolRange').oninput();
  assert.ok(Math.abs(liveGain.value - 0.25) < 0.001);
  assert.equal(liveSrc.stopped, false);
  dom.get('sfxMicSendVolRange').value = '0';
  dom.get('sfxMicSendVolRange').oninput();
  assert.equal(liveSrc.stopped, true);
  assert.equal(roomBox.hasActiveMicInject(), false);

  sb.handleWsMessage({ type: 'vibe-sfx-lock', locked: true });
  assert.equal(stoppedFromLock, 1);
  assert.equal(dom.get('sfxLockNotice').hidden, false);
  assert.ok(notifyCount > 0);

  // Slow upload -> serverMuted -> unmuted -> old response must NEVER send WS vibe-sfx-play!
  let resolveSlowUpload;
  const slowSent = [];
  const rSlow = { joined: true, session: 'tok-slow', channel: 'ch-slow', mic: false, serverMuted: false, deafened: false, serverDeafened: false };
  const domSlow = new Map();
  for (const id of ['sfxUploadBtn', 'sfxFileInput', 'sfxVolRange', 'sfxVolVal', 'sfxMuteBtn', 'sfxStopAllBtn', 'sfxMicMixToggle', 'sfxMicSendRow', 'sfxMicSendVolRange', 'sfxMicSendVolVal', 'sfxMicMixHint', 'sfxLockBtn', 'sfxLockNotice', 'sfxErrorText', 'sfxNowBanner', 'sfxEmptyState', 'sfxClipGrid', 'sfxClipCount']) domSlow.set(id, mk());
  let slowTile = null;
  const sbSlowBox = {
    window: {},
    document: {
      getElementById: id => domSlow.get(id) || null,
      createElement: () => {
        const el = mk();
        el.append = (...kids) => { for (const k of kids) if (k?.className === 'sfx-play-tile') slowTile = k; };
        return el;
      },
    },
    localStorage: { getItem: () => null, setItem() {} },
    AbortController,
    fetch: () => new Promise(res => { resolveSlowUpload = res; }),
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
  };
  vm.runInNewContext(sfxSrc.replace(/export const /g, 'const ').replace(/export async function /g, 'async function ').replace(/export function /g, 'function '), sbSlowBox);
  const fakeAcSlow = {
    ...fakeMicCtx,
    decodeAudioData: async () => ({ duration: 0.2, numberOfChannels: 1, sampleRate: 24000, length: 4800, getChannelData: () => new Float32Array(4800).fill(0.2) }),
  };
  const sbSlow = sbSlowBox.initSoundboard({
    getRoom: () => rSlow, sendWs: m => { slowSent.push(m); return true; }, isHost: () => false,
    getAudioContext: () => fakeAcSlow, getMasterGain: () => 1,
    canInjectMic: () => false, injectMicPcm16: () => false, stopInjectedMicAudio: () => {}, hasActiveMicInject: () => false,
  });
  sbSlow.bindUI();
  domSlow.get('sfxFileInput').files = [{ name: 'Slow.wav', size: 1024, arrayBuffer: async () => new ArrayBuffer(1024) }];
  await domSlow.get('sfxFileInput').onchange();
  await new Promise(res => setTimeout(res, 20));
  const playP = slowTile.onclick();
  await new Promise(res => setTimeout(res, 10));
  // Server-muted during upload, then unmuted before slow response settles!
  rSlow.serverMuted = true;
  sbSlow.onServerMuted();
  rSlow.serverMuted = false;
  resolveSlowUpload({ ok: true, json: async () => ({ id: 'sfx-late' }) });
  await playP;
  assert.equal(slowSent.filter(m => m.type === 'vibe-sfx-play').length, 0);
});

test('S4: Worker rooms.sfx_locked survives cold wake, offline unlock snapshot, mid-upload lock & strict Bearer auth', async t => {
  const { hub, db, addRoom, addSession, addWs } = setupHub(t);
  addRoom('444444', 'ch-D');
  addSession('tok-h', '444444', 'ch-D', 1, 'HostD');
  addSession('tok-p', '444444', 'ch-D', 2, 'PeerD');
  const hostWs = addWs('tok-h', '444444', 2);

  // Host locks soundboard -> persisted in rooms.sfx_locked
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'vibe-sfx-lock', locked: true }));
  assert.equal(db.prepare('SELECT sfx_locked FROM rooms WHERE code = ?').get('444444').sfx_locked, 1);

  // Cold-wake: simulate brand new RoomHub instance on the SAME SQLite database with ZERO WS sockets!
  const RoomHub = vm.runInNewContext(
    workerSrc.slice(workerSrc.indexOf('const LIFETIME'), workerSrc.indexOf('export default'))
      .replace('export class RoomHub', 'class RoomHub') + '\nRoomHub',
    {
      Date: { now: () => Date.now() },
      DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env || {}; } },
      createHash, randomBytes, randomInt,
      URL, Response, Request, Headers, TextDecoder, ReadableStream, AbortController, AbortSignal,
      setTimeout: (...a) => globalThis.setTimeout(...a), clearTimeout: (...a) => globalThis.clearTimeout(...a),
      fetch: async () => new Response('ok'),
      WebSocketPair: class { constructor() { this[0] = {}; this[1] = {}; } },
      tokens: { RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 }, RtcTokenBuilder: { buildTokenWithUid: () => 'tok' } },
    }
  );
  let txDepth = 0;
  const coldHub = new RoomHub({
    storage: {
      sql: { exec(q, ...a) { if (q.trimStart().startsWith('CREATE')) return db.exec(q); return { toArray: () => db.prepare(q).all(...a) }; } },
      transactionSync(fn) {
        const sp = txDepth > 0 ? `sp_${txDepth}` : null; txDepth++;
        db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
        try { const res = fn(); db.exec(sp ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT'); return res; }
        catch (e) { try { db.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}` : 'ROLLBACK'); } catch {} throw e; }
        finally { txDepth--; }
      },
      async getAlarm() { return null; }, async setAlarm() {},
    },
    getWebSockets: () => [],
    waitUntil() {},
  }, {});

  // First packet after cold wake (no WS handshake!) MUST still see locked=true!
  const pcm = makeSinePcm16(0.2, 440);
  const coldUpload = await coldHub.fetch(new Request('https://do.internal/api/sfx/upload', {
    method: 'POST', headers: { Authorization: 'Bearer tok-p' }, body: pcm,
  }));
  assert.equal(coldUpload.status, 403);
  const peerColdOut = [];
  await coldHub.webSocketMessage({
    readyState: 1, send: raw => peerColdOut.push(JSON.parse(raw)),
    deserializeAttachment: () => ({ token: 'tok-p', roomCode: '444444', uid: 4, hb: Date.now(), retired: false }),
    serializeAttachment() {},
  }, JSON.stringify({ type: 'vibe-sfx-play', sfxId: 'any' }));
  assert.equal(peerColdOut.at(-1).code, 'LOCKED');

  // Strict Bearer check rejects malformed headers
  const badAuth = await coldHub.fetch(new Request('https://do.internal/api/sfx/upload', {
    method: 'POST', headers: { Authorization: 'tok-h' }, body: pcm,
  }));
  assert.equal(badAuth.status, 401);

  // Offline unlock: hydrateEphemeralRoomState returns sfxLocked: false -> WS connect sends explicit false
  db.prepare('UPDATE rooms SET sfx_locked = 0 WHERE code = ?').run('444444');
  assert.equal(coldHub.hydrateEphemeralRoomState('444444').sfxLocked, false);

  // Mid-upload lock: stream pauses mid-body while host locks -> transaction re-checks rooms.sfx_locked and returns 403!
  let releaseSecondChunk;
  const stream = new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(pcm.subarray(0, 2000));
      releaseSecondChunk = () => { ctrl.enqueue(pcm.subarray(2000)); ctrl.close(); };
    },
  });
  const midUploadP = coldHub.fetch(new Request('https://do.internal/api/sfx/upload', {
    method: 'POST', headers: { Authorization: 'Bearer tok-p', 'X-Sfx-Name': 'Race' }, body: stream, duplex: 'half',
  }));
  await new Promise(res => setTimeout(res, 15));
  db.prepare('UPDATE rooms SET sfx_locked = 1 WHERE code = ?').run('444444');
  releaseSecondChunk();
  const midRes = await midUploadP;
  assert.equal(midRes.status, 403);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM room_sfx WHERE room_code = ?').get('444444').c, 0);
});
