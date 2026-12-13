import http from 'node:http';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { spawn } from 'node:child_process';
import tokens from 'agora-token';
import QRCode from 'qrcode';

const base = path.dirname(fileURLToPath(import.meta.url));
const loopback = '127.0.0.1';
const roomPort = Number(process.env.ROOM_PORT || 8790);
const adminPort = Number(process.env.ROOM_ADMIN_PORT || 8791);
const roomOrigin = 'http://' + loopback + ':' + roomPort;
const ownerOrigin = 'http://' + loopback + ':' + adminPort;
const invite = randomBytes(24).toString('base64url');
const defaultChannel = 'tide_' + randomBytes(10).toString('hex');
let hostPin = (process.env.HOST_PIN || '').trim();
const rooms = new Map();
const sessions = new Map();
const roomMessages = new Map();
const roomFiles = new Map();
const samples = [];
const maxFileBytes = 10 * 1024 * 1024;
const inlineImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const lifetime = 3600;
const retention = 2 * 60 * 60 * 1000;
const roomRetention = 3 * 60 * 1000;
const hex = /^[a-f\d]{32}$/i;
const validKeys = (id, cert) => hex.test(id || '') && hex.test(cert || '');
let keys = validKeys(process.env.AGORA_APP_ID, process.env.AGORA_APP_CERTIFICATE)
  ? { id: process.env.AGORA_APP_ID, cert: process.env.AGORA_APP_CERTIFICATE } : null;
let cfSfu = (process.env.CF_SFU_APP_ID && process.env.CF_SFU_APP_SECRET)
  ? { id: process.env.CF_SFU_APP_ID, secret: process.env.CF_SFU_APP_SECRET } : null;
let cfTurn = (process.env.CF_TURN_KEY_ID && process.env.CF_TURN_KEY_SECRET)
  ? { id: process.env.CF_TURN_KEY_ID, secret: process.env.CF_TURN_KEY_SECRET } : null;
const setupFile = path.join(base, 'runtime', 'setup.json');
function loadSavedSetup() {
  try {
    if (!existsSync(setupFile)) return;
    const saved = JSON.parse(readFileSync(setupFile, 'utf8'));
    if (!hostPin && typeof saved.hostPin === 'string') hostPin = saved.hostPin.trim();
    if (!keys && validKeys(saved.agora?.id, saved.agora?.cert)) keys = saved.agora;
    if (!cfSfu && saved.cfSfu?.id && saved.cfSfu?.secret) cfSfu = saved.cfSfu;
    if (!cfTurn && saved.cfTurn?.id && saved.cfTurn?.secret) cfTurn = saved.cfTurn;
  } catch {}
}
function saveSetupToDisk() {
  try {
    mkdirSync(path.dirname(setupFile), { recursive: true });
    writeFileSync(setupFile, JSON.stringify({ hostPin, agora: keys, cfSfu, cfTurn }, null, 2));
  } catch {}
}
if (!process.env.AGORA_APP_ID && !process.env.HOST_PIN) loadSavedSetup();
const roomWsClients = new Set();
let nextDefaultMember = 1;
let publicOrigin = '';
let tunnelState = '尚未开启';
let tunnelCode = 'idle';
let tunnel;
let closing = false;

