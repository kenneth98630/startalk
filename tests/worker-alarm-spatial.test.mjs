import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import vm from 'node:vm';

const workerSrc = readFileSync(new URL('../worker/index.mjs', import.meta.url), 'utf8');
const spacesSrc = readFileSync(new URL('../public/spaces.js', import.meta.url), 'utf8');

function setupHub(t, { initialAlarm = null, setAlarmImpl = null } = {}) {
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
  let currentAlarm = initialAlarm;
  let getAlarmCalls = 0;
  const setAlarmCalls = [];
  const socketsByRoom = new Map();
  const waitUntils = [];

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
      async getAlarm() {
        getAlarmCalls++;
        return currentAlarm;
      },
      async setAlarm(ts) {
        setAlarmCalls.push(ts);
        if (setAlarmImpl) await setAlarmImpl(ts);
        currentAlarm = ts;
      },
    },
    waitUntil(p) { waitUntils.push(p); },
    getWebSockets(tag) {
      if (!tag) return [...socketsByRoom.values()].flat();
      return socketsByRoom.get(tag) || [];
    },
  };
  const hub = new RoomHub(ctx, { HOST_PIN: '123456' });
  return {
    hub,
    db,
    socketsByRoom,
    setAlarmCalls,
    getGetAlarmCalls: () => getAlarmCalls,
    getCurrentAlarm: () => currentAlarm,
    setCurrentAlarm: v => { currentAlarm = v; },
    flushWaitUntil: async () => { await Promise.allSettled(waitUntils.splice(0)); },
  };
}

function makeFakeWs(attachment) {
  let att = { ...attachment };
  const sent = [];
  return {
    readyState: 1,
    sent,
    deserializeAttachment: () => ({ ...att }),
    serializeAttachment: next => { att = { ...next }; },
    send: msg => sent.push(msg),
    close: () => {},
  };
}

test('L6-1: alarm() clears alarmScheduled and rethrows when setAlarm fails so Cloudflare retries', async t => {
  let shouldFail = true;
  const { hub, setAlarmCalls } = setupHub(t, {
    setAlarmImpl: async () => {
      if (shouldFail) throw new Error('transient-storage-error');
    },
  });
  const now = Date.now();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES ('r1','ch1',2,'p2p',1,?)", now);
  hub.alarmScheduled = true;

  await assert.rejects(() => hub.alarm(), /transient-storage-error/);
  assert.equal(hub.alarmScheduled, false, 'alarmScheduled must remain false after setAlarm failure');

  // Next CF retry succeeds and restores alarmScheduled
  shouldFail = false;
  await hub.alarm();
  assert.equal(hub.alarmScheduled, true);
  assert.equal(setAlarmCalls.length, 2);
});

test('L6-2: empty-room alarm firing between /api/create body read and INSERT still leaves cleanup alarm scheduled', async t => {
  const { hub, setAlarmCalls, getCurrentAlarm, setCurrentAlarm, flushWaitUntil } = setupHub(t, {
    initialAlarm: Date.now() + 10,
  });

  // Simulate a request whose .text() suspends while the empty-room alarm fires!
  const bodyPayload = JSON.stringify({ pin: '123456', nickname: 'Host', engine: 'p2p', clientId: 'cid_host_12345' });
  const fakeReq = {
    url: 'https://room.example/api/create',
    method: 'POST',
    headers: new Headers({ 'Content-Type': 'application/json', 'cf-connecting-ip': '1.2.3.4' }),
    async text() {
      await flushWaitUntil();
      // Pending alarm fires while 0 rooms exist -> clears alarm & does NOT reschedule!
      setCurrentAlarm(null);
      await hub.alarm();
      assert.equal(hub.alarmScheduled, false);
      assert.equal(getCurrentAlarm(), null);
      return bodyPayload;
    },
  };

  const res = await hub.fetch(fakeReq);
  assert.equal(res.status, 200);
  await flushWaitUntil();
  assert.equal(hub.alarmScheduled, true, '/api/create must reschedule cleanup alarm after INSERT');
  assert.ok(getCurrentAlarm() > Date.now(), 'cleanup alarm timestamp must be scheduled in the future');
  assert.equal(setAlarmCalls.length, 1);
});

