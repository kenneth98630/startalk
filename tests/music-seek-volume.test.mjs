import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';

const musicSrc = readFileSync(new URL('../public/music.js', import.meta.url), 'utf8');
const workerSrc = readFileSync(new URL('../worker/index.mjs', import.meta.url), 'utf8');

function makeElement(id, tag = 'div') {
  const attrs = new Map();
  return {
    id,
    tag,
    value: '0',
    max: '100',
    disabled: false,
    hidden: false,
    checked: true,
    textContent: '',
    title: '',
    dataset: {},
    style: {},
    children: [],
    replaceChildrenCount: 0,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    querySelector(sel) {
      if (sel === 'use') return this._use || (this._use = { setAttribute(k, v) { this[k] = v; } });
      if (sel === 'span') return this._span || (this._span = { textContent: '' });
      return null;
    },
    replaceChildren(...kids) {
      this.replaceChildrenCount++;
      this.children = kids;
    },
    append(...kids) { this.children.push(...kids); },
    appendChild(kid) { this.children.push(kid); },
    addEventListener() {},
    remove() { this.removed = true; },
  };
}

function setupMusicBot({ readOnlyVol = false, sendWsResult = true, audioCtx = null } = {}) {
  const r = { joined: true, session: 'sess-1', deafened: false, serverDeafened: false };
  const dom = new Map();
  for (const id of [
    'musicAddForm', 'musicUrlInput', 'musicAddBtn', 'musicPlayBtn', 'musicPrevBtn', 'musicNextBtn',
    'musicLoopBtn', 'musicClearBtn', 'musicLockBtn', 'musicLockNotice', 'musicUnlockAudioBtn',
    'musicErrorText', 'musicEmptyState', 'musicNowCard', 'musicThumb', 'musicNowTitle', 'musicNowSub',
    'musicSeekRange', 'musicTimeCur', 'musicTimeDur', 'musicVolRange', 'musicVolVal', 'musicMuteBtn',
    'musicDuckToggle', 'musicEmbedNote', 'musicQueueHead', 'musicQueueCount', 'musicQueueList',
    'topVibePopover', 'vibeTabMusic',
  ]) {
    dom.set(id, makeElement(id));
  }
  dom.get('musicVolRange').value = '35';
  const elements = [];
  const sent = [];
  let intervalFn = null;
  const timers = new Map();
  let nextTimerId = 1;
  const storage = new Map();
  let sendOk = sendWsResult;

  const ctx = {
    navigator: { userAgent: readOnlyVol ? 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' : 'Mozilla/5.0 (Windows NT 10.0)' },
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => storage.set(k, String(v)),
    },
    URL,
    location: { origin: 'http://localhost', href: 'http://localhost/' },
    document: {
      hidden: false,
      getElementById: id => dom.get(id) || null,
      body: { appendChild() {} },
      createElement(tag) {
        const el = makeElement('', tag);
        if (tag === 'audio') {
          el.readyState = 0;
          el.currentTime = 0;
          el.duration = 60;
          el.paused = true;
          el.ended = false;
          let vol = 1;
          Object.defineProperty(el, 'volume', {
            get: () => (readOnlyVol ? 1 : vol),
            set: v => { if (!readOnlyVol) vol = v; },
            configurable: true,
          });
          el.play = () => { el.paused = false; el.played = true; return Promise.resolve(); };
          el.pause = () => { el.paused = true; };
          el.removeAttribute = () => {};
          el.load = () => {};
        }
        elements.push(el);
        return el;
      },
    },
    window: { YT: { Player: class { destroy() { this.destroyed = true; } } } },
    setInterval: fn => { intervalFn = fn; return 1; },
    clearInterval: () => { intervalFn = null; },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => { timers.delete(id); },
  };
  vm.runInNewContext(musicSrc.replace('export function', 'function'), ctx);
  const bot = ctx.initMusicBot({
    getRoom: () => r,
    getMasterGain: () => 1,
    getAudioContext: () => audioCtx,
    isHost: () => true,
    sendWs: msg => {
      sent.push(msg);
      return sendOk;
    },
    apiFn: async () => ({}),
  });
  bot.bindUI();

  return {
    r, dom, bot, elements, sent, storage,
    setSendOk: v => { sendOk = v; },
    tick: () => intervalFn?.(),
    fireTimers: (predicate = () => true) => {
      for (const [id, entry] of [...timers.entries()]) {
        if (predicate(entry)) {
          timers.delete(id);
          entry.fn();
        }
      }
    },
  };
}

