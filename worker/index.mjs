import { DurableObject } from 'cloudflare:workers';
import { randomBytes, randomInt } from 'node:crypto';
import tokens from 'agora-token';

const LIFETIME = 3600;
const SESSION_TTL = 3 * 60 * 1000;
const ROOM_TTL = 3 * 60 * 1000;
const WS_HEARTBEAT_TTL = 65 * 1000; // 65s WS heartbeat timeout (tolerant of mobile/background timer throttling)
const CLIENT_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_ROOM_FILE_BYTES = 50 * 1024 * 1024; // 50 MB total storage quota per room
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
  'preset:indigo',
  'preset:sage',
  'preset:berry',
  'preset:lemon',
  'preset:coral',
  'preset:silver',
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

function sanitizeClientId(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return CLIENT_ID_RE.test(trimmed) ? trimmed : '';
}

function sanitizeReply(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = (v, max) => String(v || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  const id = clean(raw.id, 64);
  const nickname = clean(raw.nickname, 32);
  const text = clean(raw.text, 160);
  const fileName = clean(raw.fileName, 64);
  if (!nickname && !text && !fileName) return null;
  return { id, nickname, text, ...(fileName ? { fileName } : {}) };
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
    this.ensureColumn('sessions', 'avatar', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('sessions', 'avatar_bg', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('rooms', 'engine', "TEXT NOT NULL DEFAULT 'agora'");
    this.ensureColumn('rooms', 'locked', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('rooms', 'host_member', 'INTEGER NOT NULL DEFAULT 1');
    this.ensureColumn('sessions', 'cf_session_id', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('sessions', 'draw_disabled', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'client_id', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('sessions', 'server_muted', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('sessions', 'server_deafened', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('messages', 'reply_json', "TEXT NOT NULL DEFAULT ''");
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS idx_messages_room_created ON messages(room_code, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_sessions_room_member ON sessions(room_code, member);
      CREATE INDEX IF NOT EXISTS idx_sessions_channel ON sessions(channel);
      CREATE INDEX IF NOT EXISTS idx_sessions_seen ON sessions(seen);
      CREATE INDEX IF NOT EXISTS idx_sessions_room_client ON sessions(room_code, client_id);
      CREATE INDEX IF NOT EXISTS idx_sessions_room_cfsid ON sessions(room_code, cf_session_id);
      CREATE INDEX IF NOT EXISTS idx_files_room ON files(room_code);
      CREATE INDEX IF NOT EXISTS idx_rooms_seen ON rooms(seen);
    `);
    this.chatRate = new Map();
    this.drawRate = new Map();
    this.pinFails = new Map();
    this.lastCleanupAt = 0;
    this.alarmScheduled = false;
  }

  allowRate(map, key, limit, windowMs, now) {
    if (map.size > 512) {
      for (const [k, arr] of map) {
        if (!arr.length || now - arr[arr.length - 1] > windowMs) map.delete(k);
      }
    }
    const cutoff = now - windowMs;
    const list = (map.get(key) || []).filter(ts => ts > cutoff);
    if (list.length >= limit) {
      map.set(key, list);
      return false;
    }
    list.push(now);
    map.set(key, list);
    return true;
  }

  // Idempotent SQLite column migration using PRAGMA table_info so existing DO databases upgrade safely.
  ensureColumn(table, column, definition) {
    const cols = this.sql.exec(`PRAGMA table_info(${table})`).toArray();
    if (!cols.some(c => c.name === column)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  getRoomHostMember(roomCode) {
    const rm = this.sql.exec('SELECT host_member FROM rooms WHERE code = ?', roomCode).toArray()[0];
    return Number(rm?.host_member || 1);
  }

  isRoomHost(session) {
    return Number(session.member) === this.getRoomHostMember(session.room_code);
  }

  ensureRoomHost(roomCode) {
    const rm = this.sql.exec('SELECT host_member FROM rooms WHERE code = ?', roomCode).toArray()[0];
    if (!rm) return;
    const curHost = Number(rm.host_member || 1);
    const stillHere = this.sql.exec(
      'SELECT 1 FROM sessions WHERE room_code = ? AND member = ? LIMIT 1',
      roomCode,
      curHost
    ).toArray().length > 0;
    if (stillHere) return;
    const nextRow = this.sql.exec(
      'SELECT MIN(member) AS nextHost FROM sessions WHERE room_code = ?',
      roomCode
    ).toArray()[0];
    const nextHost = Number(nextRow?.nextHost || 0);
    if (!nextHost) return;
    this.sql.exec('UPDATE rooms SET host_member = ? WHERE code = ?', nextHost, roomCode);
    this.sql.exec('UPDATE sessions SET server_muted = 0, server_deafened = 0 WHERE room_code = ? AND member = ?', roomCode, nextHost);
    const payload = JSON.stringify({ type: 'host-changed', hostMember: nextHost });
    const modPayload = JSON.stringify({ type: 'member-moderated', uid: nextHost * 2, serverMuted: false, serverDeafened: false });
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock.readyState !== 1) continue;
      try { sock.send(payload); } catch {}
      try { sock.send(modPayload); } catch {}
    }
  }

  getConfig(key) {
    const row = this.sql.exec('SELECT value FROM config WHERE key = ?', key).toArray()[0];
    return row ? row.value : '';
  }

  setConfig(key, value) {
    this.sql.exec('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)', key, value);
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
    this.sql.exec('DELETE FROM file_chunks WHERE file_id IN (SELECT id FROM files WHERE room_code = ?)', roomCode);
    this.sql.exec('DELETE FROM files WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM messages WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM sessions WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM rooms WHERE code = ?', roomCode);
    for (const ws of this.ctx.getWebSockets(roomCode)) {
      try { ws.send(JSON.stringify({ type: 'room-closed' })); } catch {}
      try { ws.close(1000, 'room-closed'); } catch {}
    }
  }

  cleanup(now) {
    const expiredSessions = this.sql.exec(
      'SELECT id, room_code, member, cf_session_id FROM sessions WHERE seen < ?',
      now - SESSION_TTL
    ).toArray();
    if (expiredSessions.length) {
      this.sql.exec('DELETE FROM sessions WHERE seen < ?', now - SESSION_TTL);
      const affectedRooms = new Map();
      for (const s of expiredSessions) {
        if (s.cf_session_id) this.closeCfSfuSessionAsync(s.cf_session_id);
        const uid = Number(s.member) * 2;
        if (!affectedRooms.has(s.room_code)) affectedRooms.set(s.room_code, new Set());
        affectedRooms.get(s.room_code).add(uid);
        this.clearRcReferencesToPeer(s.room_code, uid);
        for (const sock of this.ctx.getWebSockets(s.room_code)) {
          const sm = sock.deserializeAttachment();
          if (sm?.token === s.id) {
            try { sock.serializeAttachment({ ...sm, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, rcPendingFrom: 0, rcGrantedTo: 0, watching: 0, tracks: {} }); } catch {}
            try { sock.close(4001, 'session-expired'); } catch {}
          }
        }
      }
      for (const [roomCode, uids] of affectedRooms.entries()) {
        const remaining = this.sql.exec('SELECT 1 FROM sessions WHERE room_code = ? LIMIT 1', roomCode).toArray().length;
        if (remaining === 0) {
          this.deleteRoomData(roomCode);
        } else {
          this.ensureRoomHost(roomCode);
          this.broadcastWatchers(roomCode);
          this.broadcastRtcPeers(roomCode);
          this.broadcastRcHosts(roomCode);
          for (const uid of uids) this.broadcastRcPeerLeft(roomCode, uid);
        }
      }
    }
    const expiredRooms = this.sql.exec('SELECT code FROM rooms WHERE seen < ?', now - ROOM_TTL).toArray();
    for (const rm of expiredRooms) {
      this.deleteRoomData(rm.code);
    }
    // Prune half-open zombie WebSockets whose heartbeat exceeded 65s across active rooms.
    const activeRooms = this.sql.exec('SELECT code FROM rooms').toArray();
    for (const rm of activeRooms) {
      this.pruneStaleSockets(rm.code, now);
    }
  }

  pruneStaleSockets(roomCode, now = Date.now(), excludeWs = null) {
    if (!roomCode) return;
    const evictedUids = [];
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (!sm) continue;
      const lastHb = Number(sm.hb || 0);
      if (lastHb > 0 && now - lastHb > WS_HEARTBEAT_TTL) {
        let cfSid = String(sm.cfSessionId || '');
        if (!cfSid && sm.token) {
          const srow = this.sql.exec('SELECT cf_session_id FROM sessions WHERE id = ? LIMIT 1', sm.token).toArray()[0];
          if (srow?.cf_session_id) cfSid = String(srow.cf_session_id);
        }
        if (cfSid) this.closeCfSfuSessionAsync(cfSid);
        try {
          sock.serializeAttachment({
            ...sm,
            rtcOnline: false,
            rcReady: false,
            acProtected: false,
            drawDisabled: false,
            rcPendingFrom: 0,
            rcGrantedTo: 0,
            watching: 0,
            tracks: {},
            hb: 0,
          });
        } catch {}
        try { sock.close(4008, 'heartbeat-timeout'); } catch {}
        if (sm.uid) {
          this.clearRcReferencesToPeer(roomCode, sm.uid, sock);
          evictedUids.push(sm.uid);
        }
      }
    }
    if (evictedUids.length) {
      this.broadcastWatchers(roomCode);
      this.broadcastRtcPeers(roomCode);
      this.broadcastRcHosts(roomCode);
      for (const uid of evictedUids) this.broadcastRcPeerLeft(roomCode, uid);
    }
  }

  onlineSessionTokensForRoom(roomCode) {
    const tokens = new Set();
    if (!roomCode) return tokens;
    const now = Date.now();
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      const lastHb = Number(sm?.hb || 0);
      if (lastHb > 0 && now - lastHb > WS_HEARTBEAT_TTL) continue;
      if (sm?.token) tokens.add(sm.token);
    }
    return tokens;
  }

  activeMembers(channel) {
    const rows = this.sql.exec('SELECT id, room_code, member, nickname, seen FROM sessions WHERE channel = ?', channel).toArray();
    if (!rows.length) return {};
    const now = Date.now();
    const online = this.onlineSessionTokensForRoom(rows[0].room_code);
    const map = {};
    for (const r of rows) {
      // Keep members with a live WS or recent HTTP activity (<30s) to filter out abrupt-disconnect ghosts without deleting rows.
      if (r.nickname && (online.has(r.id) || now - Number(r.seen || 0) < 30000)) {
        map[r.member * 2] = r.nickname;
      }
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
    const rows = this.sql.exec('SELECT id, room_code, member, nickname, avatar, avatar_bg, server_muted, server_deafened, seen FROM sessions WHERE channel = ?', channel).toArray();
    if (!rows.length) return {};
    const now = Date.now();
    const online = this.onlineSessionTokensForRoom(rows[0].room_code);
    const map = {};
    for (const r of rows) {
      if (r.nickname && (online.has(r.id) || now - Number(r.seen || 0) < 30000)) {
        map[r.member * 2] = {
          name: r.nickname,
          avatar: r.avatar || '',
          bg: r.avatar_bg || '',
          serverMuted: Boolean(r.server_muted),
          serverDeafened: Boolean(r.server_deafened),
        };
      }
    }
    return map;
  }

  buildTicket(keys, channel, member, screen, watchOnly = false) {
    const uid = watchOnly ? (100000000 + member * 2) : (member * 2 + Number(screen));
    const role = watchOnly ? tokens.RtcRole.SUBSCRIBER : tokens.RtcRole.PUBLISHER;
    const token = tokens.RtcTokenBuilder.buildTokenWithUid(
      keys.id,
      keys.cert,
      channel,
      uid,
      role,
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
      `SELECT id, uid, nickname, text, file_id, file_name, file_type, file_size, reply_json, created_at
       FROM messages WHERE room_code = ? ORDER BY created_at DESC LIMIT ?`,
      roomCode,
      MAX_MESSAGES_PER_ROOM
    ).toArray().reverse();
    return rows.map(r => {
      let reply = null;
      if (r.reply_json) {
        try { reply = sanitizeReply(JSON.parse(r.reply_json)); } catch {}
      }
      return {
        id: r.id,
        uid: r.uid,
        nickname: r.nickname,
        text: r.text,
        file: r.file_id ? { id: r.file_id, name: r.file_name, type: r.file_type, size: r.file_size } : null,
        ...(reply ? { reply } : {}),
        createdAt: r.created_at,
      };
    });
  }

  async alarm() {
    this.alarmScheduled = false;
    const now = Date.now();
    this.lastCleanupAt = now;
    this.cleanup(now);
    const hasRooms = this.sql.exec('SELECT 1 FROM rooms LIMIT 1').toArray().length > 0;
    if (hasRooms) {
      try {
        await this.ctx.storage.setAlarm(now + 60 * 1000);
        this.alarmScheduled = true;
      } catch {}
    }
  }

  scheduleCleanupAlarm(now) {
    if (this.alarmScheduled) return;
    this.alarmScheduled = true;
    try {
      const p = this.ctx.storage.getAlarm().then(cur => {
        if (!cur) return this.ctx.storage.setAlarm(now + 60 * 1000);
      }).catch(() => { this.alarmScheduled = false; });
      this.ctx.waitUntil?.(p);
    } catch {
      this.alarmScheduled = false;
    }
  }

  sanitizeRtcTracks(raw, forcedSessionId = '') {
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const slot of ['mic', 'screenVideo', 'screenAudio']) {
      const item = raw[slot];
      if (!item || typeof item !== 'object') continue;
      const clean = {};
      if (typeof item.trackName === 'string' && item.trackName) clean.trackName = item.trackName.slice(0, 96);
      // Force server-owned cf_session_id so clients cannot spoof another peer's SFU session.
      if (forcedSessionId && (item.sessionId || item.trackName)) clean.sessionId = forcedSessionId.slice(0, 128);
      if (typeof item.trackId === 'string' && item.trackId) clean.trackId = item.trackId.slice(0, 96);
      if (Object.keys(clean).length) out[slot] = clean;
    }
    return out;
  }

  sanitizeRcInputEvent(evObj) {
    if (!evObj || typeof evObj !== 'object' || Array.isArray(evObj)) return null;
    const kind = String(evObj.kind || '');
    if (!['move', 'down', 'up', 'wheel', 'keydown', 'keyup', 'text', 'releaseAll'].includes(kind)) return null;
    const clean = { kind };
    if (kind === 'move' || kind === 'down' || kind === 'up' || kind === 'wheel') {
      const x = Number(evObj.x);
      const y = Number(evObj.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      clean.x = Math.max(0, Math.min(1, x));
      clean.y = Math.max(0, Math.min(1, y));
    }
    if (kind === 'down' || kind === 'up') {
      const btnNum = Number(evObj.btn);
      if (Number.isInteger(btnNum) && btnNum >= 0 && btnNum <= 2) clean.btn = btnNum;
      else clean.button = ['left', 'right', 'middle'].includes(evObj.button) ? evObj.button : 'left';
    }
    if (kind === 'wheel') {
      const dx = Number(evObj.dx || 0);
      const dy = Number(evObj.dy || 0);
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
      clean.dx = Math.max(-2400, Math.min(2400, Math.round(dx)));
      clean.dy = Math.max(-2400, Math.min(2400, Math.round(dy)));
    }
    if (kind === 'keydown' || kind === 'keyup') {
      const vk = Number(evObj.vk);
      if (!Number.isInteger(vk) || vk < 1 || vk > 254) return null;
      clean.vk = vk;
    }
    if (kind === 'text') {
      if (typeof evObj.text !== 'string' || !evObj.text) return null;
      clean.text = evObj.text.slice(0, 64);
    }
    return clean;
  }

  clearRcReferencesToPeer(roomCode, peerUid, excludeWs = null) {
    if (!peerUid) return;
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (sm && (sm.rcPendingFrom === peerUid || sm.rcGrantedTo === peerUid)) {
        try {
          sock.serializeAttachment({
            ...sm,
            rcPendingFrom: sm.rcPendingFrom === peerUid ? 0 : (sm.rcPendingFrom || 0),
            rcGrantedTo: sm.rcGrantedTo === peerUid ? 0 : (sm.rcGrantedTo || 0),
          });
        } catch {}
      }
    }
  }

  closeCfSfuSessionAsync(cfSid) {
    const appId = this.env.CF_SFU_APP_ID || '';
    const appSecret = this.env.CF_SFU_APP_SECRET || '';
    const cleanSid = String(cfSid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!appId || !appSecret || !cleanSid) return;
    const job = (async () => {
      try {
        const infoResp = await fetch(`https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/${cleanSid}`, {
          method: 'GET',
          headers: { Authorization: `Bearer ${appSecret}` },
        });
        if (!infoResp.ok) return;
        const info = await infoResp.json();
        const mids = Array.isArray(info?.tracks)
          ? info.tracks.map(t => t?.mid).filter(m => typeof m === 'string' && m)
          : [];
        if (!mids.length) return;
        await fetch(`https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/${cleanSid}/tracks/close`, {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${appSecret}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ tracks: mids.map(mid => ({ mid })), force: true }),
        });
      } catch {}
    })();
    try { this.ctx.waitUntil(job); } catch {}
  }

  appendMessage(session, text, file = null, reply = null) {
    const now = Date.now();
    const id = randomBytes(12).toString('base64url');
    const uid = session.member * 2;
    const cleanReply = sanitizeReply(reply);
    this.sql.exec(
      `INSERT INTO messages (id, room_code, uid, nickname, text, file_id, file_name, file_type, file_size, reply_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      session.room_code,
      uid,
      session.nickname,
      text,
      file ? file.id : null,
      file ? file.name : null,
      file ? file.type : null,
      file ? file.size : null,
      cleanReply ? JSON.stringify(cleanReply) : '',
      now
    );
    this.sql.exec(
      `DELETE FROM messages WHERE room_code = ? AND created_at < COALESCE((
        SELECT created_at FROM messages WHERE room_code = ? ORDER BY created_at DESC LIMIT 1 OFFSET ?
      ), -1)`,
      session.room_code,
      session.room_code,
      MAX_MESSAGES_PER_ROOM - 1
    );
    const msg = {
      id,
      uid,
      nickname: session.nickname,
      text,
      file,
      ...(cleanReply ? { reply: cleanReply } : {}),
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
    const now = Date.now();
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const m = sock.deserializeAttachment();
      const lastHb = Number(m?.hb || 0);
      if (lastHb > 0 && now - lastHb > WS_HEARTBEAT_TTL) continue;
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
      try { ws.serializeAttachment({ ...meta, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, rcPendingFrom: 0, rcGrantedTo: 0, watching: 0, tracks: {} }); } catch {}
      try { ws.close(4001, 'session-expired'); } catch {}
      if (meta?.roomCode) {
        if (meta?.uid) this.clearRcReferencesToPeer(meta.roomCode, meta.uid, ws);
        this.broadcastWatchers(meta.roomCode, ws);
        this.broadcastRtcPeers(meta.roomCode, ws);
        this.broadcastRcHosts(meta.roomCode, ws);
        if (meta?.uid) this.broadcastRcPeerLeft(meta.roomCode, meta.uid, ws);
      }
      return;
    }
    let data;
    try { data = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch { return; }
    // Refresh WS heartbeat timestamp (throttled to 10s so 60Hz rc-input/stage-draw never thrash Hibernation storage).
    const prevHb = Number(meta.hb || 0);
    const needHbPersist = now - prevHb >= 10000;
    meta.hb = now;
    const isSelfSerializing = data?.type === 'watching' || data?.type === 'rtc-join' || data?.type === 'rtc-tracks' || data?.type === 'rc-ready';
    if (needHbPersist && !isSelfSerializing) {
      try { ws.serializeAttachment(meta); } catch {}
    }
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
      const ownedCfSid = String(session.cf_session_id || '').slice(0, 128);
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: ownedCfSid,
        tracks: data.tracks && typeof data.tracks === 'object'
          ? this.sanitizeRtcTracks(data.tracks, ownedCfSid)
          : this.sanitizeRtcTracks(meta.tracks, ownedCfSid),
      });
      this.broadcastRtcPeers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-tracks') {
      const ownedCfSid = String(session.cf_session_id || '').slice(0, 128);
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: ownedCfSid,
        tracks: this.sanitizeRtcTracks(data.tracks, ownedCfSid),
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
      const ready = Boolean(data.ready) && !Boolean(data.acProtected);
      const drawDisabled = Boolean(data.drawDisabled);
      // Persist draw_disabled in SQLite so viewers cannot bypass it during streamer WS reconnects.
      try { this.sql.exec('UPDATE sessions SET draw_disabled = ? WHERE id = ?', drawDisabled ? 1 : 0, meta.token); } catch {}
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rcReady: ready,
        acProtected: Boolean(data.acProtected),
        drawDisabled,
        // Clear any pending/granted RC session if host disables RC or anti-cheat triggers.
        rcPendingFrom: ready ? (meta.rcPendingFrom || 0) : 0,
        rcGrantedTo: ready ? (meta.rcGrantedTo || 0) : 0,
      });
      this.broadcastRcHosts(session.room_code);
      return;
    }
    if (['rc-request', 'rc-response', 'rc-revoke', 'rc-input'].includes(data?.type)) {
      const toUid = Number(data.toUid);
      const fromUid = session.member * 2;
      if (!Number.isFinite(toUid) || toUid <= 0 || toUid === fromUid) return;
      const sockets = this.ctx.getWebSockets(session.room_code);
      const targetSocks = [];
      for (const sock of sockets) {
        if (sock.readyState !== 1) continue;
        const sm = sock.deserializeAttachment();
        if (sm?.uid === toUid) targetSocks.push({ sock, sm });
      }
      if (!targetSocks.length) return;

      if (data.type === 'rc-request') {
        const readyHost = targetSocks.find(t => t.sm?.rcReady && !t.sm?.acProtected);
        if (!readyHost) {
          const isAc = targetSocks.some(t => t.sm?.acProtected);
          try {
            ws.send(JSON.stringify({
              type: 'rc-response',
              fromUid: toUid,
              fromName: '',
              accepted: false,
              reason: isAc ? 'anticheat' : 'unavailable',
            }));
          } catch {}
          return;
        }
        const hostMeta = readyHost.sm;
        if (hostMeta.rcGrantedTo || (hostMeta.rcPendingFrom && hostMeta.rcPendingFrom !== fromUid)) {
          try {
            ws.send(JSON.stringify({
              type: 'rc-response',
              fromUid: toUid,
              fromName: '',
              accepted: false,
              reason: 'busy',
            }));
          } catch {}
          return;
        }
        try { readyHost.sock.serializeAttachment({ ...hostMeta, rcPendingFrom: fromUid }); } catch {}
        const reqMsg = JSON.stringify({ type: 'rc-request', fromUid, fromName: session.nickname || '' });
        try { readyHost.sock.send(reqMsg); } catch {}
        return;
      }

      if (data.type === 'rc-response') {
        // Only the host with an active pending request from toUid may respond.
        if (meta.rcPendingFrom !== toUid) return;
        const accept = Boolean(data.accepted) && Boolean(meta.rcReady) && !Boolean(meta.acProtected);
        ws.serializeAttachment({
          ...meta,
          rcPendingFrom: 0,
          rcGrantedTo: accept ? toUid : 0,
        });
        const out = {
          type: 'rc-response',
          fromUid,
          fromName: session.nickname || '',
          accepted: accept,
        };
        if (typeof data.reason === 'string') out.reason = data.reason.slice(0, 64);
        else if (!accept && meta.acProtected) out.reason = 'anticheat';
        const msg = JSON.stringify(out);
        for (const t of targetSocks) { try { t.sock.send(msg); } catch {} }
        return;
      }

      if (data.type === 'rc-revoke') {
        let authorized = false;
        // Host revoking granted or pending viewer
        if (meta.rcGrantedTo === toUid || meta.rcPendingFrom === toUid) {
          authorized = true;
          ws.serializeAttachment({
            ...meta,
            rcPendingFrom: meta.rcPendingFrom === toUid ? 0 : (meta.rcPendingFrom || 0),
            rcGrantedTo: meta.rcGrantedTo === toUid ? 0 : (meta.rcGrantedTo || 0),
          });
        }
        // Viewer cancelling pending request or ending active control on host
        for (const t of targetSocks) {
          if (t.sm?.rcGrantedTo === fromUid || t.sm?.rcPendingFrom === fromUid) {
            authorized = true;
            try {
              t.sock.serializeAttachment({
                ...t.sm,
                rcPendingFrom: t.sm.rcPendingFrom === fromUid ? 0 : (t.sm.rcPendingFrom || 0),
                rcGrantedTo: t.sm.rcGrantedTo === fromUid ? 0 : (t.sm.rcGrantedTo || 0),
              });
            } catch {}
          }
        }
        if (!authorized) return;
        const out = { type: 'rc-revoke', fromUid, fromName: session.nickname || '' };
        if (typeof data.reason === 'string') out.reason = data.reason.slice(0, 64);
        const msg = JSON.stringify(out);
        for (const t of targetSocks) { try { t.sock.send(msg); } catch {} }
        return;
      }

      if (data.type === 'rc-input') {
        if (rawLen > 4096) return;
        const rawEv = (data.event && typeof data.event === 'object' && !Array.isArray(data.event))
          ? data.event
          : (data.ev && typeof data.ev === 'object' && !Array.isArray(data.ev) ? data.ev : null);
        const cleanEv = this.sanitizeRcInputEvent(rawEv);
        if (!cleanEv) return;
        const grantedHosts = targetSocks.filter(t => t.sm?.rcReady && !t.sm?.acProtected && t.sm?.rcGrantedTo === fromUid);
        if (!grantedHosts.length) return;
        const msg = JSON.stringify({
          type: 'rc-input',
          fromUid,
          fromName: session.nickname || '',
          event: cleanEv,
        });
        for (const t of grantedHosts) { try { t.sock.send(msg); } catch {} }
        return;
      }
      return;
    }
    if (data?.type === 'stage-draw') {
      const targetUid = Number(data.targetUid);
      if (!Number.isFinite(targetUid) || targetUid <= 0 || rawLen > 4096) return;
      if (!this.allowRate(this.drawRate, session.id, 35, 1000, now)) return;
      const fromUid = session.member * 2;
      const sockets = this.ctx.getWebSockets(session.room_code);
      if (fromUid !== targetUid) {
        let sawTargetSocket = false;
        for (const sock of sockets) {
          if (sock.readyState !== 1) continue;
          const sm = sock.deserializeAttachment();
          if (sm?.uid === targetUid) {
            sawTargetSocket = true;
            if (sm.drawDisabled) return;
          }
        }
        if (!sawTargetSocket) {
          const targetMember = Math.floor(targetUid / 2);
          const dbDisabled = this.sql.exec(
            'SELECT 1 FROM sessions WHERE room_code = ? AND member = ? AND draw_disabled = 1 LIMIT 1',
            session.room_code,
            targetMember
          ).toArray().length > 0;
          if (dbDisabled) return;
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
      if (!this.allowRate(this.chatRate, session.id, 8, 5000, now)) return;
      const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
      if (!text) return;
      this.appendMessage(session, text, null, data.reply);
    }
  }

  broadcastRcPeerLeft(roomCode, uid, excludeWs = null) {
    if (!uid) return;
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (sm?.uid === uid) return; // peer still has another active socket
    }
    const leftMsg = JSON.stringify({ type: 'rc-peer-left', uid });
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      try { sock.send(leftMsg); } catch {}
    }
  }

  webSocketClose(ws) {
    const meta = ws.deserializeAttachment();
    try { ws.serializeAttachment({ ...meta, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, rcPendingFrom: 0, rcGrantedTo: 0, watching: 0, tracks: {} }); } catch {}
    try { ws.close(); } catch {}
    if (meta?.roomCode) {
      if (meta?.uid) this.clearRcReferencesToPeer(meta.roomCode, meta.uid, ws);
      this.broadcastWatchers(meta.roomCode, ws);
      if (meta?.rtcOnline) this.broadcastRtcPeers(meta.roomCode, ws);
      if (meta?.rcReady || meta?.acProtected || meta?.drawDisabled) this.broadcastRcHosts(meta.roomCode, ws);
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
    if (now - this.lastCleanupAt >= 15000) {
      this.lastCleanupAt = now;
      this.cleanup(now);
    }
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
      server.serializeAttachment({
        token,
        roomCode: session.room_code,
        uid: session.member * 2,
        watching: 0,
        drawDisabled: Boolean(session.draw_disabled),
        hb: now,
      });
      try {
        server.send(JSON.stringify({ type: 'history', messages: this.recentMessages(session.room_code) }));
      } catch {}
      this.broadcastWatchers(session.room_code);
      this.broadcastRcHosts(session.room_code);
      return new Response(null, { status: 101, webSocket: client });
    }

    // File download endpoint (streamed chunk-by-chunk to prevent DO 128MB OOM)
    if (request.method === 'GET' && p.startsWith('/api/file/')) {
      const fileId = p.slice('/api/file/'.length);
      const token = url.searchParams.get('token') || request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return new Response('Unauthorized', { status: 401, headers: corsHeaders() });
      const meta = this.sql.exec('SELECT * FROM files WHERE id = ? AND room_code = ?', fileId, session.room_code).toArray()[0];
      if (!meta) return new Response('Not Found', { status: 404, headers: corsHeaders() });
      const stat = this.sql.exec(
        'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(data)), 0) AS total FROM file_chunks WHERE file_id = ?',
        fileId
      ).toArray()[0];
      const chunkCount = Number(stat?.cnt || 0);
      const total = Number(stat?.total || 0);
      let nextIdx = 0;
      const sql = this.sql;
      const bodyStream = new ReadableStream({
        pull(controller) {
          if (nextIdx >= chunkCount) {
            controller.close();
            return;
          }
          const row = sql.exec(
            'SELECT data FROM file_chunks WHERE file_id = ? AND idx = ? LIMIT 1',
            fileId,
            nextIdx++
          ).toArray()[0];
          if (!row?.data) {
            controller.close();
            return;
          }
          const bytes = row.data instanceof ArrayBuffer
            ? new Uint8Array(row.data)
            : new Uint8Array(row.data.buffer || row.data, row.data.byteOffset || 0, row.data.byteLength);
          controller.enqueue(bytes);
        },
      });
      const isInlineImage = INLINE_IMAGE_TYPES.has(meta.mime) && url.searchParams.get('download') !== '1';
      const encodedName = encodeURIComponent(meta.name);
      // Spread corsHeaders() FIRST so Cache-Control: private, max-age=3600 is not overwritten by no-store.
      const headers = new Headers({
        ...corsHeaders(),
        'Content-Type': isInlineImage ? meta.mime : 'application/octet-stream',
        'Content-Length': String(total),
        'Content-Disposition': `${isInlineImage ? 'inline' : 'attachment'}; filename*=UTF-8''${encodedName}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      });
      if (!isInlineImage) headers.set('Content-Security-Policy', 'sandbox');
      return new Response(bodyStream, { status: 200, headers });
    }

    // Binary file upload endpoint (streamed in ~900KB chunks with per-room quota & orphan cleanup)
    if (request.method === 'POST' && p === '/api/upload') {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      const declaredLen = Number(request.headers.get('content-length') || 0);
      if (declaredLen > MAX_FILE_BYTES) {
        return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
      }
      const roomUsed = Number(
        this.sql.exec('SELECT COALESCE(SUM(size), 0) AS used FROM files WHERE room_code = ?', session.room_code).toArray()[0]?.used || 0
      );
      if (roomUsed >= MAX_ROOM_FILE_BYTES || (declaredLen > 0 && roomUsed + declaredLen > MAX_ROOM_FILE_BYTES)) {
        return jsonResponse({ error: '房间文件总容量已达上限（50 MB）', code: 'FILE_TOO_LARGE' }, 413);
      }
      const rawName = request.headers.get('x-file-name') || 'file';
      let decodedName = rawName;
      try { decodedName = decodeURIComponent(rawName); } catch {}
      const fileName = sanitizeFilename(decodedName);
      const mime = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      if (!request.body) {
        return jsonResponse({ error: '文件为空', code: 'BAD_JSON' }, 400);
      }
      const fileId = randomBytes(16).toString('base64url');
      const reader = request.body.getReader();
      let chunkBuf = new Uint8Array(CHUNK_BYTES);
      let chunkFill = 0;
      let chunkIdx = 0;
      let totalBytes = 0;
      const cleanupOrphans = () => {
        try { this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', fileId); } catch {}
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_FILE_BYTES) {
            try { await reader.cancel(); } catch {}
            cleanupOrphans();
            return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
          }
          if (roomUsed + totalBytes > MAX_ROOM_FILE_BYTES) {
            try { await reader.cancel(); } catch {}
            cleanupOrphans();
            return jsonResponse({ error: '房间文件总容量已达上限（50 MB）', code: 'FILE_TOO_LARGE' }, 413);
          }
          let offset = 0;
          while (offset < value.byteLength) {
            const take = Math.min(CHUNK_BYTES - chunkFill, value.byteLength - offset);
            chunkBuf.set(value.subarray(offset, offset + take), chunkFill);
            chunkFill += take;
            offset += take;
            if (chunkFill === CHUNK_BYTES) {
              this.sql.exec('INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)', fileId, chunkIdx++, chunkBuf);
              chunkBuf = new Uint8Array(CHUNK_BYTES);
              chunkFill = 0;
            }
          }
        }
        if (totalBytes === 0) {
          cleanupOrphans();
          return jsonResponse({ error: '文件为空', code: 'BAD_JSON' }, 400);
        }
        if (chunkFill > 0) {
          this.sql.exec(
            'INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)',
            fileId,
            chunkIdx++,
            chunkBuf.subarray(0, chunkFill)
          );
        }
        this.sql.exec(
          'INSERT INTO files (id, room_code, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          fileId,
          session.room_code,
          fileName,
          mime,
          totalBytes,
          now
        );
      } catch {
        try { await reader.cancel(); } catch {}
        cleanupOrphans();
        return jsonResponse({ error: '文件上传失败，请重试', code: 'SERVER_ERROR' }, 500);
      }
      const msg = this.appendMessage(session, '', { id: fileId, name: fileName, type: mime, size: totalBytes });
      return jsonResponse({ ok: true, message: msg });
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

    const hostPin = String(this.env.HOST_PIN || '').trim();

    if (p === '/api/create') {
      if (!hostPin) {
        return jsonResponse({ error: '服务端尚未配置建房密码', code: 'NOT_CONFIGURED' }, 503);
      }
      const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
      if (this.pinFails.size > 512) {
        for (const [k, ent] of this.pinFails) {
          if (!ent || (ent.until <= now && now - (ent.last || 0) > 60000)) this.pinFails.delete(k);
        }
      }
      const failEntry = this.pinFails.get(clientIp);
      if (failEntry && failEntry.until > now) {
        return jsonResponse({ error: '密码尝试次数过多，请稍后再试', code: 'RATE_LIMITED' }, 429);
      }
      if (String(data.pin || '').trim() !== hostPin) {
        const prev = failEntry && failEntry.until <= now && failEntry.until > 0 ? 0 : (failEntry?.count || 0);
        const nextCount = prev + 1;
        this.pinFails.set(clientIp, {
          count: nextCount >= 5 ? 0 : nextCount,
          until: nextCount >= 5 ? now + 60000 : 0,
          last: now,
        });
        return jsonResponse({ error: '建房密码错误', code: 'INVALID_PIN' }, 403);
      }
      this.pinFails.delete(clientIp);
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
      const clientId = sanitizeClientId(data.clientId);
      const member = 1;
      this.sql.exec('INSERT INTO rooms (code, channel, next_member, engine, seen) VALUES (?, ?, ?, ?, ?)', code, channel, 2, engine, now);
      const sessionId = randomBytes(24).toString('base64url');
      this.sql.exec(
        'INSERT INTO sessions (id, room_code, channel, member, nickname, avatar, avatar_bg, seen, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        sessionId,
        code,
        channel,
        member,
        nickname,
        avatar,
        avatarBg,
        now,
        clientId
      );
      const ticket = engine === 'agora'
        ? this.buildTicket(keys, channel, member, false)
        : { uid: member * 2, token: '', appId: '', channel };
      return jsonResponse({
        session: sessionId,
        member,
        hostMember: 1,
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
      const rm = this.sql.exec('SELECT code, channel, next_member, engine, locked, host_member FROM rooms WHERE code = ?', code).toArray()[0];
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
      const clientId = sanitizeClientId(data.clientId);
      const member = rm.next_member;
      let effectiveHostMember = Number(rm.host_member || 1);
      let hostTransferredToSelf = false;
      const replacedUids = [];

      // Same-device seamless takeover: only match valid non-empty clientId (>= 8 chars).
      let carriedServerMuted = 0;
      let carriedServerDeafened = 0;
      if (clientId) {
        const oldSessions = this.sql.exec(
          'SELECT id, member, cf_session_id, server_muted, server_deafened FROM sessions WHERE room_code = ? AND client_id = ?',
          rm.code,
          clientId
        ).toArray();
        if (oldSessions.length) {
          if (oldSessions.some(s => Number(s.member) === effectiveHostMember)) {
            effectiveHostMember = member;
            hostTransferredToSelf = true;
          } else {
            carriedServerMuted = oldSessions.some(s => Number(s.server_muted)) ? 1 : 0;
            carriedServerDeafened = oldSessions.some(s => Number(s.server_deafened)) ? 1 : 0;
          }
          this.sql.exec('DELETE FROM sessions WHERE room_code = ? AND client_id = ?', rm.code, clientId);
          for (const old of oldSessions) {
            const oldUid = Number(old.member) * 2;
            let cfSid = String(old.cf_session_id || '');
            for (const sock of this.ctx.getWebSockets(rm.code)) {
              const sm = sock.deserializeAttachment();
              if (sm?.token === old.id) {
                if (!cfSid && sm.cfSessionId) cfSid = String(sm.cfSessionId);
                try {
                  sock.serializeAttachment({
                    ...sm,
                    rtcOnline: false,
                    rcReady: false,
                    acProtected: false,
                    drawDisabled: false,
                    rcPendingFrom: 0,
                    rcGrantedTo: 0,
                    watching: 0,
                    tracks: {},
                    hb: 0,
                  });
                } catch {}
                try { sock.close(4009, 'replaced'); } catch {}
              }
            }
            if (cfSid) this.closeCfSfuSessionAsync(cfSid);
            this.clearRcReferencesToPeer(rm.code, oldUid);
            replacedUids.push(oldUid);
          }
        }
      }

      if (hostTransferredToSelf) {
        this.sql.exec('UPDATE rooms SET next_member = ?, host_member = ?, seen = ? WHERE code = ?', member + 1, effectiveHostMember, now, rm.code);
      } else {
        this.sql.exec('UPDATE rooms SET next_member = ?, seen = ? WHERE code = ?', member + 1, now, rm.code);
      }
      const sessionId = randomBytes(24).toString('base64url');
      this.sql.exec(
        'INSERT INTO sessions (id, room_code, channel, member, nickname, avatar, avatar_bg, seen, client_id, server_muted, server_deafened) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        sessionId,
        rm.code,
        rm.channel,
        member,
        nickname,
        avatar,
        avatarBg,
        now,
        clientId,
        carriedServerMuted,
        carriedServerDeafened
      );
      if (replacedUids.length) {
        this.broadcastWatchers(rm.code);
        this.broadcastRtcPeers(rm.code);
        this.broadcastRcHosts(rm.code);
        for (const uid of replacedUids) this.broadcastRcPeerLeft(rm.code, uid);
        if (hostTransferredToSelf) {
          const hostPayload = JSON.stringify({ type: 'host-changed', hostMember: effectiveHostMember });
          for (const sock of this.ctx.getWebSockets(rm.code)) {
            if (sock.readyState !== 1) continue;
            try { sock.send(hostPayload); } catch {}
          }
        }
      }
      const ticket = engine === 'agora'
        ? this.buildTicket(keys, rm.channel, member, false)
        : { uid: member * 2, token: '', appId: '', channel: rm.channel };
      return jsonResponse({
        session: sessionId,
        member,
        hostMember: effectiveHostMember,
        nickname,
        avatar,
        avatarBg,
        engine,
        locked: Boolean(rm.locked),
        serverMuted: Boolean(carriedServerMuted),
        serverDeafened: Boolean(carriedServerDeafened),
        roomCode: rm.code,
        members: this.activeMembers(rm.channel),
        profiles: this.activeProfiles(rm.channel),
        ...ticket,
      });
    }

    if (['/api/ticket', '/api/members', '/api/sample', '/api/leave', '/api/close', '/api/engine', '/api/lock', '/api/kick', '/api/moderate', '/api/chat/send', '/api/chat/history', '/api/rtc/ice', '/api/rtc/cf'].includes(p)) {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) {
        return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      }

      if (p === '/api/engine') {
        if (!this.isRoomHost(session)) {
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
        const turnId = this.env.CF_TURN_KEY_ID || '';
        const turnSecret = this.env.CF_TURN_KEY_SECRET || '';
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
        const appId = this.env.CF_SFU_APP_ID || '';
        const appSecret = this.env.CF_SFU_APP_SECRET || '';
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
          if (!session.cf_session_id || session.cf_session_id !== sfuSessionId) {
            return jsonResponse({ error: '无权操作该 SFU 会话', code: 'FORBIDDEN' }, 403);
          }
          // Verify every remote track pull belongs to a session inside the same room.
          const reqTracks = Array.isArray(data.payload?.tracks) ? data.payload.tracks : [];
          for (const tr of reqTracks) {
            if (tr?.location === 'remote') {
              const targetSid = typeof tr.sessionId === 'string' ? tr.sessionId.trim() : '';
              if (!targetSid) {
                return jsonResponse({ error: '无效的远端媒体会话', code: 'FORBIDDEN' }, 403);
              }
              const inRoom = this.sql.exec(
                'SELECT 1 FROM sessions WHERE room_code = ? AND cf_session_id = ? LIMIT 1',
                session.room_code,
                targetSid
              ).toArray().length > 0;
              if (!inRoom) {
                return jsonResponse({ error: '无权订阅跨房间媒体流', code: 'FORBIDDEN' }, 403);
              }
            }
          }
          method = 'POST';
          path = `/v1/apps/${appId}/sessions/${sfuSessionId}/tracks/new`;
        } else if (action === 'renegotiate' && sfuSessionId) {
          if (!session.cf_session_id || session.cf_session_id !== sfuSessionId) {
            return jsonResponse({ error: '无权操作该 SFU 会话', code: 'FORBIDDEN' }, 403);
          }
          method = 'PUT';
          path = `/v1/apps/${appId}/sessions/${sfuSessionId}/renegotiate`;
        } else if (action === 'tracksClose' && sfuSessionId) {
          if (!session.cf_session_id || session.cf_session_id !== sfuSessionId) {
            return jsonResponse({ error: '无权操作该 SFU 会话', code: 'FORBIDDEN' }, 403);
          }
          method = 'PUT';
          path = `/v1/apps/${appId}/sessions/${sfuSessionId}/tracks/close`;
        } else {
          return jsonResponse({ error: '无效的 SFU 操作', code: 'BAD_JSON' }, 400);
        }
        const hasPayload = data.payload && typeof data.payload === 'object' && Object.keys(data.payload).length > 0;
        let upstream;
        try {
          upstream = await fetch(`https://rtc.live.cloudflare.com${path}`, {
            method,
            headers: {
              Authorization: `Bearer ${appSecret}`,
              'Content-Type': 'application/json',
            },
            body: hasPayload ? JSON.stringify(data.payload) : undefined,
          });
        } catch {
          return jsonResponse({ error: '连接 Cloudflare SFU 超时', code: 'UPSTREAM_ERROR' }, 502);
        }
        const text = await upstream.text();
        if (action === 'new' && upstream.ok) {
          try {
            const parsed = JSON.parse(text);
            if (typeof parsed?.sessionId === 'string' && parsed.sessionId) {
              this.sql.exec('UPDATE sessions SET cf_session_id = ? WHERE id = ?', parsed.sessionId.slice(0, 128), token);
            }
          } catch {}
        }
        return new Response(text, {
          status: upstream.status,
          headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() },
        });
      }

      if (p === '/api/ticket') {
        const keys = this.resolveKeys();
        if (!keys) return jsonResponse({ error: '服务端尚未配置声网凭据', code: 'NOT_CONFIGURED' }, 503);
        return jsonResponse(this.buildTicket(keys, session.channel, session.member, data.screen === true, data.watchOnly === true));
      }
      if (p === '/api/lock') {
        if (!this.isRoomHost(session)) {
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
        if (!this.isRoomHost(session)) {
          return jsonResponse({ error: '仅房主可请出成员', code: 'FORBIDDEN' }, 403);
        }
        const rawUid = Number(data.uid);
        const targetMember = Number.isFinite(data.member)
          ? Number(data.member)
          : (Number.isFinite(rawUid) && rawUid > 0 ? Math.floor(rawUid / 2) : 0);
        const currentHost = this.getRoomHostMember(session.room_code);
        if (!targetMember || targetMember === currentHost || targetMember === session.member) {
          return jsonResponse({ error: '无法请出该成员', code: 'BAD_JSON' }, 400);
        }
        const targetUid = targetMember * 2;
        const kickedRows = this.sql.exec(
          'SELECT cf_session_id FROM sessions WHERE room_code = ? AND member = ?',
          session.room_code,
          targetMember
        ).toArray();
        this.sql.exec('DELETE FROM sessions WHERE room_code = ? AND member = ?', session.room_code, targetMember);
        for (const row of kickedRows) {
          if (row?.cf_session_id) this.closeCfSfuSessionAsync(row.cf_session_id);
        }
        this.clearRcReferencesToPeer(session.room_code, targetUid);
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment();
          if (sm?.uid === targetUid) {
            try { sock.serializeAttachment({ ...sm, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, rcPendingFrom: 0, rcGrantedTo: 0, watching: 0, tracks: {} }); } catch {}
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
      if (p === '/api/moderate') {
        if (!this.isRoomHost(session)) {
          return jsonResponse({ error: '仅房主可管理成员麦克风与收听权限', code: 'FORBIDDEN' }, 403);
        }
        const rawUid = Number(data.uid);
        const targetMember = Number.isFinite(data.member)
          ? Number(data.member)
          : (Number.isFinite(rawUid) && rawUid > 0 ? Math.floor(rawUid / 2) : 0);
        const currentHost = this.getRoomHostMember(session.room_code);
        if (!targetMember || targetMember === currentHost || targetMember === session.member) {
          return jsonResponse({ error: '无法对该成员执行此操作', code: 'BAD_JSON' }, 400);
        }
        const row = this.sql.exec(
          'SELECT server_muted, server_deafened FROM sessions WHERE room_code = ? AND member = ? LIMIT 1',
          session.room_code,
          targetMember
        ).toArray()[0];
        if (!row) {
          return jsonResponse({ error: '该成员已离开房间', code: 'NOT_FOUND' }, 404);
        }
        const nextMuted = typeof data.serverMuted === 'boolean' ? (data.serverMuted ? 1 : 0) : Number(row.server_muted || 0);
        const nextDeafened = typeof data.serverDeafened === 'boolean' ? (data.serverDeafened ? 1 : 0) : Number(row.server_deafened || 0);
        this.sql.exec(
          'UPDATE sessions SET server_muted = ?, server_deafened = ? WHERE room_code = ? AND member = ?',
          nextMuted,
          nextDeafened,
          session.room_code,
          targetMember
        );
        const targetUid = targetMember * 2;
        const modPayload = JSON.stringify({
          type: 'member-moderated',
          uid: targetUid,
          serverMuted: Boolean(nextMuted),
          serverDeafened: Boolean(nextDeafened),
        });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          if (sock.readyState !== 1) continue;
          try { sock.send(modPayload); } catch {}
        }
        return jsonResponse({
          ok: true,
          uid: targetUid,
          serverMuted: Boolean(nextMuted),
          serverDeafened: Boolean(nextDeafened),
        });
      }
      if (p === '/api/members') {
        const rm = this.sql.exec('SELECT locked, host_member FROM rooms WHERE code = ?', session.room_code).toArray()[0];
        return jsonResponse({
          members: this.activeMembers(session.channel),
          profiles: this.activeProfiles(session.channel),
          locked: Boolean(rm?.locked),
          hostMember: Number(rm?.host_member || 1),
        });
      }
      if (p === '/api/chat/history') {
        return jsonResponse({ messages: this.recentMessages(session.room_code) });
      }
      if (p === '/api/chat/send') {
        if (!this.allowRate(this.chatRate, session.id, 8, 5000, now)) {
          return jsonResponse({ error: '发送太频繁，请稍后再试', code: 'RATE_LIMITED' }, 429);
        }
        const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
        if (!text) return jsonResponse({ error: '消息不能为空', code: 'BAD_JSON' }, 400);
        const msg = this.appendMessage(session, text, null, data.reply);
        return jsonResponse({ ok: true, message: msg });
      }
      if (p === '/api/close') {
        if (!this.isRoomHost(session)) {
          return jsonResponse({ error: '仅房主可关闭房间', code: 'FORBIDDEN' }, 403);
        }
        this.deleteRoomData(session.room_code);
        return jsonResponse({ ok: true, closed: true });
      }
      if (p === '/api/leave') {
        if (session.cf_session_id) this.closeCfSfuSessionAsync(session.cf_session_id);
        this.sql.exec('DELETE FROM sessions WHERE id = ?', token);
        const selfUid = session.member * 2;
        this.clearRcReferencesToPeer(session.room_code, selfUid);
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment();
          if (sm?.uid === selfUid) {
            try { sock.serializeAttachment({ ...sm, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, rcPendingFrom: 0, rcGrantedTo: 0, watching: 0, tracks: {} }); } catch {}
            try { sock.close(1000, 'left'); } catch {}
          }
        }
        const remaining = this.sql.exec('SELECT 1 FROM sessions WHERE room_code = ? LIMIT 1', session.room_code).toArray().length;
        if (remaining === 0) {
          this.deleteRoomData(session.room_code);
        } else {
          this.ensureRoomHost(session.room_code);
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
        try {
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
        } catch {}
      }
      return new Response('SDK unavailable', { status: 502 });
    }

    if (url.pathname.startsWith('/releases/')) {
      const file = url.pathname.slice('/releases/'.length);
      if (!/^[A-Za-z0-9._-]{1,128}$/.test(file) || !/\.(yml|exe|blockmap)$/i.test(file)) {
        return new Response('Not Found', { status: 404 });
      }
      const repo = (env.RELEASE_REPO || 'kenneth98630/startalk').trim();
      const upstreamUrl = `https://github.com/${repo}/releases/latest/download/${file}`;
      const reqHeaders = new Headers({ 'User-Agent': 'StarTalk-Updater/1.0' });
      const range = request.headers.get('Range');
      if (range) reqHeaders.set('Range', range);
      const ifNoneMatch = request.headers.get('If-None-Match');
      if (ifNoneMatch) reqHeaders.set('If-None-Match', ifNoneMatch);
      try {
        const upstream = await fetch(upstreamUrl, {
          method: request.method,
          headers: reqHeaders,
          redirect: 'follow',
        });
        if (!upstream.ok && upstream.status !== 206 && upstream.status !== 304) {
          return new Response('Release asset unavailable', { status: upstream.status === 404 ? 404 : 502 });
        }
        const headers = new Headers();
        for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
          const v = upstream.headers.get(h);
          if (v) headers.set(h, v);
        }
        if (file.endsWith('.yml')) {
          headers.set('Content-Type', 'text/yaml; charset=utf-8');
          headers.set('Cache-Control', 'public, max-age=60');
        } else {
          headers.set('Cache-Control', 'public, max-age=86400');
          headers.set('Content-Disposition', `attachment; filename="${file}"`);
        }
        headers.set('X-Content-Type-Options', 'nosniff');
        return new Response(request.method === 'HEAD' ? null : upstream.body, {
          status: upstream.status,
          headers,
        });
      } catch {
        return new Response('Release proxy error', { status: 502 });
      }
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
