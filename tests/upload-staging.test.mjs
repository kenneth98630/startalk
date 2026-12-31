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
  }
  deserializeAttachment() { return this._att ? structuredClone(this._att) : null; }
  serializeAttachment(v) { this._att = structuredClone(v); }
  send(raw) { this.sent.push(typeof raw === 'string' ? JSON.parse(raw) : raw); }
  close(code, reason) { this.closed.push({ code, reason }); }
}

const RoomHub = vm.runInNewContext(
  src.slice(src.indexOf('const LIFETIME'), src.indexOf('export default'))
    .replace('export class RoomHub', 'class RoomHub') + '\nRoomHub',
  {
    Date: { now: () => Date.now() },
    DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env || {}; } },
    createHash, randomBytes, randomInt,
    URL, Response, Request, Headers, TextDecoder, ReadableStream, Uint8Array,
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
    WebSocketPair: class { constructor() { this[0] = new FakeWs(); this[1] = new FakeWs(); } },
    tokens: { RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 }, RtcTokenBuilder: { buildTokenWithUid: () => 'tok' } },
  }
);

function setup(t, sockets = []) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const queries = [];
  let injectError = null;
  let alarmCalls = [];
  let txDepth = 0;

  const sql = {
    exec(query, ...args) {
      queries.push(query);
      if (injectError && injectError(query, args)) {
        throw new Error('INJECTED_SQL_FAILURE');
      }
      if (query.trimStart().startsWith('CREATE')) return db.exec(query);
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    },
  };

  const byRoom = new Map();
  if (Array.isArray(sockets)) byRoom.set('123456', sockets);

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
        getAlarm: async () => (alarmCalls.length ? alarmCalls.at(-1) : null),
        setAlarm: async ts => { alarmCalls.push(ts); },
      },
      waitUntil() {},
      acceptWebSocket(ws, tags = []) {
        const tag = tags[0] || '123456';
        if (!byRoom.has(tag)) byRoom.set(tag, []);
        byRoom.get(tag).push(ws);
      },
      getWebSockets(tag) {
        if (tag) return byRoom.get(tag) || [];
        return [...byRoom.values()].flat();
      },
    };
    return new RoomHub(ctx, {});
  };

  return {
    wake,
    db,
    queries,
    byRoom,
    alarmCalls,
    setInjectError(fn) { injectError = fn; },
    clearQueries() { queries.length = 0; },
  };
}

function makeChunkedStream(chunks) {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      if (i < chunks.length) {
        controller.enqueue(chunks[i++]);
      } else {
        controller.close();
      }
    },
  });
}

function makeControlledStream() {
  let ctrl;
  const stream = new ReadableStream({
    start(c) { ctrl = c; },
  });
  return {
    stream,
    push: bytes => ctrl.enqueue(bytes),
    close: () => ctrl.close(),
    error: err => ctrl.error(err),
  };
}

function uploadRequest(token, body, { name = 'test.bin', type = 'application/octet-stream', contentLength = null } = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': type,
    'X-File-Name': encodeURIComponent(name),
  };
  if (contentLength !== null) headers['Content-Length'] = String(contentLength);
  return new Request('https://room.example/api/upload', {
    method: 'POST',
    headers,
    body,
    duplex: 'half',
  });
}

function seedRoom(hub, { code = '123456', channel = 'tide_123456_aaaa', token = 'tok_host', member = 1, now = 100_000 } = {}) {
  hub.sql.exec(
    "INSERT OR REPLACE INTO rooms(code,channel,next_member,engine,host_member,seen) VALUES (?,?,?, 'p2p', 1, ?)",
    code, channel, member + 1, now
  );
  hub.sql.exec(
    "INSERT OR REPLACE INTO sessions(id,room_code,channel,member,nickname,seen) VALUES (?,?,?,?, 'Host', ?)",
    token, code, channel, member, now
  );
}

function seedCommittedFile(hub, { id, roomCode = '123456', size, createdAt, fill = 0x41 }) {
  hub.sql.exec(
    'INSERT INTO files(id, room_code, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    id, roomCode, `${id}.bin`, 'application/octet-stream', size, createdAt
  );
  hub.sql.exec('INSERT INTO file_chunks(file_id, idx, data) VALUES (?, 0, ?)', id, new Uint8Array([fill]));
  hub.sql.exec(
    "INSERT INTO messages(id, room_code, uid, nickname, text, file_id, file_name, file_type, file_size, reply_json, created_at) VALUES (?, ?, 2, 'Host', '', ?, ?, 'application/octet-stream', ?, '', ?)",
    `msg_${id}`, roomCode, id, `${id}.bin`, size, createdAt
  );
}