const staticFiles = new Map([
  ['/', ['public/index.html', 'text/html']],
  ['/setup.html', ['public/setup.html', 'text/html']],
  ['/room.js', ['public/room.js', 'application/javascript']],
  ['/webrtc-rtc.js', ['public/webrtc-rtc.js', 'application/javascript']],
  ['/i18n.js', ['public/i18n.js', 'application/javascript']],
  ['/style.css', ['public/style.css', 'text/css']],
  ['/manifest.webmanifest', ['public/manifest.webmanifest', 'application/manifest+json']],
  ['/logo.svg', ['public/logo.svg', 'image/svg+xml']],
  ['/gem.svg', ['public/gem.svg', 'image/svg+xml']],
  ['/icon-192.png', ['public/icon-192.png', 'image/png']],
  ['/icon-512.png', ['public/icon-512.png', 'image/png']],
  ['/apple-touch-icon.png', ['public/apple-touch-icon.png', 'image/png']],
  ['/sdk.js', ['node_modules/agora-rtc-sdk-ng/AgoraRTC_N-production.js', 'application/javascript']],
]);
function fail(status, message, code) { throw Object.assign(new Error(message), { status, code }); }
function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}
async function body(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) fail(415, '需要 JSON 请求', 'JSON_REQUIRED');
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (text.length > 65536) fail(413, '请求过长', 'PAYLOAD_TOO_LARGE');
  }
  try { const obj = JSON.parse(text); if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj; } catch {}
  fail(400, '请求格式错误', 'BAD_JSON');
}
function sendFile(res, [name, type]) {
  const isText = type.startsWith('text/') || type.includes('javascript') || type.includes('json');
  res.setHeader('Content-Type', isText ? type + '; charset=utf-8' : type);
  createReadStream(path.join(base, name)).on('error', () => res.destroy()).pipe(res);
}
function requireSession(req) {
  const id = req.headers.authorization?.replace(/^Bearer /, '');
  const session = sessions.get(id);
  if (!session || Date.now() - session.seen > retention) fail(401, '连接已过期，请重新进房', 'SESSION_EXPIRED');
  session.seen = Date.now();
  return session;
}
function sanitizeNickname(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
}
function sanitizeFilename(value) {
  if (typeof value !== 'string') return 'file';
  return value.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').trim().slice(0, 120) || 'file';
}
const presetAvatarRe = /^preset:[a-z0-9_-]{1,24}$/;
const dataAvatarRe = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const hexColorRe = /^#[0-9a-f]{6}$/i;
const randomAvatarPresets = [
  'preset:pink',
  'preset:purple',
  'preset:blue',
  'preset:mint',
  'preset:peach',
  'preset:red',
];
function pickUniqueAvatar(channelName) {
  const used = new Set();
  for (const session of sessions.values()) {
    if (session.channel === channelName && session.avatar) used.add(session.avatar);
  }
  const available = randomAvatarPresets.filter(p => !used.has(p));
  const pool = available.length ? available : randomAvatarPresets;
  return pool[randomInt(pool.length)];
}
function sanitizeAvatar(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48000) return '';
  return (presetAvatarRe.test(trimmed) || dataAvatarRe.test(trimmed)) ? trimmed : '';
}
function sanitizeAvatarBg(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return hexColorRe.test(trimmed) ? trimmed.toLowerCase() : '';
}
function clearLocalRoom(roomKey) {
  roomMessages.delete(roomKey);
  for (const [fid, f] of roomFiles) if (f.roomKey === roomKey) roomFiles.delete(fid);
}
function pushLocalMessage(session, text, file = null) {
  const roomKey = session.channel;
  const list = roomMessages.get(roomKey) || [];
  const msg = {
    id: randomBytes(12).toString('base64url'),
    uid: session.member * 2,
    nickname: session.nickname,
    text,
    file,
    createdAt: Date.now(),
  };
  list.push(msg);
  if (list.length > 200) list.splice(0, list.length - 200);
  roomMessages.set(roomKey, list);
  return msg;
}
function activeMembers(channelName) {
  const map = {};
  for (const session of sessions.values()) {
    if (session.channel === channelName && session.nickname) map[session.member * 2] = session.nickname;
  }
  return map;
}
function activeProfiles(channelName) {
  const map = {};
  for (const session of sessions.values()) {
    if (session.channel === channelName && session.nickname) {
      map[session.member * 2] = {
        name: session.nickname,
        avatar: session.avatar || '',
        bg: session.avatarBg || '',
      };
    }
  }
  return map;
}
function ticketForChannel(channelName, member, screen) {
  const uid = member * 2 + Number(screen);
  const token = tokens.RtcTokenBuilder.buildTokenWithUid(keys.id, keys.cert, channelName, uid,
    tokens.RtcRole.PUBLISHER, lifetime, lifetime);
  return { uid, token, appId: keys.id, channel: channelName };
}
function generateRoomCode() {
  for (let i = 0; i < 40; i++) {
    const code = String(100000 + randomInt(900000));
    if (!rooms.has(code)) return code;
  }
  fail(503, '服务器繁忙，请重试', 'SERVER_ERROR');
}
const fields = ['watching', 'width', 'height', 'fps', 'bitrateKbps', 'freezeSeconds', 'lostPackets',
  'receivedPackets', 'edgeRttMs', 'voiceFreezeSeconds', 'sendFps', 'sendKbps'];