function setupWorkerHub(t) {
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
  db.prepare('INSERT INTO rooms (code, channel, next_member, engine, seen, host_member) VALUES (?, ?, ?, ?, ?, ?)').run('123456', 'ch-1', 3, 'p2p', now, 1);
  db.prepare('INSERT INTO sessions (id, room_code, channel, member, nickname, seen) VALUES (?, ?, ?, ?, ?, ?)').run('tok-host', '123456', 'ch-1', 1, 'Host', now);
  db.prepare('INSERT INTO sessions (id, room_code, channel, member, nickname, seen) VALUES (?, ?, ?, ?, ?, ?)').run('tok-peer', '123456', 'ch-1', 2, 'Peer', now);
  function makeWs(token, uid) {
    const out = [];
    let att = { token, roomCode: '123456', uid, hb: now, retired: false };
    const ws = {
      readyState: 1,
      send: raw => out.push(JSON.parse(raw)),
      deserializeAttachment: () => att,
      serializeAttachment: next => { att = next; },
      out,
    };
    const arr = socketsByRoom.get('123456') || [];
    arr.push(ws);
    socketsByRoom.set('123456', arr);
    return ws;
  }
  return { hub, db, hostWs: makeWs('tok-host', 2), peerWs: makeWs('tok-peer', 4) };
}

test('M1: seek state machine locks during drag/pending, preserves paused small seek, defers pre-ready seek & recovers on disconnect', () => {
  const env = setupMusicBot();
  const track = { id: 't1', provider: 'bilibili', bvid: 'BV1xx', url: 'https://www.bilibili.com/video/BV1xx', streamUrl: '/api/music/stream?src=x', duration: 120 };
  const now = Date.now();
  env.bot.handleWsMessage({
    type: 'music-state',
    serverNow: now,
    state: { queue: [track], currentIndex: 0, playing: false, position: 10, updatedAt: now, playId: 1, loopMode: 'list' },
  });
  const audio = env.elements.filter(e => e.tag === 'audio').at(-1);
  assert.ok(audio);

  // Seek before audio readyState >= 1 defers cleanly until loadedmetadata
  env.bot.handleWsMessage({
    type: 'music-state',
    serverNow: now,
    cause: 'seek',
    requestId: 'ext-1',
    state: { queue: [track], currentIndex: 0, playing: false, position: 10.5, updatedAt: now, playId: 2, loopMode: 'list' },
  });
  audio.readyState = 2;
  audio.onloadedmetadata();
  assert.equal(audio.currentTime, 10.5);
  assert.equal(audio.paused, true);

  // Dragging locks slider & time against 1s timer; pointercancel/blur never sends WS
  const seek = env.dom.get('musicSeekRange');
  seek.onpointerdown();
  seek.value = '45';
  seek.oninput();
  assert.equal(env.dom.get('musicTimeCur').textContent, '0:45');
  env.tick();
  assert.equal(seek.value, '45'); // not overwritten
  seek.onblur();
  assert.equal(env.sent.filter(m => m.action === 'seek').length, 0);

  // Commit seek enters pending; dragging again queues latest intent (only 1 in-flight!)
  seek.onpointerdown();
  seek.value = '11';
  seek.oninput();
  seek.onchange();
  assert.equal(env.sent.filter(m => m.action === 'seek').length, 1);
  const firstReq = env.sent.find(m => m.action === 'seek');
  assert.equal(firstReq.basePlayId, 2);
  assert.equal(firstReq.position, 11);

  // Rapid second drag while pending does NOT fly a second concurrent seek
  seek.value = '80';
  seek.oninput();
  seek.onchange();
  assert.equal(env.sent.filter(m => m.action === 'seek').length, 1);

  // Matching ack executes small 0.5s seek while staying paused, then immediately dispatches queued 80s seek!
  env.bot.handleWsMessage({
    type: 'music-state',
    serverNow: Date.now(),
    cause: 'seek',
    requestId: firstReq.requestId,
    state: { queue: [track], currentIndex: 0, playing: false, position: 11, updatedAt: Date.now(), playId: 3, loopMode: 'list' },
  });
  assert.equal(audio.currentTime, 11);
  assert.equal(audio.paused, true);
  assert.equal(env.sent.filter(m => m.action === 'seek').length, 2);
  assert.equal(env.sent.at(-1).position, 80);

  // Disconnected sendWs returning false unlocks immediately
  env.bot.onWsDisconnected();
  env.setSendOk(false);
  seek.value = '30';
  seek.onchange();
  assert.equal(env.dom.get('musicSeekRange').value, '11'); // restored to authoritative position
});

