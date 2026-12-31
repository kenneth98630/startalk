import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';

const src = readFileSync(new URL('../worker/index.mjs', import.meta.url), 'utf8');

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup(t, fetchImpl, logger = {warn(){}}) {
  const RoomHub = vm.runInNewContext(
    src.slice(src.indexOf('const LIFETIME'), src.indexOf('export default'))
      .replace('export class RoomHub', 'class RoomHub') + '\nRoomHub',
    {
      Date: { now: () => Date.now() },
      DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env || {}; } },
      createHash, randomBytes, randomInt,
      URL, Response, Request, Headers, TextDecoder, ReadableStream, AbortController, AbortSignal,
      setTimeout: (...a) => globalThis.setTimeout(...a),
      clearTimeout: (...a) => globalThis.clearTimeout(...a),
      fetch: fetchImpl, console: logger,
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
    getWebSockets: () => [],
  };
  const hub = new RoomHub(ctx, { CF_SFU_APP_ID: 'app1', CF_SFU_APP_SECRET: 'sec1' });
  const closedSids = [];
  hub.closeCfSfuSessionAsync = sid => closedSids.push(sid);
  return { hub, db, closedSids };
}

function seedCfRoom(hub, now = 100_000) {
  hub.lastCleanupAt = now;
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES ('r1','ch_r1',3,'cf',1,?)", now);
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('t_host','r1','ch_r1',1,'Host',?,'cid_host_12345')", now);
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('t_guest','r1','ch_r1',2,'Guest',?,'cid_guest_12345')", now);
}

function cfNewReq(token) {
  return new Request('https://room.example/api/rtc/cf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ action: 'new' }),
  });
}

test('2c-1: out-of-order concurrent /api/rtc/cf new keeps latest sid, closes only stale sid, and returns cfNewInFlight to size 0', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const waits = [deferred(), deferred()];
  let callIdx = 0;
  const seenRedirects = [];
  const { hub, db, closedSids } = setup(t, async (_url, init = {}) => {
    seenRedirects.push(init.redirect);
    return waits[callIdx++].promise;
  });
  seedCfRoom(hub);

  const p1 = hub.fetch(cfNewReq('t_host'));
  const p2 = hub.fetch(cfNewReq('t_host'));
  while (seenRedirects.length < 2) await Promise.resolve();
  assert.equal(hub.cfNewInFlight.size, 1);

  // Request 2 completes FIRST with sid_2
  waits[1].resolve(new Response(JSON.stringify({ sessionId: 'sid_2' }), { status: 201 }));
  const r2 = await p2;
  assert.equal(r2.status, 201);
  assert.equal(db.prepare("SELECT cf_session_id FROM sessions WHERE id='t_host'").get().cf_session_id, 'sid_2');

  // Older Request 1 completes LATER with sid_1 -> MUST NOT overwrite sid_2 or close sid_2; closes ONLY sid_1!
  waits[0].resolve(new Response(JSON.stringify({ sessionId: 'sid_1' }), { status: 201 }));
  const r1 = await p1;
  assert.equal(r1.status, 409);
  assert.equal(db.prepare("SELECT cf_session_id FROM sessions WHERE id='t_host'").get().cf_session_id, 'sid_2');
  assert.deepEqual(closedSids, ['sid_1']);
  assert.deepEqual(seenRedirects, ['error', 'error']);
  assert.equal(hub.cfNewInFlight.size, 0, 'cfNewInFlight must return to 0 after requests settle');
});

test('2c-2: engine switch roundtrip (cf -> p2p -> cf) during await invalidates stale sid_new and cleans up Maps on room close', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const w1 = deferred();
  const { hub, db, closedSids } = setup(t, async () => w1.promise);
  seedCfRoom(hub);

  const p1 = hub.fetch(cfNewReq('t_guest'));
  const toP2p = await hub.fetch(new Request('https://room.example/api/engine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t_host' },
    body: JSON.stringify({ engine: 'p2p' }),
  }));
  assert.equal(toP2p.status, 200);
  const rejectP2p = await hub.fetch(cfNewReq('t_host'));
  assert.equal(rejectP2p.status, 409);

  const backCf = await hub.fetch(new Request('https://room.example/api/engine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t_host' },
    body: JSON.stringify({ engine: 'cf' }),
  }));
  assert.equal(backCf.status, 200);
  assert.equal(hub.roomEngineEpoch.size, 1);

  w1.resolve(new Response(JSON.stringify({ sessionId: 'sid_old_epoch' }), { status: 201 }));
  const r1 = await p1;
  assert.equal(r1.status, 409);
  assert.equal(db.prepare("SELECT cf_session_id FROM sessions WHERE id='t_guest'").get().cf_session_id, '');
  assert.deepEqual(closedSids, ['sid_old_epoch']);
  assert.equal(hub.cfNewInFlight.size, 0);

  // Close room -> roomEngineEpoch MUST return to size 0!
  const closeRes = await hub.fetch(new Request('https://room.example/api/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t_host' },
    body: '{}',
  }));
  assert.equal(closeRes.status, 200);
  assert.equal(hub.roomEngineEpoch.size, 0, 'roomEngineEpoch must delete closed room entry');
  assert.equal(hub.cfNewInFlight.size, 0);
});

