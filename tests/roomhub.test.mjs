import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';

const src = readFileSync(new URL('../worker/index.mjs', import.meta.url), 'utf8');

class FakeWs {
  constructor(att = null, readyState = 1) {
    this.readyState = readyState;
    this._att = att ? structuredClone(att) : null;
    this.sent = [];
    this.closed = [];
    this.serializeCount = 0;
  }
  deserializeAttachment() { return this._att ? structuredClone(this._att) : null; }
  serializeAttachment(v) { this.serializeCount++; this._att = structuredClone(v); }
  send(raw) { this.sent.push(typeof raw === 'string' ? JSON.parse(raw) : raw); }
  close(code, reason) { this.closed.push({ code, reason }); }
}

class FakeWebSocketPair {
  constructor() {
    this[0] = new FakeWs();
    this[1] = new FakeWs();
  }
}

class WorkerResponse {
  constructor(body = null, init = {}) {
    if (init?.status === 101) {
      this.status = 101;
      this.ok = true;
      this.webSocket = init.webSocket || null;
      this.headers = new Headers(init.headers || {});
      return;
    }
    return new Response(body, init);
  }
}

const RoomHub = vm.runInNewContext(
  src.slice(src.indexOf('const LIFETIME'), src.indexOf('export default'))
    .replace('export class RoomHub', 'class RoomHub') + '\nRoomHub',
  {
    Date: { now: () => Date.now() },
    DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env || {}; } },
    createHash, randomBytes, randomInt,
    URL, Response: WorkerResponse, Request, Headers, TextDecoder,
    WebSocketPair: FakeWebSocketPair,
    tokens: { RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 }, RtcTokenBuilder: { buildTokenWithUid: () => 'tok' } },
  }
);

function setup(t, sockets = [], env = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  let reads = 0;
  const sql = {
    exec(query, ...args) {
      if (query.includes('SELECT * FROM sessions')) reads++;
      if (query.trimStart().startsWith('CREATE')) return db.exec(query);
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };
  const byRoom = new Map();
  if (Array.isArray(sockets)) byRoom.set('a', sockets);
  let txDepth = 0;
  const wake = () => {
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
        getAlarm: async () => 1,
        setAlarm: async () => {},
      },
      waitUntil() {},
      acceptWebSocket(ws, tags = []) {
        const tag = tags[0] || 'a';
        if (!byRoom.has(tag)) byRoom.set(tag, []);
        byRoom.get(tag).push(ws);
      },
      getWebSockets(tag) {
        if (tag) return byRoom.get(tag) || [];
        return [...byRoom.values()].flat();
      },
    };
    return new RoomHub(ctx, env);
  };
  return { wake, reads: () => reads, byRoom, db };
}

test('30 songs, lock, playId and elapsed position survive eviction without sockets', t => {
  const { wake } = setup(t);
  const hub = wake();
  const s = hub.getOrCreateMusicState('a');
  const queue = Array.from({ length: 30 }, (_, i) => ({ id: String(i), title: '星語'.repeat(50), streamUrl: 'temporary' }));
  Object.assign(s, { queue, playing: true, currentIndex: 19, playId: 43, locked: true, position: 9, updatedAt: 1000 });
  hub.broadcastMusicState('a');
  const cold = wake();
  const restored = cold.getOrCreateMusicState('a');
  assert.equal(restored.queue.length, 30);
  assert.equal(restored.queue[restored.currentIndex].id, '19');
  assert.equal(restored.queue[19].streamUrl, '');
  assert.equal(restored.locked, true);
  assert.equal(restored.playId, 43);
  assert.equal(cold.musicCurrentPosition(restored, 4000), 12);
  cold.deleteRoomData('a');
  assert.equal(wake().getOrCreateMusicState('a').queue.length, 0);
});

test('legacy truncated attachment is paused, cleared queue wins on next wake', t => {
  const { wake } = setup(t, [{ readyState: 1, send() {}, deserializeAttachment: () => ({ musicSnap: { i: 19, p: 1, q: [{ id: 'a' }] } }) }]);
  const hub = wake();
  const st = hub.getOrCreateMusicState('a');
  assert.equal(st.currentIndex, 0);
  assert.equal(st.playing, false);
  Object.assign(st, { queue: [], currentIndex: -1 });
  hub.broadcastMusicState('a');
  assert.equal(wake().getOrCreateMusicState('a').queue.length, 0);
});