test('M2: volume drag never rebuilds queue DOM; iOS read-only volume uses GainNode once with instant zero on deafen; embed shows honest note', () => {
  let createSrcCount = 0;
  let closed = false;
  let disconnected = 0;
  const gainParam = {
    value: 1,
    cancelled: 0,
    setNow: [],
    targets: [],
    cancelScheduledValues() { this.cancelled++; },
    setValueAtTime(v) { this.value = v; this.setNow.push(v); },
    setTargetAtTime(v) { this.value = v; this.targets.push(v); },
  };
  const fakeAc = {
    state: 'running',
    currentTime: 1,
    destination: {},
    resume: () => Promise.resolve(),
    close: () => { closed = true; return Promise.resolve(); },
    createMediaElementSource: () => {
      createSrcCount++;
      return { connect() {}, disconnect() { disconnected++; } };
    },
    createGain: () => ({ gain: gainParam, connect() {}, disconnect() { disconnected++; } }),
  };

  const env = setupMusicBot({ readOnlyVol: true, audioCtx: fakeAc });
  const track = { id: 't1', provider: 'bilibili', bvid: 'BV1xx', url: 'https://www.bilibili.com/video/BV1xx', streamUrl: '/api/music/stream?src=x', duration: 90 };
  env.bot.handleWsMessage({
    type: 'music-state',
    serverNow: Date.now(),
    state: { queue: [track], currentIndex: 0, playing: true, position: 0, updatedAt: Date.now(), playId: 1, loopMode: 'list' },
  });
  const audio = env.elements.filter(e => e.tag === 'audio').at(-1);
  assert.equal(audio.crossOrigin, 'anonymous');
  assert.equal(createSrcCount, 1);
  assert.equal(env.dom.get('musicEmbedNote').hidden, true);

  const beforeQueueBuilds = env.dom.get('musicQueueList').replaceChildrenCount;
  const volRange = env.dom.get('musicVolRange');
  for (const v of ['50', '60', '72', '25']) {
    volRange.value = v;
    volRange.oninput();
  }
  // Never rebuilt queue DOM during volume drag!
  assert.equal(env.dom.get('musicQueueList').replaceChildrenCount, beforeQueueBuilds);
  assert.equal(env.dom.get('musicVolVal').textContent, '25%');
  assert.ok(Math.abs(gainParam.value - 0.25) < 0.001);

  // Deafen zeroes gain immediately; leaving disconnects nodes without closing shared AudioContext
  env.r.deafened = true;
  env.bot.onVolumeOrDeafenChanged();
  assert.equal(gainParam.value, 0);
  assert.ok(gainParam.setNow.includes(0));
  env.bot.onLeaveRoom();
  assert.ok(disconnected >= 2);
  assert.equal(closed, false);

  // Embed fallback with duration=0 shows honest note, preserves saved %, and disables seek bar
  env.r.deafened = false;
  env.bot.handleWsMessage({
    type: 'music-state',
    serverNow: Date.now(),
    state: {
      queue: [{ id: 't2', provider: 'bilibili', bvid: 'BV1yy', url: 'https://www.bilibili.com/video/BV1yy', streamUrl: '', embedFallback: true, duration: 0 }],
      currentIndex: 0, playing: true, position: 0, updatedAt: Date.now(), playId: 1, loopMode: 'list',
    },
  });
  assert.equal(env.dom.get('musicEmbedNote').hidden, false);
  assert.equal(env.dom.get('musicVolVal').textContent, '25%');
  assert.equal(env.dom.get('musicSeekRange').disabled, true);
  assert.equal(env.dom.get('musicTimeDur').textContent, '--:--');
});