test('A2-1: concurrent uploads + full 60-file / 50 MiB room FIFO eviction (>12 files), Range readback & single broadcast', async t => {
  const now = 500_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const ws = new FakeWs({ token: 'tok_host', roomCode: '123456', uid: 2, hb: now }, 1);
  const { wake, db } = setup(t, [ws]);
  const hub = wake();
  hub.lastCleanupAt = now; // exclude cold-start cleanup from per-upload SQL comparison
  seedRoom(hub, { now });

  // Seed 25 committed files × 2 MiB = 50 MiB (at exact ceiling); uploading 2 × 4 MiB needs evicting >= 4 files,
  // and let's seed 60 files totaling 49 MiB (60 × ~836 KiB) so adding 10 MiB requires evicting >12 files in ONE commit!
  for (let i = 0; i < 60; i++) {
    seedCommittedFile(hub, {
      id: `old_${String(i).padStart(2, '0')}`,
      size: 840 * 1024, // 60 * 840 KiB = 50,400 KiB (~49.2 MiB)
      createdAt: now - 100_000 + i * 10,
    });
  }

  // Two concurrent controlled uploads: 9 MiB (A) + 1.2 MiB (B) while room is ALREADY at 60 files / ~49.2 MiB
  const cA = makeControlledStream();
  const cB = makeControlledStream();
  const pA = hub.fetch(uploadRequest('tok_host', cA.stream, { name: 'bigA.bin' }));
  const pB = hub.fetch(uploadRequest('tok_host', cB.stream, { name: 'midB.bin' }));
  await Promise.resolve();
  await Promise.resolve();

  // While streaming, upload_staging must exist and store hashed session (NEVER plaintext token)
  const stagingRows = db.prepare('SELECT * FROM upload_staging').all();
  assert.equal(stagingRows.length, 2);
  for (const row of stagingRows) {
    assert.equal(JSON.stringify(row).includes('tok_host'), false);
    // Download endpoint must return 404 for staged (uncommitted) file_id
    const preDl = await hub.fetch(new Request(`https://room.example/api/file/${row.file_id}?token=tok_host`));
    assert.equal(preDl.status, 404);
  }

  // Build verifiable pattern for B (1.2 MiB spanning two 900 KiB chunks)
  const payloadB = new Uint8Array(1200 * 1024);
  for (let i = 0; i < payloadB.length; i++) payloadB[i] = (i * 31) & 0xff;
  cA.push(new Uint8Array(9 * 1024 * 1024));
  cB.push(payloadB.subarray(0, 950 * 1024));
  cB.push(payloadB.subarray(950 * 1024));
  cA.close();
  cB.close();

  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA.status, 200);
  assert.equal(resB.status, 200);
  const jsonA = await resA.json();
  const jsonB = await resB.json();

  // Verify final committed invariants: <= 60 files AND <= 50 MiB, staging table empty
  const stat = db.prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(size),0) AS used FROM files WHERE room_code='123456'").get();
  assert.ok(stat.cnt <= 60, `cnt ${stat.cnt} > 60`);
  assert.ok(stat.used <= 50 * 1024 * 1024, `used ${stat.used} > 50MiB`);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);

  // Exactly 1 WS broadcast per committed upload
  const fileMsgs = ws.sent.filter(m => m.type === 'message' && m.message?.file);
  assert.equal(fileMsgs.length, 2);

  // HTTP Range 206 readback across 900 KiB chunk boundary for payloadB
  const rangeStart = 900 * 1024 - 16;
  const rangeEnd = 900 * 1024 + 31;
  const dlRes = await hub.fetch(new Request(`https://room.example/api/file/${jsonB.message.file.id}?token=tok_host`, {
    headers: { Range: `bytes=${rangeStart}-${rangeEnd}` },
  }));
  assert.equal(dlRes.status, 206);
  const gotBytes = new Uint8Array(await dlRes.arrayBuffer());
  assert.deepEqual(gotBytes, payloadB.subarray(rangeStart, rangeEnd + 1));
});