test('60 socket checks share one read, preserve 15s touch and invalidate on moderation and deletion', async t => {
  const { wake, reads } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  let pongs = 0;
  const hub = wake(), ws = {
    deserializeAttachment: () => ({ token: 't', hb: 1000 }),
    send: raw => { if (JSON.parse(raw).type === 'pong') pongs++; },
  };
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t','a','a',1,'A',1000)");
  for (let i = 0; i < 60; i++) {
    await hub.webSocketMessage(ws, '{"type":"ping"}');
    t.mock.timers.tick(16);
  }
  assert.equal(pongs, 60);
  assert.equal(reads(), 1);
  hub.getSocketSession(ws, 't', 15999);
  assert.equal(hub.getSocketSession(ws, 't', 16000).seen, 16000);
  hub.mutateSessions("UPDATE sessions SET server_muted=1 WHERE id='t'");
  assert.equal(hub.getSocketSession(ws, 't', 16001).server_muted, 1);
  hub.mutateSessions("DELETE FROM sessions WHERE id='t'");
  assert.equal(hub.getSocketSession(ws, 't', 16002), null);
  assert.doesNotMatch(src, /this\.sql\.exec\(\s*['"](?:INSERT INTO sessions|DELETE FROM sessions|UPDATE sessions SET (?!seen))/);
});

test('corrupt music data does not block spatial recovery or revive an old song', t => {
  const sockets = [{ readyState: 1, send() {}, deserializeAttachment: () => ({
    roomMode: 'spatial', ambientScene: 'rain', musicSnap: { i: 0, p: 1, q: [{ id: 'old' }] },
  }) }];
  const { wake } = setup(t, sockets);
  const seed = wake();
  for (const raw of ['{', 'null', '{"queue":{}}', '{"queue":[null],"currentIndex":0}']) {
    seed.sql.exec('INSERT OR REPLACE INTO room_music(room_code,state) VALUES (?,?)', 'a', raw);
    const cold = wake();
    const restored = cold.hydrateEphemeralRoomState('a');
    assert.equal(restored.mode, 'spatial');
    assert.equal(restored.amb, 'rain');
    const state = cold.getOrCreateMusicState('a');
    assert.equal(state.queue.length, 0);
    assert.equal(state.playing, false);
    assert.equal(state.currentIndex, -1);
    state.locked = true;
    cold.broadcastMusicState('a');
    assert.equal(wake().getOrCreateMusicState('a').locked, true);
  }
});

test('room ping echoes only integer probe ids and keeps legacy replies unchanged', async t => {
  const { wake } = setup(t);
  const hub = wake();
  const replies = [];
  const now = Date.now();
  const ws = { deserializeAttachment: () => ({ token: 't', hb: now }), send: raw => replies.push(JSON.parse(raw)) };
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t','a','a',1,'A',?)", now);
  for (const probe of [undefined, 9, '9', {}, null]) await hub.webSocketMessage(ws, JSON.stringify({ type: 'ping', probe }));
  assert.deepEqual(replies, [{ type: 'pong' }, { type: 'pong', probe: 9 }, { type: 'pong' }, { type: 'pong' }, { type: 'pong' }]);
});

test('A1: retired hb=0 OPEN socket cannot renew seen, trigger stale SFU close, appear live, or revive on late messages', async t => {
  const retiredWs = new FakeWs({
    token: 't1', roomCode: 'a', uid: 2, hb: 0, rtcOnline: true, watching: 4, rcReady: true, cfSessionId: 'sid_old',
  }, 1);
  const observerWs = new FakeWs({ token: 't2', roomCode: 'a', uid: 4, hb: 1_000_000 }, 1);
  const { wake, reads } = setup(t, [retiredWs, observerWs]);
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const hub = wake();
  const closedSfu = [];
  hub.closeCfSfuSessionAsync = sid => closedSfu.push(sid);
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'cf',1000000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,cf_session_id) VALUES ('t1','a','ch_a',1,'A',1,'sid_new')");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t2','a','ch_a',2,'B',1000000)");

  // Must not appear live in presence / RTC / watchers / RC scans
  assert.equal(hub.onlineSessionTokensForRoom('a').has('t1'), false);
  assert.equal(hub.collectRtcPeers('a').peers.length, 0);
  hub.broadcastWatchers('a');
  assert.deepEqual(observerWs.sent.at(-1), { type: 'watchers', watchers: {} });
  hub.broadcastRcHosts('a');
  assert.deepEqual(observerWs.sent.at(-1), { type: 'rc-hosts', hosts: [], acHosts: [], drawOffHosts: [] });

  // Late ping / RTC on retired hb=0 OPEN socket or non-OPEN socket must be rejected BEFORE cache/SQL and never revive hb
  const closingWs = new FakeWs({ token: 't2', roomCode: 'a', uid: 4, hb: 1_000_000 }, 2);
  await hub.webSocketMessage(retiredWs, '{"type":"ping","probe":7}');
  await hub.webSocketMessage(retiredWs, '{"type":"rtc-join","tracks":{"mic":{"trackName":"m1"}}}');
  await hub.webSocketMessage(closingWs, '{"type":"ping","probe":8}');
  assert.equal(reads(), 0);
  assert.equal(retiredWs.sent.length, 0);
  assert.equal(retiredWs._att.hb, 0);
  assert.equal(closingWs.sent.length, 0);

  // pruneStaleSockets must skip already-retired socket (must NOT close SFU)
  hub.pruneStaleSockets('a', 1_000_000);
  assert.deepEqual(closedSfu, []);
  assert.equal(hub.sql.exec("SELECT cf_session_id FROM sessions WHERE id='t1'").toArray()[0].cf_session_id, 'sid_new');

  // cleanup must NOT treat hb=0 OPEN socket as live -> expired session t1 must be deleted (not renewed)
  hub.cleanup(1_000_000);
  assert.equal(hub.sql.exec("SELECT id FROM sessions WHERE id='t1'").toArray().length, 0);
  assert.deepEqual(closedSfu, ['sid_new']);
});

test('A1: missing-hb legacy backfill works once on valid session; invalid hb cannot renew; exact 95s TTL boundary', async t => {
  const legacyWs = new FakeWs({ token: 't1', roomCode: 'a', uid: 2 }, 1); // missing hb
  const badHbWs = new FakeWs({ token: 't2', roomCode: 'a', uid: 4, hb: -5 }, 1);
  const nanHbWs = new FakeWs({ token: 't3', roomCode: 'a', uid: 6, hb: Number.NaN }, 1);
  const { wake, reads } = setup(t, [legacyWs, badHbWs, nanHbWs]);
  t.mock.timers.enable({ apis: ['Date'], now: 2_000_000 });
  const hub = wake();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',4,'p2p',2000000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t1','a','ch_a',1,'A',2000000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t2','a','ch_a',2,'B',1)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t3','a','ch_a',3,'C',1)");

  // Missing or invalid hb cannot be treated as live before backfill
  assert.equal(hub.onlineSessionTokensForRoom('a').size, 0);
  await hub.webSocketMessage(badHbWs, '{"type":"ping"}');
  await hub.webSocketMessage(nanHbWs, '{"type":"ping"}');
  assert.equal(reads(), 0);
  assert.equal(badHbWs.sent.length, 0);
  assert.equal(nanHbWs.sent.length, 0);

  // Invalid hb cannot keep expired sessions alive during cleanup
  hub.cleanup(2_000_000);
  assert.equal(hub.sql.exec("SELECT id FROM sessions WHERE id IN ('t2','t3')").toArray().length, 0);

  // Legacy missing-hb socket with valid session gets one-time backfill on first ping, then throttles 10s
  legacyWs.sent.length = 0;
  await hub.webSocketMessage(legacyWs, '{"type":"ping"}');
  assert.equal(legacyWs._att.hb, 2_000_000);
  assert.equal(legacyWs.sent.filter(m => m.type === 'pong').length, 1);
  const serAfterBackfill = legacyWs.serializeCount;
  for (let i = 0; i < 10; i++) {
    t.mock.timers.tick(50);
    await hub.webSocketMessage(legacyWs, '{"type":"ping"}');
  }
  assert.equal(reads(), 1); // hot pings share single SQL read
  assert.equal(legacyWs.serializeCount, serAfterBackfill); // 10s write throttle preserved
  // Hot spatial-pos messages after 10s still share cache (no per-packet SQL) and writeLiveAttachment refuses retired sockets
  t.mock.timers.setTime(2_000_000 + 10_001);
  await hub.webSocketMessage(legacyWs, '{"type":"spatial-pos","x":0.4,"y":0.5}');
  assert.equal(legacyWs._att.hb, 2_000_000 + 10_001);

  // Exact 95s TTL boundary: 95000ms is still live, 95001ms is stale and evicted
  assert.equal(hub.onlineSessionTokensForRoom('a').has('t1'), true);
  t.mock.timers.setTime(2_000_000 + 10_001 + 95_000);
  assert.equal(hub.onlineSessionTokensForRoom('a').has('t1'), true);
  hub.pruneStaleSockets('a', 2_000_000 + 10_001 + 95_000);
  assert.equal(legacyWs.closed.length, 0);

  t.mock.timers.setTime(2_000_000 + 10_001 + 95_001);
  assert.equal(hub.onlineSessionTokensForRoom('a').has('t1'), false);
  hub.pruneStaleSockets('a', 2_000_000 + 10_001 + 95_001);
  assert.equal(legacyWs.closed.at(-1)?.code, 4008);
  assert.equal(legacyWs._att.hb, 0);
  assert.equal(legacyWs._att.retired, true);
  // Stale write-back after retirement cannot resurrect socket
  assert.equal(hub.writeLiveAttachment(legacyWs, { hb: 2_500_000, rtcOnline: true }, true), false);
  assert.equal(legacyWs._att.hb, 0);
  assert.equal(legacyWs._att.retired, true);
});