test('L6-3: WS heartbeat backfills missing alarm once without re-scheduling on every packet, and scheduleCleanupAlarm is single-flight', async t => {
  const { hub, socketsByRoom, setAlarmCalls, getGetAlarmCalls, flushWaitUntil } = setupHub(t, { initialAlarm: null });
  const now = Date.now();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES ('r1','ch1',2,'p2p',1,?)", now);
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('tok1','r1','ch1',1,'Host',?,'cid1')", now);
  const ws = makeFakeWs({ token: 'tok1', uid: 2, hb: now - 20_000 });
  socketsByRoom.set('r1', [ws]);

  // Trigger concurrent scheduleCleanupAlarm calls via single-flight guard
  const p1 = hub.scheduleCleanupAlarm(now);
  const p2 = hub.scheduleCleanupAlarm(now);
  assert.equal(p1, p2, 'concurrent scheduleCleanupAlarm must share single-flight promise');
  await flushWaitUntil();
  assert.equal(getGetAlarmCalls(), 1);
  assert.equal(setAlarmCalls.length, 1);

  // Simulate alarm flag lost -> valid WS heartbeat (needHbPersist) backfills alarm once
  hub.alarmScheduled = false;
  await hub.webSocketMessage(ws, JSON.stringify({ type: 'ping', probe: 1 }));
  await flushWaitUntil();
  assert.equal(hub.alarmScheduled, true);

  // Subsequent ping packets do NOT call getAlarm/setAlarm again
  const prevGet = getGetAlarmCalls();
  const prevSet = setAlarmCalls.length;
  await hub.webSocketMessage(ws, JSON.stringify({ type: 'ping', probe: 2 }));
  await hub.webSocketMessage(ws, JSON.stringify({ type: 'ping', probe: 3 }));
  await flushWaitUntil();
  assert.equal(getGetAlarmCalls(), prevGet);
  assert.equal(setAlarmCalls.length, prevSet);
});

test('L7-1: Worker cold-wakes spatial/grid from attachments and blocks both spatial-pos and spatial_move from resurrecting spatial in grid mode', async t => {
  const { hub, socketsByRoom } = setupHub(t);
  const now = Date.now();
  hub.sql.exec("INSERT INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES ('r1','ch1',3,'p2p',1,?)", now);
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('t1','r1','ch1',1,'Host',?,'cid1')", now);
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen,client_id) VALUES ('t2','r1','ch1',2,'Peer',?,'cid2')", now);

  const ws1 = makeFakeWs({ token: 't1', uid: 2, hb: now, roomMode: 'spatial', spatialPos: { x: 0.25, y: 0.4, shout: false } });
  const ws2 = makeFakeWs({ token: 't2', uid: 4, hb: now, roomMode: 'spatial' });
  socketsByRoom.set('r1', [ws1, ws2]);

  // 1) Cold wake with empty in-memory roomMode Map -> spatial-pos hydrates true 'spatial' mode and broadcasts!
  assert.equal(hub.roomMode.size, 0);
  await hub.webSocketMessage(ws2, JSON.stringify({ type: 'spatial-pos', x: 0.7, y: 0.6, shout: true }));
  assert.equal(hub.roomMode.get('r1'), 'spatial');
  assert.equal(hub.roomSpatialCoords.get('r1').get(4).x, 0.7);
  assert.ok(ws1.sent.some(m => m.includes('"type":"spatial-pos"')));

  // 2) Switch back to 'grid' -> explicitly records 'grid' & clears spatial coords
  ws1.sent.length = 0;
  ws2.sent.length = 0;
  await hub.webSocketMessage(ws1, JSON.stringify({ type: 'room_mode', mode: 'grid' }));
  assert.equal(hub.roomMode.get('r1'), 'grid');
  assert.equal(hub.roomSpatialCoords.has('r1'), false);
  assert.equal(ws1.deserializeAttachment().roomMode, 'grid');
  assert.equal(ws2.deserializeAttachment().roomMode, 'grid');

  // 3) Late spatial-pos AND spatial_move aliases MUST be ignored and MUST NOT mutate roomMode or attachment!
  await hub.webSocketMessage(ws2, JSON.stringify({ type: 'spatial-pos', x: 0.9, y: 0.1 }));
  await hub.webSocketMessage(ws2, JSON.stringify({ type: 'spatial_move', x: 0.8, y: 0.2 }));
  assert.equal(hub.roomMode.get('r1'), 'grid');
  assert.equal(hub.roomSpatialCoords.has('r1'), false);
  assert.equal(ws2.deserializeAttachment().roomMode, 'grid');
  assert.equal(ws2.deserializeAttachment().spatialPos, null);
  assert.equal(ws1.sent.length, 0);

  // 4) Simulate cold wake after grid switch -> still hydrates 'grid' and ignores late spatial_move
  hub.roomMode.clear();
  hub.roomSpatialCoords.clear();
  await hub.webSocketMessage(ws2, JSON.stringify({ type: 'spatial_move', x: 0.5, y: 0.5 }));
  assert.equal(hub.roomMode.get('r1'), 'grid');
  assert.equal(hub.roomSpatialCoords.has('r1'), false);
});

test('L7-2: spaces.js sends room_mode(spatial) strictly BEFORE initial spatial-pos', () => {
  const idxFn = spacesSrc.indexOf('function setActiveMode(');
  const idxEnd = spacesSrc.indexOf('function initPopoverEntries()', idxFn);
  assert.ok(idxFn > 0 && idxEnd > idxFn);
  const body = spacesSrc.slice(idxFn, idxEnd);
  const modeIdx = body.indexOf("type: 'room_mode'");
  const posIdx = body.indexOf("type: 'spatial-pos'");
  assert.ok(modeIdx > 0 && posIdx > 0 && modeIdx < posIdx, 'room_mode must be sent before initial spatial-pos');
});