test('A2-2: full-room failed uploads (>10MiB, stream error, injected commit throw) NEVER evict existing good files', async t => {
  const now = 500_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const ws = new FakeWs({ token: 'tok_host', roomCode: '123456', uid: 2, hb: now }, 1);
  const { wake, db, setInjectError } = setup(t, [ws]);
  const hub = wake();
  hub.lastCleanupAt = now; // exclude cold-start cleanup from per-upload SQL comparison
  seedRoom(hub, { now });

  // Fill room to exact 50 MiB (5 × 10 MiB good files)
  for (let i = 0; i < 5; i++) {
    seedCommittedFile(hub, { id: `good_${i}`, size: 10 * 1024 * 1024, createdAt: now - 50_000 + i * 100 });
  }

  // Case 1: Lying small Content-Length (100) with >10 MiB body
  const bigChunks = [new Uint8Array(6 * 1024 * 1024), new Uint8Array(5 * 1024 * 1024)];
  const r1 = await hub.fetch(uploadRequest('tok_host', makeChunkedStream(bigChunks), { contentLength: 100 }));
  assert.equal(r1.status, 413);

  // Case 2: Stream errors mid-upload after flushing >900 KiB chunk
  const c2 = makeControlledStream();
  const p2 = hub.fetch(uploadRequest('tok_host', c2.stream));
  c2.push(new Uint8Array(950 * 1024));
  await new Promise(r => setTimeout(r, 5));
  c2.error(new Error('client-reset'));
  const r2 = await p2;
  assert.equal(r2.status, 500);

  // Case 3: Injected exception INSIDE commit transaction AFTER FIFO delete would have run
  setInjectError(q => q.includes('INSERT INTO messages'));
  const r3 = await hub.fetch(uploadRequest('tok_host', makeChunkedStream([new Uint8Array(1024 * 1024)])));
  setInjectError(null);
  assert.equal(r3.status, 500);

  // ALL 5 good files, their chunks AND their messages MUST still exist untouched, zero broadcasts, zero staging/orphan chunks
  const goodIds = db.prepare("SELECT id FROM files WHERE room_code='123456' ORDER BY id").all().map(r => r.id);
  assert.deepEqual(goodIds, ['good_0', 'good_1', 'good_2', 'good_3', 'good_4']);
  const goodChunkIds = db.prepare("SELECT file_id FROM file_chunks ORDER BY file_id").all().map(r => r.file_id);
  assert.deepEqual(goodChunkIds, ['good_0', 'good_1', 'good_2', 'good_3', 'good_4']);
  const goodMsgIds = db.prepare("SELECT file_id FROM messages WHERE room_code='123456' ORDER BY file_id").all().map(r => r.file_id);
  assert.deepEqual(goodMsgIds, ['good_0', 'good_1', 'good_2', 'good_3', 'good_4']);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);
  assert.equal(ws.sent.length, 0);
});

test('A2-3: SQL query count is invariant across different network chunking of the same file (zero per-chunk SUM)', async t => {
  const now = 500_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { wake, queries, clearQueries } = setup(t);
  const hub = wake();
  hub.lastCleanupAt = now; // exclude cold-start cleanup from per-upload SQL comparison
  seedRoom(hub, { now });

  const totalSize = 1900 * 1024; // 2 full 900 KiB chunks + 100 KiB tail
  const full = new Uint8Array(totalSize);
  for (let i = 0; i < totalSize; i++) full[i] = i & 0xff;

  const splitBy = step => {
    const out = [];
    for (let off = 0; off < full.length; off += step) out.push(full.subarray(off, Math.min(full.length, off + step)));
    return out;
  };

  // Run 1: 3 large network chunks (~650 KiB each), unknown Content-Length
  clearQueries();
  const rLarge = await hub.fetch(uploadRequest('tok_host', makeChunkedStream(splitBy(650 * 1024)), { name: 'large.bin' }));
  assert.equal(rLarge.status, 200);
  const largeQueries = queries.slice();

  // Run 2: 380 tiny network chunks (5 KiB each), unknown Content-Length
  clearQueries();
  const rTiny = await hub.fetch(uploadRequest('tok_host', makeChunkedStream(splitBy(5 * 1024)), { name: 'tiny.bin' }));
  assert.equal(rTiny.status, 200);
  const tinyQueries = queries.slice();

  // Must have ZERO `SUM(size)` queries during streaming AND identical SQL count regardless of network fragmentation!
  assert.equal(tinyQueries.filter(q => q.includes('SUM(size)')).length, 0);
  assert.equal(tinyQueries.length, largeQueries.length);
});

