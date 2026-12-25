import { DurableObject } from 'cloudflare:workers';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import tokens from 'agora-token';

const LIFETIME = 3600;
const SESSION_TTL = 15 * 60 * 1000;
const ROOM_TTL = 15 * 60 * 1000;
const WS_HEARTBEAT_TTL = 95 * 1000; // 95s WS heartbeat timeout (tolerant of mobile/background timer throttling)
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
  'preset:starcat',
  'preset:sleepy',
  'preset:mist',
  'preset:bonnet',
  'preset:phrolova-q',
  'preset:phrolova',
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

function corsHeaders(request = null) {
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  };
  const origin = request?.headers?.get?.('origin') || '';
  if (origin) {
    try {
      const reqOrigin = new URL(request.url).origin;
      const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
      if (origin === reqOrigin || isLocal) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Vary'] = 'Origin';
      }
    } catch {}
  }
  return headers;
}

function jsonResponse(data, status = 200, request = null) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders(request),
    },
  });
}

const INLINE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const INLINE_MEDIA_TYPES = new Set(['video/mp4', 'video/webm', 'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/webm']);

const BILI_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function computeWbiMixinKey(imgUrl, subUrl) {
  const imgName = String(imgUrl || '').split('/').pop()?.split('.')[0] || '';
  const subName = String(subUrl || '').split('/').pop()?.split('.')[0] || '';
  const raw = imgName + subName;
  if (raw.length < 32) return '';
  return WBI_MIXIN_TAB.map(i => raw[i] || '').join('').slice(0, 32);
}

function signWbiQuery(params, mixinKey) {
  const wts = Math.floor(Date.now() / 1000);
  const full = { ...params, wts };
  const qs = Object.keys(full)
    .sort()
    .map(k => {
      const v = String(full[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  const wRid = createHash('md5').update(qs + mixinKey).digest('hex');
  return `${qs}&w_rid=${wRid}`;
}

function extractUrlFromInput(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return '';
  const m = txt.match(/https?:\/\/[^\s<>"{}|\\^`[\]]+/i);
  if (m) return m[0];
  const bv = txt.match(/\b(BV[0-9A-Za-z]{10})\b/);
  if (bv) return `https://www.bilibili.com/video/${bv[1]}`;
  return txt;
}

function parseYouTubeId(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
      const id = u.pathname.slice(1).split('/')[0];
      return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
      const v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const segs = u.pathname.split('/').filter(Boolean);
      if (['shorts', 'embed', 'live', 'v'].includes(segs[0]) && /^[A-Za-z0-9_-]{11}$/.test(segs[1] || '')) {
        return segs[1];
      }
    }
  } catch {}
  return '';
}

function parseBiliUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host === 'b23.tv' || host === 'bili2233.cn') {
      const directBv = u.pathname.match(/^\/(BV[0-9A-Za-z]{10})/i);
      if (directBv) {
        const p = Math.max(1, Math.min(200, Math.floor(Number(u.searchParams.get('p') || 1)) || 1));
        return { shortUrl: '', bvid: directBv[1], aid: 0, page: p };
      }
      return { shortUrl: u.toString(), bvid: '', aid: 0, page: 1 };
    }
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com')) {
      const m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]{10})/i);
      const p = Math.max(1, Math.min(200, Math.floor(Number(u.searchParams.get('p') || 1)) || 1));
      if (m) return { shortUrl: '', bvid: m[1], aid: 0, page: p };
      const av = u.pathname.match(/\/video\/av(\d{1,12})/i);
      if (av) return { shortUrl: '', bvid: '', aid: Number(av[1]), page: p };
    }
  } catch {}
  return null;
}

function isAllowedBiliAudioHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return (
    h.endsWith('.bilivideo.com') ||
    h.endsWith('.bilivideo.cn') ||
    h.endsWith('.hdslb.com') ||
    (h.endsWith('.akamaized.net') && (h.startsWith('upos-') || h.includes('bili')))
  );
}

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
    this.vibeThrowRate = new Map();
    this.spatialRate = new Map();
    this.boardRate = new Map();
    this.joinRate = new Map();
    this.uploadRate = new Map();
    this.iceRate = new Map();
    this.cfNewRate = new Map();
    this.handoffRate = new Map();
    this.rtcSignalRate = new Map();
    this.roomModeRate = new Map();
    this.presenceRate = new Map();
    this.musicRate = new Map();
    this.inflightUploadBytes = new Map();
    this.roomAmbient = new Map();
    this.roomMode = new Map();
    this.roomSpatialCoords = new Map();
    this.roomMusic = new Map();
    this.wbiKeyCache = { key: '', exp: 0 };
    this.biliCookieCache = { cookie: '', exp: 0 };
    this.handoffs = new Map();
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
    const sfuRows = this.sql.exec(
      "SELECT cf_session_id FROM sessions WHERE room_code = ? AND cf_session_id != ''",
      roomCode
    ).toArray();
    for (const row of sfuRows) {
      if (row?.cf_session_id) this.closeCfSfuSessionAsync(row.cf_session_id);
    }
    this.sql.exec('DELETE FROM file_chunks WHERE file_id IN (SELECT id FROM files WHERE room_code = ?)', roomCode);
    this.sql.exec('DELETE FROM files WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM messages WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM sessions WHERE room_code = ?', roomCode);
    this.sql.exec('DELETE FROM rooms WHERE code = ?', roomCode);
    this.roomAmbient.delete(roomCode);
    this.roomMode.delete(roomCode);
    this.roomSpatialCoords.delete(roomCode);
    this.roomMusic.delete(roomCode);
    this.inflightUploadBytes.delete(roomCode);
    for (const [k, rec] of this.handoffs.entries()) {
      if (!rec || rec.roomCode === roomCode) this.handoffs.delete(k);
    }
    for (const ws of this.ctx.getWebSockets(roomCode)) {
      try { ws.send(JSON.stringify({ type: 'room-closed' })); } catch {}
      try { ws.close(1000, 'room-closed'); } catch {}
    }
  }

  cleanup(now) {
    // Refresh `seen` for any session that currently holds a healthy live WebSocket so active users never expire.
    const liveTokens = new Set();
    const activeRoomsPre = this.sql.exec('SELECT code FROM rooms').toArray();
    for (const rm of activeRoomsPre) {
      for (const sock of this.ctx.getWebSockets(rm.code)) {
        if (sock.readyState !== 1) continue;
        const sm = sock.deserializeAttachment();
        const lastHb = Number(sm?.hb || 0);
        if (sm?.token && (lastHb === 0 || now - lastHb <= WS_HEARTBEAT_TTL)) {
          liveTokens.add(sm.token);
        }
      }
    }
    const staleCandidates = this.sql.exec(
      'SELECT id, room_code, member, cf_session_id FROM sessions WHERE seen < ?',
      now - SESSION_TTL
    ).toArray();
    const expiredSessions = [];
    for (const s of staleCandidates) {
      if (liveTokens.has(s.id)) {
        try {
          this.sql.exec('UPDATE sessions SET seen = ? WHERE id = ?', now, s.id);
          this.sql.exec('UPDATE rooms SET seen = ? WHERE code = ?', now, s.room_code);
        } catch {}
      } else {
        expiredSessions.push(s);
      }
    }
    if (expiredSessions.length) {
      for (const s of expiredSessions) {
        this.sql.exec('DELETE FROM sessions WHERE id = ?', s.id);
      }
      const affectedRooms = new Map();
      for (const s of expiredSessions) {
        if (s.cf_session_id) this.closeCfSfuSessionAsync(s.cf_session_id);
        const uid = Number(s.member) * 2;
        if (!affectedRooms.has(s.room_code)) affectedRooms.set(s.room_code, new Set());
        affectedRooms.get(s.room_code).add(uid);
        this.roomSpatialCoords.get(s.room_code)?.delete(uid);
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
    const sockets = this.ctx.getWebSockets(roomCode);
    const liveTokens = new Set();
    const liveUids = new Set();
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (!sm) continue;
      const lastHb = Number(sm.hb || 0);
      if (lastHb === 0 || now - lastHb <= WS_HEARTBEAT_TTL) {
        if (sm.token) liveTokens.add(sm.token);
        if (sm.uid) liveUids.add(sm.uid);
      }
    }
    const evictedUids = [];
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (!sm) continue;
      const lastHb = Number(sm.hb || 0);
      if (lastHb > 0 && now - lastHb > WS_HEARTBEAT_TTL) {
        const tokenStillLive = Boolean(sm.token && liveTokens.has(sm.token));
        const uidStillLive = Boolean(sm.uid && liveUids.has(sm.uid));
        if (!tokenStillLive) {
          let cfSid = String(sm.cfSessionId || '');
          if (!cfSid && sm.token) {
            const srow = this.sql.exec('SELECT cf_session_id FROM sessions WHERE id = ? LIMIT 1', sm.token).toArray()[0];
            if (srow?.cf_session_id) cfSid = String(srow.cf_session_id);
          }
          if (cfSid) {
            this.closeCfSfuSessionAsync(cfSid);
            if (sm.token) {
              try { this.sql.exec("UPDATE sessions SET cf_session_id = '' WHERE id = ?", sm.token); } catch {}
            }
          }
        }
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
        if (sm.uid && !uidStillLive) {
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
      // Keep members with a live WS or recent HTTP activity (<90s, matching 45s bg keepalive) to filter out abrupt-disconnect ghosts.
      if (r.nickname && (online.has(r.id) || now - Number(r.seen || 0) < 90000)) {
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
      if (r.nickname && (online.has(r.id) || now - Number(r.seen || 0) < 90000)) {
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

  buildTicket(keys, channel, member, screen, watchOnly = false, forceSubscriber = false) {
    const uid = watchOnly ? (100000000 + member * 2) : (member * 2 + Number(screen));
    const role = (watchOnly || forceSubscriber) ? tokens.RtcRole.SUBSCRIBER : tokens.RtcRole.PUBLISHER;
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
    // Clean up orphaned files/chunks whose messages were trimmed above (skip files <60s old to avoid racing uploads).
    try {
      const orphanCutoff = now - 60000;
      this.sql.exec(
        `DELETE FROM file_chunks WHERE file_id IN (
          SELECT f.id FROM files f
          LEFT JOIN messages m ON m.file_id = f.id AND m.room_code = f.room_code
          WHERE f.room_code = ? AND f.created_at < ? AND m.id IS NULL
        )`,
        session.room_code,
        orphanCutoff
      );
      this.sql.exec(
        `DELETE FROM files WHERE room_code = ? AND created_at < ? AND id NOT IN (
          SELECT file_id FROM messages WHERE room_code = ? AND file_id IS NOT NULL
        )`,
        session.room_code,
        orphanCutoff,
        session.room_code
      );
    } catch {}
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

  collectRtcPeers(roomCode, excludeWs = null) {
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
    return { peers, sockets };
  }

  broadcastRtcPeers(roomCode, excludeWs = null) {
    const { peers, sockets } = this.collectRtcPeers(roomCode, excludeWs);
    const payload = JSON.stringify({ type: 'rtc-peers', peers });
    for (const sock of sockets) {
      if (sock === excludeWs || sock.readyState !== 1) continue;
      try { sock.send(payload); } catch {}
    }
  }

  // Rehydrate ephemeral roomMode, ambientScene, and spatialPos from Hibernatable WS attachments after DO eviction (zero SQLite).
  hydrateEphemeralRoomState(roomCode) {
    const sockets = this.ctx.getWebSockets(roomCode);
    let mode = this.roomMode.get(roomCode) || '';
    let amb = this.roomAmbient.get(roomCode) || '';
    let coords = this.roomSpatialCoords.get(roomCode);
    for (const sock of sockets) {
      if (sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (!sm) continue;
      if (!mode && sm.roomMode === 'spatial') {
        mode = 'spatial';
        this.roomMode.set(roomCode, 'spatial');
      }
      if (!amb && sm.ambientScene && sm.ambientScene !== 'off') {
        amb = sm.ambientScene;
        this.roomAmbient.set(roomCode, amb);
      }
      if (sm.uid && sm.spatialPos && typeof sm.spatialPos === 'object') {
        if (!coords) { coords = new Map(); this.roomSpatialCoords.set(roomCode, coords); }
        if (!coords.has(sm.uid)) coords.set(sm.uid, sm.spatialPos);
      }
      if (!this.roomMusic.has(roomCode) && sm.musicSnap && typeof sm.musicSnap === 'object') {
        const snap = sm.musicSnap;
        const restored = {
          locked: Boolean(snap.l),
          loopMode: ['list', 'one', 'off'].includes(snap.m) ? snap.m : 'list',
          currentIndex: Number.isFinite(Number(snap.i)) ? Number(snap.i) : -1,
          playing: Boolean(snap.p),
          position: Number(snap.pos) || 0,
          updatedAt: Number(snap.at) || Date.now(),
          playId: Number(snap.pid) || 1,
          queue: Array.isArray(snap.q) ? snap.q.map(x => ({
            id: String(x.id || ''),
            provider: x.p === 'y' ? 'youtube' : 'bilibili',
            videoId: x.p === 'y' ? String(x.v || '') : '',
            bvid: x.p === 'b' ? String(x.v || '') : '',
            cid: 0,
            page: Number(x.pg) || 1,
            title: String(x.t || ''),
            author: String(x.a || ''),
            thumb: x.p === 'y' && x.v ? `https://i.ytimg.com/vi/${x.v}/hqdefault.jpg` : '',
            duration: Number(x.d) || 0,
            streamUrl: '',
            url: x.p === 'y'
              ? `https://www.youtube.com/watch?v=${x.v}`
              : `https://www.bilibili.com/video/${x.v}${Number(x.pg) > 1 ? `?p=${Number(x.pg)}` : ''}`,
            addedBy: String(x.by || ''),
            addedByUid: 0,
          })) : [],
        };
        this.roomMusic.set(roomCode, restored);
      }
    }
    return { mode: mode || 'grid', amb: amb || '', coords };
  }

  mirrorMusicToAttachment(roomCode, st) {
    if (!st) return;
    // Build compact hibernation-safe snapshot strictly < 1400 bytes (zero SQLite writes).
    const compactQ = [];
    let budget = 1150;
    for (const tr of st.queue.slice(0, 15)) {
      const item = {
        id: tr.id,
        p: tr.provider === 'youtube' ? 'y' : 'b',
        v: tr.provider === 'youtube' ? tr.videoId : tr.bvid,
        pg: tr.page > 1 ? tr.page : undefined,
        t: String(tr.title || '').slice(0, 40),
        a: String(tr.author || '').slice(0, 18),
        d: tr.duration || 0,
        by: String(tr.addedBy || '').slice(0, 14),
      };
      const sz = JSON.stringify(item).length + 2;
      if (budget - sz < 0) break;
      budget -= sz;
      compactQ.push(item);
    }
    const musicSnap = (compactQ.length > 0 || st.locked)
      ? { l: st.locked ? 1 : 0, m: st.loopMode, i: st.currentIndex, p: st.playing ? 1 : 0, pos: Math.round(st.position || 0), at: st.updatedAt || Date.now(), pid: st.playId || 1, q: compactQ }
      : null;
    const sockets = this.ctx.getWebSockets(roomCode);
    for (const sock of sockets) {
      if (sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (!sm) continue;
      try { sock.serializeAttachment({ ...sm, musicSnap }); break; } catch {}
    }
  }

  mirrorRoomAttachmentField(roomCode, patch) {
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock.readyState !== 1) continue;
      const sm = sock.deserializeAttachment();
      if (!sm) continue;
      try { sock.serializeAttachment({ ...sm, ...patch }); } catch {}
    }
  }

  getOrCreateMusicState(roomCode) {
    let st = this.roomMusic.get(roomCode);
    if (!st) {
      this.hydrateEphemeralRoomState(roomCode);
      st = this.roomMusic.get(roomCode);
    }
    if (!st) {
      st = {
        locked: false,
        queue: [],
        currentIndex: -1,
        playing: false,
        position: 0,
        updatedAt: Date.now(),
        playId: 1,
        loopMode: 'list', // 'off' | 'one' | 'list'
      };
      this.roomMusic.set(roomCode, st);
    }
    return st;
  }

  musicCurrentPosition(st, now) {
    if (!st || st.currentIndex < 0 || !st.queue[st.currentIndex]) return 0;
    const elapsed = st.playing ? Math.max(0, (now - (st.updatedAt || now)) / 1000) : 0;
    const raw = Math.max(0, (Number(st.position) || 0) + elapsed);
    const dur = Number(st.queue[st.currentIndex].duration || 0);
    return dur > 0 ? Math.min(dur, raw) : raw;
  }

  broadcastMusicState(roomCode) {
    const st = this.roomMusic.get(roomCode);
    if (!st) return;
    this.mirrorMusicToAttachment(roomCode, st);
    const payload = JSON.stringify({
      type: 'music-state',
      state: st,
      serverNow: Date.now(),
    });
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock.readyState !== 1) continue;
      try { sock.send(payload); } catch {}
    }
  }

  async getBiliCookie() {
    const now = Date.now();
    if (this.biliCookieCache.cookie && this.biliCookieCache.exp > now) return this.biliCookieCache.cookie;
    try {
      const resp = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        headers: { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' },
      });
      if (resp.ok) {
        const json = await resp.json();
        const b3 = json?.data?.b_3;
        const b4 = json?.data?.b_4;
        if (b3) {
          const cookie = `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}`;
          this.biliCookieCache = { cookie, exp: now + 6 * 60 * 60 * 1000 };
          return cookie;
        }
      }
    } catch {}
    return '';
  }

  async getBiliWbiKey(biliCookie = '') {
    const now = Date.now();
    if (this.wbiKeyCache.key && this.wbiKeyCache.exp > now) return this.wbiKeyCache.key;
    try {
      const headers = { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' };
      if (biliCookie) headers.Cookie = biliCookie;
      const resp = await fetch('https://api.bilibili.com/x/web-interface/nav', { headers });
      if (!resp.ok) return '';
      const json = await resp.json();
      const key = computeWbiMixinKey(json?.data?.wbi_img?.img_url, json?.data?.wbi_img?.sub_url);
      if (key) this.wbiKeyCache = { key, exp: now + 30 * 60 * 1000 };
      return key;
    } catch {
      return '';
    }
  }

  async resolveMusicTrack(rawInput) {
    const extracted = extractUrlFromInput(rawInput);
    if (!extracted) throw Object.assign(new Error('請輸入有效的 YouTube 或 Bilibili 連結'), { code: 'BAD_JSON', status: 400 });

    const ytId = parseYouTubeId(extracted);
    if (ytId) {
      const watchUrl = `https://www.youtube.com/watch?v=${ytId}`;
      let title = `YouTube (${ytId})`;
      let author = 'YouTube';
      let thumb = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
      for (const metaUrl of [
        `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
        `https://noembed.com/embed?url=${encodeURIComponent(watchUrl)}`,
      ]) {
        try {
          const oembed = await fetch(metaUrl, { headers: { 'User-Agent': BILI_UA, Accept: 'application/json' } });
          if (oembed.ok) {
            const info = await oembed.json();
            if (info?.title) {
              title = String(info.title).trim().slice(0, 120);
              if (info?.author_name) author = String(info.author_name).trim().slice(0, 48);
              if (info?.thumbnail_url && /^https:\/\//i.test(info.thumbnail_url)) thumb = String(info.thumbnail_url).slice(0, 260);
              break;
            }
          }
        } catch {}
      }
      return {
        provider: 'youtube',
        videoId: ytId,
        bvid: '',
        cid: 0,
        page: 1,
        title,
        author,
        thumb,
        duration: 0,
        streamUrl: '',
        url: watchUrl,
      };
    }

    let bili = parseBiliUrl(extracted);
    if (bili?.shortUrl) {
      try {
        const redir = await fetch(bili.shortUrl, {
          method: 'GET',
          redirect: 'follow',
          headers: { 'User-Agent': BILI_UA },
        });
        bili = parseBiliUrl(redir.url);
      } catch {
        bili = null;
      }
    }
    if (!bili?.bvid && !bili?.aid) {
      throw Object.assign(new Error('僅支援 YouTube 或 Bilibili（BV / av / b23.tv）影片連結'), { code: 'BAD_JSON', status: 400 });
    }

    const biliCookie = await this.getBiliCookie();
    const biliHeaders = {
      'User-Agent': BILI_UA,
      Referer: 'https://www.bilibili.com/',
      'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      ...(biliCookie ? { Cookie: biliCookie } : {}),
    };
    const viewQuery = bili.bvid ? `bvid=${encodeURIComponent(bili.bvid)}` : `aid=${bili.aid}`;
    const viewResp = await fetch(`https://api.bilibili.com/x/web-interface/view?${viewQuery}`, {
      headers: biliHeaders,
    });
    if (!viewResp.ok) throw Object.assign(new Error(`無法讀取 B站 影片資訊 (HTTP ${viewResp.status})`), { code: 'UPSTREAM_ERROR', status: 502 });
    const viewJson = await viewResp.json();
    if (viewJson?.code !== 0 || !viewJson?.data) {
      throw Object.assign(new Error(viewJson?.message || '找不到該 B站 影片'), { code: 'NOT_FOUND', status: 404 });
    }
    const vd = viewJson.data;
    const realBvid = String(vd.bvid || bili.bvid || '');
    const pages = Array.isArray(vd.pages) ? vd.pages : [];
    const pageObj = pages[bili.page - 1] || pages[0];
    const cid = Number(pageObj?.cid || vd.cid || 0);
    if (!cid || !realBvid) throw Object.assign(new Error('無法取得該 B站 影片分P資訊'), { code: 'UPSTREAM_ERROR', status: 502 });

    const baseTitle = String(vd.title || realBvid).trim();
    const partTitle = pages.length > 1 && pageObj?.part ? ` - ${String(pageObj.part).trim()}` : '';
    const title = (baseTitle + partTitle).slice(0, 120);
    const author = String(vd.owner?.name || 'Bilibili').trim().slice(0, 48);
    const thumb = String(vd.pic || '').replace(/^http:\/\//i, 'https://').slice(0, 260);
    const duration = Math.max(0, Math.round(Number(pageObj?.duration || vd.duration || 0)));

    let audioSrc = '';
    const wbiKey = await this.getBiliWbiKey(biliCookie);
    const playParams = { bvid: realBvid, cid, qn: 64, fnval: 16, fnver: 0, fourk: 0, otype: 'json' };
    const playUrls = [
      ...(wbiKey ? [`https://api.bilibili.com/x/player/wbi/playurl?${signWbiQuery(playParams, wbiKey)}`] : []),
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=16&otype=json`,
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
    ];
    for (const pUrl of playUrls) {
      if (audioSrc) break;
      try {
        const pResp = await fetch(pUrl, { headers: biliHeaders });
        if (!pResp.ok) continue;
        const pJson = await pResp.json();
        const audios = Array.isArray(pJson?.data?.dash?.audio) ? pJson.data.dash.audio : [];
        if (audios.length) {
          audios.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
          const best = audios[0];
          audioSrc = String(best?.baseUrl || best?.base_url || best?.backupUrl?.[0] || best?.backup_url?.[0] || '');
        }
        if (!audioSrc && Array.isArray(pJson?.data?.durl) && pJson.data.durl[0]?.url) {
          audioSrc = String(pJson.data.durl[0].url);
        }
      } catch {}
    }

    if (!audioSrc) {
      throw Object.assign(new Error('該 B站 影片可能為大會員／版權受限，無法取得音訊串流'), { code: 'UPSTREAM_ERROR', status: 502 });
    }
    try {
      const parsedAudio = new URL(audioSrc);
      if (parsedAudio.protocol === 'http:') parsedAudio.protocol = 'https:';
      if (!isAllowedBiliAudioHost(parsedAudio.hostname)) {
        throw new Error('disallowed-host');
      }
      audioSrc = parsedAudio.toString();
    } catch {
      throw Object.assign(new Error('B站 音訊位址校驗失敗'), { code: 'UPSTREAM_ERROR', status: 502 });
    }

    return {
      provider: 'bilibili',
      videoId: '',
      bvid: realBvid,
      cid,
      page: bili.page,
      title,
      author,
      thumb,
      duration,
      streamUrl: `/api/music/stream?src=${encodeURIComponent(audioSrc)}`,
      url: `https://www.bilibili.com/video/${realBvid}${bili.page > 1 ? `?p=${bili.page}` : ''}`,
    };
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
    if (data?.type === 'rtc-leave') {
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: false,
        cfSessionId: '',
        tracks: {},
      });
      const rmEng = this.sql.exec('SELECT engine FROM rooms WHERE code = ?', session.room_code).toArray()[0]?.engine || '';
      if (rmEng !== 'agora') this.broadcastRtcPeers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-join') {
      const rmEng = this.sql.exec('SELECT engine FROM rooms WHERE code = ?', session.room_code).toArray()[0]?.engine || '';
      if (rmEng === 'agora') {
        try { ws.send(JSON.stringify({ type: 'engine-changed', engine: 'agora', snapshot: true })); } catch {}
        return;
      }
      const ownedCfSid = String(session.cf_session_id || '').slice(0, 128);
      const clientCfSid = typeof data.cfSessionId === 'string' ? data.cfSessionId.trim() : '';
      if (clientCfSid && !ownedCfSid) {
        try { ws.send(JSON.stringify({ type: 'sfu-reset' })); } catch {}
        return;
      }
      const cleanTracks = data.tracks && typeof data.tracks === 'object'
        ? this.sanitizeRtcTracks(data.tracks, ownedCfSid)
        : this.sanitizeRtcTracks(meta.tracks, ownedCfSid);
      if (Number(session.server_muted)) delete cleanTracks.mic;
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: ownedCfSid,
        tracks: cleanTracks,
      });
      this.broadcastRtcPeers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-tracks') {
      const rmEng = this.sql.exec('SELECT engine FROM rooms WHERE code = ?', session.room_code).toArray()[0]?.engine || '';
      if (rmEng === 'agora') return;
      const ownedCfSid = String(session.cf_session_id || '').slice(0, 128);
      const clientCfSid = typeof data.cfSessionId === 'string' ? data.cfSessionId.trim() : '';
      if (clientCfSid && !ownedCfSid) {
        try { ws.send(JSON.stringify({ type: 'sfu-reset' })); } catch {}
        return;
      }
      const cleanTracks = this.sanitizeRtcTracks(data.tracks, ownedCfSid);
      if (Number(session.server_muted)) delete cleanTracks.mic;
      ws.serializeAttachment({
        ...meta,
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: ownedCfSid,
        tracks: cleanTracks,
      });
      this.broadcastRtcPeers(session.room_code);
      return;
    }
    if (data?.type === 'rtc-signal') {
      if (!this.allowRate(this.rtcSignalRate, session.id, 120, 5000, now)) return;
      const rmEng = this.sql.exec('SELECT engine FROM rooms WHERE code = ?', session.room_code).toArray()[0]?.engine || '';
      if (rmEng === 'agora') return;
      const toUid = Number(data.toUid);
      if (!Number.isFinite(toUid) || !data.signal) return;
      const msg = JSON.stringify({
        type: 'rtc-signal',
        fromUid: session.member * 2,
        signal: data.signal,
      });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock.readyState !== 1) continue;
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
    if (data?.type === 'vibe-ambient') {
      if (!this.isRoomHost(session)) return;
      const scene = ['off', 'rain', 'fire', 'cafe'].includes(data.scene) ? data.scene : 'off';
      if (scene === 'off') this.roomAmbient.delete(session.room_code);
      else this.roomAmbient.set(session.room_code, scene);
      this.mirrorRoomAttachmentField(session.room_code, { ambientScene: scene === 'off' ? '' : scene });
      const out = JSON.stringify({ type: 'vibe-ambient', scene });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock === ws || sock.readyState !== 1) continue;
        try { sock.send(out); } catch {}
      }
      return;
    }
    if (data?.type === 'music-cmd') {
      if (!this.allowRate(this.musicRate, session.id, 30, 10000, now)) return;
      const action = String(data.action || '');
      const st = this.getOrCreateMusicState(session.room_code);
      const isHost = this.isRoomHost(session);

      if (action === 'set-lock') {
        if (!isHost) return;
        st.locked = Boolean(data.locked);
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'set-duration' || action === 'set-meta') {
        const tid = String(data.trackId || '');
        const tr = st.queue.find(x => x.id === tid);
        if (!tr) return;
        let changed = false;
        const dur = Math.max(0, Math.min(43200, Math.round(Number(data.duration) || 0)));
        if (dur > 0 && tr.duration !== dur) { tr.duration = dur; changed = true; }
        const newTitle = typeof data.title === 'string' ? data.title.trim().slice(0, 120) : '';
        if (newTitle && tr.title.startsWith('YouTube (')) { tr.title = newTitle; changed = true; }
        const newAuthor = typeof data.author === 'string' ? data.author.trim().slice(0, 48) : '';
        if (newAuthor && tr.author === 'YouTube') { tr.author = newAuthor; changed = true; }
        if (changed) this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'track-ended') {
        const cur = st.queue[st.currentIndex];
        if (!cur || !st.playing || cur.id !== String(data.trackId || '')) return;
        // Dedupe concurrent track-ended reports from multiple listeners using monotonic playId + 2s guard.
        const reportedPlayId = Number(data.playId || 0);
        if (reportedPlayId && st.playId && reportedPlayId !== st.playId) return;
        if (now - (st.updatedAt || 0) < 2000) return;
        st.playId = (st.playId || 1) + 1;
        if (st.loopMode === 'one') {
          st.position = 0;
          st.updatedAt = now;
          st.playing = true;
        } else if (st.currentIndex + 1 < st.queue.length) {
          st.currentIndex += 1;
          st.position = 0;
          st.updatedAt = now;
          st.playing = true;
        } else if (st.loopMode === 'list' && st.queue.length > 0) {
          st.currentIndex = 0;
          st.position = 0;
          st.updatedAt = now;
          st.playing = true;
        } else {
          st.playing = false;
          st.position = Number(cur.duration || 0);
          st.updatedAt = now;
        }
        this.broadcastMusicState(session.room_code);
        return;
      }

      // All user-initiated queue/playback commands respect host lock toggle.
      if (st.locked && !isHost) {
        try { ws.send(JSON.stringify({ type: 'music-denied' })); } catch {}
        return;
      }

      if (action === 'add' && data.track && typeof data.track === 'object') {
        if (st.queue.length >= 30) {
          try { ws.send(JSON.stringify({ type: 'music-error', error: '歌單已滿（最多 30 首）' })); } catch {}
          return;
        }
        const rawTr = data.track;
        const provider = rawTr.provider === 'youtube' ? 'youtube' : (rawTr.provider === 'bilibili' ? 'bilibili' : '');
        if (!provider) return;
        const cleanTrack = {
          id: randomBytes(8).toString('base64url'),
          provider,
          videoId: provider === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(String(rawTr.videoId || '')) ? String(rawTr.videoId) : '',
          bvid: provider === 'bilibili' && /^BV[0-9A-Za-z]{10}$/i.test(String(rawTr.bvid || '')) ? String(rawTr.bvid) : '',
          aid: provider === 'bilibili' ? Math.max(0, Math.floor(Number(rawTr.aid) || 0)) : 0,
          cid: Math.max(0, Math.floor(Number(rawTr.cid) || 0)),
          page: Math.max(1, Math.min(200, Math.floor(Number(rawTr.page) || 1))),
          title: String(rawTr.title || 'Untitled').trim().slice(0, 120),
          author: String(rawTr.author || '').trim().slice(0, 48),
          thumb: typeof rawTr.thumb === 'string' && /^https:\/\//i.test(rawTr.thumb) ? rawTr.thumb.slice(0, 260) : '',
          duration: Math.max(0, Math.min(43200, Math.round(Number(rawTr.duration) || 0))),
          streamUrl: provider === 'bilibili' && typeof rawTr.streamUrl === 'string' && rawTr.streamUrl.startsWith('/api/music/stream?src=')
            ? rawTr.streamUrl.slice(0, 1800)
            : '',
          embedFallback: provider === 'bilibili' && Boolean(rawTr.embedFallback),
          url: typeof rawTr.url === 'string' && /^https:\/\//i.test(rawTr.url) ? rawTr.url.slice(0, 260) : '',
          addedBy: String(session.nickname || '').slice(0, 24),
          addedByUid: session.member * 2,
        };
        if (provider === 'youtube' && !cleanTrack.videoId) return;
        if (provider === 'bilibili' && !cleanTrack.bvid && !cleanTrack.aid) return;
        st.queue.push(cleanTrack);
        if (st.currentIndex < 0 || !st.queue[st.currentIndex]) {
          st.currentIndex = st.queue.length - 1;
          st.position = 0;
          st.updatedAt = now;
          st.playId = (st.playId || 1) + 1;
          st.playing = true;
        }
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'play') {
        if (!st.queue.length) return;
        if (st.currentIndex < 0 || st.currentIndex >= st.queue.length) {
          st.currentIndex = 0;
          st.position = 0;
        } else {
          st.position = this.musicCurrentPosition(st, now);
          const dur = Number(st.queue[st.currentIndex]?.duration || 0);
          if (dur > 0 && st.position >= dur - 0.5) st.position = 0;
        }
        st.playing = true;
        st.playId = (st.playId || 1) + 1;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'pause') {
        if (!st.queue.length || st.currentIndex < 0) return;
        st.position = this.musicCurrentPosition(st, now);
        st.playing = false;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'seek') {
        const cur = st.queue[st.currentIndex];
        if (!cur) return;
        const pos = Math.max(0, Number(data.position) || 0);
        st.position = cur.duration > 0 ? Math.min(cur.duration, pos) : pos;
        st.playId = (st.playId || 1) + 1;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'next' || action === 'prev') {
        if (!st.queue.length) return;
        const delta = action === 'next' ? 1 : -1;
        st.currentIndex = (st.currentIndex + delta + st.queue.length) % st.queue.length;
        st.position = 0;
        st.playing = true;
        st.playId = (st.playId || 1) + 1;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'jump') {
        const idx = Math.floor(Number(data.index));
        if (!Number.isFinite(idx) || idx < 0 || idx >= st.queue.length) return;
        st.currentIndex = idx;
        st.position = 0;
        st.playing = true;
        st.playId = (st.playId || 1) + 1;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'remove') {
        const idx = Math.floor(Number(data.index));
        if (!Number.isFinite(idx) || idx < 0 || idx >= st.queue.length) return;
        st.queue.splice(idx, 1);
        if (!st.queue.length) {
          st.currentIndex = -1;
          st.playing = false;
          st.position = 0;
          st.updatedAt = now;
        } else if (idx < st.currentIndex) {
          st.currentIndex -= 1;
        } else if (idx === st.currentIndex) {
          if (st.currentIndex >= st.queue.length) st.currentIndex = 0;
          st.position = 0;
          st.playId = (st.playId || 1) + 1;
          st.updatedAt = now;
        }
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'clear') {
        st.queue = [];
        st.currentIndex = -1;
        st.playing = false;
        st.position = 0;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'loop') {
        const modes = ['list', 'one', 'off'];
        const nextMode = modes.includes(data.mode) ? data.mode : modes[(modes.indexOf(st.loopMode) + 1) % modes.length];
        st.loopMode = nextMode;
        this.broadcastMusicState(session.room_code);
        return;
      }
      return;
    }
    if (data?.type === 'vibe-sticker-throw') {
      if (!this.allowRate(this.vibeThrowRate, session.id, 6, 3000, now)) return;
      const stickerId = typeof data.stickerId === 'string' ? data.stickerId.slice(0, 48) : '';
      if (!stickerId) return;
      const out = JSON.stringify({
        type: 'vibe-sticker-throw',
        fromUid: session.member * 2,
        stickerId,
        fromLeft: Boolean(data.fromLeft),
        speedX: Math.max(2, Math.min(16, Number(data.speedX) || 7)),
        speedY: Math.max(2, Math.min(16, Number(data.speedY) || 8)),
      });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock === ws || sock.readyState !== 1) continue;
        try { sock.send(out); } catch {}
      }
      return;
    }
    if (data?.type === 'room_mode') {
      if (!this.allowRate(this.roomModeRate, session.id, 6, 5000, now)) return;
      const mode = data.mode === 'spatial' ? 'spatial' : 'grid';
      if (mode === 'grid') {
        this.roomMode.delete(session.room_code);
        this.roomSpatialCoords.delete(session.room_code);
        this.mirrorRoomAttachmentField(session.room_code, { roomMode: 'grid', spatialPos: null });
      } else {
        this.roomMode.set(session.room_code, 'spatial');
        this.mirrorRoomAttachmentField(session.room_code, { roomMode: 'spatial' });
      }
      const out = JSON.stringify({
        type: 'room_mode',
        mode,
        fromUid: session.member * 2,
        fromName: String(session.nickname || '').slice(0, 24),
      });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock === ws || sock.readyState !== 1) continue;
        try { sock.send(out); } catch {}
      }
      return;
    }
    if (data?.type === 'spatial-pos' || data?.type === 'spatial_move') {
      if (!this.allowRate(this.spatialRate, session.id, 18, 1000, now)) return;
      const rawX = Number(data.x);
      const rawY = Number(data.y);
      const x = Math.max(0, Math.min(1, Number.isFinite(rawX) ? rawX : 0.5));
      const y = Math.max(0, Math.min(1, Number.isFinite(rawY) ? rawY : 0.5));
      const shout = Boolean(data.shout);
      const uid = session.member * 2;
      let coords = this.roomSpatialCoords.get(session.room_code);
      if (!coords) { coords = new Map(); this.roomSpatialCoords.set(session.room_code, coords); }
      const posObj = { x, y, shout };
      coords.set(uid, posObj);
      try { ws.serializeAttachment({ ...meta, spatialPos: posObj, roomMode: 'spatial' }); } catch {}
      const out = JSON.stringify({ type: 'spatial-pos', fromUid: uid, x, y, shout });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock === ws || sock.readyState !== 1) continue;
        try { sock.send(out); } catch {}
      }
      return;
    }
    if (data?.type === 'board-event') {
      if (!this.allowRate(this.boardRate, session.id, 45, 1000, now) || rawLen > 1024) return;
      const kind = ['stroke', 'clear', 'stone', 'gomoku-reset'].includes(data.kind) ? data.kind : '';
      if (!kind) return;
      const out = JSON.stringify({
        type: 'board-event',
        fromUid: session.member * 2,
        kind,
        x0: Math.max(0, Math.min(1, Number(data.x0) || 0)),
        y0: Math.max(0, Math.min(1, Number(data.y0) || 0)),
        x1: Math.max(0, Math.min(1, Number(data.x1) || 0)),
        y1: Math.max(0, Math.min(1, Number(data.y1) || 0)),
        color: typeof data.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(data.color) ? data.color : '#7CC6FE',
        row: Math.max(0, Math.min(14, Math.floor(Number(data.row) || 0))),
        col: Math.max(0, Math.min(14, Math.floor(Number(data.col) || 0))),
        stoneColor: Number(data.color) === 2 ? 2 : 1,
      });
      // Preserve numeric color for gomoku stones cleanly
      const finalOut = kind === 'stone'
        ? JSON.stringify({ type: 'board-event', fromUid: session.member * 2, kind, row: Math.max(0, Math.min(14, Math.floor(Number(data.row) || 0))), col: Math.max(0, Math.min(14, Math.floor(Number(data.col) || 0))), color: Number(data.color) === 2 ? 2 : 1 })
        : out;
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        if (sock === ws || sock.readyState !== 1) continue;
        try { sock.send(finalOut); } catch {}
      }
      return;
    }
    if (data?.type === 'presence-update') {
      if (!this.allowRate(this.presenceRate, session.id, 10, 10000, now)) return;
      const game = typeof data.game === 'string' ? data.game.trim().slice(0, 32) : '';
      const afk = Boolean(data.afk);
      const out = JSON.stringify({ type: 'presence-update', fromUid: session.member * 2, game, afk });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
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
    try { ws.serializeAttachment({ ...meta, rtcOnline: false, rcReady: false, acProtected: false, drawDisabled: false, rcPendingFrom: 0, rcGrantedTo: 0, watching: 0, tracks: {}, hb: 0 }); } catch {}
    try { ws.close(); } catch {}
    if (meta?.roomCode) {
      let hasOtherLiveUid = false;
      if (meta?.uid) {
        for (const sock of this.ctx.getWebSockets(meta.roomCode)) {
          if (sock === ws || sock.readyState !== 1) continue;
          const sm = sock.deserializeAttachment();
          if (sm?.uid === meta.uid) { hasOtherLiveUid = true; break; }
        }
      }
      if (meta?.uid && !hasOtherLiveUid) this.clearRcReferencesToPeer(meta.roomCode, meta.uid, ws);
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
      return new Response(null, { status: 204, headers: corsHeaders(request) });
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
      // Close any superseded zombie sockets for this exact session token so broadcasts never prefer stale attachments.
      const selfUid = session.member * 2;
      let supersededRcReset = false;
      const rcPeersToNotify = new Set();
      for (const oldSock of this.ctx.getWebSockets(session.room_code)) {
        const sm = oldSock.deserializeAttachment();
        if (sm?.token === token) {
          if (sm.rcGrantedTo) { rcPeersToNotify.add(sm.rcGrantedTo); supersededRcReset = true; }
          if (sm.rcPendingFrom) { rcPeersToNotify.add(sm.rcPendingFrom); supersededRcReset = true; }
          try {
            oldSock.serializeAttachment({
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
          try { oldSock.close(4000, 'superseded'); } catch {}
        } else if (sm && (sm.rcGrantedTo === selfUid || sm.rcPendingFrom === selfUid)) {
          rcPeersToNotify.add(sm.uid);
          supersededRcReset = true;
        }
      }
      if (supersededRcReset) {
        this.clearRcReferencesToPeer(session.room_code, selfUid);
        const revokeMsg = JSON.stringify({ type: 'rc-revoke', fromUid: selfUid, fromName: session.nickname || '', reason: 'ended' });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          if (sock.readyState !== 1) continue;
          const sm = sock.deserializeAttachment();
          if (sm?.uid && rcPeersToNotify.has(sm.uid)) {
            try { sock.send(revokeMsg); } catch {}
          }
        }
      }
      const ephemeral = this.hydrateEphemeralRoomState(session.room_code);
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server, [session.room_code]);
      server.serializeAttachment({
        token,
        roomCode: session.room_code,
        uid: selfUid,
        watching: 0,
        drawDisabled: Boolean(session.draw_disabled),
        roomMode: ephemeral.mode,
        ambientScene: ephemeral.amb,
        spatialPos: ephemeral.coords?.get(selfUid) || null,
        hb: now,
      });
      try {
        server.send(JSON.stringify({ type: 'history', messages: this.recentMessages(session.room_code) }));
        const rmEng = this.sql.exec('SELECT engine FROM rooms WHERE code = ?', session.room_code).toArray()[0]?.engine || '';
        if (rmEng) {
          server.send(JSON.stringify({ type: 'engine-changed', engine: rmEng, snapshot: true }));
        }
        // Always push current rtc-peers snapshot on connect for P2P/SFU rooms so reconnecting clients never get stuck in a 1-person ghost room.
        if (rmEng !== 'agora') {
          const { peers } = this.collectRtcPeers(session.room_code, server);
          if (peers.length) {
            server.send(JSON.stringify({ type: 'rtc-peers', peers }));
          }
        }
        if (ephemeral.mode === 'spatial') {
          const coords = ephemeral.coords ? [...ephemeral.coords.entries()].map(([uid, p]) => ({ uid, ...p })) : [];
          server.send(JSON.stringify({ type: 'room_mode', mode: 'spatial', coords, snapshot: true }));
        }
        if (ephemeral.amb) {
          server.send(JSON.stringify({ type: 'vibe-ambient', scene: ephemeral.amb }));
        }
        const activeMusic = this.roomMusic.get(session.room_code);
        if (activeMusic && (activeMusic.queue.length > 0 || activeMusic.locked)) {
          server.send(JSON.stringify({ type: 'music-state', state: activeMusic, serverNow: now }));
        }
      } catch {}
      this.broadcastWatchers(session.room_code);
      this.broadcastRcHosts(session.room_code);
      return new Response(null, { status: 101, webSocket: client });
    }

    // Bilibili audio-only Range proxy for Music Bot (strict CDN allowlist, zero DO RAM buffering)
    if (request.method === 'GET' && p === '/api/music/stream') {
      const token = url.searchParams.get('token') || request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return new Response('Unauthorized', { status: 401, headers: corsHeaders(request) });
      const rawSrc = url.searchParams.get('src') || '';
      let targetUrl;
      try {
        targetUrl = new URL(rawSrc);
        if (targetUrl.protocol !== 'https:' || !isAllowedBiliAudioHost(targetUrl.hostname)) {
          return new Response('Forbidden', { status: 403, headers: corsHeaders(request) });
        }
      } catch {
        return new Response('Bad Request', { status: 400, headers: corsHeaders(request) });
      }
      const reqHeaders = new Headers({
        'User-Agent': BILI_UA,
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      });
      const range = request.headers.get('range');
      if (range) reqHeaders.set('Range', range);
      try {
        const upstream = await fetch(targetUrl.toString(), { method: 'GET', headers: reqHeaders });
        if (!upstream.ok && upstream.status !== 206) {
          return new Response('Upstream error', { status: upstream.status === 403 ? 403 : 502, headers: corsHeaders(request) });
        }
        const outHeaders = new Headers(corsHeaders(request));
        const ct = (upstream.headers.get('content-type') || 'audio/mp4').toLowerCase();
        const isDashAudio = targetUrl.pathname.includes('.m4s') || ct.includes('octet-stream') || ct.includes('video/mp4');
        outHeaders.set('Content-Type', isDashAudio ? 'audio/mp4' : ct);
        outHeaders.set('Accept-Ranges', 'bytes');
        outHeaders.set('Cache-Control', 'private, max-age=1800');
        for (const h of ['content-length', 'content-range']) {
          const v = upstream.headers.get(h);
          if (v) outHeaders.set(h, v);
        }
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      } catch {
        return new Response('Stream proxy error', { status: 502, headers: corsHeaders(request) });
      }
    }

    // File download endpoint (streamed chunk-by-chunk with HTTP Range 206 support for iOS/Safari <video>/<audio> clips)
    if (request.method === 'GET' && p.startsWith('/api/file/')) {
      const fileId = p.slice('/api/file/'.length);
      const token = url.searchParams.get('token') || request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return new Response('Unauthorized', { status: 401, headers: corsHeaders(request) });
      const meta = this.sql.exec('SELECT * FROM files WHERE id = ? AND room_code = ?', fileId, session.room_code).toArray()[0];
      if (!meta) return new Response('Not Found', { status: 404, headers: corsHeaders(request) });
      const chunkRows = this.sql.exec(
        'SELECT idx, LENGTH(data) AS len FROM file_chunks WHERE file_id = ? ORDER BY idx ASC',
        fileId
      ).toArray();
      const total = chunkRows.reduce((acc, r) => acc + Number(r.len || 0), 0);
      const forceDownload = url.searchParams.get('download') === '1';
      const isInlineImage = INLINE_IMAGE_TYPES.has(meta.mime) && !forceDownload;
      const isInlineMedia = INLINE_MEDIA_TYPES.has(meta.mime) && !forceDownload;
      const encodedName = encodeURIComponent(meta.name);
      const rangeHeader = request.headers.get('range') || '';
      let rangeStart = 0;
      let rangeEnd = Math.max(0, total - 1);
      let isPartial = false;
      if (rangeHeader && total > 0) {
        const m = rangeHeader.match(/^bytes=(\d*)-(\d*)$/i);
        if (m) {
          const s = m[1] === '' ? null : Number(m[1]);
          const e = m[2] === '' ? null : Number(m[2]);
          if (s === null && e !== null && e > 0) {
            rangeStart = Math.max(0, total - e);
            rangeEnd = total - 1;
            isPartial = true;
          } else if (s !== null) {
            rangeStart = s;
            rangeEnd = e !== null ? Math.min(total - 1, e) : (total - 1);
            if (rangeStart >= total || rangeStart > rangeEnd) {
              return new Response(null, {
                status: 416,
                headers: {
                  ...corsHeaders(request),
                  'Content-Range': `bytes */${total}`,
                },
              });
            }
            isPartial = true;
          }
        }
      }
      const sendLen = total > 0 ? (rangeEnd - rangeStart + 1) : 0;
      // Compute starting chunk offset for O(1) seek across 900KB chunks.
      const plan = [];
      let cursor = 0;
      for (const cr of chunkRows) {
        const clen = Number(cr.len || 0);
        const cStart = cursor;
        const cEnd = cursor + clen - 1;
        cursor += clen;
        if (clen <= 0 || cEnd < rangeStart || cStart > rangeEnd) continue;
        plan.push({
          idx: Number(cr.idx),
          sliceStart: Math.max(0, rangeStart - cStart),
          sliceEnd: Math.min(clen, rangeEnd - cStart + 1),
        });
      }
      let planPos = 0;
      const sql = this.sql;
      const bodyStream = new ReadableStream({
        pull(controller) {
          if (planPos >= plan.length) {
            controller.close();
            return;
          }
          const step = plan[planPos++];
          const row = sql.exec(
            'SELECT data FROM file_chunks WHERE file_id = ? AND idx = ? LIMIT 1',
            fileId,
            step.idx
          ).toArray()[0];
          if (!row?.data) {
            controller.close();
            return;
          }
          const bytes = row.data instanceof ArrayBuffer
            ? new Uint8Array(row.data)
            : new Uint8Array(row.data.buffer || row.data, row.data.byteOffset || 0, row.data.byteLength);
          const slice = (step.sliceStart > 0 || step.sliceEnd < bytes.byteLength)
            ? bytes.subarray(step.sliceStart, step.sliceEnd)
            : bytes;
          controller.enqueue(slice);
        },
      });
      const contentType = (isInlineImage || isInlineMedia) ? meta.mime : 'application/octet-stream';
      const headers = new Headers({
        ...corsHeaders(request),
        'Content-Type': contentType,
        'Content-Length': String(sendLen),
        'Accept-Ranges': 'bytes',
        'Content-Disposition': `${(isInlineImage || isInlineMedia) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodedName}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      });
      if (isPartial) headers.set('Content-Range', `bytes ${rangeStart}-${rangeEnd}/${total}`);
      if (!isInlineImage) {
        headers.set('Content-Security-Policy', isInlineMedia ? "default-src 'none'; media-src 'self'" : 'sandbox');
      }
      return new Response(bodyStream, { status: isPartial ? 206 : 200, headers });
    }

    // Binary file upload endpoint (streamed in ~900KB chunks with atomic per-room quota, rate limit & orphan cleanup)
    if (request.method === 'POST' && p === '/api/upload') {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      if (!this.allowRate(this.uploadRate, session.id, 6, 30000, now)) {
        return jsonResponse({ error: '上传太频繁，请稍后再试', code: 'RATE_LIMITED' }, 429);
      }
      const declaredLen = Number(request.headers.get('content-length') || 0);
      if (declaredLen > MAX_FILE_BYTES) {
        return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
      }
      // FIFO-evict oldest room files when hitting 60-file count or 50MB quota so long rooms never lock out uploads.
      const evictOldestRoomFiles = (needBytes = 0) => {
        for (let guard = 0; guard < 12; guard++) {
          const st = this.sql.exec(
            'SELECT COALESCE(SUM(size), 0) AS used, COUNT(*) AS cnt FROM files WHERE room_code = ?',
            session.room_code
          ).toArray()[0];
          const used = Number(st?.used || 0);
          const cnt = Number(st?.cnt || 0);
          const inflightNow = Number(this.inflightUploadBytes.get(session.room_code) || 0);
          if (cnt < 60 && used + inflightNow + needBytes <= MAX_ROOM_FILE_BYTES) break;
          const oldest = this.sql.exec(
            'SELECT id FROM files WHERE room_code = ? ORDER BY created_at ASC LIMIT 1',
            session.room_code
          ).toArray()[0];
          if (!oldest?.id) break;
          this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', oldest.id);
          this.sql.exec('DELETE FROM files WHERE id = ?', oldest.id);
        }
      };
      evictOldestRoomFiles(declaredLen > 0 ? declaredLen : 0);
      const roomStat = this.sql.exec(
        'SELECT COALESCE(SUM(size), 0) AS used, COUNT(*) AS cnt FROM files WHERE room_code = ?',
        session.room_code
      ).toArray()[0];
      const roomUsed = Number(roomStat?.used || 0);
      const inflightBefore = Number(this.inflightUploadBytes.get(session.room_code) || 0);
      if (roomUsed + inflightBefore >= MAX_ROOM_FILE_BYTES || (declaredLen > 0 && roomUsed + inflightBefore + declaredLen > MAX_ROOM_FILE_BYTES)) {
        return jsonResponse({ error: '房间文件总容量已达上限（50 MB）', code: 'FILE_TOO_LARGE' }, 413, request);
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
      let reservedBytes = 0;
      const cleanupOrphans = () => {
        try { this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', fileId); } catch {}
      };
      const releaseInflight = () => {
        if (reservedBytes > 0) {
          const cur = Number(this.inflightUploadBytes.get(session.room_code) || 0);
          const next = Math.max(0, cur - reservedBytes);
          if (next === 0) this.inflightUploadBytes.delete(session.room_code);
          else this.inflightUploadBytes.set(session.room_code, next);
          reservedBytes = 0;
        }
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
          const curInflight = Number(this.inflightUploadBytes.get(session.room_code) || 0);
          const liveUsed = Number(
            this.sql.exec('SELECT COALESCE(SUM(size), 0) AS used FROM files WHERE room_code = ?', session.room_code).toArray()[0]?.used || 0
          );
          if (liveUsed + curInflight + value.byteLength > MAX_ROOM_FILE_BYTES) {
            try { await reader.cancel(); } catch {}
            cleanupOrphans();
            return jsonResponse({ error: '房间文件总容量已达上限（50 MB）', code: 'FILE_TOO_LARGE' }, 413);
          }
          this.inflightUploadBytes.set(session.room_code, curInflight + value.byteLength);
          reservedBytes += value.byteLength;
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
        // Re-verify room & session still exist after async body streaming to prevent orphan SQLite BLOBs.
        const stillExists = this.sql.exec('SELECT 1 FROM rooms WHERE code = ? LIMIT 1', session.room_code).toArray().length > 0;
        if (!stillExists) {
          cleanupOrphans();
          return jsonResponse({ error: '房间已关闭', code: 'ROOM_CLOSED' }, 410);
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
      } finally {
        releaseInflight();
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
      const avatar = (isCustom || RANDOM_AVATAR_PRESETS.includes(customAv)) ? customAv : this.pickUniqueAvatar(channel);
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
      const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!this.allowRate(this.joinRate, clientIp, 15, 60000, now)) {
        return jsonResponse({ error: '进房尝试过于频繁，请稍后再试', code: 'RATE_LIMITED' }, 429);
      }
      const code = String(data.invite || '').replace(/\s+/g, '');
      const rm = this.sql.exec('SELECT code, channel, next_member, engine, locked, host_member FROM rooms WHERE code = ?', code).toArray()[0];
      if (!rm) {
        return jsonResponse({ error: '邀请码无效或房间已过期', code: 'INVALID_INVITE' }, 403);
      }
      const clientId = sanitizeClientId(data.clientId);
      const oldSessions = clientId
        ? this.sql.exec(
            'SELECT id, member, cf_session_id, server_muted, server_deafened FROM sessions WHERE room_code = ? AND client_id = ?',
            rm.code,
            clientId
          ).toArray()
        : [];
      // Allow same-device seamless reconnect (e.g. host refresh) even when the room is locked.
      if (rm.locked && !oldSessions.length) {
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
      const avatar = (isCustom || RANDOM_AVATAR_PRESETS.includes(customAv)) ? customAv : this.pickUniqueAvatar(rm.channel);
      const avatarBg = isCustom ? sanitizeAvatarBg(data.avatarBg) : '';
      const member = rm.next_member;
      let effectiveHostMember = Number(rm.host_member || 1);
      let hostTransferredToSelf = false;
      const replacedUids = [];

      // Same-device seamless takeover: only match valid non-empty clientId (>= 8 chars).
      let carriedServerMuted = 0;
      let carriedServerDeafened = 0;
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
          this.roomSpatialCoords.get(rm.code)?.delete(oldUid);
          this.clearRcReferencesToPeer(rm.code, oldUid);
          replacedUids.push(oldUid);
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
        ? this.buildTicket(keys, rm.channel, member, false, false, Boolean(carriedServerMuted))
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

    if (p === '/api/handoff/check') {
      const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
      if (!this.allowRate(this.handoffRate, clientIp, 10, 60000, now)) {
        return jsonResponse({ ok: true, active: false });
      }
      const nick = typeof data.nickname === 'string' ? data.nickname.trim().toLowerCase() : '';
      const key = nick ? `${clientIp}::${nick}` : '';
      const rec = key ? this.handoffs.get(key) : null;
      if (rec && rec.expiresAt > now) {
        return jsonResponse({ ok: true, active: true, roomCode: rec.roomCode, expiresIn: Math.ceil((rec.expiresAt - now) / 1000) });
      }
      if (key && rec) this.handoffs.delete(key);
      return jsonResponse({ ok: true, active: false });
    }

    if (['/api/ticket', '/api/members', '/api/sample', '/api/leave', '/api/close', '/api/engine', '/api/lock', '/api/kick', '/api/moderate', '/api/handoff/create', '/api/music/auth', '/api/music/resolve', '/api/chat/send', '/api/chat/history', '/api/rtc/ice', '/api/rtc/cf'].includes(p)) {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) {
        return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      }

      if (p === '/api/music/auth') {
        if (data.kind === 'resolve') {
          if (!this.allowRate(this.musicRate, session.id, 15, 60000, now)) {
            return jsonResponse({ error: '點歌太頻繁，請稍候再試', code: 'RATE_LIMITED' }, 429, request);
          }
          const st = this.roomMusic.get(session.room_code);
          if (st?.locked && !this.isRoomHost(session) && !data.refreshOnly) {
            return jsonResponse({ error: '房主已鎖定點歌台，目前僅房主可點歌', code: 'FORBIDDEN' }, 403, request);
          }
        }
        return jsonResponse({ ok: true }, 200, request);
      }

      if (p === '/api/music/resolve') {
        if (!this.allowRate(this.musicRate, session.id, 15, 60000, now)) {
          return jsonResponse({ error: '點歌太頻繁，請稍候再試', code: 'RATE_LIMITED' }, 429, request);
        }
        const st = this.roomMusic.get(session.room_code);
        if (st?.locked && !this.isRoomHost(session) && !data.refreshOnly) {
          return jsonResponse({ error: '房主已鎖定點歌台，目前僅房主可點歌', code: 'FORBIDDEN' }, 403, request);
        }
        try {
          const track = await this.resolveMusicTrack(data.url);
          return jsonResponse({ ok: true, track }, 200, request);
        } catch (err) {
          return jsonResponse(
            { error: err?.message || '解析連結失敗', code: err?.code || 'UPSTREAM_ERROR' },
            err?.status || 502,
            request
          );
        }
      }

      if (p === '/api/handoff/create') {
        const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
        const nick = String(session.nickname || '').trim().toLowerCase();
        if (!nick) return jsonResponse({ error: '无效昵称', code: 'BAD_JSON' }, 400);
        if (this.handoffs.size > 256) {
          for (const [k, v] of this.handoffs.entries()) {
            if (!v || v.expiresAt <= now) this.handoffs.delete(k);
          }
        }
        const key = `${clientIp}::${nick}`;
        this.handoffs.set(key, {
          roomCode: session.room_code,
          member: session.member,
          sessionId: session.id,
          ip: clientIp,
          expiresAt: now + 30000,
        });
        return jsonResponse({ ok: true, roomCode: session.room_code, expiresIn: 30 });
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
        if (nextEngine !== 'cf') {
          const sfuRows = this.sql.exec(
            "SELECT cf_session_id FROM sessions WHERE room_code = ? AND cf_session_id != ''",
            session.room_code
          ).toArray();
          for (const row of sfuRows) {
            if (row?.cf_session_id) this.closeCfSfuSessionAsync(row.cf_session_id);
          }
          this.sql.exec("UPDATE sessions SET cf_session_id = '' WHERE room_code = ?", session.room_code);
        }
        this.sql.exec('UPDATE rooms SET engine = ?, seen = ? WHERE code = ?', nextEngine, now, session.room_code);
        const payload = JSON.stringify({ type: 'engine-changed', engine: nextEngine });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          try {
            const sm = sock.deserializeAttachment();
            if (sm) sock.serializeAttachment({ ...sm, rtcOnline: false, cfSessionId: '', tracks: {} });
          } catch {}
          try { sock.send(payload); } catch {}
        }
        return jsonResponse({ ok: true, engine: nextEngine });
      }

      if (p === '/api/rtc/ice') {
        if (!this.allowRate(this.iceRate, session.id, 10, 60000, now)) {
          return jsonResponse({ iceServers: [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }] });
        }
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
          if (!this.allowRate(this.cfNewRate, session.id, 8, 60000, now)) {
            return jsonResponse({ error: '重建媒体会话过于频繁', code: 'RATE_LIMITED' }, 429);
          }
          method = 'POST';
          path = `/v1/apps/${appId}/sessions/new`;
        } else if (action === 'tracksNew' && sfuSessionId) {
          if (!session.cf_session_id || session.cf_session_id !== sfuSessionId) {
            return jsonResponse({ error: '无权操作该 SFU 会话', code: 'FORBIDDEN' }, 403);
          }
          // Verify every remote track pull belongs to a session inside the same room & enforce server moderation.
          const reqTracks = Array.isArray(data.payload?.tracks) ? data.payload.tracks : [];
          for (const tr of reqTracks) {
            if (tr?.location === 'local' && Number(session.server_muted) && typeof tr.trackName === 'string' && tr.trackName.startsWith('mic-')) {
              return jsonResponse({ error: '已被房主静音，无法发布麦克风', code: 'FORBIDDEN' }, 403);
            }
            if (tr?.location === 'remote') {
              if (Number(session.server_deafened) && typeof tr.trackName === 'string' && (tr.trackName.startsWith('mic-') || tr.trackName.startsWith('screenAudio-'))) {
                return jsonResponse({ error: '已被房主拒听，无法拉取音频流', code: 'FORBIDDEN' }, 403);
              }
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
              if (session.cf_session_id && session.cf_session_id !== parsed.sessionId) {
                this.closeCfSfuSessionAsync(session.cf_session_id);
              }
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
        const isScreenReq = data.screen === true;
        const forceSub = !isScreenReq && Boolean(session.server_muted);
        return jsonResponse(this.buildTicket(keys, session.channel, session.member, isScreenReq, data.watchOnly === true, forceSub));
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
        this.roomSpatialCoords.get(session.room_code)?.delete(targetUid);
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
          'SELECT id, server_muted, server_deafened, cf_session_id FROM sessions WHERE room_code = ? AND member = ? LIMIT 1',
          session.room_code,
          targetMember
        ).toArray()[0];
        if (!row) {
          return jsonResponse({ error: '该成员已离开房间', code: 'NOT_FOUND' }, 404, request);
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
        let tracksChanged = false;
        const needSfuReset = Boolean((nextMuted || nextDeafened) && row.cf_session_id);
        if (needSfuReset) {
          this.closeCfSfuSessionAsync(row.cf_session_id);
          this.sql.exec("UPDATE sessions SET cf_session_id = '' WHERE id = ?", row.id);
        }
        const modPayload = JSON.stringify({
          type: 'member-moderated',
          uid: targetUid,
          serverMuted: Boolean(nextMuted),
          serverDeafened: Boolean(nextDeafened),
        });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          if (sock.readyState !== 1) continue;
          const sm = sock.deserializeAttachment();
          if (sm?.uid === targetUid && (nextMuted || needSfuReset)) {
            const nextTracks = sm.tracks && typeof sm.tracks === 'object' ? { ...sm.tracks } : {};
            if (nextMuted && nextTracks.mic) {
              delete nextTracks.mic;
              tracksChanged = true;
            }
            try {
              sock.serializeAttachment({
                ...sm,
                ...(needSfuReset ? { cfSessionId: '' } : {}),
                tracks: nextTracks,
              });
            } catch {}
            if (needSfuReset) {
              try { sock.send(JSON.stringify({ type: 'sfu-reset' })); } catch {}
              tracksChanged = true;
            }
          }
          try { sock.send(modPayload); } catch {}
        }
        if (tracksChanged) this.broadcastRtcPeers(session.room_code);
        return jsonResponse({
          ok: true,
          uid: targetUid,
          serverMuted: Boolean(nextMuted),
          serverDeafened: Boolean(nextDeafened),
        }, 200, request);
      }
      if (p === '/api/members') {
        const rm = this.sql.exec('SELECT locked, host_member, engine FROM rooms WHERE code = ?', session.room_code).toArray()[0];
        return jsonResponse({
          members: this.activeMembers(session.channel),
          profiles: this.activeProfiles(session.channel),
          locked: Boolean(rm?.locked),
          hostMember: Number(rm?.host_member || 1),
          engine: rm?.engine || 'agora',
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
        this.roomSpatialCoords.get(session.room_code)?.delete(selfUid);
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
      if (p === '/api/sample') {
        const rm = this.sql.exec('SELECT engine, host_member FROM rooms WHERE code = ?', session.room_code).toArray()[0];
        return jsonResponse({
          ok: true,
          engine: rm?.engine || 'agora',
          hostMember: Number(rm?.host_member || 1),
        });
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: '没有这个页面', code: 'NOT_FOUND' }, 404);
  }
}

let edgeBiliCookie = { cookie: '', exp: 0 };
let edgeWbiKey = { key: '', exp: 0 };

async function getEdgeBiliCookie(env) {
  const now = Date.now();
  const sess = String(env?.BILI_SESSDATA || '').trim();
  if (edgeBiliCookie.cookie && edgeBiliCookie.exp > now) {
    return sess ? `${edgeBiliCookie.cookie}; SESSDATA=${sess}` : edgeBiliCookie.cookie;
  }
  try {
    const resp = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
      headers: { 'User-Agent': BILI_UA },
    });
    if (resp.ok) {
      const json = await resp.json();
      const b3 = json?.data?.b_3;
      const b4 = json?.data?.b_4;
      if (b3) {
        const base = `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}; b_nut=${Math.floor(now / 1000)}`;
        edgeBiliCookie = { cookie: base, exp: now + 6 * 60 * 60 * 1000 };
        return sess ? `${base}; SESSDATA=${sess}` : base;
      }
    }
  } catch {}
  const synthetic = `buvid3=${crypto.randomUUID().toUpperCase()}infoc; b_nut=${Math.floor(now / 1000)}`;
  edgeBiliCookie = { cookie: synthetic, exp: now + 60 * 60 * 1000 };
  return sess ? `${synthetic}; SESSDATA=${sess}` : synthetic;
}

async function getEdgeWbiKey(cookie) {
  const now = Date.now();
  if (edgeWbiKey.key && edgeWbiKey.exp > now) return edgeWbiKey.key;
  try {
    const headers = { 'User-Agent': BILI_UA, Referer: 'https://www.bilibili.com/' };
    if (cookie) headers.Cookie = cookie;
    const resp = await fetch('https://api.bilibili.com/x/web-interface/nav', { headers });
    if (!resp.ok) return '';
    const json = await resp.json();
    const key = computeWbiMixinKey(json?.data?.wbi_img?.img_url, json?.data?.wbi_img?.sub_url);
    if (key) edgeWbiKey = { key, exp: now + 30 * 60 * 1000 };
    return key;
  } catch {
    return '';
  }
}

function extractBalancedJson(html, marker) {
  const idx = html.indexOf(marker);
  if (idx === -1) return null;
  let i = idx + marker.length;
  while (i < html.length && html[i] !== '{') i++;
  if (i >= html.length) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let j = i; j < Math.min(html.length, i + 450000); j++) {
    const ch = html[j];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
    } else {
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try { return JSON.parse(html.slice(i, j + 1)); } catch { return null; }
        }
      }
    }
  }
  return null;
}

async function resolveMusicTrackAtEdge(rawInput, env) {
  const extracted = extractUrlFromInput(rawInput);
  if (!extracted) throw Object.assign(new Error('請輸入有效的 YouTube 或 Bilibili 連結'), { code: 'BAD_JSON', status: 400 });

  const ytId = parseYouTubeId(extracted);
  if (ytId) {
    const watchUrl = `https://www.youtube.com/watch?v=${ytId}`;
    let title = `YouTube (${ytId})`;
    let author = 'YouTube';
    let thumb = `https://i.ytimg.com/vi/${ytId}/hqdefault.jpg`;
    for (const metaUrl of [
      `https://www.youtube.com/oembed?url=${encodeURIComponent(watchUrl)}&format=json`,
      `https://noembed.com/embed?url=${encodeURIComponent(watchUrl)}`,
    ]) {
      try {
        const oembed = await fetch(metaUrl, { headers: { 'User-Agent': BILI_UA, Accept: 'application/json' } });
        if (oembed.ok) {
          const info = await oembed.json();
          const tStr = String(info?.title || '').trim();
          if (tStr && !/^https?:\/\//i.test(tStr)) {
            title = tStr.slice(0, 120);
            if (info?.author_name) author = String(info.author_name).trim().slice(0, 48);
            if (info?.thumbnail_url && /^https:\/\//i.test(info.thumbnail_url)) thumb = String(info.thumbnail_url).slice(0, 260);
            break;
          }
        }
      } catch {}
    }
    return {
      provider: 'youtube',
      videoId: ytId,
      bvid: '',
      cid: 0,
      page: 1,
      title,
      author,
      thumb,
      duration: 0,
      streamUrl: '',
      url: watchUrl,
    };
  }

  let bili = parseBiliUrl(extracted);
  if (bili?.shortUrl) {
    try {
      const redir = await fetch(bili.shortUrl, {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': BILI_UA },
      });
      bili = parseBiliUrl(redir.url);
    } catch {
      bili = null;
    }
  }
  if (!bili?.bvid && !bili?.aid) {
    throw Object.assign(new Error('僅支援 YouTube 或 Bilibili（BV / av / b23.tv）影片連結'), { code: 'BAD_JSON', status: 400 });
  }

  const cookie = await getEdgeBiliCookie(env);
  const biliHeaders = {
    'User-Agent': BILI_UA,
    Referer: 'https://www.bilibili.com/',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(cookie ? { Cookie: cookie } : {}),
  };

  let realBvid = bili.bvid || '';
  const shareTitleMatch = String(rawInput || '').match(/【([^】]{1,100})】/);
  const shareTitle = shareTitleMatch ? shareTitleMatch[1].trim() : '';
  let cid = 0;
  let title = '';
  let author = 'Bilibili';
  let thumb = '';
  let duration = 0;
  let audioSrc = '';

  // Layer 1: Bilibili JSON API (api.bilibili.com + api.biliapi.net) at nearest Edge POP
  const viewQuery = realBvid ? `bvid=${encodeURIComponent(realBvid)}` : `aid=${bili.aid}`;
  for (const apiHost of ['api.bilibili.com', 'api.biliapi.net']) {
    if (cid) break;
    try {
      const viewResp = await fetch(`https://${apiHost}/x/web-interface/view?${viewQuery}`, { headers: biliHeaders });
      if (viewResp.ok) {
        const vj = await viewResp.json();
        if (vj?.code === 0 && vj?.data) {
          const vd = vj.data;
          realBvid = String(vd.bvid || realBvid);
          const pages = Array.isArray(vd.pages) ? vd.pages : [];
          const pageObj = pages[bili.page - 1] || pages[0];
          cid = Number(pageObj?.cid || vd.cid || 0);
          const baseTitle = String(vd.title || realBvid).trim();
          const partTitle = pages.length > 1 && pageObj?.part ? ` - ${String(pageObj.part).trim()}` : '';
          title = (baseTitle + partTitle).slice(0, 120);
          author = String(vd.owner?.name || 'Bilibili').trim().slice(0, 48);
          thumb = String(vd.pic || '').replace(/^http:\/\//i, 'https://').slice(0, 260);
          duration = Math.max(0, Math.round(Number(pageObj?.duration || vd.duration || 0)));
        }
      }
    } catch {}
  }

  // Layer 2: Fallback to www.bilibili.com HTML SSR (__INITIAL_STATE__ + __playinfo__) if api returned 412
  if (!cid || !audioSrc) {
    try {
      const pageUrl = realBvid
        ? `https://www.bilibili.com/video/${encodeURIComponent(realBvid)}/${bili.page > 1 ? `?p=${bili.page}` : ''}`
        : `https://www.bilibili.com/video/av${bili.aid}/${bili.page > 1 ? `?p=${bili.page}` : ''}`;
      const htmlResp = await fetch(pageUrl, {
        headers: {
          'User-Agent': BILI_UA,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          ...(cookie ? { Cookie: cookie } : {}),
        },
      });
      if (htmlResp.ok) {
        const html = await htmlResp.text();
        if (!cid) {
          const initState = extractBalancedJson(html, 'window.__INITIAL_STATE__=');
          const vd = initState?.videoData;
          if (vd) {
            realBvid = String(vd.bvid || realBvid);
            const pages = Array.isArray(vd.pages) ? vd.pages : [];
            const pageObj = pages[bili.page - 1] || pages[0];
            cid = Number(pageObj?.cid || vd.cid || 0);
            const baseTitle = String(vd.title || realBvid).trim();
            const partTitle = pages.length > 1 && pageObj?.part ? ` - ${String(pageObj.part).trim()}` : '';
            title = (baseTitle + partTitle).slice(0, 120);
            author = String(vd.owner?.name || 'Bilibili').trim().slice(0, 48);
            thumb = String(vd.pic || '').replace(/^http:\/\//i, 'https://').slice(0, 260);
            duration = Math.max(0, Math.round(Number(pageObj?.duration || vd.duration || 0)));
          } else if (!title) {
            const tm = html.match(/<title[^>]*>([^<]{1,160})<\/title>/i);
            if (tm?.[1]) {
              const cleaned = tm[1].replace(/_哔哩哔哩_bilibili$/i, '').trim();
              if (cleaned && !/验证|404|出错/.test(cleaned)) title = cleaned.slice(0, 120);
            }
          }
        }
        const playInfo = extractBalancedJson(html, 'window.__playinfo__=');
        const audios = Array.isArray(playInfo?.data?.dash?.audio) ? playInfo.data.dash.audio : [];
        if (audios.length) {
          audios.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
          const best = audios[0];
          audioSrc = String(best?.baseUrl || best?.base_url || best?.backupUrl?.[0] || best?.backup_url?.[0] || '');
        }
        if (!audioSrc && playInfo?.data?.durl?.[0]?.url) {
          audioSrc = String(playInfo.data.durl[0].url);
        }
      }
    } catch {}
  }

  // Layer 3: Fallback to pagelist + playurl API if HTML didn't include __playinfo__
  if (!cid && realBvid) {
    for (const apiHost of ['api.bilibili.com', 'api.biliapi.net']) {
      if (cid) break;
      try {
        const plResp = await fetch(`https://${apiHost}/x/player/pagelist?bvid=${encodeURIComponent(realBvid)}`, { headers: biliHeaders });
        if (plResp.ok) {
          const plj = await plResp.json();
          const pages = Array.isArray(plj?.data) ? plj.data : [];
          const pageObj = pages[bili.page - 1] || pages[0];
          if (pageObj?.cid) {
            cid = Number(pageObj.cid);
            if (!title) title = String(pageObj.part || realBvid).slice(0, 120);
            if (!duration) duration = Math.max(0, Math.round(Number(pageObj.duration || 0)));
          }
        }
      } catch {}
    }
  }

  if (!audioSrc && cid && realBvid) {
    const wbiKey = await getEdgeWbiKey(cookie);
    const playParams = { bvid: realBvid, cid, qn: 64, fnval: 16, fnver: 0, fourk: 0, otype: 'json' };
    const playUrls = [
      ...(wbiKey ? [`https://api.bilibili.com/x/player/wbi/playurl?${signWbiQuery(playParams, wbiKey)}`] : []),
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=16&otype=json`,
      `https://api.biliapi.net/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=16&otype=json`,
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
    ];
    for (const pUrl of playUrls) {
      if (audioSrc) break;
      try {
        const pResp = await fetch(pUrl, { headers: biliHeaders });
        if (!pResp.ok) continue;
        const pJson = await pResp.json();
        const audios = Array.isArray(pJson?.data?.dash?.audio) ? pJson.data.dash.audio : [];
        if (audios.length) {
          audios.sort((a, b) => Number(b.bandwidth || 0) - Number(a.bandwidth || 0));
          const best = audios[0];
          audioSrc = String(best?.baseUrl || best?.base_url || best?.backupUrl?.[0] || best?.backup_url?.[0] || '');
        }
        if (!audioSrc && pJson?.data?.durl?.[0]?.url) audioSrc = String(pJson.data.durl[0].url);
      } catch {}
    }
  }

  let validatedStreamUrl = '';
  if (audioSrc) {
    try {
      const parsedAudio = new URL(audioSrc);
      if (parsedAudio.protocol === 'http:') parsedAudio.protocol = 'https:';
      if (isAllowedBiliAudioHost(parsedAudio.hostname)) {
        validatedStreamUrl = `/api/music/stream?src=${encodeURIComponent(parsedAudio.toString())}`;
      }
    } catch {}
  }

  // Tier 2 zero-failure fallback: if Bilibili WAF blocked Cloudflare's ASN from extracting direct audio,
  // still return a valid track with embedFallback=true so every client plays cleanly via Bilibili's official
  // sandboxed player from their own residential IP (never blocked by datacenter WAF).
  const canonicalUrl = realBvid
    ? `https://www.bilibili.com/video/${realBvid}${bili.page > 1 ? `?p=${bili.page}` : ''}`
    : `https://www.bilibili.com/video/av${bili.aid}${bili.page > 1 ? `?p=${bili.page}` : ''}`;

  return {
    provider: 'bilibili',
    videoId: '',
    bvid: realBvid,
    aid: bili.aid || 0,
    cid,
    page: bili.page,
    title: title || shareTitle || (realBvid ? `Bilibili ${realBvid}` : `Bilibili av${bili.aid}`),
    author,
    thumb,
    duration,
    streamUrl: validatedStreamUrl,
    embedFallback: !validatedStreamUrl,
    url: canonicalUrl,
  };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/music/resolve' && request.method === 'POST') {
      const id = env.ROOM_HUB.idFromName('global');
      const stub = env.ROOM_HUB.get(id);
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ error: '请求格式错误', code: 'BAD_JSON' }, 400, request); }
      const authRes = await stub.fetch(new Request('https://do.internal/api/music/auth', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: request.headers.get('authorization') || '',
        },
        body: JSON.stringify({ kind: 'resolve', refreshOnly: Boolean(body?.refreshOnly) }),
      }));
      if (!authRes.ok) return authRes;
      try {
        const track = await resolveMusicTrackAtEdge(body?.url, env);
        return jsonResponse({ ok: true, track }, 200, request);
      } catch (err) {
        return jsonResponse(
          { error: err?.message || '解析連結失敗', code: err?.code || 'UPSTREAM_ERROR' },
          err?.status || 502,
          request
        );
      }
    }
    if (url.pathname === '/api/music/stream' && request.method === 'GET') {
      const token = url.searchParams.get('token') || request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const id = env.ROOM_HUB.idFromName('global');
      const stub = env.ROOM_HUB.get(id);
      const authRes = await stub.fetch(new Request('https://do.internal/api/music/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: token ? `Bearer ${token}` : '' },
        body: JSON.stringify({ kind: 'stream' }),
      }));
      if (!authRes.ok) return new Response('Unauthorized', { status: 401, headers: corsHeaders(request) });
      const rawSrc = url.searchParams.get('src') || '';
      let targetUrl;
      try {
        targetUrl = new URL(rawSrc);
        if (targetUrl.protocol !== 'https:' || !isAllowedBiliAudioHost(targetUrl.hostname)) {
          return new Response('Forbidden', { status: 403, headers: corsHeaders(request) });
        }
      } catch {
        return new Response('Bad Request', { status: 400, headers: corsHeaders(request) });
      }
      const reqHeaders = new Headers({
        'User-Agent': BILI_UA,
        Referer: 'https://www.bilibili.com/',
        Origin: 'https://www.bilibili.com',
      });
      const range = request.headers.get('range');
      if (range) reqHeaders.set('Range', range);
      try {
        const upstream = await fetch(targetUrl.toString(), { method: 'GET', headers: reqHeaders });
        if (!upstream.ok && upstream.status !== 206) {
          return new Response('Upstream error', { status: upstream.status === 403 ? 403 : 502, headers: corsHeaders(request) });
        }
        const outHeaders = new Headers(corsHeaders(request));
        const ct = (upstream.headers.get('content-type') || 'audio/mp4').toLowerCase();
        const isDashAudio = targetUrl.pathname.includes('.m4s') || ct.includes('octet-stream') || ct.includes('video/mp4');
        outHeaders.set('Content-Type', isDashAudio ? 'audio/mp4' : ct);
        outHeaders.set('Accept-Ranges', 'bytes');
        outHeaders.set('Cache-Control', 'private, max-age=1800');
        for (const h of ['content-length', 'content-range']) {
          const v = upstream.headers.get(h);
          if (v) outHeaders.set(h, v);
        }
        return new Response(upstream.body, { status: upstream.status, headers: outHeaders });
      } catch {
        return new Response('Stream proxy error', { status: 502, headers: corsHeaders(request) });
      }
    }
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
    // Use strict-origin-when-cross-origin on HTML so embedded YouTube IFrame Player receives Origin (avoids Error 153) without leaking paths/fragments.
    headers.set('Referrer-Policy', (url.pathname === '/' || url.pathname.endsWith('.html')) ? 'strict-origin-when-cross-origin' : 'no-referrer');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Frame-Options', 'DENY');
    if (url.pathname === '/' || url.pathname.endsWith('.html')) {
      headers.set('Cache-Control', 'no-cache, no-store, must-revalidate');
    } else if (url.pathname.endsWith('.js') || url.pathname.endsWith('.css')) {
      headers.set('Cache-Control', 'no-cache');
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