test('A1: stale old socket cannot reverse-lookup/close newer SFU sid or clear DB sid_new', t => {
  const staleNoSid = new FakeWs({ token: 't1', roomCode: 'a', uid: 2, hb: 1000, cfSessionId: '' }, 1);
  const staleOldSid = new FakeWs({ token: 't2', roomCode: 'a', uid: 4, hb: 1000, cfSessionId: 'sid_old' }, 1);
  const { wake } = setup(t, [staleNoSid, staleOldSid]);
  const hub = wake();
  const closedSfu = [];
  hub.closeCfSfuSessionAsync = sid => closedSfu.push(sid);
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'cf',200000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,cf_session_id) VALUES ('t1','a','ch_a',1,'A',200000,'sid_new_1')");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,cf_session_id) VALUES ('t2','a','ch_a',2,'B',200000,'sid_new_2')");

  hub.pruneStaleSockets('a', 200_000);
  assert.deepEqual(closedSfu, ['sid_old']);
  assert.equal(hub.sql.exec("SELECT cf_session_id FROM sessions WHERE id='t1'").toArray()[0].cf_session_id, 'sid_new_1');
  assert.equal(hub.sql.exec("SELECT cf_session_id FROM sessions WHERE id='t2'").toArray()[0].cf_session_id, 'sid_new_2');
});