test('A2-4: kicked mid-upload and same-code room delete+recreate mid-upload cannot commit, recreate data, or corrupt new room reservation', async t => {
  const now = 600_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { wake, db } = setup(t);
  const hub = wake();
  seedRoom(hub, { code: '123456', channel: 'tide_123456_old1', token: 'tok_host', member: 1, now });
  hub.sql.exec("INSERT INTO sessions(id,room_code,channel,member,nickname,seen) VALUES ('tok_guest','123456','tide_123456_old1',2,'Guest',?)", now);

  // Case A: Guest starts upload, gets kicked mid-stream before finishing
  const cGuest = makeControlledStream();
  const pGuest = hub.fetch(uploadRequest('tok_guest', cGuest.stream, { name: 'guest.bin' }));
  cGuest.push(new Uint8Array(950 * 1024));
  await new Promise(r => setTimeout(r, 5));
  const kickRes = await hub.fetch(new Request('https://room.example/api/kick', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok_host' },
    body: JSON.stringify({ uid: 4 }),
  }));
  assert.equal(kickRes.status, 200);
  cGuest.push(new Uint8Array(100 * 1024));
  cGuest.close();
  const resGuest = await pGuest;
  assert.equal(resGuest.status, 401);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM files').get().cnt, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM file_chunks').get().cnt, 0);

  // Case B: Host starts upload in old room '123456' (channel old1) -> room deleted & recreated with SAME code '123456' (channel new2)
  const cOld = makeControlledStream();
  const pOld = hub.fetch(uploadRequest('tok_host', cOld.stream, { name: 'old.bin' }));
  cOld.push(new Uint8Array(950 * 1024));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 1);

  // Delete old room and immediately recreate SAME room code '123456' with fresh channel
  hub.deleteRoomData('123456');
  seedRoom(hub, { code: '123456', channel: 'tide_123456_new2', token: 'tok_new_host', member: 1, now });

  // Start new upload in recreated room
  const cNew = makeControlledStream();
  const pNew = hub.fetch(uploadRequest('tok_new_host', cNew.stream, { name: 'new.bin' }));
  cNew.push(new Uint8Array(200 * 1024));
  await new Promise(r => setTimeout(r, 5));

  // Old reader wakes up and pushes another 950 KiB chunk -> MUST abort immediately without writing chunks or decrementing new room reservation
  cOld.push(new Uint8Array(950 * 1024));
  cOld.close();
  const resOld = await pOld;
  assert.equal(resOld.status, 410);
  // New room reservation must still accurately reflect cNew's 200 KiB
  assert.equal(hub.roomStagingStats.get('123456')?.count, 1);
  assert.equal(hub.roomStagingStats.get('123456')?.bytes, 200 * 1024);

  cNew.close();
  const resNew = await pNew;
  assert.equal(resNew.status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM files WHERE room_code='123456'").get().cnt, 1);
  assert.equal(hub.roomStagingStats.has('123456'), false);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);
});

test('A2-5: cold restart & alarm reap expired staging + legacy orphan chunks and keep alarm scheduled when 0 rooms have pending staging', async t => {
  const now = 1_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { wake, db, alarmCalls } = setup(t);
  const hub1 = wake();
  hub1.uploadReadIdleMs = 0; // simulate abrupt DO eviction without leaving test timers
  hub1.uploadTotalDeadlineMs = 0;
  seedRoom(hub1, { now });

  // Stage an abandoned upload (simulate sudden DO eviction after flushing 1 chunk)
  const c = makeControlledStream();
  hub1.fetch(uploadRequest('tok_host', c.stream, { name: 'abandoned.bin' }));
  c.push(new Uint8Array(950 * 1024));
  await new Promise(r => setTimeout(r, 5));
  const stagedId = db.prepare('SELECT file_id FROM upload_staging').get().file_id;
  assert.ok(stagedId);

  // Also seed a pre-upgrade legacy orphan chunk (in file_chunks ONLY, neither files nor upload_staging)
  db.prepare("DELETE FROM config WHERE key = 'legacy_orphan_chunks_clean'").run();
  db.prepare('INSERT INTO file_chunks(file_id, idx, data) VALUES (?, 0, ?)').run('legacy_orphan_1', new Uint8Array([1, 2, 3]));
  // Remove room row directly to simulate 0 active rooms while staging row still pending
  db.prepare("DELETE FROM sessions").run();
  db.prepare("DELETE FROM rooms").run();

  // Cold wake DO (empty in-memory activeUploads)
  const cold = wake();
  alarmCalls.length = 0;
  // Before TTL expires: alarm reaps legacy orphan, keeps non-expired staging, AND reschedules alarm even with 0 rooms!
  await cold.alarm();
  assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM file_chunks WHERE file_id='legacy_orphan_1'").get().cnt, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging WHERE file_id=?').get(stagedId).cnt, 1);
  assert.ok(alarmCalls.length >= 1, 'alarm must reschedule when 0 rooms still have pending staging');

  // After TTL expires: alarm reaps stale staging + its file_chunks cleanly
  t.mock.timers.setTime(now + 180_000);
  await cold.alarm();
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM file_chunks WHERE file_id=?').get(stagedId).cnt, 0);
});