test('M3: Worker set-meta guards, authoritative seek metadata not persisted, competing seek rejected & near-end track-ended never stalls or double-skips', async t => {
  const { hub, db, hostWs, peerWs } = setupWorkerHub(t);
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd',
    action: 'add',
    track: { provider: 'youtube', videoId: 'dQw4w9WgXcQ', title: 'YouTube (dQw4w9WgXcQ)', author: 'YouTube', duration: 0 },
  }));
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd',
    action: 'add',
    track: { provider: 'youtube', videoId: 'aaaaaaaaaaa', title: 'Track 2', author: 'Auth2', duration: 100 },
  }));
  const st1 = hostWs.out.at(-1).state;
  const tid1 = st1.queue[0].id;
  const tid2 = st1.queue[1].id;

  // set-meta fills placeholder & missing duration on current track only, and protects known duration
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'set-meta', trackId: tid2, duration: 999, title: 'Hijack',
  }));
  assert.equal(hub.roomMusic.get('123456').queue[1].duration, 100);
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'set-meta', trackId: tid1, duration: 200, title: 'Real Song', author: 'Singer',
  }));
  assert.equal(hub.roomMusic.get('123456').queue[0].duration, 200);
  assert.equal(hub.roomMusic.get('123456').queue[0].title, 'Real Song');
  // Second attempt cannot overwrite already-known duration or non-placeholder title
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'set-meta', trackId: tid1, duration: 50, title: 'Overwrite',
  }));
  assert.equal(hub.roomMusic.get('123456').queue[0].duration, 200);
  assert.equal(hub.roomMusic.get('123456').queue[0].title, 'Real Song');

  // Authoritative seek emits outer cause/requestId/by but does NOT persist them to SQLite
  const basePlayId = hub.roomMusic.get('123456').playId;
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'seek', trackId: tid1, basePlayId, requestId: 'req-A', position: 199.2,
  }));
  const seekMsg = hostWs.out.at(-1);
  assert.equal(seekMsg.cause, 'seek');
  assert.equal(seekMsg.requestId, 'req-A');
  assert.equal(seekMsg.by, 2);
  const persisted = JSON.parse(db.prepare('SELECT state FROM room_music WHERE room_code = ?').get('123456').state);
  assert.equal(persisted.cause, undefined);
  assert.equal(persisted.requestId, undefined);

  // Stale competing seek from peer with old basePlayId is rejected with latest authoritative state
  await hub.webSocketMessage(peerWs, JSON.stringify({
    type: 'music-cmd', action: 'seek', trackId: tid1, basePlayId, requestId: 'req-stale', position: 50,
  }));
  assert.equal(peerWs.out.at(-1).stale, true);
  assert.equal(peerWs.out.at(-1).requestId, 'req-stale');
  assert.equal(hub.roomMusic.get('123456').position, 199.2);

  // Near-end track-ended immediately after seeking to 199.2/200 advances once and concurrent duplicate never double-skips!
  const endPlayId = hub.roomMusic.get('123456').playId;
  // Missing / invalid playId MUST be rejected
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'track-ended', trackId: tid1,
  }));
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'track-ended', trackId: tid1, playId: 0,
  }));
  assert.equal(hub.roomMusic.get('123456').currentIndex, 0);

  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd', action: 'track-ended', trackId: tid1, playId: endPlayId,
  }));
  await hub.webSocketMessage(peerWs, JSON.stringify({
    type: 'music-cmd', action: 'track-ended', trackId: tid1, playId: endPlayId,
  }));
  assert.equal(hub.roomMusic.get('123456').currentIndex, 1);
  assert.equal(hub.roomMusic.get('123456').queue[1].id, tid2);
});