test('A1: different tokens sharing UID only emit rc-peer-left and clear RC refs when LAST live socket closes; idempotent close/error', t => {
  const ws1 = new FakeWs({ token: 't1', roomCode: 'a', uid: 4, hb: 10000 }, 1);
  const ws2 = new FakeWs({ token: 't2', roomCode: 'a', uid: 4, hb: 10000 }, 1);
  const hostWs = new FakeWs({ token: 'th', roomCode: 'a', uid: 2, hb: 10000, rcReady: true, rcGrantedTo: 4 }, 1);
  const { wake } = setup(t, [ws1, ws2, hostWs]);
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  const hub = wake();

  // First socket closes -> ws2 still live for uid 4 -> NO rc-peer-left, RC grant kept
  hub.webSocketClose(ws1);
  assert.equal(hostWs._att.rcGrantedTo, 4);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left').length, 0);

  // Duplicate close/error on ws1 is idempotent no-op
  hub.webSocketError(ws1);
  assert.equal(hostWs._att.rcGrantedTo, 4);

  // Second (last) socket closes -> clears RC refs and emits rc-peer-left ONCE
  hub.webSocketClose(ws2);
  assert.equal(hostWs._att.rcGrantedTo, 0);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 4).length, 1);

  // Late webSocketError on already-retired ws2 does NOT duplicate rc-peer-left
  hub.webSocketError(ws2);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 4).length, 1);
});

test('A1: supersede revokes old RC without transferring grant, late old events/close/error cannot disturb successor or survive cold wake', async t => {
  const oldSock = new FakeWs({ token: 't1', roomCode: 'a', uid: 2, hb: 50000, rcReady: true, rcGrantedTo: 4, rtcOnline: true }, 1);
  const peerSock = new FakeWs({ token: 't2', roomCode: 'a', uid: 4, hb: 50000, rcGrantedTo: 2 }, 1);
  const { wake, byRoom } = setup(t, [oldSock, peerSock]);
  t.mock.timers.enable({ apis: ['Date'], now: 50_000 });
  const hub = wake();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'p2p',50000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t1','a','ch_a',1,'Host',50000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t2','a','ch_a',2,'Peer',50000)");

  const req = new Request('https://room.example/api/chat/ws?token=t1', { headers: { Upgrade: 'websocket' } });
  const res = await hub.fetch(req);
  assert.equal(res.status, 101);
  const newSock = byRoom.get('a').at(-1);
  assert.notEqual(newSock, oldSock);
  assert.equal(oldSock.closed.at(-1)?.code, 4000);
  assert.equal(oldSock._att.retired, true);
  assert.equal(oldSock._att.hb, 0);
  assert.equal(peerSock._att.rcGrantedTo, 0);
  assert.equal(peerSock.sent.some(m => m.type === 'rc-revoke' && m.fromUid === 2), true);
  assert.equal(newSock._att.rcGrantedTo || 0, 0);
  assert.equal(newSock._att.rcReady || false, false);

  // Late ping / rtc-tracks / close / error on oldSock must NOT revive oldSock or emit rc-peer-left against newSock
  peerSock.sent.length = 0;
  await hub.webSocketMessage(oldSock, '{"type":"ping"}');
  await hub.webSocketMessage(oldSock, '{"type":"rtc-tracks","tracks":{"mic":{"trackName":"m1"}}}');
  hub.webSocketClose(oldSock);
  hub.webSocketError(oldSock);
  assert.equal(oldSock._att.hb, 0);
  assert.equal(oldSock._att.rtcOnline, false);
  assert.equal(peerSock.sent.filter(m => m.type === 'rc-peer-left').length, 0);

  // Cold DO wake preserves retired state of oldSock from attachment
  const cold = wake();
  await cold.webSocketMessage(oldSock, '{"type":"ping"}');
  assert.equal(oldSock._att.hb, 0);
  assert.equal(oldSock.sent.length, 0);
});

