import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

async function freePort() {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  return port;
}
test('private invitations, local-only configuration, two publishers and receiver reports', async t => {
  const port = await freePort();
  let admin = await freePort();
  while (admin === port) admin = await freePort();
  const child = spawn(process.execPath, ['server.mjs'], { cwd: new URL('../', import.meta.url),
    env: { ...process.env, ROOM_PORT: String(port), ROOM_ADMIN_PORT: String(admin), AGORA_APP_ID:'', AGORA_APP_CERTIFICATE:'' },
    stdio:'ignore', windowsHide:true });
  t.after(() => child.kill());
  const service = 'http://127.0.0.1:' + port;
  const owner = 'http://127.0.0.1:' + admin;
  const post = (url, obj, headers = {}) => fetch(url, { method:'POST', headers:{ 'Content-Type':'application/json', ...headers }, body:JSON.stringify(obj) });
  let status;
  for (let i=0; i<80; i++) {
    try { status = await (await fetch(owner + '/manage/status')).json(); break; }
    catch { await delay(75); }
  }
  assert.equal(status?.configured, false);
  assert.equal(status?.tunnelCode, 'idle');
  assert.equal((await fetch(service + '/i18n.js')).status, 200);
  assert.equal((await fetch(service + '/manifest.webmanifest')).status, 200);
  const iconRes = await fetch(service + '/icon-192.png');
  assert.equal(iconRes.status, 200);
  assert.equal(iconRes.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(owner + '/i18n.js')).status, 200);
  const invite = new URL(status.localLink).hash.slice(1);
  assert.equal((await fetch(service + '/manage/status')).status, 404);
  assert.equal((await fetch(service + '/.env')).status, 404);
  assert.equal((await post(service + '/api/join', {invite:'wrong', nickname:'A'})).status, 403);
  assert.equal((await post(service + '/api/join', {invite, nickname:'A'})).status, 503);
  const keys = { id:randomBytes(16).toString('hex'), cert:randomBytes(16).toString('hex') };
  assert.equal((await post(owner + '/manage/keys', keys, {origin:service})).status, 403);
  assert.equal((await post(owner + '/manage/keys', {id:'0',cert:'1'}, {origin:owner})).status, 400);
  assert.equal((await post(owner + '/manage/keys', keys, {origin:owner})).status, 200);
  const blankNick = await post(service + '/api/join', {invite, nickname:'   '});
  assert.equal(blankNick.status, 400);
  assert.equal((await blankNick.json()).code, 'NICKNAME_REQUIRED');
  const members = await Promise.all(['HK-Host', 'SZ-Friend'].map(async nickname => (await post(service + '/api/join', {invite, nickname})).json()));
  assert.equal(members[0].channel, members[1].channel);
  assert.notEqual(members[0].uid, members[1].uid);
  const rosterRes = await (await post(service + '/api/members', {}, {authorization:'Bearer ' + members[0].session})).json();
  assert.equal(rosterRes.members[members[0].uid], 'HK-Host');
  assert.equal(rosterRes.members[members[1].uid], 'SZ-Friend');
  for (const m of members) {
    assert.match(m.token, /^007/);
    assert.equal(JSON.stringify(m).includes(keys.cert), false);
    const auth = {authorization:'Bearer ' + m.session};
    const s = await (await post(service + '/api/ticket', {screen:true, member:99}, auth)).json();
    assert.equal(s.uid, m.uid + 1);
    assert.equal(s.channel, m.channel);
    assert.equal((await post(service + '/api/sample', {width:1280, height:720, fps:29, member:99}, auth)).status, 200);
    assert.equal((await post(service + '/api/leave', {}, auth)).status, 200);
    assert.equal((await post(service + '/api/ticket', {}, auth)).status, 401);
  }
  const report = await (await fetch(owner + '/manage/report.csv')).text();
  assert.equal(report.trim().split(/\r?\n/).length, 3);
  assert.match(report, /1280,720,29/);
  assert.equal((await fetch(service + '/manage/report.csv')).status, 404);

  // Test 6-digit room creation with Host PIN and joining via 6-digit room code
  const badPin = await post(service + '/api/create', { pin: '000000', nickname: 'Host' });
  assert.equal(badPin.status, 403);
  assert.equal((await badPin.json()).code, 'INVALID_PIN');
  const created = await (await post(service + '/api/create', { pin: '101215', nickname: 'HK-App' })).json();
  assert.match(created.roomCode, /^\d{6}$/);
  assert.match(created.token, /^007/);
  const joined6 = await (await post(service + '/api/join', { invite: created.roomCode, nickname: 'SZ-iOS' })).json();
  assert.equal(created.chatWebSocket, false);
  assert.equal(joined6.chatWebSocket, false);
  assert.equal(joined6.channel, created.channel);
  assert.equal(joined6.roomCode, created.roomCode);
  assert.notEqual(joined6.uid, created.uid);
  const roomRoster = await (await post(service + '/api/members', {}, { authorization: 'Bearer ' + created.session })).json();
  assert.equal(roomRoster.members[created.uid], 'HK-App');
  assert.equal(roomRoster.members[joined6.uid], 'SZ-iOS');
  // Live route switching is host-only and validates the engine name
  assert.equal((await post(service + '/api/engine', { engine: 'p2p' }, { authorization: 'Bearer ' + joined6.session })).status, 403);
  assert.equal((await post(service + '/api/engine', { engine: 'bogus' }, { authorization: 'Bearer ' + created.session })).status, 400);
  const switched = await (await post(service + '/api/engine', { engine: 'p2p' }, { authorization: 'Bearer ' + created.session })).json();
  assert.equal(switched.ok, true);
  assert.equal(switched.engine, 'p2p');
  assert.equal((await post(service + '/api/engine', { engine: 'agora' }, { authorization: 'Bearer ' + created.session })).status, 200);
  // Test chat message + binary file upload & download inside room
  const sentMsg = await (await post(service + '/api/chat/send', { text: 'hello https://example.com' }, { authorization: 'Bearer ' + created.session })).json();
  assert.equal(sentMsg.ok, true);
  const uploadRes = await fetch(service + '/api/upload', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + created.session, 'Content-Type': 'text/plain', 'X-File-Name': encodeURIComponent('notes.txt') },
    body: 'tide-room-file-ok',
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json();
  assert.equal(uploaded.message.file.name, 'notes.txt');
  const dl = await fetch(service + '/api/file/' + uploaded.message.file.id + '?token=' + encodeURIComponent(joined6.session));
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), 'tide-room-file-ok');
  // Auto-delete empty room when last member leaves
  assert.equal((await post(service + '/api/leave', {}, { authorization: 'Bearer ' + created.session })).status, 200);
  assert.equal((await post(service + '/api/leave', {}, { authorization: 'Bearer ' + joined6.session })).status, 200);
  assert.equal((await post(service + '/api/join', { invite: created.roomCode, nickname: 'Late' })).status, 403);
  assert.equal((await fetch(service + '/api/file/' + uploaded.message.file.id + '?token=' + encodeURIComponent(joined6.session))).status, 401);
  // Manual host close immediately invalidates room
  const created2 = await (await post(service + '/api/create', { pin: '101215', nickname: 'HK-App' })).json();
  assert.equal((await post(service + '/api/close', {}, { authorization: 'Bearer ' + created2.session })).status, 200);
  assert.equal((await post(service + '/api/join', { invite: created2.roomCode, nickname: 'Late' })).status, 403);
});
