import { DurableObject } from 'cloudflare:workers';
import { randomBytes, randomInt } from 'node:crypto';
import tokens from 'agora-token';

const LIFETIME = 3600;
const SESSION_TTL = 3 * 60 * 1000;
const ROOM_TTL = 3 * 60 * 1000;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const CHUNK_BYTES = 900 * 1024; // ~900 KB per SQLite BLOB row (well under 2 MB limit)
const MAX_MESSAGES_PER_ROOM = 200;
const HEX32 = /^[a-f\d]{32}$/i;

function validKeys(id, cert) {
  return HEX32.test(id || '') && HEX32.test(cert || '');
}

function sanitizeNickname(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
}

function sanitizeFilename(value) {
  if (typeof value !== 'string') return 'file';
  const cleaned = value.replace(/[\u0000-\u001f\u007f\\/:*?"<>|]/g, '_').trim().slice(0, 120);
  return cleaned || 'file';
}

const PRESET_AVATAR_RE = /^preset:[a-z0-9_-]{1,24}$/;
const DATA_AVATAR_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/;
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const RANDOM_AVATAR_PRESETS = [
  'preset:pink',
  'preset:purple',
  'preset:blue',
  'preset:mint',
  'preset:peach',
  'preset:red',
];

function sanitizeAvatar(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48000) return '';
  if (PRESET_AVATAR_RE.test(trimmed) || DATA_AVATAR_RE.test(trimmed)) return trimmed;
  return '';
}

function sanitizeAvatarBg(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return HEX_COLOR_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(),
    },
  });
}

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export class RoomHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rooms (
        code TEXT PRIMARY KEY,
        channel TEXT NOT NULL,
        next_member INTEGER NOT NULL,
        engine TEXT NOT NULL DEFAULT 'agora',
        seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        channel TEXT NOT NULL,
        member INTEGER NOT NULL,
        nickname TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT '',
        avatar_bg TEXT NOT NULL DEFAULT '',
        seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        uid INTEGER NOT NULL,
        nickname TEXT NOT NULL,
        text TEXT NOT NULL,
        file_id TEXT,
        file_name TEXT,
        file_type TEXT,
        file_size INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS file_chunks (
        file_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        data BLOB NOT NULL,
        PRIMARY KEY (file_id, idx)
      );
    `);
    try { this.sql.exec("ALTER TABLE sessions ADD COLUMN avatar TEXT NOT NULL DEFAULT ''"); } catch {}
    try { this.sql.exec("ALTER TABLE sessions ADD COLUMN avatar_bg TEXT NOT NULL DEFAULT ''"); } catch {}
    try { this.sql.exec("ALTER TABLE rooms ADD COLUMN engine TEXT NOT NULL DEFAULT 'agora'"); } catch {}
    try { this.sql.exec("ALTER TABLE rooms ADD COLUMN locked INTEGER NOT NULL DEFAULT 0"); } catch {}
    try { this.sql.exec("ALTER TABLE sessions ADD COLUMN cf_session_id TEXT NOT NULL DEFAULT ''"); } catch {}
  }

  getConfig(key) {
    const row = this.sql.exec('SELECT value FROM config WHERE key = ?', key).toArray()[0];
    return row ? row.value : '';
  }

  setConfig(key, value) {
    this.sql.exec('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)', key, value);
  }

  setupStatus() {
    return {
      cfSfu: Boolean(this.resolveCfSfu()),
      cfTurn: Boolean(this.resolveCfTurn()),
      agora: Boolean(this.resolveKeys()),
    };
  }

  resolveCfSfu() {
    const id = this.getConfig('cf_sfu_id') || this.env.CF_SFU_APP_ID || '';
    const secret = this.getConfig('cf_sfu_secret') || this.env.CF_SFU_APP_SECRET || '';
    return id && secret ? { id, secret } : null;
  }

  resolveCfTurn() {
    const id = this.getConfig('cf_turn_id') || this.env.CF_TURN_KEY_ID || '';
    const secret = this.getConfig('cf_turn_secret') || this.env.CF_TURN_KEY_SECRET || '';
    return id && secret ? { id, secret } : null;
  }

  resolveKeys() {
    if (validKeys(this.env.AGORA_APP_ID, this.env.AGORA_APP_CERTIFICATE)) {
      return { id: this.env.AGORA_APP_ID, cert: this.env.AGORA_APP_CERTIFICATE };
    }
    const id = this.getConfig('agora_id');
    const cert = this.getConfig('agora_cert');
    if (validKeys(id, cert)) return { id, cert };
    return null;
  }

  deleteRoomData(roomCode) {
    const fileRows = this.sql.exec('SELECT id FROM files WHERE room_code = ?', roomCode).toArray();
    for (const f of fileRows) {
      this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', f.id);
    }
    this.sql.exec('DELETE FROM files WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM messages WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM sessions WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM rooms WHERE code = ?', roomCode);
    for (const ws of this.ctx.getWebSockets(roomCode)) {
      try { ws.close(1000, 'room-closed'); } catch {}
    }
  }

  cleanup(now) {
    this.sql.exec('DELETE FROM sessions WHERE seen < ?', now - SESSION_TTL);
    const expiredRooms = this.sql.exec('SELECT code FROM rooms WHERE seen < ?', now - ROOM_TTL).toArray();
    for (const rm of expiredRooms) {
      this.deleteRoomData(rm.code);
    }
  }

  activeMembers(channel) {
    const rows = this.sql.exec('SELECT member, nickname FROM sessions WHERE channel = ?', channel).toArray();
    const map = {};
    for (const r of rows) {
      if (r.nickname) map[r.member * 2] = r.nickname;
    }
    return map;
  }

  pickUniqueAvatar(channel) {
    const rows = this.sql.exec('SELECT avatar FROM sessions WHERE channel = ?', channel).toArray();
    const used = new Set(rows.map(r => r.avatar).filter(Boolean));
    const available = RANDOM_AVATAR_PRESETS.filter(p => !used.has(p));
    const pool = available.length ? available : RANDOM_AVATAR_PRESETS;
    return pool[randomInt(pool.length)];
  }

  activeProfiles(channel) {
    const rows = this.sql.exec('SELECT member, nickname, avatar, avatar_bg FROM sessions WHERE channel = ?', channel).toArray();
    const map = {};
    for (const r of rows) {
      if (r.nickname) {
        map[r.member * 2] = {
          name: r.nickname,
          avatar: r.avatar || '',
          bg: r.avatar_bg || '',
        };
      }
    }
    return map;
  }

  buildTicket(keys, channel, member, screen) {
    const uid = member * 2 + Number(screen);
    const token = tokens.RtcTokenBuilder.buildTokenWithUid(
      keys.id,
      keys.cert,
      channel,
      uid,
      tokens.RtcRole.PUBLISHER,
      LIFETIME,
      LIFETIME
    );
    return { uid, token, appId: keys.id, channel };
  }

  generateCode() {
    for (let i = 0; i < 40; i++) {
      const code = String(100000 + randomInt(900000));
      const exists = this.sql.exec('SELECT 1 FROM rooms WHERE code = ?', code).toArray()[0];
      if (!exists) return code;
    }
    return null;
  }

  recentMessages(roomCode) {
    const rows = this.sql.exec(
      `SELECT id, uid, nickname, text, file_id, file_name, file_type, file_size, created_at
       FROM messages WHERE room_code = ? ORDER BY created_at DESC LIMIT ?`,
      roomCode,
      MAX_MESSAGES_PER_ROOM
    ).toArray().reverse();
    return rows.map(r => ({
      id: r.id,
      uid: r.uid,
      nickname: r.nickname,
      text: r.text,
      file: r.file_id ? { id: r.file_id, name: r.file_name, type: r.file_type, size: r.file_size } : null,
      createdAt: r.created_at,
    }));
  }

  async alarm() {
    const now = Date.now();
    this.cleanup(now);
    const hasRooms = this.sql.exec('SELECT 1 FROM rooms LIMIT 1').toArray().length > 0;
    if (hasRooms) {
      try { await this.ctx.storage.setAlarm(now + 10 * 60 * 1000); } catch {}
    }
  }

  scheduleCleanupAlarm(now) {
    try {
      const p = this.ctx.storage.getAlarm().then(cur => {
        if (!cur) return this.ctx.storage.setAlarm(now + 10 * 60 * 1000);
      }).catch(() => {});
      this.ctx.waitUntil?.(p);
    } catch {}
  }

  sanitizeRtcTracks(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const slot of ['mic', 'screenVideo', 'screenAudio']) {
      const item = raw[slot];
      if (!item || typeof item !== 'object') continue;
      const clean = {};
      if (typeof item.trackName === 'string' && item.trackName) clean.trackName = item.trackName.slice(0, 96);
      if (typeof item.sessionId === 'string' && item.sessionId) clean.sessionId = item.sessionId.slice(0, 128);
      if (typeof item.trackId === 'string' && item.trackId) clean.trackId = item.trackId.slice(0, 96);
      if (Object.keys(clean).length) out[slot] = clean;
    }
    return out;
  }

  appendMessage(session, text, file = null) {
    const now = Date.now();
    const id = randomBytes(12).toString('base64url');
    const uid = session.member * 2;
    this.sql.exec(
      `INSERT INTO messages (id, room_code, uid, nickname, text, file_id, file_name, file_type, file_size, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      session.room_code,
      uid,
      session.nickname,
      text,
      file ? file.id : null,
      file ? file.name : null,
      file ? file.type : null,
      file ? file.size : null,
      now
    );
    const msg = {
      id,
      uid,
      nickname: session.nickname,
      text,
      file,
      createdAt: now,
    };
    const payload = JSON.stringify({ type: 'message', message: msg });
    for (const ws of this.ctx.getWebSockets(session.room_code)) {
      try { ws.send(payload); } catch {}
    }
    return msg;
  }

  getValidSession(token, now, touch = true) {
    if (!token) return null;
    const session = this.sql.exec('SELECT * FROM sessions WHERE id = ?', token).toArray()[0];
    if (!session || now - session.seen > SESSION_TTL) return null;
    if (touch && now - Number(session.seen || 0) >= 15000) {
      this.sql.exec('UPDATE sessions SET seen = ? WHERE id = ?', now, token);
      this.sql.exec('UPDATE rooms SET seen = ? WHERE code = ?', now, session.room_code);
    }
    return session;
  }

  broadcastWatchers(roomCode, excludeWs = null) {
    const map = {};
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const m = sock.deserializeAttachment();
      if (m?.uid && m?.watching) map[m.uid] = m.watching;
    }
    const payload = JSON.stringify({ type: 'watchers', watchers: map });
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      try { sock.send(payload); } catch {}
    }
  }

  broadcastRtcPeers(roomCode, excludeWs = null) {
    const peers = [];
    const seen = new Set();
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const m = sock.deserializeAttachment();
      if (m?.uid && m?.rtcOnline && !seen.has(m.uid)) {
        seen.add(m.uid);
        peers.push({
          uid: m.uid,
          cfSessionId: m.cfSessionId || '',
          tracks: m.tracks || {},
        });
      }
    }
    const payload = JSON.stringify({ type: 'rtc-peers', peers });
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      try { sock.send(payload); } catch {}
    }
  }

  broadcastRcHosts(roomCode, excludeWs = null) {
    const hosts = [];
    const acHosts = [];
    const drawOffHosts = [];
    const seen = new Set();
    const seenAc = new Set();
    const seenDrawOff = new Set();
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const m = sock.deserializeAttachment();
      if (m?.uid && m?.rcReady && !seen.has(m.uid)) {
        seen.add(m.uid);
        hosts.push(m.uid);
      }
      if (m?.uid && m?.acProtected && !seenAc.has(m.uid)) {
        seenAc.add(m.uid);
        acHosts.push(m.uid);
      }
      if (m?.uid && m?.drawDisabled && !seenDrawOff.has(m.uid)) {
        seenDrawOff.add(m.uid);
        drawOffHosts.push(m.uid);
      }
    }
    const payload = JSON.stringify({ type: 'rc-hosts', hosts, acHosts, drawOffHosts });
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      try { sock.send(payload); } catch {}
    }
  }

  async webSocketMessage(ws, raw) {
    const meta = ws.deserializeAttachment();
    if (!meta?.token) return;
    const rawLen = typeof raw === 'string' ? raw.length : (raw?.byteLength || 0);
    if (rawLen > 65536) return;
    const now = Date.now();
    const session = this.getValidSession(meta.token, now);
    if (!session) {
      try { ws.close(4001, 'session-expired'); } catch {}
      return;
    }
    let data;
    try { data = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return; }
    if (data?.type === 'ping') {
      try { ws.send('{"type":"pong"}'); } catch {}
      return;
    }
    if (data?.type === 'watching') {
      const target = Number(data.targetUid);
      const nextWatch = Number.isFinite(target) && target > 0 ? target : 0;
      ws.serializeAttachment({ ...meta, uid: session.member * 2, watching: nextWatch });
      this.broadcastWatchers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-join') {
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: typeof data.cfSessionId === 'string' ? data.cfSessionId.slice(0, 128) : (meta.cfSessionId || ''),
        tracks: data.tracks && typeof data.tracks === 'object' ? this.sanitizeRtcTracks(data.tracks) : this.sanitizeRtcTracks(meta.tracks),
      });
      this.broadcastRtcPeers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-tracks') {
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: typeof data.cfSessionId === 'string' ? data.cfSessionId.slice(0, 128) : (meta.cfSessionId || ''),
        tracks: this.sanitizeRtcTracks(data.tracks),
      });
      this.broadcastRtcPeers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-signal') {
      const toUid = Number(data.toUid);
      if (!Number.isFinite(toUid) || !data.signal) return;
      const msg = JSON.stringify({
        type: 'rtc-signal',
        fromUid: session.member * 2,
        signal: data.signal,
      });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        const sm = sock.deserializeAttachment();
        if (sm?.uid === toUid) {
          try { sock.send(msg); } catch {}
        }
      }
      return;
    }
    if (data?.type === 'rc-ready') {
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rcReady: Boolean(data.ready),
        acProtected: Boolean(data.acProtected),
        drawDisabled: Boolean(data.drawDisabled),
      });
      this.broadcastRcHosts(session.room_code);
      return;
    }
    if (
      data?.type === 'rc-request' ||
      data?.type === 'rc-response' ||
      data?.type === 'rc-revoke' ||
      data?.type === 'rc-input'
    ) {
      const toUid = Number(data.toUid);
      if (!Number.isFinite(toUid) || toUid <= 0) return;
      const out = {
        type: data.type,
        fromUid: session.member * 2,
        fromName: session.nickname,
      };
      if (data.type === 'rc-response') {
        out.accepted = Boolean(data.accepted);
        if (typeof data.reason === 'string') out.reason = data.reason.slice(0, 64);
      } else if (data.type === 'rc-revoke') {
        if (typeof data.reason === 'string') out.reason = data.reason.slice(0, 64);
      } else if (data.type === 'rc-input') {
        const evObj = (data.event && typeof data.event === 'object' && !Array.isArray(data.event))
          ? data.event
          : (data.ev && typeof data.ev === 'object' && !Array.isArray(data.ev) ? data.ev : null);
        if (!evObj || rawLen > 4096) return;
        out.event = evObj;
      }
      const msg = JSON.stringify(out);
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock.readyState !== 1) continue;
        const sm = sock.deserializeAttachment();
        if (sm?.uid === toUid) {
          try { sock.send(msg); } catch {}
        }
      }
      return;
    }
    if (data?.type === 'stage-draw') {
      const targetUid = Number(data.targetUid);
      if (!Number.isFinite(targetUid) || targetUid <= 0 || rawLen > 4096) return;
      const fromUid = session.member * 2;
      const sockets = this.ctx.getWebSockets(session.room_code);
      if (fromUid !== targetUid) {
        for (const sock of sockets) {
          if (sock.readyState !== 1) continue;
          const sm = sock.deserializeAttachment();
          if (sm?.uid === targetUid && sm?.drawDisabled) return;
        }
      }
      const pts = Array.isArray(data.points) ? data.points.slice(0, 64) : [];
      if (pts.length < 1) return;
      const cleanPts = [];
      for (const p of pts) {
        if (!Array.isArray(p) || p.length < 2) continue;
        const x = Number(p[0]);
        const y = Number(p[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          cleanPts.push([Math.max(0, Math.min(1, x)), Math.max(0, Math.min(1, y))]);
        }
      }
      if (cleanPts.length < 1) return;
      const strokeId = typeof data.strokeId === 'string' ? data.strokeId.slice(0, 48) : '';
      const out = JSON.stringify({
        type: 'stage-draw',
        fromUid,
        fromName: String(session.nickname || '').slice(0, 24),
        targetUid,
        strokeId,
        color: typeof data.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(data.color) ? data.color : '#c084fc',
        points: cleanPts,
      });
      for (const sock of sockets) {
        if (sock === ws || sock.readyState !== 1) continue;
        try { sock.send(out); } catch {}
      }
      return;
    }
    if (data?.type === 'send') {
      const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
      if (!text) return;
      this.appendMessage(session, text, null);
    }
  }

  broadcastRcPeerLeft(roomCode, uid, excludeWs = null) {
    if (!uid) return;
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (sm?.uid === uid) return;
    }
    const leftMsg = JSON.stringify({ type: 'rc-peer-left', uid });
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      try { sock.send(leftMsg); } catch {}
    }
  }

  webSocketClose(ws) {
    const meta = ws.deserializeAttachment();
    try { ws.serializeAttachment({ ...meta, rtcOnline: false, watching: 0, rcReady: false, acProtected: false, drawDisabled: false, tracks: {} }); } catch {}
    try { ws.close(); } catch {}
    if (meta?.roomCode) {
      this.broadcastWatchers(meta.roomCode, ws);
      if (meta?.rtcOnline) this.broadcastRtcPeers(meta.roomCode, ws);
      this.broadcastRcHosts(meta.roomCode, ws);
      if (meta?.uid) this.broadcastRcPeerLeft(meta.roomCode, meta.uid, ws);
    }
  }

  webSocketError(ws) {
    this.webSocketClose(ws);
  }

  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const url = new URL(request.url);
    const p = url.pathname;
    const now = Date.now();
    this.cleanup(now);
    this.scheduleCleanupAlarm(now);

    // WebSocket chat endpoint
    if (p === '/api/chat/ws') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const token = url.searchParams.get('token') || '';
      const session = this.getValidSession(token, now);
      if (!session) return new Response('Unauthorized', { status: 401 });
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [session.room_code]);
      server.serializeAttachment({ token, roomCode: session.room_code, uid: session.member * 2, watching: 0 });
      try {
        server.send(JSON.stringify({ type: 'history', messages: this.recentMessages(session.room_code) }));
      } catch {}
      this.broadcastWatchers(session.room_code);
      this.broadcastRcHosts(session.room_code);
      return new Response(null, { status: 101, webSocket: client });
    }

    // File download endpoint
    if (request.method === 'GET' && p.startsWith('/api/file/')) {
      const fileId = p.slice('/api/file/'.length);
      const token = url.searchParams.get('token') || request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return new Response('Unauthorized', { status: 401, headers: corsHeaders() });
      const meta = this.sql.exec('SELECT * FROM files WHERE id = ? AND room_code = ?', fileId, session.room_code).toArray()[0];
      if (!meta) return new Response('Not Found', { status: 404, headers: corsHeaders() });
      const chunks = this.sql.exec('SELECT data FROM file_chunks WHERE file_id = ? ORDER BY idx ASC', fileId).toArray();
      const parts = chunks.map(c => c.data instanceof ArrayBuffer ? new Uint8Array(c.data) : new Uint8Array(c.data.buffer || c.data));
      const total = parts.reduce((acc, a) => acc + a.byteLength, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const part of parts) {
        out.set(part, offset);
        offset += part.byteLength;
      }
      const isInlineImage = INLINE_IMAGE_TYPES.has(meta.mime) && url.searchParams.get('download') !== '1';
      const encodedName = encodeURIComponent(meta.name);
      const headers = new Headers({
        'Content-Type': isInlineImage ? meta.mime : 'application/octet-stream',
        'Content-Length': String(total),
        'Content-Disposition': `${isInlineImage ? 'inline' : 'attachment'}; filename*=UTF-8''${encodedName}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
        ...corsHeaders(),
      });
      if (!isInlineImage) headers.set('Content-Security-Policy', 'sandbox');
      return new Response(out, { status: 200, headers });
    }

    // Binary file upload endpoint
    if (request.method === 'POST' && p === '/api/upload') {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      const declaredLen = Number(request.headers.get('content-length') || 0);
      if (declaredLen > MAX_FILE_BYTES) {
        return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
      }
      const rawName = request.headers.get('x-file-name') || 'file';
      let decodedName = rawName;
      try { decodedName = decodeURIComponent(rawName); } catch {}
      const fileName = sanitizeFilename(decodedName);
      const mime = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength === 0) {
        return jsonResponse({ error: '文件为空', code: 'BAD_JSON' }, 400);
      }
      if (buf.byteLength > MAX_FILE_BYTES) {
        return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
      }
      const fileId = randomBytes(16).toString('base64url');
      this.sql.exec(
        'INSERT INTO files (id, room_code, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        fileId,
        session.room_code,
        fileName,
        mime,
        buf.byteLength,
        now
      );
      let idx = 0;
      for (let off = 0; off < buf.byteLength; off += CHUNK_BYTES) {
        const slice = buf.slice(off, Math.min(off + CHUNK_BYTES, buf.byteLength));
        this.sql.exec('INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)', fileId, idx++, slice);
      }
      const msg = this.appendMessage(session, '', { id: fileId, name: fileName, type: mime, size: buf.byteLength });
      return jsonResponse({ ok: true, message: msg });
    }

    if (p === '/api/setup' && request.method === 'GET') {
      return jsonResponse(this.setupStatus());
    }

    if (request.method !== 'POST') {
      return jsonResponse({ error: '没有这个页面', code: 'NOT_FOUND' }, 404);
    }

    if (!request.headers.get('content-type')?.startsWith('application/json')) {
      return jsonResponse({ error: '需要 JSON 请求', code: 'JSON_REQUIRED' }, 415);
    }

    let data;
    try {
      const text = await request.text();
      if (text.length > 65536) return jsonResponse({ error: '请求过长', code: 'PAYLOAD_TOO_LARGE' }, 413);
      data = JSON.parse(text);
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad');
    } catch {
      return jsonResponse({ error: '请求格式错误', code: 'BAD_JSON' }, 400);
    }

    if (p === '/api/setup') {
      if (data.clearCfSfu) {
        this.setConfig('cf_sfu_id', '');
        this.setConfig('cf_sfu_secret', '');
      } else if (data.cfSfuAppId || data.cfSfuAppSecret) {
        const sid = String(data.cfSfuAppId || '').trim();
        const ssec = String(data.cfSfuAppSecret || '').trim();
        if (!sid || !ssec) return jsonResponse({ error: '请同时填写 Cloudflare SFU App ID 与 Secret', code: 'BAD_JSON' }, 400);
        this.setConfig('cf_sfu_id', sid);
        this.setConfig('cf_sfu_secret', ssec);
      }
      if (data.clearCfTurn) {
        this.setConfig('cf_turn_id', '');
        this.setConfig('cf_turn_secret', '');
      } else if (data.cfTurnKeyId || data.cfTurnKeySecret) {
        const tid = String(data.cfTurnKeyId || '').trim();
        const tsec = String(data.cfTurnKeySecret || '').trim();
        if (!tid || !tsec) return jsonResponse({ error: '请同时填写 Cloudflare TURN Key ID 与 API Token', code: 'BAD_JSON' }, 400);
        this.setConfig('cf_turn_id', tid);
        this.setConfig('cf_turn_secret', tsec);
      }
      if (data.clearAgora) {
        this.setConfig('agora_id', '');
        this.setConfig('agora_cert', '');
      } else if (data.agoraAppId || data.agoraAppCert) {
        const aid = String(data.agoraAppId || '').trim();
        const acert = String(data.agoraAppCert || '').trim();
        if (!validKeys(aid, acert)) {
          return jsonResponse({ error: 'Agora App ID 和 App Certificate 各需 32 位十六进制字符', code: 'INVALID_KEYS' }, 400);
        }
        this.setConfig('agora_id', aid);
        this.setConfig('agora_cert', acert);
      }
      return jsonResponse({ ok: true, ...this.setupStatus() });
    }

    if (p === '/api/create') {
      const engine = ['cf', 'p2p', 'agora'].includes(data.engine) ? data.engine : 'cf';
      let keys = this.resolveKeys();
      if (engine === 'agora') {
        if (!keys && (data.appId || data.appCert)) {
          const appId = String(data.appId || '').trim();
          const appCert = String(data.appCert || '').trim();
          if (!validKeys(appId, appCert)) {
            return jsonResponse({ error: 'App ID 和 App Certificate 各需 32 位十六进制字符', code: 'INVALID_KEYS' }, 400);
          }
          this.setConfig('agora_id', appId);
          this.setConfig('agora_cert', appCert);
          keys = { id: appId, cert: appCert };
        }
        if (!keys) {
          return jsonResponse({ error: '服务端尚未配置声网凭据', code: 'NOT_CONFIGURED' }, 503);
        }
      }
      const nickname = sanitizeNickname(data.nickname);
      if (!nickname) {
        return jsonResponse({ error: '请先填写房间昵称', code: 'NICKNAME_REQUIRED' }, 400);
      }
      const customAv = sanitizeAvatar(data.avatar);
      const isCustom = customAv.startsWith('data:image/');
      const avatarBg = isCustom ? sanitizeAvatarBg(data.avatarBg) : '';
      const code = this.generateCode();
      if (!code) {
        return jsonResponse({ error: '服务器繁忙，请重试', code: 'SERVER_ERROR' }, 503);
      }
      const channel = 'tide_' + code + '_' + randomBytes(4).toString('hex');
      const avatar = isCustom ? customAv : this.pickUniqueAvatar(channel);
      const member = 1;
      this.sql.exec('INSERT INTO rooms (code, channel, next_member, engine, seen) VALUES (?, ?, ?, ?, ?)', code, channel, 2, engine, now);
      const sessionId = randomBytes(24).toString('base64url');
      this.sql.exec(
        'INSERT INTO sessions (id, room_code, channel, member, nickname, avatar, avatar_bg, seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        sessionId,
        code,
        channel,
        member,
        nickname,
        avatar,
        avatarBg,
        now
      );
      const ticket = engine === 'agora'
        ? this.buildTicket(keys, channel, member, false)
        : { uid: member * 2, token: '', appId: '', channel };
      return jsonResponse({
        session: sessionId,
        member,
        nickname,
        avatar,
        avatarBg,
        engine,
        roomCode: code,
        members: this.activeMembers(channel),
        profiles: this.activeProfiles(channel),
        ...ticket,
      });
    }

    if (p === '/api/join') {
      const code = String(data.invite || '').replace(/\s+/g, '');
      const rm = this.sql.exec('SELECT code, channel, next_member, engine, locked FROM rooms WHERE code = ?', code).toArray()[0];
      if (!rm) {
        return jsonResponse({ error: '邀请码无效或房间已过期', code: 'INVALID_INVITE' }, 403);
      }
      if (rm.locked) {
        return jsonResponse({ error: '房间已锁定，暂不接受新成员加入', code: 'ROOM_LOCKED' }, 403);
      }
      const engine = ['cf', 'p2p', 'agora'].includes(rm.engine) ? rm.engine : 'agora';
      const keys = engine === 'agora' ? this.resolveKeys() : null;
      if (engine === 'agora' && !keys) {
        return jsonResponse({ error: '服务端尚未配置声网凭据', code: 'NOT_CONFIGURED' }, 503);
      }
      const nickname = sanitizeNickname(data.nickname);
      if (!nickname) {
        return jsonResponse({ error: '请先填写房间昵称', code: 'NICKNAME_REQUIRED' }, 400);
      }
      const customAv = sanitizeAvatar(data.avatar);
      const isCustom = customAv.startsWith('data:image/');
      const avatar = isCustom ? customAv : this.pickUniqueAvatar(rm.channel);
      const avatarBg = isCustom ? sanitizeAvatarBg(data.avatarBg) : '';
      const member = rm.next_member;
      this.sql.exec('UPDATE rooms SET next_member = ?, seen = ? WHERE code = ?', member + 1, now, rm.code);
      const sessionId = randomBytes(24).toString('base64url');
      this.sql.exec(
        'INSERT INTO sessions (id, room_code, channel, member, nickname, avatar, avatar_bg, seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        sessionId,
        rm.code,
        rm.channel,
        member,
        nickname,
        avatar,
        avatarBg,
        now
      );
      const ticket = engine === 'agora'
        ? this.buildTicket(keys, rm.channel, member, false)
        : { uid: member * 2, token: '', appId: '', channel: rm.channel };
      return jsonResponse({
        session: sessionId,
        member,
        nickname,
        avatar,
        avatarBg,
        engine,
        locked: Boolean(rm.locked),
        roomCode: rm.code,
        members: this.activeMembers(rm.channel),
        profiles: this.activeProfiles(rm.channel),
        ...ticket,
      });
    }

    if (['/api/ticket', '/api/members', '/api/sample', '/api/leave', '/api/close', '/api/engine', '/api/lock', '/api/kick', '/api/chat/send', '/api/chat/history', '/api/rtc/ice', '/api/rtc/cf'].includes(p)) {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) {
        return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      }

      if (p === '/api/engine') {
        if (session.member !== 1) {
          return jsonResponse({ error: '仅房主可切换线路', code: 'FORBIDDEN' }, 403);
        }
        const nextEngine = ['cf', 'p2p', 'agora'].includes(data.engine) ? data.engine : '';
        if (!nextEngine) return jsonResponse({ error: '无效的线路类型', code: 'BAD_JSON' }, 400);
        if (nextEngine === 'agora' && !this.resolveKeys()) {
          return jsonResponse({ error: '服务端尚未配置声网凭据', code: 'NOT_CONFIGURED' }, 503);
        }
        this.sql.exec('UPDATE rooms SET engine = ?, seen = ? WHERE code = ?', nextEngine, now, session.room_code);
        const payload = JSON.stringify({ type: 'engine-changed', engine: nextEngine });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          try { sock.send(payload); } catch {}
        }
        return jsonResponse({ ok: true, engine: nextEngine });
      }

      if (p === '/api/rtc/ice') {
        const turnCfg = this.resolveCfTurn();
        const turnId = turnCfg?.id || '';
        const turnSecret = turnCfg?.secret || '';
        const fallback = { iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }] };
        if (!turnId || !turnSecret) return jsonResponse(fallback);
        try {
          const resp = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${turnId}/credentials/generate-ice-servers`, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${turnSecret}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ ttl: 86400 }),
          });
          if (!resp.ok) return jsonResponse(fallback);
          const body = await resp.json();
          if (body?.iceServers) {
            const servers = Array.isArray(body.iceServers) ? body.iceServers : [body.iceServers];
            return jsonResponse({ iceServers: servers });
          }
        } catch {}
        return jsonResponse(fallback);
      }

      if (p === '/api/rtc/cf') {
        const sfuCfg = this.resolveCfSfu();
        const appId = sfuCfg?.id || '';
        const appSecret = sfuCfg?.secret || '';
        if (!appId || !appSecret) {
          return jsonResponse({ error: 'Cloudflare SFU 未配置', code: 'NOT_CONFIGURED' }, 503);
        }
        const action = String(data.action || '');
        const sfuSessionId = String(data.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        let method = 'POST';
        let path = '';
        if (action === 'new') {
          method = 'POST';
          path = `/v1/apps/${appId}/sessions/new`;
        } else if (action === 'tracksNew' && sfuSessionId) {
          method = 'POST';
          path = `/v1/apps/${appId}/sessions/${sfuSessionId}/tracks/new`;
        } else if (action === 'renegotiate' && sfuSessionId) {
          method = 'PUT';
          path = `/v1/apps/${appId}/sessions/${sfuSessionId}/renegotiate`;
        } else if (action === 'tracksClose' && sfuSessionId) {
          method = 'PUT';
          path = `/v1/apps/${appId}/sessions/${sfuSessionId}/tracks/close`;
        } else {
          return jsonResponse({ error: '无效的 SFU 操作', code: 'BAD_JSON' }, 400);
        }
        // Cloudflare rejects an empty {} on sessions/new, so only forward a body
        // when the action actually carries a payload.
        const hasPayload = data.payload && typeof data.payload === 'object' && Object.keys(data.payload).length > 0;
        const upstream = await fetch(`https://rtc.live.cloudflare.com${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${appSecret}`,
            'Content-Type': 'application/json',
          },
          body: hasPayload ? JSON.stringify(data.payload) : undefined,
        });
        const text = await upstream.text();
        return new Response(text, {
          status: upstream.status,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() },
        });
      }

      if (p === '/api/ticket') {
        const keys = this.resolveKeys();
        if (!keys) return jsonResponse({ error: '服务端尚未配置声网凭据', code: 'NOT_CONFIGURED' }, 503);
        return jsonResponse(this.buildTicket(keys, session.channel, session.member, data.screen === true));
      }
      if (p === '/api/lock') {
        if (session.member !== 1) {
          return jsonResponse({ error: '仅房主可锁定或解锁房间', code: 'FORBIDDEN' }, 403);
        }
        const rm = this.sql.exec('SELECT locked FROM rooms WHERE code = ?', session.room_code).toArray()[0];
        const nextLocked = data.locked === undefined ? (rm?.locked ? 0 : 1) : (data.locked ? 1 : 0);
        this.sql.exec('UPDATE rooms SET locked = ?, seen = ? WHERE code = ?', nextLocked, now, session.room_code);
        const payload = JSON.stringify({ type: 'room-locked', locked: Boolean(nextLocked) });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          try { sock.send(payload); } catch {}
        }
        return jsonResponse({ ok: true, locked: Boolean(nextLocked) });
      }
      if (p === '/api/kick') {
        if (session.member !== 1) {
          return jsonResponse({ error: '仅房主可请出成员', code: 'FORBIDDEN' }, 403);
        }
        const rawUid = Number(data.uid);
        const targetMember = Number.isFinite(data.member)
          ? Number(data.member)
          : (Number.isFinite(rawUid) && rawUid > 0 ? Math.floor(rawUid / 2) : 0);
        if (!targetMember || targetMember === 1 || targetMember === session.member) {
          return jsonResponse({ error: '无法请出该成员', code: 'BAD_JSON' }, 400);
        }
        const targetUid = targetMember * 2;
        this.sql.exec('DELETE FROM sessions WHERE room_code = ? AND member = ?', session.room_code, targetMember);
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment();
          if (sm?.uid === targetUid) {
            try { sock.serializeAttachment({ ...sm, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, watching: 0, tracks: {} }); } catch {}
            try { sock.send(JSON.stringify({ type: 'kicked' })); } catch {}
            try { sock.close(4003, 'kicked'); } catch {}
          }
        }
        this.broadcastWatchers(session.room_code);
        this.broadcastRtcPeers(session.room_code);
        this.broadcastRcHosts(session.room_code);
        this.broadcastRcPeerLeft(session.room_code, targetUid);
        return jsonResponse({ ok: true, member: targetMember });
      }
      if (p === '/api/members') {
        const rm = this.sql.exec('SELECT locked FROM rooms WHERE code = ?', session.room_code).toArray()[0];
        return jsonResponse({
          members: this.activeMembers(session.channel),
          profiles: this.activeProfiles(session.channel),
          locked: Boolean(rm?.locked),
        });
      }
      if (p === '/api/chat/history') {
        return jsonResponse({ messages: this.recentMessages(session.room_code) });
      }
      if (p === '/api/chat/send') {
        const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
        if (!text) return jsonResponse({ error: '消息不能为空', code: 'BAD_JSON' }, 400);
        const msg = this.appendMessage(session, text, null);
        return jsonResponse({ ok: true, message: msg });
      }
      if (p === '/api/close') {
        if (session.member !== 1) {
          return jsonResponse({ error: '仅房主可关闭房间', code: 'FORBIDDEN' }, 403);
        }
        this.deleteRoomData(session.room_code);
        return jsonResponse({ ok: true, closed: true });
      }
      if (p === '/api/leave') {
        this.sql.exec('DELETE FROM sessions WHERE id = ?', token);
        const selfUid = session.member * 2;
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment();
          if (sm?.uid === selfUid) {
            try { sock.serializeAttachment({ ...sm, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, watching: 0, tracks: {} }); } catch {}
            try { sock.close(1000, 'left'); } catch {}
          }
        }
        const remaining = this.sql.exec('SELECT 1 FROM sessions WHERE room_code = ? LIMIT 1', session.room_code).toArray().length;
        if (remaining === 0) {
          this.deleteRoomData(session.room_code);
        } else {
          this.broadcastWatchers(session.room_code);
          this.broadcastRtcPeers(session.room_code);
          this.broadcastRcHosts(session.room_code);
          this.broadcastRcPeerLeft(session.room_code, selfUid);
        }
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: '没有这个页面', code: 'NOT_FOUND' }, 404);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      const id = env.ROOM_HUB.idFromName('global');
      const stub = env.ROOM_HUB.get(id);
      return stub.fetch(request);
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    if (url.pathname === '/sdk.js') {
      const cdnUrls = [
        'https://cdn.jsdelivr.net/npm/agora-rtc-sdk-ng@4.24.10/AgoraRTC_N-production.js',
        'https://unpkg.com/agora-rtc-sdk-ng@4.24.10/AgoraRTC_N-production.js',
      ];
      for (const cdn of cdnUrls) {
        const upstream = await fetch(cdn, { cf: { cacheEverything: true, cacheTtl: 31536000 } });
        if (upstream.ok) {
          return new Response(upstream.body, {
            status: 200,
            headers: {
              'Content-Type': 'application/javascript; charset=utf-8',
              'Cache-Control': 'public, max-age=31536000, immutable',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }
      }
      return new Response('SDK unavailable', { status: 502 });
    }

    if (url.pathname === '/owner.html' || url.pathname === '/owner.js') {
      return new Response('Not Found', { status: 404 });
    }

    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    if (url.pathname === '/' || url.pathname.endsWith('.js') || url.pathname.endsWith('.css') || url.pathname.endsWith('.html')) {
      headers.set('Cache-Control', 'no-cache');
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