test('A1: kick, clientId takeover, and session-expired share idempotent retirement without duplicate leave', async t => {
  const kickWs = new FakeWs({ token: 'tk', roomCode: 'a', uid: 4, hb: 60000, rcReady: true, rtcOnline: true }, 1);
  const hostWs = new FakeWs({ token: 'th', roomCode: 'a', uid: 2, hb: 60000, rcGrantedTo: 4 }, 1);
  const { wake } = setup(t, [hostWs, kickWs]);
  t.mock.timers.enable({ apis: ['Date'], now: 60_000 });
  const hub = wake();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'p2p',60000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('th','a','ch_a',1,'Host',60000,'client_host_01')");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('tk','a','ch_a',2,'Guest',60000,'client_guest_1')");

  const kickRes = await hub.fetch(new Request('https://room.example/api/kick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer th' },
    body: JSON.stringify({ uid: 4 }),
  }));
  assert.equal(kickRes.status, 200);
  assert.equal(kickWs._att.retired, true);
  assert.equal(kickWs._att.hb, 0);
  assert.equal(kickWs.closed.at(-1)?.code, 4003);
  assert.equal(hostWs._att.rcGrantedTo, 0);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 4).length, 1);

  // Late close/error on kicked socket does NOT duplicate rc-peer-left
  hub.webSocketClose(kickWs);
  hub.webSocketError(kickWs);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 4).length, 1);

  // clientId takeover retires hostWs cleanly and late close is idempotent
  const takeoverRes = await hub.fetch(new Request('https://room.example/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite: 'a', nickname: 'HostNew', clientId: 'client_host_01' }),
  }));
  assert.equal(takeoverRes.status, 200);
  assert.equal(hostWs._att.retired, true);
  assert.equal(hostWs._att.hb, 0);
  assert.equal(hostWs.closed.at(-1)?.code, 4009);
  hub.webSocketClose(hostWs);
  assert.equal(hostWs._att.hb, 0);

  // session-expired inside webSocketMessage retires socket idempotently & notifies peer once
  const expWs = new FakeWs({ token: 't_gone', roomCode: 'a', uid: 8, hb: 60000, rtcOnline: true }, 1);
  const watchWs = new FakeWs({ token: 'tw', roomCode: 'a', uid: 10, hb: 60000, rcGrantedTo: 8 }, 1);
  const { wake: wake2 } = setup(t, [expWs, watchWs]);
  const hub2 = wake2();
  await hub2.webSocketMessage(expWs, '{"type":"ping"}');
  assert.equal(expWs._att.retired, true);
  assert.equal(expWs._att.hb, 0);
  assert.equal(expWs.closed.at(-1)?.code, 4001);
  assert.equal(watchWs._att.rcGrantedTo, 0);
  assert.equal(watchWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 8).length, 1);
  hub2.webSocketClose(expWs);
  assert.equal(watchWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 8).length, 1);
});

test('A1-P1-1: retired OPEN and invalid-hb sockets receive 0 room broadcasts after supersede/kick while pre-retirement notices still work', async t => {
  const now = 100_000;
  const hostWs = new FakeWs({ token: 'th', roomCode: 'a', uid: 2, hb: now }, 1);
  const obsWs = new FakeWs({ token: 'to', roomCode: 'a', uid: 4, hb: now }, 1);
  const badHbWs = new FakeWs({ token: 'tb', roomCode: 'a', uid: 6, hb: -1 }, 1);
  const nanHbWs = new FakeWs({ token: 'tn', roomCode: 'a', uid: 8, hb: Number.NaN }, 1);
  const closedWs = new FakeWs({ token: 'tc', roomCode: 'a', uid: 10, hb: now }, 3);
  const kickWs = new FakeWs({ token: 'tk', roomCode: 'a', uid: 12, hb: now }, 1);
  const oldSupWs = new FakeWs({ token: 'ts', roomCode: 'a', uid: 14, hb: now }, 1);
  const { wake, byRoom } = setup(t, [hostWs, obsWs, badHbWs, nanHbWs, closedWs, kickWs, oldSupWs]);
  t.mock.timers.enable({ apis: ['Date'], now });
  const hub = wake();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',8,'p2p',100000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th','a','ch_a',1,'Host',100000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('to','a','ch_a',2,'Obs',100000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tk','a','ch_a',6,'KickMe',100000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('ts','a','ch_a',7,'Sup',100000)");

  // Pre-retirement kicked notice must still reach kickWs before retirement
  const kickRes = await hub.fetch(new Request('https://room.example/api/kick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer th' },
    body: JSON.stringify({ uid: 12 }),
  }));
  assert.equal(kickRes.status, 200);
  assert.equal(kickWs.sent.some(m => m.type === 'kicked'), true);

  // Supersede oldSupWs -> produces live newSupWs while oldSupWs stays OPEN (FakeWs.close keeps readyState=1)
  const supRes = await hub.fetch(new Request('https://room.example/api/chat/ws?token=ts', { headers: { Upgrade: 'websocket' } }));
  assert.equal(supRes.status, 101);
  const newSupWs = byRoom.get('a').at(-1);
  assert.notEqual(newSupWs, oldSupWs);

  for (const s of [hostWs, obsWs, badHbWs, nanHbWs, closedWs, kickWs, oldSupWs, newSupWs]) s.sent.length = 0;

  // Normal member sends chat, file attachment metadata, music, space/vibe/board/presence/lock
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'send', text: 'hello room' }));
  const hostSession = hub.getValidSession('th', now, false);
  hub.appendMessage(hostSession, '', { id: 'f1', name: 'doc.png', type: 'image/png', size: 512 });
  await hub.webSocketMessage(hostWs, JSON.stringify({
    type: 'music-cmd',
    action: 'add',
    track: { provider: 'youtube', videoId: 'dQw4w9WgXcQ', title: 'Song', author: 'Auth', duration: 200 },
  }));
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'room_mode', mode: 'spatial' }));
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'spatial-pos', x: 0.3, y: 0.7 }));
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'vibe-ambient', scene: 'rain' }));
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'vibe-sticker-throw', stickerId: '01' }));
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'board-event', kind: 'clear' }));
  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'presence-update', game: 'Valorant', afk: false }));
  const lockRes = await hub.fetch(new Request('https://room.example/api/lock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer th' },
    body: JSON.stringify({ locked: true }),
  }));
  assert.equal(lockRes.status, 200);

  // Retired-still-OPEN, invalid-hb, and non-OPEN sockets must receive 0 messages
  for (const dead of [kickWs, oldSupWs, badHbWs, nanHbWs, closedWs]) {
    assert.equal(dead.sent.length, 0);
  }
  // Normal observers must receive exactly 1 of each broadcast
  for (const live of [obsWs, newSupWs]) {
    const msgs = live.sent.filter(m => m.type === 'message');
    assert.equal(msgs.filter(m => m.message?.text === 'hello room').length, 1);
    assert.equal(msgs.filter(m => m.message?.file?.id === 'f1').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'music-state').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'room_mode').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'spatial-pos').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'vibe-ambient').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'vibe-sticker-throw').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'board-event').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'presence-update').length, 1);
    assert.equal(live.sent.filter(m => m.type === 'room-locked').length, 1);
  }

  // Pre-retirement room-closed still reaches active sockets and skips already-retired sockets
  obsWs.sent.length = 0;
  kickWs.sent.length = 0;
  hub.deleteRoomData('a');
  assert.equal(obsWs.sent.filter(m => m.type === 'room-closed').length, 1);
  assert.equal(kickWs.sent.length, 0);
});

