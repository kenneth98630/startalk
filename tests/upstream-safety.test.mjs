import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const src = readFileSync(new URL('../worker/index.mjs', import.meta.url), 'utf8');

function loadEdgeModule(mockFetch, extraGlobals = {}) {
  const transformed = src
    .replace(/^import\s+\{[^}]+\}\s+from\s+'cloudflare:workers';\r?\n/m, '')
    .replace(/^import\s+\{[^}]+\}\s+from\s+'node:crypto';\r?\n/m, '')
    .replace(/^import\s+tokens\s+from\s+'agora-token';\r?\n/m, '')
    .replace('export class RoomHub', 'class RoomHub')
    .replace('export default {', 'const workerExport = {') + '\n({ workerExport, resolveMusicTrackAtEdge, resolveBiliShortUrl, buildBiliRequestHeaders })';

  const sandbox = {
    DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env || {}; } },
    createHash,
    randomBytes,
    randomInt,
    tokens: { RtcRole: { PUBLISHER: 1, SUBSCRIBER: 2 }, RtcTokenBuilder: { buildTokenWithUid: () => 'tok' } },
    crypto: globalThis.crypto,
    URL,
    Response,
    Request,
    Headers,
    TextEncoder,
    TextDecoder,
    ReadableStream,
    TransformStream,
    Uint8Array,
    AbortController,
    AbortSignal,
    Date: { now: () => Date.now() },
    setTimeout: (...a) => globalThis.setTimeout(...a),
    clearTimeout: (...a) => globalThis.clearTimeout(...a),
    fetch: mockFetch,
    ...extraGlobals,
  };
  return vm.runInNewContext(transformed, sandbox);
}

test('A3-1: b23.tv manual redirect enforces HTTPS, exact allowlist, relative Location, no credentials, hop cap & cancels unread bodies', async () => {
  const seenCalls = [];
  let cancelledBodies = 0;

  const makeRedirectResp = (status, location) => ({
    status,
    ok: false,
    headers: new Headers(location ? { Location: location } : {}),
    body: {
      cancel() { cancelledBodies++; return Promise.resolve(); },
    },
  });

  const mod = loadEdgeModule(async (url, init = {}) => {
    seenCalls.push({ url: String(url), init });
    if (String(url) === 'https://b23.tv/start') return makeRedirectResp(302, '/hop2');
    if (String(url) === 'https://b23.tv/hop2') return makeRedirectResp(302, 'https://www.bilibili.com/video/BV1xx411c7mD?p=2');
    if (String(url) === 'https://b23.tv/http-downgrade') return makeRedirectResp(302, 'http://www.bilibili.com/video/BV1xx411c7mD');
    if (String(url) === 'https://b23.tv/evil-host') return makeRedirectResp(302, 'https://evil-bilibili.com/video/BV1xx411c7mD');
    if (String(url) === 'https://b23.tv/cred-url') return makeRedirectResp(302, 'https://user:pass@www.bilibili.com/video/BV1xx411c7mD');
    if (String(url).startsWith('https://b23.tv/loop')) {
      const n = Number(String(url).slice('https://b23.tv/loop'.length) || 0);
      return makeRedirectResp(302, `/loop${n + 1}`);
    }
    throw new Error(`unexpected fetch ${url}`);
  });

  assert.equal(typeof mod.resolveBiliShortUrl, 'function');

  // 1) Valid relative hop -> exact allowed bilibili.com host
  const ok = await mod.resolveBiliShortUrl('https://b23.tv/start', Date.now() + 5000);
  assert.equal(ok?.bvid, 'BV1xx411c7mD');
  assert.equal(ok?.page, 2);
  assert.equal(seenCalls.length, 2);
  for (const c of seenCalls) {
    assert.equal(c.init.redirect, 'manual');
    const hdrs = new Headers(c.init.headers || {});
    assert.equal(hdrs.has('cookie'), false);
    assert.equal(hdrs.has('authorization'), false);
  }
  assert.equal(cancelledBodies, 2);

  // 2) HTTP downgrade, evil host, credentials, and >5 hop loop all rejected cleanly
  assert.equal(await mod.resolveBiliShortUrl('https://b23.tv/http-downgrade', Date.now() + 5000), null);
  assert.equal(await mod.resolveBiliShortUrl('https://b23.tv/evil-host', Date.now() + 5000), null);
  assert.equal(await mod.resolveBiliShortUrl('https://b23.tv/cred-url', Date.now() + 5000), null);
  assert.equal(await mod.resolveBiliShortUrl('https://b23.tv/loop0', Date.now() + 5000), null);
});