test('M4: iOS unmute/undeafen/masterGain restores non-zero gain, survives audio.volume setter throw & discards poisoned MediaElementSource', () => {
  let master = 1;
  let failCreateGainOnce = true;
  let srcCalls = 0;
  let srcDisconnects = 0;
  const gainParam = {
    value: 1,
    setNow: [],
    targets: [],
    cancelScheduledValues() {},
    setValueAtTime(v) { this.value = v; this.setNow.push(v); },
    setTargetAtTime(v) { this.value = v; this.targets.push(v); },
  };
  const fakeAc = {
    state: 'running',
    currentTime: 2,
    destination: {},
    resume: () => Promise.resolve(),
    createMediaElementSource: () => {
      srcCalls++;
      return { connect() {}, disconnect() { srcDisconnects++; } };
    },
    createGain: () => {
      if (failCreateGainOnce) { failCreateGainOnce = false; throw new Error('gain-boom'); }
      return { gain: gainParam, connect() {}, disconnect() {} };
    },
  };

  // Case A: createGain throws after createMediaElementSource -> must disconnect & rebuild fresh element without crossOrigin
  const envPoison = setupMusicBot({ readOnlyVol: true, audioCtx: fakeAc });
  const trk = { id: 'p1', provider: 'bilibili', bvid: 'BV1p', url: 'https://www.bilibili.com/video/BV1p', streamUrl: '/api/music/stream?src=p', duration: 60 };
  envPoison.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(),
    state: { queue: [trk], currentIndex: 0, playing: true, position: 0, updatedAt: Date.now(), playId: 1, loopMode: 'list' },
  });
  const audiosPoison = envPoison.elements.filter(e => e.tag === 'audio');
  assert.equal(audiosPoison.length, 2); // 1 poisoned + 1 clean fallback
  assert.equal(audiosPoison[0].crossOrigin, 'anonymous');
  assert.equal(srcDisconnects, 1);
  assert.equal(audiosPoison[1].crossOrigin, undefined);

  // Case B: clean iOS bridge with throwing volume setter -> 25% -> mute -> unmute -> deafen -> undeafen -> master 50%
  failCreateGainOnce = false;
  const r = { joined: true, session: 's', deafened: false, serverDeafened: false };
  const dom = new Map();
  for (const id of ['musicVolRange', 'musicVolVal', 'musicMuteBtn', 'musicDuckToggle', 'musicEmbedNote', 'musicSeekRange', 'musicTimeCur', 'musicTimeDur', 'musicNowCard', 'musicEmptyState', 'musicQueueHead', 'musicQueueCount', 'musicQueueList']) {
    dom.set(id, makeElement(id));
  }
  dom.get('musicVolRange').value = '25';
  const els = [];
  const ctx = {
    navigator: { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' },
    localStorage: { getItem: k => (k === 'startalk_music_vol' ? '0.25' : null), setItem() {} },
    URL, location: { origin: 'http://localhost', href: 'http://localhost/' },
    document: {
      hidden: false, getElementById: id => dom.get(id) || null, body: { appendChild() {} },
      createElement(tag) {
        const el = makeElement('', tag);
        if (tag === 'audio') {
          Object.defineProperty(el, 'volume', {
            get: () => 1,
            set: () => { throw new Error('readonly-throw'); },
            configurable: true,
          });
          el.play = () => Promise.resolve();
          el.pause = () => {};
          el.removeAttribute = () => {};
          el.load = () => {};
        }
        els.push(el);
        return el;
      },
    },
    window: {}, setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  };
  vm.runInNewContext(musicSrc.replace('export function', 'function'), ctx);
  const bot = ctx.initMusicBot({ getRoom: () => r, getMasterGain: () => master, getAudioContext: () => fakeAc, isHost: () => true, sendWs: () => true, apiFn: async () => ({}) });
  bot.bindUI();
  bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(),
    state: { queue: [trk], currentIndex: 0, playing: true, position: 0, updatedAt: Date.now(), playId: 1, loopMode: 'list' },
  });
  assert.ok(Math.abs(gainParam.value - 0.25) < 0.001);
  // Mute -> 0
  dom.get('musicMuteBtn').onclick();
  assert.equal(gainParam.value, 0);
  // Unmute -> MUST restore 0.25 (not stuck at 0!)
  dom.get('musicMuteBtn').onclick();
  assert.ok(Math.abs(gainParam.value - 0.25) < 0.001);
  // Deafen -> 0 -> Undeafen -> 0.25
  r.deafened = true;
  bot.onVolumeOrDeafenChanged();
  assert.equal(gainParam.value, 0);
  r.deafened = false;
  bot.onVolumeOrDeafenChanged();
  assert.ok(Math.abs(gainParam.value - 0.25) < 0.001);
  // Master gain 50% -> 0.125
  master = 0.5;
  bot.onVolumeOrDeafenChanged();
  assert.ok(Math.abs(gainParam.value - 0.125) < 0.001);
});