test('A1-P1-2a: stale socket at 95001ms clears RC on peer revoke/engine-switch/supersede without refreshing hb and evicts safely on late ping/rc-ready', async t => {
  // Subcase 1: peer rc-revoke clears stale host without refreshing hb; late rc-ready evicts stale host cleanly
  t.mock.timers.enable({ apis: ['Date'], now: 96_001 });
  const staleHost1 = new FakeWs({ token: 'th', roomCode: 'a', uid: 2, hb: 1000, rcReady: true, rcGrantedTo: 4 }, 1);
  const viewer1 = new FakeWs({ token: 'tv', roomCode: 'a', uid: 4, hb: 96_001, rcPendingFrom: 2 }, 1);
  const { wake: wake1 } = setup(t, [staleHost1, viewer1]);
  const hub1 = wake1();
  hub1.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'p2p',96001)");
  hub1.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th','a','ch_a',1,'Host',96001)");
  hub1.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tv','a','ch_a',2,'Viewer',96001)");

  await hub1.webSocketMessage(viewer1, JSON.stringify({ type: 'rc-revoke', toUid: 2, reason: 'ended' }));
  assert.equal(staleHost1._att.rcGrantedTo, 0);
  assert.equal(staleHost1._att.hb, 1000); // hb must NOT be refreshed when clearing stale RC
  assert.equal(viewer1._att.rcPendingFrom, 0);
  assert.equal(staleHost1.sent.length, 0);

  await hub1.webSocketMessage(staleHost1, JSON.stringify({ type: 'rc-ready', ready: true }));
  assert.equal(staleHost1._att.retired, true);
  assert.equal(staleHost1._att.hb, 0);
  assert.equal(staleHost1._att.rcGrantedTo, 0);
  assert.equal(staleHost1.closed.at(-1)?.code, 4008);

  // Subcase 2: peer switches engine or supersedes at 95001ms before prune, then stale socket sends ping -> both sides 0, rc-input blocked until re-consent
  const staleHost2 = new FakeWs({ token: 'th2', roomCode: 'a', uid: 2, hb: 1000, rcReady: true, rcGrantedTo: 4, rcPendingFrom: 4 }, 1);
  const viewer2 = new FakeWs({ token: 'tv2', roomCode: 'a', uid: 4, hb: 96_001, rcGrantedTo: 2 }, 1);
  const { wake: wake2, byRoom: byRoom2 } = setup(t, [staleHost2, viewer2]);
  const hub2 = wake2();
  hub2.lastCleanupAt = 95_000; // simulate 95001ms BEFORE next 15s cleanup/prune window
  hub2.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'p2p',96001)");
  hub2.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th2','a','ch_a',1,'Host',96001)");
  hub2.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tv2','a','ch_a',2,'Viewer',96001)");

  // Viewer supersedes WS while host is stale at 95001ms
  const supRes = await hub2.fetch(new Request('https://room.example/api/chat/ws?token=tv2', { headers: { Upgrade: 'websocket' } }));
  assert.equal(supRes.status, 101);
  const newViewer2 = byRoom2.get('a').at(-1);
  assert.equal(staleHost2._att.rcGrantedTo, 0);
  assert.equal(staleHost2._att.rcPendingFrom, 0);
  assert.equal(staleHost2._att.hb, 1000);
  assert.equal(newViewer2._att.rcGrantedTo || 0, 0);

  // Stale host sends ping -> evicted safely (4008), cannot resurrect grant
  await hub2.webSocketMessage(staleHost2, JSON.stringify({ type: 'ping' }));
  assert.equal(staleHost2._att.retired, true);
  assert.equal(staleHost2._att.hb, 0);
  assert.equal(staleHost2.closed.at(-1)?.code, 4008);
  assert.equal(staleHost2.sent.length, 0);

  // After host reconnects fresh and sets rc-ready, rc-input must still be blocked until fresh rc-request + rc-response
  const hostReconnRes = await hub2.fetch(new Request('https://room.example/api/chat/ws?token=th2', { headers: { Upgrade: 'websocket' } }));
  assert.equal(hostReconnRes.status, 101);
  const newHost2 = byRoom2.get('a').at(-1);
  await hub2.webSocketMessage(newHost2, JSON.stringify({ type: 'rc-ready', ready: true }));
  newHost2.sent.length = 0;
  await hub2.webSocketMessage(newViewer2, JSON.stringify({ type: 'rc-input', toUid: 2, event: { kind: 'move', x: 0.5, y: 0.5 } }));
  assert.equal(newHost2.sent.filter(m => m.type === 'rc-input').length, 0);

  // Positive/negative control: after fresh explicit rc-request + rc-response(accepted:true), rc-input arrives ONCE; after rc-revoke returns to 0
  await hub2.webSocketMessage(newViewer2, JSON.stringify({ type: 'rc-request', toUid: 2 }));
  await hub2.webSocketMessage(newHost2, JSON.stringify({ type: 'rc-response', toUid: 4, accepted: true }));
  newHost2.sent.length = 0;
  await hub2.webSocketMessage(newViewer2, JSON.stringify({ type: 'rc-input', toUid: 2, event: { kind: 'move', x: 0.25, y: 0.75 } }));
  assert.equal(newHost2.sent.filter(m => m.type === 'rc-input').length, 1);
  await hub2.webSocketMessage(newHost2, JSON.stringify({ type: 'rc-revoke', toUid: 4, reason: 'ended' }));
  newHost2.sent.length = 0;
  await hub2.webSocketMessage(newViewer2, JSON.stringify({ type: 'rc-input', toUid: 2, event: { kind: 'move', x: 0.3, y: 0.3 } }));
  assert.equal(newHost2.sent.filter(m => m.type === 'rc-input').length, 0);

  // Subcase 3: stale socket eviction must NOT disturb another live socket of the same UID
  const stalePeerA = new FakeWs({ token: 'ta1', roomCode: 'a', uid: 2, hb: 1000, rcReady: true, rcGrantedTo: 4 }, 1);
  const livePeerA = new FakeWs({ token: 'ta2', roomCode: 'a', uid: 2, hb: 96_001, rcReady: true, rcGrantedTo: 4 }, 1);
  const livePeerB = new FakeWs({ token: 'tb1', roomCode: 'a', uid: 4, hb: 96_001, rcGrantedTo: 2 }, 1);
  const { wake: wake3 } = setup(t, [stalePeerA, livePeerA, livePeerB]);
  const hub3 = wake3();
  hub3.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',3,'p2p',96001)");
  hub3.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('ta1','a','ch_a',1,'Host',96001)");
  hub3.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('ta2','a','ch_a',1,'Host',96001)");
  hub3.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tb1','a','ch_a',2,'Viewer',96001)");

  await hub3.webSocketMessage(stalePeerA, JSON.stringify({ type: 'ping' }));
  assert.equal(stalePeerA._att.retired, true);
  assert.equal(stalePeerA._att.rcGrantedTo, 0);
  assert.equal(livePeerA._att.rcGrantedTo, 4);
  assert.equal(livePeerB._att.rcGrantedTo, 2);
  assert.equal(livePeerB.sent.filter(m => m.type === 'rc-peer-left').length, 0);
  // Subcase 4: /api/engine switch clears RC on stale sockets too without refreshing hb
  const staleHost4 = new FakeWs({ token: 'th4', roomCode: 'a', uid: 2, hb: 1000, rcReady: true, rcGrantedTo: 4, rcPendingFrom: 6 }, 1);
  const liveHost4 = new FakeWs({ token: 'th4_live', roomCode: 'a', uid: 4, hb: 96_001, rcGrantedTo: 2 }, 1);
  const { wake: wake4 } = setup(t, [staleHost4, liveHost4]);
  const hub4 = wake4();
  hub4.lastCleanupAt = 95_000; // simulate 95001ms BEFORE next 15s cleanup/prune window
  hub4.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES ('a','ch_a',3,'p2p',2,96001)");
  hub4.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th4','a','ch_a',1,'Stale',96001)");
  hub4.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th4_live','a','ch_a',2,'Host',96001)");
  const engRes = await hub4.fetch(new Request('https://room.example/api/engine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer th4_live' },
    body: JSON.stringify({ engine: 'cf' }),
  }));
  assert.equal(engRes.status, 200);
  assert.equal(staleHost4._att.rcGrantedTo, 0);
  assert.equal(staleHost4._att.rcPendingFrom, 0);
  assert.equal(staleHost4._att.rcReady, false);
  assert.equal(staleHost4._att.hb, 1000);
  assert.equal(liveHost4._att.rcGrantedTo, 0);
});