test('A3-2: resolveMusicTrackAtEdge enforces total deadline across body reads and fallback layers', async () => {
  let fetches = 0;
  let aborted = 0;
  const mod = loadEdgeModule(async (_url, init = {}) => {
    fetches++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        aborted++;
        reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      };
      if (init.signal?.aborted) return onAbort();
      init.signal?.addEventListener('abort', onAbort, { once: true });
      if (fetches === 1) {
        resolve({
          ok: true,
          status: 200,
          headers: new Headers(),
          json() {
            return new Promise((_res, rej) => {
              if (init.signal?.aborted) { aborted++; return rej(Object.assign(new Error('Aborted'), { name: 'AbortError' })); }
              init.signal?.addEventListener('abort', () => {
                aborted++;
                rej(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
              }, { once: true });
            });
          },
          text() { return this.json(); },
          body: { cancel() { return Promise.resolve(); } },
        });
      }
    });
  });

  const t0 = Date.now();
  const track = await mod.resolveMusicTrackAtEdge('https://www.bilibili.com/video/BV1xx411c7mD', {
    MUSIC_RESOLVE_TIMEOUT_MS: 80,
  });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 400, `elapsed ${elapsed}ms exceeded bounded deadline`);
  assert.ok(aborted >= 1, 'upstream signal must be aborted on deadline');
  assert.equal(track.provider, 'bilibili');
  assert.equal(track.bvid, 'BV1xx411c7mD');
  assert.equal(track.embedFallback, true);
});

