import http from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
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
const hostPin = process.env.HOST_PIN || '101215';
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
let nextDefaultMember = 1;
let publicOrigin = '';
let tunnelState = '尚未开启';
let tunnelCode = 'idle';
let tunnel;
let closing = false;

const staticFiles = new Map([
  ['/', ['public/index.html', 'text/html']],
  ['/room.js', ['public/room.js', 'application/javascript']],
  ['/webrtc-rtc.js', ['public/webrtc-rtc.js', 'application/javascript']],
  ['/spaces.js', ['public/spaces.js', 'application/javascript']],
  ['/vibe.js', ['public/vibe.js', 'application/javascript']],
  ['/music.js', ['public/music.js', 'application/javascript']],
  ['/ai-denoise.js', ['public/ai-denoise.js', 'application/javascript']],
  ['/i18n.js', ['public/i18n.js', 'application/javascript']],
  ['/style.css', ['public/style.css', 'text/css']],
  ['/beta.css', ['public/beta.css', 'text/css']],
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
  'preset:indigo',
  'preset:sage',
  'preset:berry',
  'preset:lemon',
  'preset:coral',
  'preset:silver',
  'preset:starcat',
  'preset:sleepy',
  'preset:mist',
  'preset:bonnet',
  'preset:phrolova-q',
  'preset:phrolova',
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
function sanitizeLocalReply(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const id = clean(raw.id, 64);
  const nickname = clean(raw.nickname, 32);
  const text = clean(raw.text, 160);
  const fileName = clean(raw.fileName, 64);
  if (!nickname && !text && !fileName) return null;
  return { id, nickname, text, ...(fileName ? { fileName } : {}) };
}
function pushLocalMessage(session, text, file = null, reply = null) {
  const roomKey = session.channel;
  const list = roomMessages.get(roomKey) || [];
  const cleanReply = sanitizeLocalReply(reply);
  const msg = {
    id: randomBytes(12).toString('base64url'),
    uid: session.member * 2,
    nickname: session.nickname,
    text,
    file,
    ...(cleanReply ? { reply: cleanReply } : {}),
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
  const binary = path.join(base, 'runtime', 'tunnel', 'cloudflared.exe');
  if (!existsSync(binary)) { tunnelState = '未找到 cloudflared'; tunnelCode = 'missing'; return; }
  tunnelState = '正在连接公网入口';
  tunnelCode = 'connecting';
  const child = spawn(binary, ['tunnel', '--no-autoupdate', '--url', roomOrigin],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  tunnel = child;
  let buffer = '';
  const parse = data => {
    buffer = (buffer + data.toString()).slice(-6000);
    const url = buffer.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com(?=\s|\|)/i)?.[0];
    if (url) publicOrigin = url;
    if (publicOrigin && /Registered tunnel connection/i.test(buffer)) {
      tunnelState = '公网入口已连接';
      tunnelCode = 'connected';
    }
  };
  child.stdout.on('data', parse);
  child.stderr.on('data', parse);
  const stopped = () => {
    if (tunnel !== child) return;
    tunnel = null;
    publicOrigin = '';
    tunnelState = '公网入口已停止，可重试';
    tunnelCode = 'stopped';
  };
  child.on('error', stopped);
  child.on('close', stopped);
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
    if (req.method === 'GET' && /^\/stickers\/(thumb\/)?[a-z0-9_-]+\.(svg|png|webp)$/.test(p)) {
      const target = path.join(base, 'public', p.slice(1));
      const mime = p.endsWith('.webp') ? 'image/webp' : (p.endsWith('.png') ? 'image/png' : 'image/svg+xml');
      if (existsSync(target)) return sendFile(res, ['public/' + p.slice(1), mime]);
    }
    if (req.method === 'GET' && /^\/sfx\/[a-zA-Z0-9_-]+\.wav$/.test(p)) {
      const target = path.join(base, 'public', p.slice(1));
      if (existsSync(target)) return sendFile(res, ['public/' + p.slice(1), 'audio/wav']);
    }
    if (req.method === 'GET' && /^\/audio\/[a-zA-Z0-9_-]+\.(js|wasm)$/.test(p)) {
      const target = path.join(base, 'public', p.slice(1));
      const mime = p.endsWith('.wasm') ? 'application/wasm' : 'application/javascript';
      if (existsSync(target)) return sendFile(res, ['public/' + p.slice(1), mime]);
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
      if (p === '/api/create') {
        if (String(data.pin || '').trim() !== hostPin) fail(403, '建房密码错误', 'INVALID_PIN');
        if (!keys && (data.appId || data.appCert)) {
          if (!validKeys(data.appId, data.appCert)) fail(400, 'App ID 和 App Certificate 各需 32 位十六进制字符', 'INVALID_KEYS');
          keys = { id: data.appId.trim(), cert: data.appCert.trim() };
        }
        if (!keys) fail(503, '服务端尚未配置声网凭据', 'NOT_CONFIGURED');
        const nickname = sanitizeNickname(data.nickname);
        if (!nickname) fail(400, '请先填写房间昵称', 'NICKNAME_REQUIRED');
        const engine = ['cf', 'p2p', 'agora'].includes(data.engine) ? data.engine : 'agora';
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
        return json(res, {
          session: id,
          chatWebSocket: false,
          member,
          nickname,
          avatar,
          avatarBg,
          engine: rm.engine,
          locked: false,
          roomCode: code,
          members: activeMembers(rm.channel),
          profiles: activeProfiles(rm.channel),
          ...ticketForChannel(rm.channel, member, false),
        });
      }
      if (p === '/api/join') {
        const rawInvite = String(data.invite || '').trim();
        const codeCandidate = rawInvite.replace(/\s+/g, '');
        const isLegacy = rawInvite === invite;
        const rm = !isLegacy ? rooms.get(codeCandidate) : null;
        if (!isLegacy && !rm) fail(403, '邀请码无效或房间已过期', 'INVALID_INVITE');
        if (rm?.locked) fail(403, '房间已锁定，暂不接受新成员加入', 'ROOM_LOCKED');
        if (!keys) fail(503, '服务端尚未配置声网凭据', 'NOT_CONFIGURED');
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
        return json(res, {
          session: id,
          chatWebSocket: false,
          member,
          nickname,
          avatar,
          avatarBg,
          engine: rm?.engine || 'agora',
          locked: Boolean(rm?.locked),
          roomCode,
          members: activeMembers(targetChannel),
          profiles: activeProfiles(targetChannel),
          ...ticketForChannel(targetChannel, member, false),
        });
      }
      if (['/api/ticket', '/api/sample', '/api/leave', '/api/members', '/api/close', '/api/engine', '/api/lock', '/api/kick', '/api/moderate', '/api/chat/send', '/api/chat/history'].includes(p)) {
        const session = requireSession(req);
        if (session.roomCode && rooms.has(session.roomCode)) rooms.get(session.roomCode).seen = Date.now();
        if (p === '/api/engine') {
          if (session.member !== 1 || !session.roomCode || !rooms.has(session.roomCode)) fail(403, '仅房主可切换线路', 'FORBIDDEN');
          const nextEngine = ['cf', 'p2p', 'agora'].includes(data.engine) ? data.engine : '';
          if (!nextEngine) fail(400, '无效的线路类型', 'BAD_JSON');
          rooms.get(session.roomCode).engine = nextEngine;
          return json(res, { ok: true, engine: nextEngine });
        }
        if (p === '/api/lock') {
          if (session.member !== 1 || !session.roomCode || !rooms.has(session.roomCode)) fail(403, '仅房主可锁定或解锁房间', 'FORBIDDEN');
          const rm = rooms.get(session.roomCode);
          rm.locked = data.locked === undefined ? !rm.locked : Boolean(data.locked);
          return json(res, { ok: true, locked: rm.locked });
        }
        if (p === '/api/kick') {
          const rm = session.roomCode ? rooms.get(session.roomCode) : null;
          if (session.member !== 1 || !rm || rm.channel !== session.channel) fail(403, '仅房主可请出成员', 'FORBIDDEN');
          const rawUid = Number(data.uid);
          const targetMember = Number.isFinite(data.member) ? Number(data.member) : (Number.isFinite(rawUid) && rawUid > 0 ? Math.floor(rawUid / 2) : 0);
          if (!targetMember || targetMember === 1 || targetMember === session.member) fail(400, '无法请出该成员', 'BAD_JSON');
          for (const [sid, s] of sessions) {
            if (s.channel === session.channel && s.member === targetMember) sessions.delete(sid);
          }
          return json(res, { ok: true, member: targetMember });
        }
        if (p === '/api/moderate') {
          const rm = session.roomCode ? rooms.get(session.roomCode) : null;
          if (session.member !== 1 || !rm || rm.channel !== session.channel) fail(403, '仅房主可管理成员麦克风与收听权限', 'FORBIDDEN');
          const rawUid = Number(data.uid);
          const targetMember = Number.isFinite(data.member) ? Number(data.member) : (Number.isFinite(rawUid) && rawUid > 0 ? Math.floor(rawUid / 2) : 0);
          if (!targetMember || targetMember === 1 || targetMember === session.member) fail(400, '无法对该成员执行此操作', 'BAD_JSON');
          let targetSess = null;
          for (const s of sessions.values()) {
            if (s.channel === session.channel && s.member === targetMember) { targetSess = s; break; }
          }
          if (!targetSess) fail(404, '该成员已离开房间', 'NOT_FOUND');
          if (typeof data.serverMuted === 'boolean') targetSess.serverMuted = data.serverMuted;
          if (typeof data.serverDeafened === 'boolean') targetSess.serverDeafened = data.serverDeafened;
          return json(res, {
            ok: true,
            uid: targetMember * 2,
            serverMuted: Boolean(targetSess.serverMuted),
            serverDeafened: Boolean(targetSess.serverDeafened),
          });
        }
        if (p === '/api/ticket') return json(res, ticketForChannel(session.channel, session.member, data.screen === true));
        if (p === '/api/members') return json(res, { members: activeMembers(session.channel), profiles: activeProfiles(session.channel), locked: Boolean(rooms.get(session.roomCode)?.locked) });
        if (p === '/api/chat/history') return json(res, { messages: roomMessages.get(session.channel) || [] });
        if (p === '/api/chat/send') {
          const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
          if (!text) fail(400, '消息不能为空', 'BAD_JSON');
          return json(res, { ok: true, message: pushLocalMessage(session, text, null, data.reply) });
        }
        if (p === '/api/sample' && Date.now() - session.lastSample >= 1500) {
          sample(session.member, data); session.lastSample = Date.now();
        }
        if (p === '/api/close') {
          const rm = session.roomCode ? rooms.get(session.roomCode) : null;
          if (session.member !== 1 || !rm || rm.channel !== session.channel) fail(403, '仅房主可关闭房间', 'FORBIDDEN');
          for (const [sid, s] of sessions) if (s.channel === session.channel) sessions.delete(sid);
          rooms.delete(session.roomCode);
          clearLocalRoom(session.channel);
          return json(res, { ok: true, closed: true });
        }
        if (p === '/api/leave') {
          const token = req.headers.authorization?.replace(/^Bearer /, '') || '';
          sessions.delete(token);
          if (session.roomCode) {
            const hasOthers = [...sessions.values()].some(s => s.channel === session.channel);
            if (!hasOthers) {
              const rm = rooms.get(session.roomCode);
              if (rm?.channel === session.channel) rooms.delete(session.roomCode);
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
function listen(owner, port) {
  const server = http.createServer((req, res) => route(owner, req, res).catch(e => {
    if (!res.headersSent) {
      const code = e.status ? e.code : 'SERVER_ERROR';
      json(res, { error: e.status ? e.message : '服务器连接异常', code }, e.status || 500);
    } else res.destroy();
  }));
  return new Promise((ok, reject) => server.once('error', reject).listen(port, loopback, ok));
}
try {
  await Promise.all([listen(false, roomPort), listen(true, adminPort)]);
  console.log('房主管理页 ' + ownerOrigin);
  if (process.argv.includes('--tunnel')) startTunnel();
} catch (err) { console.error(err.message); process.exit(1); }
function shutdown() { closing = true; tunnel?.kill(); process.exit(0); }
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