test('A1-P1-2b: host rc-revoke when viewer is already offline still resets host own grant and pending', async t => {
  const now = 50_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const hostWs = new FakeWs({ token: 'th', roomCode: 'a', uid: 2, hb: now, rcReady: true, rcGrantedTo: 4, rcPendingFrom: 6 }, 1);
  const { wake } = setup(t, [hostWs]);
  const hub = wake();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',4,'p2p',50000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th','a','ch_a',1,'Host',50000)");

  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'rc-revoke', toUid: 4, reason: 'ended' }));
  assert.equal(hostWs._att.rcGrantedTo, 0);
  assert.equal(hostWs._att.rcPendingFrom, 6);

  await hub.webSocketMessage(hostWs, JSON.stringify({ type: 'rc-revoke', toUid: 6, reason: 'cancelled' }));
  assert.equal(hostWs._att.rcPendingFrom, 0);
});

test('A1-leave: /api/leave retires only the leaving token while /api/kick retires all sockets of the kicked UID', async t => {
  const now = 80_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const hostWs = new FakeWs({ token: 'th', roomCode: 'a', uid: 2, hb: now, rcReady: true, rcGrantedTo: 4 }, 1);
  const ws2a = new FakeWs({ token: 't2a', roomCode: 'a', uid: 4, hb: now }, 1);
  const ws2b = new FakeWs({ token: 't2b', roomCode: 'a', uid: 4, hb: now }, 1);
  const ws3a = new FakeWs({ token: 't3a', roomCode: 'a', uid: 6, hb: now }, 1);
  const ws3b = new FakeWs({ token: 't3b', roomCode: 'a', uid: 6, hb: now }, 1);
  const { wake } = setup(t, [hostWs, ws2a, ws2b, ws3a, ws3b]);
  const hub = wake();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',4,'p2p',80000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th','a','ch_a',1,'Host',80000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t2a','a','ch_a',2,'DualA',80000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t2b','a','ch_a',2,'DualB',80000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t3a','a','ch_a',3,'KickA',80000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t3b','a','ch_a',3,'KickB',80000)");

  // Single-session leave on t2a must NOT retire sibling token t2b or drop RC grant
  const leave1 = await hub.fetch(new Request('https://room.example/api/leave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t2a' },
    body: '{}',
  }));
  assert.equal(leave1.status, 200);
  assert.equal(ws2a._att.retired, true);
  assert.equal(ws2a._att.hb, 0);
  assert.equal(ws2b._att.retired || false, false);
  assert.equal(ws2b._att.hb, now);
  assert.equal(ws2b.closed.length, 0);
  assert.equal(hostWs._att.rcGrantedTo, 4);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 4).length, 0);

  // Leaving the last token t2b clears RC grant and emits rc-peer-left once
  const leave2 = await hub.fetch(new Request('https://room.example/api/leave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t2b' },
    body: '{}',
  }));
  assert.equal(leave2.status, 200);
  assert.equal(ws2b._att.retired, true);
  assert.equal(hostWs._att.rcGrantedTo, 0);
  assert.equal(hostWs.sent.filter(m => m.type === 'rc-peer-left' && m.uid === 4).length, 1);

  // Kick remains whole-member by UID: retires BOTH t3a and t3b
  const kickRes = await hub.fetch(new Request('https://room.example/api/kick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer th' },
    body: JSON.stringify({ uid: 6 }),
  }));
  assert.equal(kickRes.status, 200);
  assert.equal(ws3a._att.retired, true);
  assert.equal(ws3b._att.retired, true);
});