test('A3-3: /api/music/stream enforces shared connect+first-chunk budget (504 vs 502), 206 exact byte parity, FixedLengthStream & downstream cancel', async () => {
  let mode = 'slow-connect';
  let readerCancelled = 0;
  let fixedLengthsSeen = [];

  class MockFixedLengthStream extends TransformStream {
    constructor(expectedLength) {
      let seen = 0;
      super({
        transform(chunk, ctrl) {
          seen += chunk.byteLength;
          ctrl.enqueue(chunk);
        },
        flush(ctrl) {
          if (seen !== expectedLength) ctrl.error(new Error(`length mismatch ${seen} != ${expectedLength}`));
        },
      });
      fixedLengthsSeen.push(expectedLength);
    }
  }

  const mod = loadEdgeModule(async (_url, init = {}) => {
    if (mode === 'slow-connect') {
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    if (mode === 'net-error') {
      throw new TypeError('fetch failed: ECONNRESET');
    }
    if (mode === 'headers-fast-body-hang') {
      // Sends 200 headers after 20ms, then hangs before byte 1 -> MUST timeout at remaining ~40ms budget (NOT 600ms idle)!
      await new Promise(r => setTimeout(r, 20));
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'audio/mp4', 'Content-Length': '100' }),
        body: new ReadableStream({
          pull() { return new Promise(() => {}); },
          cancel() { readerCancelled++; },
        }),
      };
    }
    if (mode === 'range-206-stream') {
      let sent = 0;
      const chunks = [new Uint8Array([0x10, 0x11]), new Uint8Array(0), new Uint8Array([0x22]), new Uint8Array([0x33, 0x44])];
      return {
        ok: false, // 206 in some custom mocks; Response(206).ok is true, verify 206 accepted via status
        status: 206,
        headers: new Headers({
          'Content-Type': 'video/mp4',
          'Content-Range': 'bytes 100-104/1000',
          'Content-Length': '5',
        }),
        body: new ReadableStream({
          async pull(ctrl) {
            if (sent >= chunks.length) { ctrl.close(); return; }
            await new Promise(r => setTimeout(r, 25));
            ctrl.enqueue(chunks[sent++]);
          },
          cancel() { readerCancelled++; },
        }),
      };
    }
    if (mode === 'idle-stall') {
      let sent = 0;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'audio/mp4' }),
        body: new ReadableStream({
          pull(ctrl) {
            if (sent === 0) { sent++; ctrl.enqueue(new Uint8Array([0x55])); return; }
            return new Promise(() => {});
          },
          cancel() { readerCancelled++; },
        }),
      };
    }
    if (mode === 'zero-byte-drip') {
      let sentFirst = false;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'audio/mp4' }),
        body: new ReadableStream({
          async pull(ctrl) {
            if (!sentFirst) {
              sentFirst = true;
              ctrl.enqueue(new Uint8Array([0x77]));
              return;
            }
            // Drip 0-byte chunks every 20ms forever: MUST NOT reset the 60ms idle deadline!
            await new Promise(r => setTimeout(r, 20));
            ctrl.enqueue(new Uint8Array(0));
          },
          cancel() { readerCancelled++; },
        }),
      };
    }
    if (mode === 'evil-redirect') {
      return {
        ok: false,
        status: 302,
        headers: new Headers({ Location: 'https://evil.example/audio.m4s' }),
        body: { cancel() { readerCancelled++; return Promise.resolve(); } },
      };
    }
  }, { FixedLengthStream: MockFixedLengthStream });

  const env = {
    ROOM_HUB: {
      idFromName: () => 'global',
      get: () => ({ fetch: async () => new Response('{"ok":true}', { status: 200 }) }),
    },
    MUSIC_STREAM_CONNECT_MS: 60,
    MUSIC_STREAM_IDLE_MS: 600,
  };
  const target = encodeURIComponent('https://upos-sz-mirrorcos.bilivideo.com/test.m4s');
  const makeReq = (hdrs = {}) => new Request(`https://room.example/api/music/stream?token=t1&src=${target}`, { headers: hdrs });

  // 1) Slow connect -> deterministic 504
  mode = 'slow-connect';
  assert.equal((await mod.workerExport.fetch(makeReq(), env)).status, 504);

  // 2) Normal network error -> deterministic 502
  mode = 'net-error';
  assert.equal((await mod.workerExport.fetch(makeReq(), env)).status, 502);

  // 3) Headers arrive in 20ms, body hangs before byte 1 -> MUST fail within connectMs (~60ms, well below 600ms idleMs) with 504 & cancel reader!
  mode = 'headers-fast-body-hang';
  const t0 = Date.now();
  const rHang = await mod.workerExport.fetch(makeReq(), env);
  const hangElapsed = Date.now() - t0;
  assert.equal(rHang.status, 504);
  assert.ok(hangElapsed < 300, `headers-fast-body-hang took ${hangElapsed}ms instead of connect budget`);
  assert.ok(readerCancelled >= 1, 'stalled first-chunk reader must be cancelled');

  // 4) Range 206 active stream (> connectMs total duration) delivers first chunk ONCE + remaining chunks in exact order & wraps FixedLengthStream(5)
  mode = 'range-206-stream';
  fixedLengthsSeen = [];
  const r206 = await mod.workerExport.fetch(makeReq({ Range: 'bytes=100-104' }), env);
  assert.equal(r206.status, 206);
  assert.equal(r206.headers.get('content-length'), '5');
  assert.equal(r206.headers.get('content-range'), 'bytes 100-104/1000');
  assert.deepEqual(fixedLengthsSeen, [5]);
  const bytes = new Uint8Array(await r206.arrayBuffer());
  assert.deepEqual(bytes, new Uint8Array([0x10, 0x11, 0x22, 0x33, 0x44]));

  // 5) Downstream cancel after chunk 1 propagates cancel() to upstream reader
  mode = 'range-206-stream';
  const prevCancelled = readerCancelled;
  const rCancel = await mod.workerExport.fetch(makeReq(), env);
  const clientReader = rCancel.body.getReader();
  const firstRead = await clientReader.read();
  assert.deepEqual(firstRead.value, new Uint8Array([0x10, 0x11]));
  await clientReader.cancel();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(readerCancelled > prevCancelled, 'downstream cancel must cancel upstream reader');

  // 6) Mid-stream stall > idleMs errors stream cleanly
  env.MUSIC_STREAM_IDLE_MS = 60;
  mode = 'idle-stall';
  const rStall = await mod.workerExport.fetch(makeReq(), env);
  assert.equal(rStall.status, 200);
  await assert.rejects(() => rStall.arrayBuffer());

  // 7) 0-byte chunk drip every 20ms MUST NOT reset 60ms idle deadline
  mode = 'zero-byte-drip';
  const tZero = Date.now();
  const rZero = await mod.workerExport.fetch(makeReq(), env);
  assert.equal(rZero.status, 200);
  await assert.rejects(() => rZero.arrayBuffer());
  assert.ok(Date.now() - tZero < 350, '0-byte chunks must not keep resetting idle timeout');

  // 8) Cross-origin redirect from audio CDN to non-allowlisted host is rejected (403)
  mode = 'evil-redirect';
  const rEvil = await mod.workerExport.fetch(makeReq(), env);
  assert.equal(rEvil.status, 403);
});