test('A2-6: per-room concurrent upload limit rejects 4th upload without leaking reservations', async t => {
  const now = 700_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { wake } = setup(t);
  const hub = wake();
  hub.lastCleanupAt = now; // exclude cold-start cleanup from per-upload SQL comparison
  seedRoom(hub, { now });

  const streams = [makeControlledStream(), makeControlledStream(), makeControlledStream()];
  const pending = streams.map((s, i) => hub.fetch(uploadRequest('tok_host', s.stream, { name: `f${i}.bin` })));
  await Promise.resolve();
  await Promise.resolve();

  // 4th concurrent upload in same room hits per-room staging concurrency cap (3)
  const r4 = await hub.fetch(uploadRequest('tok_host', makeChunkedStream([new Uint8Array(64)]), { name: 'f4.bin' }));
  assert.equal(r4.status, 429);

  for (const s of streams) {
    s.push(new Uint8Array(128));
    s.close();
  }
  const results = await Promise.all(pending);
  assert.deepEqual(results.map(r => r.status), [200, 200, 200]);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);

  // Per-room staging byte cap (20 MiB): two 9 MiB uploads OK, 3rd pushing +4 MiB -> 429 cleanly
  t.mock.timers.setTime(now + 35_000);
  const s1 = makeControlledStream(), s2 = makeControlledStream(), s3 = makeControlledStream();
  const p1 = hub.fetch(uploadRequest('tok_host', s1.stream, { name: 'b1.bin' }));
  const p2 = hub.fetch(uploadRequest('tok_host', s2.stream, { name: 'b2.bin' }));
  const p3 = hub.fetch(uploadRequest('tok_host', s3.stream, { name: 'b3.bin' }));
  s1.push(new Uint8Array(9 * 1024 * 1024));
  s2.push(new Uint8Array(9 * 1024 * 1024));
  await new Promise(r => setTimeout(r, 10));
  s3.push(new Uint8Array(4 * 1024 * 1024)); // 9 + 9 + 4 = 22 MiB > 20 MiB room staging cap
  const r3 = await p3;
  assert.equal(r3.status, 429);
  s1.close();
  s2.close();
  const [res1, res2] = await Promise.all([p1, p2]);
  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);

  // Stalled stream hits idle timeout -> 408, cleans staging & chunks, releases reservation
  t.mock.timers.setTime(now + 70_000);
  hub.uploadReadIdleMs = 25;
  const sHang = makeControlledStream();
  const pHang = hub.fetch(uploadRequest('tok_host', sHang.stream, { name: 'hang.bin' }));
  sHang.push(new Uint8Array(950 * 1024));
  const rHang = await pHang;
  assert.equal(rHang.status, 408);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);
  assert.equal(hub.sql.exec('SELECT COUNT(*) AS cnt FROM upload_staging').toArray()[0].cnt, 0);
});