test('2c-3: leave, kick, clientId takeover, and same-code room delete+recreate reject orphan sids and return Maps to size 0', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 100_000 });
  const waits = [deferred(), deferred(), deferred()];
  let callIdx = 0;
  const { hub, db, closedSids } = setup(t, async () => waits[callIdx++].promise);
  seedCfRoom(hub);

  // 1) clientId takeover while t_guest has /api/rtc/cf new in-flight
  const pTakeover = hub.fetch(cfNewReq('t_guest'));
  const joinRes = await hub.fetch(new Request('https://room.example/api/join', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ invite: 'r1', nickname: 'GuestRejoined', clientId: 'cid_guest_12345' }),
  }));
  assert.equal(joinRes.status, 200);
  const { session: newGuestToken } = await joinRes.json();
  waits[0].resolve(new Response(JSON.stringify({ sessionId: 'sid_taken_over' }), { status: 201 }));
  const rTakeover = await pTakeover;
  assert.equal(rTakeover.status, 409);
  assert.deepEqual(closedSids, ['sid_taken_over']);
  assert.equal(db.prepare('SELECT cf_session_id FROM sessions WHERE id = ?').get(newGuestToken).cf_session_id, '');

  // 2) Kicking the rejoined guest while in-flight
  const pKick = hub.fetch(cfNewReq(newGuestToken));
  const kickRes = await hub.fetch(new Request('https://room.example/api/kick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t_host' },
    body: JSON.stringify({ member: 3 }),
  }));
  assert.equal(kickRes.status, 200);
  waits[1].resolve(new Response(JSON.stringify({ sessionId: 'sid_kicked' }), { status: 201 }));
  const rKick = await pKick;
  assert.equal(rKick.status, 409);
  assert.deepEqual(closedSids, ['sid_taken_over', 'sid_kicked']);

  // 3) Same-code room delete + recreate while t_host has /api/rtc/cf new in-flight
  const pRecreate = hub.fetch(cfNewReq('t_host'));
  const closeRes = await hub.fetch(new Request('https://room.example/api/close', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t_host' },
    body: '{}',
  }));
  assert.equal(closeRes.status, 200);
  // Recreate room with exact same code 'r1' but brand new channel 'ch_r1_new'
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES ('r1','ch_r1_new',2,'cf',1,100000)");
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('t_new_host','r1','ch_r1_new',1,'NewHost',100000)");

  waits[2].resolve(new Response(JSON.stringify({ sessionId: 'sid_old_room_instance' }), { status: 201 }));
  const rRecreate = await pRecreate;
  assert.equal(rRecreate.status, 409);
  assert.equal(db.prepare("SELECT cf_session_id FROM sessions WHERE id='t_new_host'").get().cf_session_id, '');
  assert.deepEqual(closedSids, ['sid_taken_over', 'sid_kicked', 'sid_old_room_instance']);

  // Leave last member so room closes cleanly -> verify baseline Maps === 0
  const leaveNew = await hub.fetch(new Request('https://room.example/api/leave', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t_new_host' },
    body: '{}',
  }));
  assert.equal(leaveNew.status, 200);
  assert.equal(hub.cfNewInFlight.size, 0);
  assert.equal(hub.roomEngineEpoch.size, 0);
});

test('SFU malformed session and upstream exception are observable, bounded and redact sensitive data', async t=>{
  const warnings=[];
  const { hub } = setup(t, async()=>{
    if (!warnings.length) return Response.json({ unrelated:'private-id' });
    throw new TypeError('secret-url?token=do-not-log');
  }, {warn:(...args)=>warnings.push(args)});
  seedCfRoom(hub,Date.now());
  for(let i=0;i<3;i++){
    const response = await hub.fetch(cfNewReq('t_host'));
    assert.equal(response.status,502);
    assert.equal((await response.json()).code,'UPSTREAM_ERROR');
  }
  const logs=JSON.stringify(warnings);
  assert.match(logs,/sfu.invalid-session/);
  assert.equal(warnings.filter(w=>w.includes('sfu.request')).length,1);
  assert.doesNotMatch(logs,/private-id|do-not-log|secret-url|t_host|sec1/);
  assert.equal(hub.cfNewInFlight.size,0);
});

test('failed hibernation attachment commit closes the stale connection and drops its cached session',t=>{
  const {hub}=setup(t,async()=>{throw Error('unexpected fetch');});
  let closed=0;
  const socket={readyState:1,deserializeAttachment:()=>({hb:Date.now(),uid:2}),
    serializeAttachment:()=>{throw new RangeError('state too large');},close:code=>{closed=code;}};
  hub.wsSessions.set(socket,{});
  assert.equal(hub.writeLiveAttachment(socket,{rtcOnline:true}),false);
  assert.equal(closed,1011);
  assert.equal(hub.wsSessions.has(socket),false);
});