test('A3-4b: /sdk.js falls back to CDN #2 when CDN #1 returns 200 OK with empty 0-byte body', async () => {
  const calls = [];
  const mod = loadEdgeModule(async url => {
    const u = String(url);
    calls.push(u);
    if (u.includes('cdn.jsdelivr.net')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/javascript' }),
        body: new ReadableStream({ start(ctrl) { ctrl.close(); } }),
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/javascript' }),
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('window.AgoraRTC={ok:1};'));
          ctrl.close();
        },
      }),
    };
  });
  const res = await mod.workerExport.fetch(new Request('https://room.example/sdk.js'), {});
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'window.AgoraRTC={ok:1};');
  assert.equal(calls.length, 2, 'empty 200 on CDN #1 must fall back to CDN #2 instead of caching empty SDK');
});

test('A3-4c: /sdk.js falls back to CDN #2 when CDN #1 returns 200 OK with null body (while 304/HEAD remain allowed)', async () => {
  const calls = [];
  const mod = loadEdgeModule(async url => {
    const u = String(url);
    calls.push(u);
    if (u.includes('cdn.jsdelivr.net')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/javascript' }),
        body: null,
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'application/javascript' }),
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode('window.AgoraRTC={ok:2};'));
          ctrl.close();
        },
      }),
    };
  });
  const res = await mod.workerExport.fetch(new Request('https://room.example/sdk.js'), {});
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'window.AgoraRTC={ok:2};');
  assert.equal(calls.length, 2, 'null body 200 on CDN #1 must fall back to CDN #2');
});