test('A2-7: exact >12 single-commit FIFO eviction (60 files = 50 MiB, +10 MiB evicts exactly oldest 20)', async t => {
  const now = 900_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const ws = new FakeWs({ token: 'tok_host', roomCode: '123456', uid: 2, hb: now }, 1);
  const { wake, db } = setup(t, [ws]);
  const hub = wake();
  hub.lastCleanupAt = now;
  seedRoom(hub, { now });

  // 20 oldest × 512 KiB (10 MiB) + 40 newer × 1 MiB (40 MiB) = 60 files, EXACTLY 50 MiB, all with messages rows
  for (let i = 0; i < 60; i++) {
    seedCommittedFile(hub, {
      id: `f_${String(i).padStart(2, '0')}`,
      size: i < 20 ? 512 * 1024 : 1024 * 1024,
      createdAt: now - 100_000 + i * 10,
      fill: (i + 1) & 0xff,
    });
  }
  const initStat = db.prepare("SELECT COUNT(*) AS cnt, SUM(size) AS used FROM files WHERE room_code='123456'").get();
  assert.equal(initStat.cnt, 60);
  assert.equal(initStat.used, 50 * 1024 * 1024);

  // Quota-only fixtures above store a one-byte placeholder. Populate the retained
  // download fixture at its real size across two chunks, like a streamed upload.
  const retained = new Uint8Array(1024 * 1024).fill(21);
  hub.sql.exec("UPDATE file_chunks SET data=? WHERE file_id='f_20' AND idx=0", retained.subarray(0, 921600));
  hub.sql.exec("INSERT INTO file_chunks(file_id,idx,data) VALUES ('f_20',1,?)", retained.subarray(921600));

  // Single 10 MiB upload must evict EXACTLY f_00..f_19 (20 files > old 12-cap!), keep f_20..f_59 + new = 41 files, 50 MiB
  const tenMb = new Uint8Array(10 * 1024 * 1024);
  const res = await hub.fetch(uploadRequest('tok_host', makeChunkedStream([tenMb]), { name: 'ten.bin' }));
  assert.equal(res.status, 200);
  const { message } = await res.json();

  const remaining = db.prepare("SELECT id, size FROM files WHERE room_code='123456' ORDER BY created_at ASC, id ASC").all();
  assert.equal(remaining.length, 41);
  assert.equal(remaining.reduce((s, r) => s + r.size, 0), 50 * 1024 * 1024);
  const expectedOld = Array.from({ length: 40 }, (_, i) => `f_${String(i + 20).padStart(2, '0')}`);
  assert.deepEqual(remaining.slice(0, 40).map(r => r.id), expectedOld);
  assert.equal(remaining[40].id, message.file.id);

  // Evicted chunks must all be gone; retained old file f_20 must still be downloadable; exactly 1 broadcast
  const evictedChunks = db.prepare("SELECT COUNT(*) AS cnt FROM file_chunks WHERE file_id GLOB 'f_[01][0-9]'").get().cnt;
  assert.equal(evictedChunks, 0);
  const dlKept = await hub.fetch(new Request('https://room.example/api/file/f_20?token=tok_host'));
  assert.equal(dlKept.status, 200);
  assert.deepEqual(new Uint8Array(await dlKept.arrayBuffer()), retained);
  hub.sql.exec("DELETE FROM file_chunks WHERE file_id='f_20' AND idx=1");
  const incomplete = await hub.fetch(new Request('https://room.example/api/file/f_20?token=tok_host'));
  assert.equal(incomplete.status, 410);
  assert.equal(ws.sent.filter(m => m.type === 'message').length, 1);
});