function sample(member, input) {
  const row = { time: new Date().toISOString(), member };
  for (const key of fields) {
    const value = input[key];
    row[key] = Number.isFinite(value) && value >= 0 ? Math.round(value * 100) / 100 : null;
  }
  samples.push(row);
  if (samples.length > 24000) samples.splice(0, 1000);
}
setInterval(() => {
  const cutoff = Date.now() - retention;
  const roomCutoff = Date.now() - roomRetention;
  for (const [id, session] of sessions) if (session.seen < cutoff) sessions.delete(id);
  for (const [code, rm] of rooms) {
    if (rm.seen < roomCutoff) {
      for (const [sid, s] of sessions) if (s.channel === rm.channel) sessions.delete(sid);
      clearLocalRoom(rm.channel);
      rooms.delete(code);
    }
  }
  while (samples.length && Date.parse(samples[0].time) < cutoff) samples.shift();
}, 60000).unref();

function startTunnel() {
  if (tunnel || closing) return;
  const localBin = path.join(base, 'runtime', 'tunnel', 'cloudflared.exe');
  const binary = existsSync(localBin) ? localBin : 'cloudflared';
  tunnelState = '正在连接公网入口';
  tunnelCode = 'connecting';
  const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', roomOrigin],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  tunnel = child;
  let buffer = '';
  let loggedUrl = false;
  const parse = data => {
    buffer = (buffer + data.toString()).slice(-6000);
    const url = buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|\|)/i)?.[0];
    if (url) {
      publicOrigin = url;
      if (!loggedUrl) {
        loggedUrl = true;
        console.log('公网临时链接 ' + publicOrigin);
      }
    }
    if (publicOrigin && /Registered tunnel connection/i.test(buffer)) {
      tunnelState = '公网入口已连接';
      tunnelCode = 'connected';
    }
  };
  child.stdout.on('data', parse);
  child.stderr.on('data', parse);
  const stopped = err => {
    if (tunnel !== child) return;
    tunnel = null;
    publicOrigin = '';
    if (err?.code === 'ENOENT') {
      tunnelState = '未找到 cloudflared（请运行 winget install Cloudflare.cloudflared）';
      tunnelCode = 'missing';
      console.log('提示：未检测到 cloudflared，仅本机可用；如需手机/公网访问请安装 cloudflared。');
      return;
    }
    tunnelState = '公网入口已停止，可重试';
    tunnelCode = 'stopped';
  };
  child.on('error', stopped);
  child.on('close', () => stopped());
}