test('M5: seek handles empty click, boundary key, mid-drag track switch & first ACK during second drag', () => {
  const env = setupMusicBot();
  const trkA = { id: 'A', provider: 'bilibili', bvid: 'BV1a', url: 'https://www.bilibili.com/video/BV1a', streamUrl: '/api/music/stream?src=a', duration: 100 };
  const trkB = { id: 'B', provider: 'bilibili', bvid: 'BV1b', url: 'https://www.bilibili.com/video/BV1b', streamUrl: '/api/music/stream?src=b', duration: 100 };
  const now = Date.now();
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: now,
    state: { queue: [trkA, trkB], currentIndex: 0, playing: true, position: 20, updatedAt: now, playId: 1, loopMode: 'list' },
  });
  const seek = env.dom.get('musicSeekRange');

  // Empty click (pointerdown -> pointerup without change) unlocks after deferred 80ms timer
  seek.onpointerdown();
  seek.onpointerup();
  env.fireTimers(t => t.ms === 80);
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: now,
    state: { queue: [trkA, trkB], currentIndex: 0, playing: true, position: 25, updatedAt: now, playId: 1, loopMode: 'list' },
  });
  assert.equal(seek.value, '25');

  // Boundary ArrowKey (keydown -> keyup without change) also unlocks cleanly
  seek.onkeydown({ key: 'ArrowLeft' });
  seek.onkeyup({ key: 'ArrowLeft' });
  env.fireTimers(t => t.ms === 80);
  env.tick();
  assert.equal(seek.value, '25');

  // First seek pending; user starts second drag while first ACK arrives -> active second drag slider NOT overwritten!
  seek.onpointerdown();
  seek.value = '40';
  seek.oninput();
  seek.onchange();
  const req1 = env.sent.find(m => m.action === 'seek');
  seek.onpointerdown();
  seek.value = '75';
  seek.oninput();
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(), cause: 'seek', requestId: req1.requestId,
    state: { queue: [trkA, trkB], currentIndex: 0, playing: true, position: 40, updatedAt: Date.now(), playId: 2, loopMode: 'list' },
  });
  assert.equal(seek.value, '75');
  assert.equal(env.dom.get('musicTimeCur').textContent, '1:15');

  // Track changes to B mid-drag -> subsequent stale input x2 + change from A MUST NOT re-arm or seek B!
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(),
    state: { queue: [trkA, trkB], currentIndex: 1, playing: true, position: 0, updatedAt: Date.now(), playId: 3, loopMode: 'list' },
  });
  const seeksBefore = env.sent.filter(m => m.action === 'seek').length;
  seek.value = '60';
  seek.oninput();
  seek.value = '65';
  seek.oninput();
  seek.onchange();
  assert.equal(env.sent.filter(m => m.action === 'seek').length, seeksBefore);

  // Brand-new gesture on B works cleanly
  seek.onpointerdown();
  seek.value = '30';
  seek.oninput();
  seek.onchange();
  assert.equal(env.sent.filter(m => m.action === 'seek').length, seeksBefore + 1);
  const reqB1 = env.sent.at(-1);
  assert.equal(reqB1.trackId, 'B');
  assert.equal(reqB1.basePlayId, 3);
  assert.equal(reqB1.position, 30);

  // Own matching ACK (with by=selfUid) advances playId to 4 AND ignores spoofed/other-peer ACK with same requestId
  env.r.uid = 2;
  seek.onpointerdown();
  seek.value = '50';
  seek.oninput();
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(), cause: 'seek', requestId: reqB1.requestId, by: 99,
    state: { queue: [trkA, trkB], currentIndex: 1, playing: true, position: 99, updatedAt: Date.now(), playId: 4, loopMode: 'list' },
  });
  // Other peer's message did NOT clear our seekPending; our own by=2 ACK does!
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(), cause: 'seek', requestId: reqB1.requestId, by: 2,
    state: { queue: [trkA, trkB], currentIndex: 1, playing: true, position: 30, updatedAt: Date.now(), playId: 4, loopMode: 'list' },
  });
  seek.onchange();
  assert.equal(env.sent.at(-1).basePlayId, 4);
  const reqB2 = env.sent.at(-1);
  // Stale rejection for reqB2 MUST NOT auto-resend a queued target!
  seek.onpointerdown();
  seek.value = '70';
  seek.oninput();
  seek.onchange();
  const countBeforeStale = env.sent.filter(m => m.action === 'seek').length;
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(), stale: true, requestId: reqB2.requestId,
    state: { queue: [trkA, trkB], currentIndex: 1, playing: true, position: 88, updatedAt: Date.now(), playId: 5, loopMode: 'list' },
  });
  assert.equal(env.sent.filter(m => m.action === 'seek').length, countBeforeStale);

  // Another peer seeks same track mid-drag -> our gesture retains starting basePlayId (5), NOT peer's new 6!
  seek.onpointerdown();
  seek.value = '20';
  seek.oninput();
  env.bot.handleWsMessage({
    type: 'music-state', serverNow: Date.now(), cause: 'seek', requestId: 'peer-req', by: 99,
    state: { queue: [trkA, trkB], currentIndex: 1, playing: true, position: 10, updatedAt: Date.now(), playId: 6, loopMode: 'list' },
  });
  seek.onchange();
  assert.equal(env.sent.at(-1).basePlayId, 5);
});