test('A3-4: /sdk.js falls back to CDN #2 when CDN #1 returns 200 headers fast but hangs before first byte', async () => {
  const calls = [];
  let cdn1Cancelled = 0;
  const sdkPayload = new TextEncoder().encode('window.AgoraRTC={version:"4.24.10"};');

  const mod = loadEdgeModule(async url => {
    const u = String(url);
    calls.push(u);
    if (u.includes('cdn.jsdelivr.net')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/javascript' }),
        body: new ReadableStream({
          pull() { return new Promise(() => {}); }, // hangs before byte 1
          cancel() { cdn1Cancelled++; },
        }),
      };
    }
    if (u.includes('unpkg.com')) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/javascript', 'Content-Length': String(sdkPayload.byteLength) }),
        body: new ReadableStream({
          start(ctrl) {
            ctrl.enqueue(sdkPayload.subarray(0, 10));
            ctrl.enqueue(sdkPayload.subarray(10));
            ctrl.close();
          },
        }),
      };
    }
    throw new Error(`unexpected ${u}`);
  });

  const env = {
    SDK_PROXY_TIMEOUT_MS: 400,
    SDK_CDN_CONNECT_MS: 60,
    SDK_STREAM_IDLE_MS: 200,
  };
  const res = await mod.workerExport.fetch(new Request('https://room.example/sdk.js'), env);
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'window.AgoraRTC={version:"4.24.10"};');
  assert.equal(calls.length, 2);
  assert.equal(cdn1Cancelled, 1);
});

test('A3-5: BILI_SESSDATA is origin-scoped strictly to api.bilibili.com & www.bilibili.com (NEVER api.biliapi.net) and redirects are blocked', async () => {
  const seen = [];
  const FAKE_SESS = 'fake_sess_test_only_do_not_leak';

  const mod = loadEdgeModule(async (url, init = {}) => {
    const u = String(url);
    const hdrs = new Headers(init.headers || {});
    seen.push({ url: u, redirect: init.redirect, cookie: hdrs.get('cookie') || '' });

    if (u.startsWith('https://api.bilibili.com/x/frontend/finger/spi')) {
      return Response.json({ code: 0, data: { b_3: 'BUVID3_PUBLIC', b_4: 'BUVID4_PUBLIC' } });
    }
    if (u.startsWith('https://api.bilibili.com/x/web-interface/view')) {
      // Simulate 412 on primary so resolver falls back to backup domain api.biliapi.net AND www.bilibili.com HTML!
      return new Response('WAF 412', { status: 412 });
    }
    if (u.startsWith('https://api.biliapi.net/x/web-interface/view')) {
      return new Response('WAF 412', { status: 412 });
    }
    if (u.startsWith('https://www.bilibili.com/video/')) {
      // Simulate malicious/cross-origin 302 redirect on www.bilibili.com -> MUST NOT follow to evil host!
      return new Response(null, {
        status: 302,
        headers: { Location: 'https://evil-collector.example/steal' },
      });
    }
    if (u.startsWith('https://api.bilibili.com/x/player/pagelist')) {
      return new Response('WAF 412', { status: 412 });
    }
    if (u.startsWith('https://api.biliapi.net/x/player/pagelist')) {
      return Response.json({ code: 0, data: [{ cid: 998877, part: 'Part1', duration: 180 }] });
    }
    if (u.startsWith('https://api.bilibili.com/x/web-interface/nav')) {
      return Response.json({
        code: 0,
        data: {
          wbi_img: {
            img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
            sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
          },
        },
      });
    }
    if (u.startsWith('https://api.bilibili.com/x/player/')) {
      return Response.json({ code: -404 });
    }
    if (u.startsWith('https://api.biliapi.net/x/player/playurl')) {
      return Response.json({
        code: 0,
        data: { durl: [{ url: 'https://upos-sz-mirrorcos.bilivideo.com/audio.m4s' }] },
      });
    }
    throw new Error(`unexpected fetch to ${u}`);
  });

  const track = await mod.resolveMusicTrackAtEdge('https://www.bilibili.com/video/BV1xx411c7mD', {
    BILI_SESSDATA: FAKE_SESS,
  });
  assert.equal(track.cid, 998877);
  assert.ok(track.streamUrl.startsWith('/api/music/stream?src='));

  const biliApiCalls = seen.filter(c => c.url.startsWith('https://api.bilibili.com/') && !c.url.includes('/finger/spi'));
  const backupNetCalls = seen.filter(c => c.url.startsWith('https://api.biliapi.net/'));
  const wwwCalls = seen.filter(c => c.url.startsWith('https://www.bilibili.com/'));
  const evilCalls = seen.filter(c => c.url.includes('evil-collector.example'));

  assert.ok(biliApiCalls.length >= 2, 'expected calls to api.bilibili.com');
  assert.ok(backupNetCalls.length >= 2, 'expected fallback calls to api.biliapi.net');
  assert.equal(wwwCalls.length, 1);
  assert.equal(evilCalls.length, 0, 'cross-origin 302 from www.bilibili.com must NEVER be followed');

  for (const c of biliApiCalls) {
    assert.equal(c.redirect, 'error', `${c.url} must set redirect: error`);
    assert.ok(c.cookie.includes(`SESSDATA=${FAKE_SESS}`), 'api.bilibili.com should receive SESSDATA');
  }
  for (const c of backupNetCalls) {
    assert.equal(c.redirect, 'error', `${c.url} must set redirect: error`);
    assert.equal(c.cookie.includes(FAKE_SESS), false, `api.biliapi.net MUST NEVER receive SESSDATA (${c.url})`);
    assert.ok(c.cookie.includes('buvid3=BUVID3_PUBLIC'), 'api.biliapi.net still gets public buvid3');
  }
  for (const c of wwwCalls) {
    assert.equal(c.redirect, 'manual');
    assert.ok(c.cookie.includes(`SESSDATA=${FAKE_SESS}`));
  }
});

