import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const prod = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8'));
const betaUrl = new URL('../wrangler.beta.toml', import.meta.url);
test('both worker targets support strict fetch redirects and Node crypto', () => {
  for (const flag of ['nodejs_compat', 'fetch_redirect_error']) {
    assert.ok(prod.compatibility_flags.includes(flag), flag);
  }
  if (existsSync(betaUrl)) {
    const beta = readFileSync(betaUrl, 'utf8');
    const flags = JSON.parse(beta.match(/^compatibility_flags\s*=\s*(\[.*\])/m)[1]);
    for (const flag of ['nodejs_compat', 'fetch_redirect_error']) {
      assert.ok(flags.includes(flag), flag);
    }
    assert.ok(beta.includes('compatibility_date = "' + prod.compatibility_date + '"'));
  }
});

// Point STARTALK_WRANGLER_ROOT at a local Wrangler installation (directory containing
// node_modules), or install miniflare + esbuild locally. No remote bindings or secrets.
const root = process.env.STARTALK_WRANGLER_ROOT;
const req = createRequire(root ? resolve(root, 'package.json') : import.meta.url);
let installed = true;
try { req.resolve('miniflare'); req.resolve('esbuild'); }
catch (e) { if (root) throw e; installed = false; }

test('workerd: real DO, WS state, crypto, bounded upload range, TURN and SFU fetch options', {
  skip: !installed && 'local Wrangler missing (set STARTALK_WRANGLER_ROOT)',
  timeout: 30000,
}, async t => {
  const { Miniflare, convertV4MiniflareOptions = x => x } = req('miniflare');
  const { outputFiles } = await req('esbuild').build({
    entryPoints: [prod.main], format: 'esm', bundle: true, write: false,
    platform: 'node', external: ['cloudflare:workers'],
    banner: {js: "import { createRequire } from 'node:module'; const require = createRequire('/worker.js');"},
  });
  const calls = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    script: outputFiles[0].text, modules: true,
    compatibilityDate: prod.compatibility_date, compatibilityFlags: prod.compatibility_flags,
    durableObjects: { ROOM_HUB: { className: 'RoomHub', useSQLite: true } },
    bindings: { HOST_PIN: 'local', CF_TURN_KEY_ID: 'fake', CF_TURN_KEY_SECRET: 'fake',
      CF_SFU_APP_ID: 'test', CF_SFU_APP_SECRET: 'fake' },
    outboundService: async request => {
      const url = new URL(request.url);
      calls.push(url.pathname);
      if (url.hostname !== 'rtc.live.cloudflare.com') return new Response(null, {status: 403});
      if (url.pathname.includes('/turn/')) return Response.json({iceServers: {
        urls: ['turn:turn.cloudflare.com:53','turn:turn.cloudflare.com:3478'], username:'u', credential:'fake'
      }});
      if (url.pathname.endsWith('/sessions/new')) return Response.json({sessionId:'local_sid'});
      return new Response(null, {status: 204});
    },
  }));
  t.after(() => mf.dispose());
  const api = (path, init) => mf.dispatchFetch('http://local.test/api/' + path, init);
  const headers = {'Content-Type':'application/json'};
  const post = async (path, body) => {
    const res = await api(path, {method:'POST', headers, body:JSON.stringify(body)});
    const data = await res.json();
    assert.equal(res.status, 200, path + ': ' + data.code);
    return data;
  };
  const {session, uid} = await post('create', {pin:'local',nickname:'qa',engine:'cf'});
  headers.Authorization = 'Bearer ' + session;
  const ice = await post('rtc/ice', {});
  assert.equal(ice.turnStatus,'ok');
  assert.doesNotMatch(JSON.stringify(ice.iceServers), /:53[?"]/);
  const sf = await post('rtc/cf', {action:'new'});
  assert.equal(sf.sessionId,'local_sid');
  assert.equal(calls.length, 2);
  const close = await api('rtc/cf', {method:'POST', headers, body:JSON.stringify({
    action:'tracksClose', sessionId:sf.sessionId, payload:{tracks:[{mid:'0'}]}
  })});
  assert.equal(close.status,204);
  assert.equal(await close.text(),'');
  const resp = await api('chat/ws?token='+session,{headers:{Upgrade:'websocket'}});
  assert.equal(resp.status,101);
  const ws = resp.webSocket;
  try {
    const received = [];
    ws.addEventListener('message', e=>received.push(JSON.parse(e.data)));
    const pong = new Promise((resolve,reject) => {
      const tid = setTimeout(()=>reject(Error('missing pong')),3000);
      ws.addEventListener('message', e=>{
        if(JSON.parse(e.data).probe === 712){clearTimeout(tid);resolve();}
      });
    });
    ws.accept();
    ws.send(JSON.stringify({type:'rtc-join',cfSessionId:sf.sessionId,tracks:{}}));
    ws.send(JSON.stringify({type:'rtc-tracks',cfSessionId:'retired_sid',tracks:{mic:{trackName:'old'}}}));
    ws.send(JSON.stringify({type:'ping',probe:712}));
    await pong;
    assert.ok(received.some(m=>m.type==='sfu-reset' && m.staleSessionId==='retired_sid'));
    assert.ok(!JSON.stringify(received).includes('"trackName":"old"'));
    assert.deepEqual((await post('sample', {})).rtcOnlineUids,[uid]);
    const bytes = Buffer.alloc(930000,7);
    bytes[921600] = 42;
    const up = await api('upload',{method:'POST',headers:{Authorization:headers.Authorization},body:bytes});
    assert.equal(up.status,200);
    const {message} = await up.json();
    const part = await api('file/'+message.file.id,{headers:{Authorization:headers.Authorization,Range:'bytes=921599-921601'}});
    assert.equal(part.status,206);
    assert.equal(part.headers.get('content-length'),'3');
    assert.deepEqual([...new Uint8Array(await part.arrayBuffer())],[7,42,7]);
  } finally { ws.close(1000,'done'); }
});