test('A1-followup: dual-token supersede does not emit rc-revoke to peer still actively granted by sibling live socket of same UID', async t => {
  const now = 90_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const hostOld = new FakeWs({ token: 'th1', roomCode: 'a', uid: 2, hb: now, rcReady: true, rcGrantedTo: 4 }, 1);
  const hostSibling = new FakeWs({ token: 'th2', roomCode: 'a', uid: 2, hb: now, rcReady: true, rcGrantedTo: 4 }, 1);
  const peerCovered = new FakeWs({ token: 'tp4', roomCode: 'a', uid: 4, hb: now, rcGrantedTo: 2 }, 1);
  const peerUncovered = new FakeWs({ token: 'tp6', roomCode: 'a', uid: 6, hb: now }, 1);
  hostOld._att.rcPendingFrom = 6; // pending with uid=6 is NOT covered by hostSibling
  const { wake, byRoom } = setup(t, [hostOld, hostSibling, peerCovered, peerUncovered]);
  const hub = wake();
  hub.lastCleanupAt = now;
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,seen) VALUES ('a','ch_a',4,'p2p',90000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th1','a','ch_a',1,'Host',90000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('th2','a','ch_a',1,'HostSib',90000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tp4','a','ch_a',2,'Peer4',90000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tp6','a','ch_a',3,'Peer6',90000)");

  const res = await hub.fetch(new Request('https://room.example/api/chat/ws?token=th1', { headers: { Upgrade: 'websocket' } }));
  assert.equal(res.status, 101);
  const hostNew = byRoom.get('a').at(-1);
  // New socket must NEVER inherit old grants
  assert.equal(hostNew._att.rcGrantedTo || 0, 0);
  assert.equal(hostNew._att.rcPendingFrom || 0, 0);
  // Peer 4 IS covered by sibling live hostSibling -> MUST NOT receive rc-revoke, sibling grant stays intact
  assert.equal(peerCovered.sent.filter(m => m.type === 'rc-revoke').length, 0);
  assert.equal(hostSibling._att.rcGrantedTo, 4);
  assert.equal(peerCovered._att.rcGrantedTo, 2);
  // Peer 6 was NOT covered by hostSibling -> MUST still receive rc-revoke!
  assert.equal(peerUncovered.sent.filter(m => m.type === 'rc-revoke' && m.fromUid === 2).length, 1);
});