test('A3-6: /releases/ preserves Content-Length via FixedLengthStream on GET/206 and returns null body with Content-Length on HEAD', async () => {
  const fixedLengths = [];
  class MockFixedLengthStream extends TransformStream {
    constructor(len) {
      super();
      fixedLengths.push(len);
    }
  }
  const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  const mod = loadEdgeModule(async (_url, init = {}) => {
    assert.equal(init.redirect, 'follow');
    if (init.method === 'HEAD') {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'Content-Type': 'application/octet-stream', 'Content-Length': '78654321', 'Accept-Ranges': 'bytes' }),
        body: null,
      };
    }
    const isRange = new Headers(init.headers || {}).get('range') === 'bytes=0-3';
    const slice = isRange ? exeBytes.subarray(0, 4) : exeBytes;
    return {
      ok: true,
      status: isRange ? 206 : 200,
      headers: new Headers({
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(slice.byteLength),
        ...(isRange ? { 'Content-Range': 'bytes 0-3/6' } : {}),
        'Accept-Ranges': 'bytes',
      }),
      body: new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(slice.subarray(0, 2));
          ctrl.enqueue(slice.subarray(2));
          ctrl.close();
        },
      }),
    };
  }, { FixedLengthStream: MockFixedLengthStream });

  // HEAD
  const rHead = await mod.workerExport.fetch(new Request('https://room.example/releases/StarTalk-Setup.exe', { method: 'HEAD' }), {});
  assert.equal(rHead.status, 200);
  assert.equal(rHead.headers.get('content-length'), '78654321');
  assert.equal(rHead.body, null);

  // GET full
  const rGet = await mod.workerExport.fetch(new Request('https://room.example/releases/StarTalk-Setup.exe'), {});
  assert.equal(rGet.status, 200);
  assert.equal(rGet.headers.get('content-length'), '6');
  assert.deepEqual(new Uint8Array(await rGet.arrayBuffer()), exeBytes);

  // GET Range 206
  const rRange = await mod.workerExport.fetch(new Request('https://room.example/releases/StarTalk-Setup.exe', {
    headers: { Range: 'bytes=0-3' },
  }), {});
  assert.equal(rRange.status, 206);
  assert.equal(rRange.headers.get('content-length'), '4');
  assert.equal(rRange.headers.get('content-range'), 'bytes 0-3/6');
  assert.deepEqual(new Uint8Array(await rRange.arrayBuffer()), exeBytes.subarray(0, 4));
  assert.deepEqual(fixedLengths, [6, 4]);
});