async function route(owner, req, res) {
  const url = new URL(req.url, roomOrigin);
  const p = url.pathname;
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  if (owner) {
    if (req.headers.host !== new URL(ownerOrigin).host || (req.method === 'POST' && req.headers.origin !== ownerOrigin))
      fail(403, '请使用本机管理地址', 'LOCAL_ONLY');
    if (req.method === 'GET') {
      if (p === '/') return sendFile(res, ['public/owner.html', 'text/html']);
      if (p === '/owner.js') return sendFile(res, ['public/owner.js', 'application/javascript']);
      if (p === '/i18n.js') return sendFile(res, staticFiles.get(p));
      if (p === '/style.css') return sendFile(res, staticFiles.get(p));
      if (p === '/manage/status') return json(res, { configured: Boolean(keys), tunnelState, tunnelCode,
        localLink: roomOrigin + '/#' + invite, publicLink: publicOrigin ? publicOrigin + '/#' + invite : '', samples: samples.length });
      if (p === '/manage/qr' && publicOrigin) {
        res.setHeader('Content-Type', 'image/png');
        return res.end(await QRCode.toBuffer(publicOrigin + '/#' + invite, { width: 240, margin: 3 }));
      }
      if (p === '/manage/report.csv') {
        const cols = ['time', 'member', ...fields];
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="tide-quality.csv"');
        return res.end('\uFEFF' + [cols.join(','), ...samples.map(row => cols.map(k => row[k] ?? '').join(','))].join('\r\n'));
      }
    }
    if (req.method === 'POST' && p === '/manage/keys') {
      const { id, cert } = await body(req);
      if (keys) fail(409, '当前进程已配置。如需更换项目，请重启房间。', 'ALREADY_CONFIGURED');
      if (!validKeys(id, cert)) fail(400, 'App ID 和 App Certificate 各需 32 位十六进制字符', 'INVALID_KEYS');
      keys = { id, cert };
      return json(res, { ok: true });
    }
    if (req.method === 'POST' && p === '/manage/tunnel') {
      await body(req); startTunnel(); return json(res, { ok: true });
    }
  } else {
    if (req.method === 'GET' && staticFiles.has(p)) return sendFile(res, staticFiles.get(p));
    if (req.method === 'GET' && /^\/avatars\/[a-z0-9_-]+\.(png|webp|jpg)$/.test(p)) {
      const target = path.join(base, 'public', p.slice(1));
      const mime = p.endsWith('.webp') ? 'image/webp' : (p.endsWith('.jpg') ? 'image/jpeg' : 'image/png');
      if (existsSync(target)) return sendFile(res, ['public/' + p.slice(1), mime]);
    }
    if (req.method === 'GET' && /^\/stickers\/[a-z0-9_-]+\.svg$/.test(p)) {
      const target = path.join(base, 'public', p.slice(1));
      if (existsSync(target)) return sendFile(res, ['public/' + p.slice(1), 'image/svg+xml']);
    }
    if (req.method === 'GET' && /^\/sfx\/[a-zA-Z0-9_-]+\.wav$/.test(p)) {
      const target = path.join(base, 'public', p.slice(1));
      if (existsSync(target)) return sendFile(res, ['public/' + p.slice(1), 'audio/wav']);
    }
    if (req.method === 'GET' && p.startsWith('/api/file/')) {
      const fileId = p.slice('/api/file/'.length);
      const token = url.searchParams.get('token') || req.headers.authorization?.replace(/^Bearer /, '');
      const session = sessions.get(token);
      if (!session || Date.now() - session.seen > retention) fail(401, '连接已过期，请重新进房', 'SESSION_EXPIRED');
      const file = roomFiles.get(fileId);
      if (!file || file.roomKey !== session.channel) fail(404, '没有这个页面', 'NOT_FOUND');
      const isInline = inlineImageTypes.has(file.type) && url.searchParams.get('download') !== '1';
      res.writeHead(200, {
        'Content-Type': isInline ? file.type : 'application/octet-stream',
        'Content-Length': String(file.data.byteLength),
        'Content-Disposition': `${isInline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}`,
        'X-Content-Type-Options': 'nosniff',
      });
      return res.end(file.data);
    }
    if (req.method === 'GET' && p === '/api/setup') {
      return json(res, {
        cfSfu: Boolean(cfSfu),
        cfTurn: Boolean(cfTurn),
        agora: Boolean(keys),
        publicOrigin: publicOrigin || '',
        tunnelCode,
      });
    }
    if (req.method === 'POST' && p === '/api/upload') {
      const session = requireSession(req);
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxFileBytes) fail(413, '文件不能超过 10 MB', 'FILE_TOO_LARGE');
        chunks.push(chunk);
      }
      if (!total) fail(400, '文件为空', 'BAD_JSON');
      let rawName = req.headers['x-file-name'] || 'file';
      try { rawName = decodeURIComponent(String(rawName)); } catch {}
      const name = sanitizeFilename(rawName);
      const type = String(req.headers['content-type'] || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const id = randomBytes(16).toString('base64url');
      roomFiles.set(id, { roomKey: session.channel, name, type, data: Buffer.concat(chunks) });
      const msg = pushLocalMessage(session, '', { id, name, type, size: total });
      return json(res, { ok: true, message: msg });
    }
    if (req.method === 'POST') {
      const data = await body(req);
      if (p === '/api/setup') {
        if (data.clearCfSfu) cfSfu = null;
        else if (data.cfSfuAppId || data.cfSfuAppSecret) {
          const sid = String(data.cfSfuAppId || '').trim();
          const ssec = String(data.cfSfuAppSecret || '').trim();
          if (!sid || !ssec) fail(400, '请同时填写 Cloudflare SFU App ID 与 Secret', 'BAD_JSON');
          cfSfu = { id: sid, secret: ssec };
        }
        if (data.clearCfTurn) cfTurn = null;
        else if (data.cfTurnKeyId || data.cfTurnKeySecret) {
          const tid = String(data.cfTurnKeyId || '').trim();
          const tsec = String(data.cfTurnKeySecret || '').trim();
          if (!tid || !tsec) fail(400, '请同时填写 Cloudflare TURN Key ID 与 API Token', 'BAD_JSON');
          cfTurn = { id: tid, secret: tsec };
        }
        if (data.clearAgora) keys = null;
        else if (data.agoraAppId || data.agoraAppCert) {
          const aid = String(data.agoraAppId || '').trim();
          const acert = String(data.agoraAppCert || '').trim();
          if (!validKeys(aid, acert)) fail(400, 'App ID 和 App Certificate 各需 32 位十六进制字符', 'INVALID_KEYS');
          keys = { id: aid, cert: acert };
        }
        saveSetupToDisk();
        return json(res, {
          ok: true,
          cfSfu: Boolean(cfSfu),
          cfTurn: Boolean(cfTurn),
          agora: Boolean(keys),
        });
      }
      if (p === '/api/create') {
        const engine = ['cf', 'p2p', 'agora'].includes(data.engine) ? data.engine : 'cf';
        if (engine === 'agora') {
          if (!keys && (data.appId || data.appCert)) {
            if (!validKeys(data.appId, data.appCert)) fail(400, 'App ID 和 App Certificate 各需 32 位十六进制字符', 'INVALID_KEYS');
            keys = { id: data.appId.trim(), cert: data.appCert.trim() };
          }
          if (!keys) fail(503, '服务端尚未配置声网凭据', 'NOT_CONFIGURED');
        }
        const nickname = sanitizeNickname(data.nickname);
        if (!nickname) fail(400, '请先填写房间昵称', 'NICKNAME_REQUIRED');
        const customAv = sanitizeAvatar(data.avatar);
        const isCustom = customAv.startsWith('data:image/');
        const avatarBg = isCustom ? sanitizeAvatarBg(data.avatarBg) : '';
        const code = generateRoomCode();
        const rm = {
          code,
          channel: 'tide_' + code + '_' + randomBytes(4).toString('hex'),
          engine,
          locked: false,
          nextMember: 1,
          seen: Date.now(),
        };
        const avatar = isCustom ? customAv : pickUniqueAvatar(rm.channel);
        rooms.set(code, rm);
        const member = rm.nextMember++;
        const id = randomBytes(24).toString('base64url');
        sessions.set(id, { member, nickname, avatar, avatarBg, roomCode: code, channel: rm.channel, seen: Date.now(), lastSample: 0 });
        const ticket = engine === 'agora' ? ticketForChannel(rm.channel, member, false) : { uid: member * 2, token: '', appId: '', channel: rm.channel };
        return json(res, {
          session: id,
          member,
          nickname,
          avatar,
          avatarBg,
          engine: rm.engine,
          locked: false,
          roomCode: code,
          members: activeMembers(rm.channel),
          profiles: activeProfiles(rm.channel),
          ...ticket,
        });
      }
      if (p === '/api/join') {
        const rawInvite = String(data.invite || '').trim();
        const codeCandidate = rawInvite.replace(/\s+/g, '');
        const isLegacy = rawInvite === invite;
        const rm = !isLegacy ? rooms.get(codeCandidate) : null;
        if (!isLegacy && !rm) fail(403, '邀请码无效或房间已过期', 'INVALID_INVITE');
        if (rm?.locked) fail(403, '房间已锁定，暂不接受新成员加入', 'ROOM_LOCKED');
        const engine = rm ? (['cf', 'p2p', 'agora'].includes(rm.engine) ? rm.engine : 'cf') : 'agora';
        if (engine === 'agora' && !keys) fail(503, '服务端尚未配置声网凭据', 'NOT_CONFIGURED');
        const nickname = sanitizeNickname(data.nickname);
        if (!nickname) fail(400, '请先填写房间昵称', 'NICKNAME_REQUIRED');
        const customAv = sanitizeAvatar(data.avatar);
        const isCustom = customAv.startsWith('data:image/');
        const avatarBg = isCustom ? sanitizeAvatarBg(data.avatarBg) : '';
        const targetChannel = rm ? rm.channel : defaultChannel;
        const avatar = isCustom ? customAv : pickUniqueAvatar(targetChannel);
        const member = rm ? rm.nextMember++ : nextDefaultMember++;
        if (rm) rm.seen = Date.now();
        const id = randomBytes(24).toString('base64url');
        const roomCode = rm ? rm.code : '';
        sessions.set(id, { member, nickname, avatar, avatarBg, roomCode, channel: targetChannel, seen: Date.now(), lastSample: 0 });
        const ticket = engine === 'agora' ? ticketForChannel(targetChannel, member, false) : { uid: member * 2, token: '', appId: '', channel: targetChannel };
        return json(res, {
          session: id,
          member,
          nickname,
          avatar,
          avatarBg,
          engine,
          locked: Boolean(rm?.locked),
          roomCode,
          members: activeMembers(targetChannel),
          profiles: activeProfiles(targetChannel),
          ...ticket,
        });
      }
      if (['/api/ticket', '/api/sample', '/api/leave', '/api/members', '/api/close', '/api/engine', '/api/lock', '/api/kick', '/api/chat/send', '/api/chat/history', '/api/rtc/ice', '/api/rtc/cf'].includes(p)) {
        const session = requireSession(req);
        if (session.roomCode && rooms.has(session.roomCode)) rooms.get(session.roomCode).seen = Date.now();
        if (p === '/api/engine') {
          if (session.member !== 1 || !session.roomCode || !rooms.has(session.roomCode)) fail(403, '仅房主可切换线路', 'FORBIDDEN');
          const nextEngine = ['cf', 'p2p', 'agora'].includes(data.engine) ? data.engine : '';
          if (!nextEngine) fail(400, '无效的线路类型', 'BAD_JSON');
          rooms.get(session.roomCode).engine = nextEngine;
          broadcastWsRoom(session.channel, { type: 'engine-changed', engine: nextEngine });
          return json(res, { ok: true, engine: nextEngine });
        }
        if (p === '/api/lock') {
          if (session.member !== 1 || !session.roomCode || !rooms.has(session.roomCode)) fail(403, '仅房主可锁定或解锁房间', 'FORBIDDEN');
          const rm = rooms.get(session.roomCode);
          rm.locked = data.locked === undefined ? !rm.locked : Boolean(data.locked);
          broadcastWsRoom(session.channel, { type: 'room-locked', locked: rm.locked });
          return json(res, { ok: true, locked: rm.locked });
        }
        if (p === '/api/kick') {
          const kickRoom = session.roomCode ? rooms.get(session.roomCode) : null;
          if (session.member !== 1 || !kickRoom || kickRoom.channel !== session.channel) fail(403, '仅房主可请出成员', 'FORBIDDEN');
          const rawUid = Number(data.uid);
          const targetMember = Number.isFinite(data.member) ? Number(data.member) : (Number.isFinite(rawUid) && rawUid > 0 ? Math.floor(rawUid / 2) : 0);
          if (!targetMember || targetMember === 1 || targetMember === session.member) fail(400, '无法请出该成员', 'BAD_JSON');
          for (const [sid, s] of sessions) {
            if (s.channel === session.channel && s.member === targetMember) sessions.delete(sid);
          }
          for (const c of [...roomWsClients]) {
            if (c.channel === session.channel && c.uid === targetMember * 2) {
              c.send({ type: 'kicked' });
              c.close();
            }
          }
          broadcastWsWatchers(session.channel);
          broadcastWsPeers(session.channel);
          return json(res, { ok: true, member: targetMember });
        }
        if (p === '/api/rtc/ice') {
          const fallback = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }] };
          if (!cfTurn?.id || !cfTurn?.secret) return json(res, fallback);
          try {
            const resp = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${cfTurn.id}/credentials/generate-ice-servers`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${cfTurn.secret}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ ttl: 86400 }),
            });
            if (resp.ok) {
              const b = await resp.json();
              if (b?.iceServers) {
                return json(res, { iceServers: Array.isArray(b.iceServers) ? b.iceServers : [b.iceServers] });
              }
            }
          } catch {}
          return json(res, fallback);
        }
        if (p === '/api/rtc/cf') {
          if (!cfSfu?.id || !cfSfu?.secret) fail(503, 'Cloudflare SFU 未配置', 'NOT_CONFIGURED');
          const action = String(data.action || '');
          const sid = String(data.sessionId || '');
          const baseApi = `https://rtc.live.cloudflare.com/v1/apps/${cfSfu.id}`;
          let endpoint = '';
          let method = 'POST';
          if (action === 'new-session') endpoint = `${baseApi}/sessions/new`;
          else if (action === 'new-tracks' && sid) endpoint = `${baseApi}/sessions/${encodeURIComponent(sid)}/tracks/new`;
          else if (action === 'renegotiate' && sid) { endpoint = `${baseApi}/sessions/${encodeURIComponent(sid)}/renegotiate`; method = 'PUT'; }
          else if (action === 'close-tracks' && sid) { endpoint = `${baseApi}/sessions/${encodeURIComponent(sid)}/tracks/close`; method = 'PUT'; }
          else fail(400, '无效的 SFU 操作', 'BAD_JSON');
          const resp = await fetch(endpoint, {
            method,
            headers: { Authorization: `Bearer ${cfSfu.secret}`, 'Content-Type': 'application/json' },
            body: data.payload ? JSON.stringify(data.payload) : undefined,
          });
          const bodyText = await resp.text();
          res.writeHead(resp.status, { 'Content-Type': 'application/json; charset=utf-8' });
          return res.end(bodyText);
        }
        if (p === '/api/ticket') return json(res, ticketForChannel(session.channel, session.member, data.screen === true));
        if (p === '/api/members') return json(res, { members: activeMembers(session.channel), profiles: activeProfiles(session.channel), locked: Boolean(rooms.get(session.roomCode)?.locked) });
        if (p === '/api/chat/history') return json(res, { messages: roomMessages.get(session.channel) || [] });
        if (p === '/api/chat/send') {
          const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
          if (!text) fail(400, '消息不能为空', 'BAD_JSON');
          return json(res, { ok: true, message: pushLocalMessage(session, text, null) });
        }
        if (p === '/api/sample' && Date.now() - session.lastSample >= 1500) {
          sample(session.member, data); session.lastSample = Date.now();
        }
        if (p === '/api/close') {
          const closeRoom = session.roomCode ? rooms.get(session.roomCode) : null;
          if (session.member !== 1 || !closeRoom || closeRoom.channel !== session.channel) fail(403, '仅房主可关闭房间', 'FORBIDDEN');
          for (const [sid, s] of sessions) if (s.channel === session.channel) sessions.delete(sid);
          rooms.delete(session.roomCode);
          clearLocalRoom(session.channel);
          return json(res, { ok: true, closed: true });
        }
        if (p === '/api/leave') {
          sessions.delete(req.headers.authorization?.replace(/^Bearer /, '') || '');
          if (session.roomCode) {
            const hasOthers = [...sessions.values()].some(s => s.channel === session.channel);
            if (!hasOthers) {
              const leaveRoom = rooms.get(session.roomCode);
              if (leaveRoom?.channel === session.channel) rooms.delete(session.roomCode);
              clearLocalRoom(session.channel);
            }
          }
        }
        return json(res, { ok: true });
      }
    }
  }
  fail(404, '没有这个页面', 'NOT_FOUND');
}
function wsEncodeFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81; header[1] = 126; header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}
function broadcastWsRoom(channel, obj) {
  const raw = JSON.stringify(obj);
  for (const c of roomWsClients) if (c.channel === channel) c.sendRaw(raw);
}
function broadcastWsWatchers(channel) {
  const watchers = {};
  for (const c of roomWsClients) if (c.channel === channel && c.watching > 0) watchers[c.uid] = c.watching;
  broadcastWsRoom(channel, { type: 'watchers', watchers });
}
function broadcastWsPeers(channel) {
  const peers = [];
  const seen = new Set();
  for (const c of roomWsClients) {
    if (c.channel === channel && c.rtcOnline && !seen.has(c.uid)) {
      seen.add(c.uid);
      peers.push({ uid: c.uid, cfSessionId: c.cfSessionId || '', tracks: c.tracks || {} });
    }
  }
  broadcastWsRoom(channel, { type: 'rtc-peers', peers });
}
function attachWsUpgrade(server) {
  server.on('upgrade', (req, socket) => {
    const url = new URL(req.url, roomOrigin);
    const token = url.searchParams.get('token') || '';
    const session = sessions.get(token);
    const key = req.headers['sec-websocket-key'];
    if (url.pathname !== '/api/chat/ws' || !session || Date.now() - session.seen > retention || !key) {
      socket.destroy(); return;
    }
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n'
    );
    const client = {
      channel: session.channel,
      uid: session.member * 2,
      watching: 0,
      rtcOnline: false,
      cfSessionId: '',
      tracks: {},
      sendRaw(raw) { try { socket.write(wsEncodeFrame(raw)); } catch {} },
      send(obj) { this.sendRaw(JSON.stringify(obj)); },
      close() { try { socket.end(); } catch {} },
    };
    roomWsClients.add(client);
    client.send({ type: 'history', messages: roomMessages.get(session.channel) || [] });
    let buf = Buffer.alloc(0);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + (masked ? 4 : 0) + len) return;
        const mask = masked ? buf.subarray(off, off + 4) : null;
        off += masked ? 4 : 0;
        const payload = Buffer.from(buf.subarray(off, off + len));
        buf = buf.subarray(off + len);
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
        if (opcode === 8) { socket.end(); return; }
        if (opcode === 9) { try { socket.write(Buffer.from([0x8a, 0])); } catch {} continue; }
        if (opcode !== 1) continue;
        let msg;
        try { msg = JSON.parse(payload.toString('utf8')); } catch { continue; }
        if (msg?.type === 'ping') { client.send({ type: 'pong' }); continue; }
        if (msg?.type === 'watching') {
          client.watching = Number(msg.targetUid) > 0 ? Number(msg.targetUid) : 0;
          broadcastWsWatchers(client.channel);
        } else if (msg?.type === 'rtc-join' || msg?.type === 'rtc-tracks') {
          client.rtcOnline = true;
          if (typeof msg.cfSessionId === 'string') client.cfSessionId = msg.cfSessionId.slice(0, 128);
          client.tracks = msg.tracks && typeof msg.tracks === 'object' ? msg.tracks : {};
          broadcastWsPeers(client.channel);
        } else if (msg?.type === 'rtc-signal') {
          const toUid = Number(msg.toUid);
          if (!Number.isFinite(toUid) || !msg.signal) continue;
          const out = JSON.stringify({ type: 'rtc-signal', fromUid: client.uid, signal: msg.signal });
          for (const c of roomWsClients) if (c.channel === client.channel && c.uid === toUid) c.sendRaw(out);
        } else if (msg?.type === 'send') {
          const text = typeof msg.text === 'string' ? msg.text.trim().slice(0, 2000) : '';
          if (text) {
            const item = pushLocalMessage(session, text, null);
            broadcastWsRoom(client.channel, { type: 'message', message: item });
          }
        }
      }
    });
    const cleanup = () => {
      if (!roomWsClients.delete(client)) return;
      broadcastWsWatchers(client.channel);
      if (client.rtcOnline) broadcastWsPeers(client.channel);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  });
}

function listen(owner, port) {
  const server = http.createServer((req, res) => route(owner, req, res).catch(e => {
    if (!res.headersSent) {
      const code = e.status ? e.code : 'SERVER_ERROR';
      json(res, { error: e.status ? e.message : '服务器连接异常', code }, e.status || 500);
    } else res.destroy();
  }));
  if (!owner) attachWsUpgrade(server);
  return new Promise((ok, reject) => server.once('error', reject).listen(port, loopback, ok));
}
try {
  await Promise.all([listen(false, roomPort), listen(true, adminPort)]);
  console.log('星语主页面 ' + roomOrigin);
  console.log('房主管理页 ' + ownerOrigin);
  if (process.argv.includes('--tunnel')) startTunnel();
} catch (err) { console.error(err.message); process.exit(1); }
function shutdown() { closing = true; tunnel?.kill(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