test('M6: YouTube sequential A->B works both pre-ready and post-ready (small seek + natural ENDED)', async () => {
  const players = [];
  const r = { joined: true, session: 's', deafened: false, serverDeafened: false };
  const sent = [];
  const dom = new Map();
  for (const id of ['musicVolRange', 'musicVolVal', 'musicMuteBtn', 'musicDuckToggle', 'musicEmbedNote', 'musicSeekRange', 'musicTimeCur', 'musicTimeDur', 'musicNowCard', 'musicEmptyState', 'musicQueueHead', 'musicQueueCount', 'musicQueueList']) {
    dom.set(id, makeElement(id));
  }
  const ctx = {
    navigator: { userAgent: 'Chrome' },
    localStorage: { getItem: () => null, setItem() {} },
    URL, location: { origin: 'http://localhost', href: 'http://localhost/' },
    document: { hidden: false, getElementById: id => dom.get(id) || null, body: { appendChild() {} }, createElement: tag => makeElement('', tag) },
    window: {
      YT: {
        Player: class {
          constructor(_id, opts) {
            this.opts = opts;
            this.videoId = opts.videoId;
            this.loaded = [];
            this.seeks = [];
            this.played = 0;
            this.paused = 0;
            players.push(this);
          }
          getIframe() { return null; }
          getVideoData() { return { video_id: this.videoId, title: 'T' }; }
          getDuration() { return 120; }
          getCurrentTime() { return this.curTime || 0; }
          getPlayerState() { return 1; }
          setVolume() {}
          unMute() {}
          mute() {}
          loadVideoById(o) { this.videoId = o.videoId; this.curTime = o.startSeconds; this.loaded.push(o); }
          cueVideoById(o) { this.videoId = o.videoId; this.curTime = o.startSeconds; this.loaded.push(o); }
          seekTo(p) { this.curTime = p; this.seeks.push(p); }
          playVideo() { this.played++; }
          pauseVideo() { this.paused++; }
          destroy() { this.destroyed = true; }
        },
      },
    },
    setInterval: () => 1, clearInterval() {}, setTimeout: () => 1, clearTimeout() {},
  };
  vm.runInNewContext(musicSrc.replace('export function', 'function'), ctx);
  const bot = ctx.initMusicBot({ getRoom: () => r, getMasterGain: () => 1, isHost: () => true, sendWs: m => { sent.push(m); return true; }, apiFn: async () => ({}) });
  bot.bindUI();

  const ytA = { id: 'ya', provider: 'youtube', videoId: 'vidAAAAAAAA', title: 'A', duration: 120 };
  const ytB = { id: 'yb', provider: 'youtube', videoId: 'vidBBBBBBBB', title: 'B', duration: 120 };
  const ytC = { id: 'yc', provider: 'youtube', videoId: 'vidCCCCCCCC', title: 'C', duration: 120 };

  // Pre-ready A -> B: before onReady fires, switch to B -> onReady MUST load B!
  bot.handleWsMessage({ type: 'music-state', serverNow: Date.now(), state: { queue: [ytA, ytB, ytC], currentIndex: 0, playing: true, position: 0, updatedAt: Date.now(), playId: 1, loopMode: 'list' } });
  await Promise.resolve();
  assert.equal(players.length, 1);
  bot.handleWsMessage({ type: 'music-state', serverNow: Date.now(), state: { queue: [ytA, ytB, ytC], currentIndex: 1, playing: true, position: 5, updatedAt: Date.now(), playId: 2, loopMode: 'list' } });
  await Promise.resolve();
  players[0].opts.events.onReady({ target: players[0] });
  assert.equal(players[0].videoId, 'vidBBBBBBBB');

  // Post-ready B -> C: C receives small 0.5s seek AND natural ENDED fires track-ended ONCE!
  bot.handleWsMessage({ type: 'music-state', serverNow: Date.now(), state: { queue: [ytA, ytB, ytC], currentIndex: 2, playing: true, position: 0, updatedAt: Date.now(), playId: 3, loopMode: 'list' } });
  await Promise.resolve();
  assert.equal(players[0].videoId, 'vidCCCCCCCC');
  bot.handleWsMessage({ type: 'music-state', serverNow: Date.now(), cause: 'seek', requestId: 'r1', state: { queue: [ytA, ytB, ytC], currentIndex: 2, playing: true, position: 0.5, updatedAt: Date.now(), playId: 4, loopMode: 'list' } });
  assert.equal(players[0].seeks.at(-1), 0.5);
  players[0].opts.events.onStateChange({ target: players[0], data: 0 });
  const ended = sent.filter(m => m.action === 'track-ended');
  assert.equal(ended.length, 1);
  assert.equal(ended[0].trackId, 'yc');
  assert.equal(ended[0].playId, 4);
});