test('A2-8: getReader throw, hanging cancel() on 30s idle timeout, and 120s slow-drip total deadline all clean up & release reservations', async t => {
  const now = 2_000_000;
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
  const { wake, db } = setup(t);
  const hub = wake();
  hub.lastCleanupAt = now;
  seedRoom(hub, { now });

  // 1) body.getReader() throws synchronously AFTER reservation -> 500, counts/staging all 0
  const badReq = {
    method: 'POST',
    url: 'https://room.example/api/upload',
    headers: new Headers({
      Authorization: 'Bearer tok_host',
      'Content-Type': 'application/octet-stream',
      'X-File-Name': 'bad.bin',
    }),
    body: { getReader() { throw new Error('READER_LOCKED'); } },
  };
  const rBad = await hub.fetch(badReq);
  assert.equal(rBad.status, 500);
  assert.equal(hub.activeUploads.size, 0);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);
  assert.equal(hub.roomStagingStats.size, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);

  // 2) After flushing 1 full 900 KiB chunk, next read() stalls AND cancel() returns a NEVER-settling promise -> 408 at 30s without hanging
  let cancelCalled = 0;
  let readCalls = 0;
  const hangReq = {
    method: 'POST',
    url: 'https://room.example/api/upload',
    headers: new Headers({
      Authorization: 'Bearer tok_host',
      'Content-Type': 'application/octet-stream',
      'X-File-Name': 'hang_cancel.bin',
    }),
    body: {
      getReader() {
        return {
          read() {
            readCalls++;
            if (readCalls === 1) return Promise.resolve({ done: false, value: new Uint8Array(920 * 1024) });
            return new Promise(() => {}); // stalls forever
          },
          cancel() {
            cancelCalled++;
            return new Promise(() => {}); // cancel ALSO hangs forever!
          },
        };
      },
    },
  };
  const pHang = hub.fetch(hangReq);
  for (let i = 0; i < 16; i++) await Promise.resolve();
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM file_chunks').get().cnt, 1);
  t.mock.timers.tick(30_000);
  const rHang = await pHang;
  assert.equal(rHang.status, 408);
  assert.equal(cancelCalled, 1);
  assert.equal(hub.activeUploads.size, 0);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);
  assert.equal(hub.roomStagingStats.size, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM file_chunks').get().cnt, 0);

  // 3) Slow-drip stream: delivers 1 byte every 25s (< 30s idle), must still abort at 120s total deadline!
  let dripCalls = 0;
  const dripReq = {
    method: 'POST',
    url: 'https://room.example/api/upload',
    headers: new Headers({
      Authorization: 'Bearer tok_host',
      'Content-Type': 'application/octet-stream',
      'X-File-Name': 'slowdrip.bin',
    }),
    body: {
      getReader() {
        return {
          read() {
            dripCalls++;
            return new Promise(resolve => {
              setTimeout(() => resolve({ done: false, value: new Uint8Array([0x7f]) }), 25_000);
            });
          },
          cancel() { return Promise.resolve(); },
        };
      },
    },
  };
  const pDrip = hub.fetch(dripReq);
  // 4 chunks at 25s, 50s, 75s, 100s (< 120s), then 5th read only gets min(30s, 20s) = 20s and times out at 120s!
  for (let step = 0; step < 4; step++) {
    t.mock.timers.tick(25_000);
    for (let i = 0; i < 16; i++) await Promise.resolve();
  }
  assert.equal(dripCalls, 5);
  t.mock.timers.tick(20_000);
  const rDrip = await pDrip;
  assert.equal(rDrip.status, 408);
  assert.equal(hub.activeUploads.size, 0);
  assert.equal(hub.doStagingCount, 0);
  assert.equal(hub.doStagingBytes, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM upload_staging').get().cnt, 0);

  // Next normal upload succeeds cleanly
  const rOk = await hub.fetch(uploadRequest('tok_host', makeChunkedStream([new Uint8Array([1, 2, 3, 4])]), { name: 'ok.bin' }));
  assert.equal(rOk.status, 200);
});

test('A2-9: runSqlTransaction fails explicitly without transactionSync; deleteRoomData fault keeps room, reservation & SFU intact', async t => {
  const now = 3_000_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const { wake, db, setInjectError } = setup(t);
  const hub = wake();
  hub.lastCleanupAt = now;
  seedRoom(hub, { now });
  hub.sql.exec("UPDATE sessions SET cf_session_id='sfu_live_1' WHERE id='tok_host'");
  const closedSfu = [];
  hub.closeCfSfuSessionAsync = sid => closedSfu.push(sid);

  // Start an active upload so reservation is live
  const c = makeControlledStream();
  const pUp = hub.fetch(uploadRequest('tok_host', c.stream, { name: 'live.bin' }));
  c.push(new Uint8Array(1024));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(hub.activeUploads.size, 1);

  // Inject failure during deleteRoomData transaction -> room, active reservation, and SFU MUST remain untouched!
  setInjectError(q => q.includes('DELETE FROM rooms'));
  assert.throws(() => hub.deleteRoomData('123456'), /INJECTED_SQL_FAILURE/);
  setInjectError(null);
  assert.equal(db.prepare("SELECT COUNT(*) AS cnt FROM rooms WHERE code='123456'").get().cnt, 1);
  assert.equal(hub.activeUploads.size, 1);
  assert.equal(hub.roomStagingStats.get('123456')?.count, 1);
  assert.deepEqual(closedSfu, []);

  // Upload still completes cleanly after failed deleteRoomData rollback
  c.close();
  const upRes = await pUp;
  assert.equal(upRes.status, 200);

  // Missing transactionSync fails explicitly rather than silently degrading
  const origTx = hub.ctx.storage.transactionSync;
  hub.ctx.storage.transactionSync = undefined;
  assert.throws(() => hub.runSqlTransaction(() => {}), /SQLITE_TRANSACTION_UNAVAILABLE/);
  hub.ctx.storage.transactionSync = origTx;
});
