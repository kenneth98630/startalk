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
const MAX_ROOM_FILE_COUNT = 60;
const MAX_STAGING_CONCURRENT_PER_ROOM = 3;
const MAX_STAGING_CONCURRENT_DO = 8;
const MAX_STAGING_BYTES_PER_ROOM = 20 * 1024 * 1024; // 20 MB separate staging budget per room
const MAX_STAGING_BYTES_DO = 40 * 1024 * 1024; // 40 MB total DO staging budget
const UPLOAD_STAGING_TTL = 2 * 60 * 1000; // 2 min inactivity timeout for abandoned staging uploads
const UPLOAD_READ_IDLE_MS = 30 * 1000; // 30s stream read idle timeout
const UPLOAD_TOTAL_DEADLINE_MS = 120 * 1000; // 120s total upload deadline (prevents slow-drip slot pinning)
const CHUNK_BYTES = 900 * 1024; // ~900 KB per SQLite BLOB row (well under 2 MB limit)
const MAX_MESSAGES_PER_ROOM = 200;
const SFX_SAMPLE_RATE = 24000;
const SFX_MAX_SAMPLES = 360000; // 15s @ 24kHz mono
const SFX_MIN_BYTES = 960; // 20ms @ 24kHz mono PCM16
const SFX_MAX_BYTES = SFX_MAX_SAMPLES * 2; // 720,000 bytes
const SFX_MAX_ROOM_COUNT = 24;
const SFX_MAX_ROOM_BYTES = 12 * 1024 * 1024; // 12 MiB per room
const SFX_MAX_CONCURRENT_PER_ROOM = 3;
const SFX_MAX_CONCURRENT_DO = 8;
const SFX_MAX_INFLIGHT_BYTES_DO = 8 * 1024 * 1024; // 8 MiB DO-wide in-flight cap
const SFX_UPLOAD_DEADLINE_MS = 15 * 1000;
const HEX32 = /^[a-f\d]{32}$/i;

function parseStrictBearer(request) {
  const raw = request?.headers?.get?.('authorization') || '';
  const m = raw.match(/^Bearer\s+([^\s]+)$/);
  return m ? m[1] : '';
}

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
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-File-Name, X-Sfx-Name',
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

const BILI_SHORT_ALLOWED_HOSTS = new Set([
  'b23.tv',
  'bili2233.cn',
  'bilibili.com',
  'www.bilibili.com',
  'm.bilibili.com',
]);

function cancelBodyBestEffort(body) {
  if (!body || typeof body.cancel !== 'function') return;
  try { Promise.resolve(body.cancel()).catch(() => {}); } catch {}
}

// Static labels and bounded categories only. Never log URLs, session IDs, headers or upstream bodies.
const runtimeWarningTimes = new Map();
function runtimeWarning(operation, err, status = 0) {
  const now = Date.now();
  const reason = Number.isInteger(status) && status >= 100 && status <= 599 ? 'http_' + status
    : err?.code === 'UPSTREAM_TIMEOUT' ? 'timeout'
    : ['AbortError', 'TypeError', 'RangeError', 'SyntaxError'].includes(err?.name) ? err.name : 'failed';
  const key = operation + ':' + reason;
  if (now - (runtimeWarningTimes.get(key) ?? -Infinity) < 30000) return;
  if (runtimeWarningTimes.size >= 96) runtimeWarningTimes.clear();
  runtimeWarningTimes.set(key, now);
  console.warn('[StarTalk] runtime', operation, reason);
}

function makeAbortErr(msg = 'Upstream timeout') {
  return Object.assign(new Error(msg), { name: 'AbortError', code: 'UPSTREAM_TIMEOUT' });
}

async function fetchWithDeadline(url, init, deadlineAt, perReqCapMs = 8000) {
  const rem = deadlineAt - Date.now();
  if (rem <= 0) throw makeAbortErr();
  const waitMs = Math.max(1, Math.min(perReqCapMs, rem));
  const ac = new AbortController();
  let tid = null;
  tid = setTimeout(() => {
    try { ac.abort(makeAbortErr()); } catch { try { ac.abort(); } catch {} }
  }, waitMs);
  const cleanup = () => { if (tid !== null) { clearTimeout(tid); tid = null; } };
  try {
    const resp = await fetch(url, { ...init, signal: ac.signal });
    return { resp, ac, signal: ac.signal, cleanup };
  } catch (err) {
    cleanup();
    if (ac.signal.aborted) throw makeAbortErr();
    if (init?.redirect === 'error') runtimeWarning('fetch.redirect-error', err);
    throw err;
  }
}

async function fetchReadWithDeadline(url, init, deadlineAt, mode = 'json', perReqCapMs = 8000) {
  const { resp, signal, cleanup } = await fetchWithDeadline(url, init, deadlineAt, perReqCapMs);
  try {
    if (!resp.ok) {
      cancelBodyBestEffort(resp.body);
      return { ok: false, status: resp.status, data: null };
    }
    const abortP = new Promise((_, reject) => {
      if (signal.aborted) return reject(makeAbortErr());
      signal.addEventListener('abort', () => reject(makeAbortErr()), { once: true });
    });
    const readP = mode === 'text' ? resp.text() : resp.json();
    const data = await Promise.race([readP, abortP]);
    return { ok: true, status: resp.status, data };
  } catch (err) {
    cancelBodyBestEffort(resp.body);
    throw err;
  } finally {
    cleanup();
  }
}

function isSafeBiliRedirectUrl(urlObj) {
  return Boolean(
    urlObj &&
    urlObj.protocol === 'https:' &&
    !urlObj.username &&
    !urlObj.password &&
    BILI_SHORT_ALLOWED_HOSTS.has(urlObj.hostname.toLowerCase())
  );
}

async function resolveBiliShortUrl(shortUrl, deadlineAt, maxHops = 5) {
  let cur;
  try {
    cur = new URL(shortUrl);
    const h = cur.hostname.toLowerCase();
    if (cur.protocol === 'http:' && (h === 'b23.tv' || h === 'bili2233.cn')) {
      cur.protocol = 'https:';
    }
  } catch {
    return null;
  }
  if (!isSafeBiliRedirectUrl(cur)) return null;
  for (let hop = 0; hop < maxHops; hop++) {
    if (deadlineAt - Date.now() <= 0) return null;
    let handle;
    try {
      handle = await fetchWithDeadline(cur.toString(), {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': BILI_UA },
      }, deadlineAt, 5000);
    } catch {
      return null;
    }
    const { resp, cleanup } = handle;
    try {
      cancelBodyBestEffort(resp.body);
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers?.get?.('location') || '';
        if (!loc) return null;
        let next;
        try { next = new URL(loc, cur); } catch { return null; }
        if (!isSafeBiliRedirectUrl(next)) return null;
        const parsed = parseBiliUrl(next.toString());
        if (parsed && (parsed.bvid || parsed.aid)) return parsed;
        cur = next;
        continue;
      }
      return null;
    } finally {
      cleanup();
    }
  }
  return null;
}

function createIdleTimeoutStream(body, idleMs) {
  if (!body || typeof body.getReader !== 'function' || !(idleMs > 0)) return body;
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      let tid = null;
      const timeoutP = new Promise((_, reject) => {
        tid = setTimeout(() => reject(makeAbortErr('Stream idle timeout')), idleMs);
      });
      timeoutP.catch(() => {});
      try {
        while (true) {
          const { done, value } = await Promise.race([reader.read(), timeoutP]);
          if (done) {
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        cancelBodyBestEffort(reader);
        controller.error(err);
      } finally {
        if (tid !== null) clearTimeout(tid);
      }
    },
    cancel() {
      cancelBodyBestEffort(reader);
    },
  });
}

function wrapFixedLengthIfKnown(stream, upstreamHeaders) {
  if (!stream || typeof FixedLengthStream !== 'function') return stream;
  if (upstreamHeaders?.get?.('content-encoding')) return stream;
  const rawLen = upstreamHeaders?.get?.('content-length');
  if (rawLen === null || rawLen === undefined || !/^\d+$/.test(String(rawLen).trim())) return stream;
  const len = Number(String(rawLen).trim());
  if (!Number.isSafeInteger(len) || len < 0) return stream;
  try {
    const fixed = new FixedLengthStream(len);
    stream.pipeTo(fixed.writable).catch(() => {});
    return fixed.readable;
  } catch {
    return stream;
  }
}

async function openStreamWithFirstChunk(url, init, firstByteDeadlineAt, perReqCapMs = 8000, idleMs = 25000, acceptStatuses = null, requireNonEmpty = false) {
  const rem = firstByteDeadlineAt - Date.now();
  if (rem <= 0) throw makeAbortErr();
  const waitMs = Math.max(1, Math.min(perReqCapMs, rem));
  const ac = new AbortController();
  let timedOut = false;
  let rejectFirstPhase = null;
  const firstTimeoutP = new Promise((_, reject) => { rejectFirstPhase = reject; });
  firstTimeoutP.catch(() => {});
  let tid = setTimeout(() => {
    timedOut = true;
    const err = makeAbortErr();
    try { ac.abort(err); } catch { try { ac.abort(); } catch {} }
    if (rejectFirstPhase) rejectFirstPhase(err);
  }, waitMs);
  const clearFirstTimer = () => {
    if (tid !== null) {
      clearTimeout(tid);
      tid = null;
    }
  };
  let resp = null;
  let reader = null;
  try {
    resp = await Promise.race([fetch(url, { ...init, signal: ac.signal }), firstTimeoutP]);
    const isAccepted = Array.isArray(acceptStatuses) ? acceptStatuses.includes(resp.status) : resp.ok;
    if (!isAccepted) {
      clearFirstTimer();
      cancelBodyBestEffort(resp.body);
      return { ok: false, resp, stream: null };
    }
    if (resp.status === 304 || resp.status === 204 || !resp.body || typeof resp.body.getReader !== 'function') {
      clearFirstTimer();
      cancelBodyBestEffort(resp.body);
      const emptyBlocked = Boolean(requireNonEmpty && resp.status !== 304 && resp.status !== 204);
      return { ok: !emptyBlocked, resp, stream: null };
    }
    reader = resp.body.getReader();
    let firstChunk = null;
    let preClosed = false;
    while (true) {
      const { done, value } = await Promise.race([reader.read(), firstTimeoutP]);
      if (done) {
        preClosed = true;
        break;
      }
      if (value && value.byteLength > 0) {
        firstChunk = value;
        break;
      }
    }
    clearFirstTimer();
    if (preClosed && requireNonEmpty) {
      cancelBodyBestEffort(reader);
      try { ac.abort(); } catch {}
      return { ok: false, resp, stream: null };
    }
    let firstDelivered = false;
    const stream = new ReadableStream({
      async pull(controller) {
        if (!firstDelivered) {
          firstDelivered = true;
          if (firstChunk) {
            const chunk = firstChunk;
            firstChunk = null;
            controller.enqueue(chunk);
            return;
          }
          if (preClosed) {
            controller.close();
            return;
          }
        }
        let idleTid = null;
        const idleTimeoutP = (idleMs > 0)
          ? new Promise((_, reject) => {
              idleTid = setTimeout(() => reject(makeAbortErr('Stream idle timeout')), idleMs);
            })
          : null;
        if (idleTimeoutP) idleTimeoutP.catch(() => {});
        try {
          while (true) {
            const { done, value } = idleTimeoutP
              ? await Promise.race([reader.read(), idleTimeoutP])
              : await reader.read();
            if (done) {
              controller.close();
              return;
            }
            if (value && value.byteLength > 0) {
              controller.enqueue(value);
              return;
            }
          }
        } catch (err) {
          cancelBodyBestEffort(reader);
          try { ac.abort(); } catch {}
          controller.error(err);
        } finally {
          if (idleTid !== null) clearTimeout(idleTid);
        }
      },
      cancel() {
        firstChunk = null;
        cancelBodyBestEffort(reader);
        try { ac.abort(); } catch {}
      },
    });
    return { ok: true, resp, stream };
  } catch (err) {
    clearFirstTimer();
    if (reader) cancelBodyBestEffort(reader);
    else if (resp?.body) cancelBodyBestEffort(resp.body);
    try { ac.abort(); } catch {}
    if (timedOut || err?.code === 'UPSTREAM_TIMEOUT') throw makeAbortErr();
    throw err;
  }
}

export class RoomHub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.wsSessions = new WeakMap();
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
      CREATE TABLE IF NOT EXISTS room_music (
        room_code TEXT PRIMARY KEY,
        state TEXT NOT NULL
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
      CREATE TABLE IF NOT EXISTS upload_staging (
        file_id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        room_channel TEXT NOT NULL,
        session_hash TEXT NOT NULL,
        bytes INTEGER NOT NULL DEFAULT 0,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS room_sfx (
        id TEXT PRIMARY KEY,
        room_code TEXT NOT NULL,
        room_channel TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        name TEXT NOT NULL,
        sample_rate INTEGER NOT NULL,
        samples INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        bytes INTEGER NOT NULL,
        data BLOB NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(room_channel, sha256)
      );
    `);
    this.ensureColumn('sessions', 'avatar', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('sessions', 'avatar_bg', "TEXT NOT NULL DEFAULT ''");
    this.ensureColumn('rooms', 'engine', "TEXT NOT NULL DEFAULT 'agora'");
    this.ensureColumn('rooms', 'locked', 'INTEGER NOT NULL DEFAULT 0');
    this.ensureColumn('rooms', 'sfx_locked', 'INTEGER NOT NULL DEFAULT 0');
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
      CREATE INDEX IF NOT EXISTS idx_upload_staging_room ON upload_staging(room_code);
      CREATE INDEX IF NOT EXISTS idx_upload_staging_updated ON upload_staging(updated_at);
      CREATE INDEX IF NOT EXISTS idx_room_sfx_room ON room_sfx(room_code, created_at);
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
    this.sfxUploadRate = new Map();
    this.sfxUserPlayRate = new Map();
    this.sfxRoomPlayRate = new Map();
    this.sfxUploadingByChannel = new Map();
    this.sfxDoUploadingCount = 0;
    this.sfxDoUploadingBytes = 0;
    this.activeUploads = new Map();
    this.roomStagingStats = new Map();
    this.doStagingCount = 0;
    this.doStagingBytes = 0;
    this.uploadStagingTtlMs = UPLOAD_STAGING_TTL;
    this.uploadReadIdleMs = UPLOAD_READ_IDLE_MS;
    this.uploadTotalDeadlineMs = UPLOAD_TOTAL_DEADLINE_MS;
    this.legacyOrphanChunksClean = this.getConfig('legacy_orphan_chunks_clean') === '1';
    this.roomAmbient = new Map();
    this.roomMode = new Map();
    this.roomSpatialCoords = new Map();
    this.roomMusic = new Map();
    this.roomEngineCache = new Map();
    this.roomEngineEpoch = new Map();
    this.cfNewInFlight = new Map();
    this.handoffs = new Map();
    this.pinFails = new Map();
    this.lastCleanupAt = 0;
    this.alarmScheduled = false;
    this.alarmSchedulePromise = null;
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
    this.mutateSessions('UPDATE sessions SET server_muted = 0, server_deafened = 0 WHERE room_code = ? AND member = ?', roomCode, nextHost);
    const payload = JSON.stringify({ type: 'host-changed', hostMember: nextHost });
    const modPayload = JSON.stringify({ type: 'member-moderated', uid: nextHost * 2, serverMuted: false, serverDeafened: false });
    const now = Date.now();
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      const sm = sock.deserializeAttachment?.();
      if (!this.isSocketBroadcastEligible(sock, sm, now)) continue;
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

  // Unified WebSocket lifecycle classification:
  // 'live' (OPEN + finite positive hb within WS_HEARTBEAT_TTL),
  // 'stale' (OPEN + finite positive hb older than WS_HEARTBEAT_TTL),
  // 'missing-hb' (OPEN legacy attachment without hb; eligible for one-time backfill on valid session),
  // 'invalid-hb' (malformed non-positive/non-finite hb; never live or renewable),
  // 'retired' (not OPEN, missing meta, retired===true, or hb===0).
  isSocketOpen(sock, allowUndefinedReadyState = false) {
    if (!sock) return false;
    if (sock.readyState === 1) return true;
    return allowUndefinedReadyState && sock.readyState === undefined;
  }

  getSocketLifecycleState(sock, meta, now = Date.now(), allowUndefinedReadyState = false) {
    if (!this.isSocketOpen(sock, allowUndefinedReadyState)) return 'retired';
    if (!meta || typeof meta !== 'object' || meta.retired === true || meta.hb === 0) return 'retired';
    if (meta.hb === undefined) return 'missing-hb';
    if (typeof meta.hb !== 'number' || !Number.isFinite(meta.hb) || meta.hb < 0) return 'invalid-hb';
    return (now - meta.hb <= WS_HEARTBEAT_TTL) ? 'live' : 'stale';
  }

  isSocketLive(sock, meta, now = Date.now()) {
    return this.getSocketLifecycleState(sock, meta, now, false) === 'live';
  }

  isSocketUnretiredOpen(sock, meta) {
    return this.isSocketOpen(sock, false) && Boolean(meta && typeof meta === 'object' && meta.retired !== true && meta.hb !== 0);
  }

  isSocketRecoveryEligible(sock, meta) {
    if (!this.isSocketUnretiredOpen(sock, meta)) return false;
    return meta.hb === undefined || (typeof meta.hb === 'number' && Number.isFinite(meta.hb) && meta.hb > 0);
  }

  isSocketClearableUnretired(sock, meta, allowUndefinedReadyState = false) {
    if (!this.isSocketOpen(sock, allowUndefinedReadyState)) return false;
    if (!meta || typeof meta !== 'object' || meta.retired === true || meta.hb === 0) return false;
    return meta.hb === undefined || (typeof meta.hb === 'number' && Number.isFinite(meta.hb) && meta.hb > 0);
  }

  isSocketBroadcastEligible(sock, meta, now = Date.now()) {
    return this.isSocketLive(sock, meta, now);
  }

  broadcastRoom(roomCode, payload, excludeWs = null, entries = null, now = Date.now()) {
    if (Array.isArray(entries)) {
      for (const { sock, sm } of entries) {
        if (sock === excludeWs) continue;
        if (!this.isSocketBroadcastEligible(sock, sm, now)) continue;
        try { sock.send(payload); } catch {}
      }
      return;
    }
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      if (!this.isSocketBroadcastEligible(sock, sm, now)) continue;
      try { sock.send(payload); } catch {}
    }
  }

  writeLiveAttachment(sock, patch, allowUndefinedReadyState = false) {
    if (!this.isSocketOpen(sock, allowUndefinedReadyState)) return false;
    const cur = sock.deserializeAttachment?.();
    if (!this.isSocketClearableUnretired(sock, cur, allowUndefinedReadyState)) return false;
    const next = { ...cur, ...patch };
    if (next.retired === true || next.hb === 0) return false;
    if (next.hb !== undefined && (typeof next.hb !== 'number' || !Number.isFinite(next.hb) || next.hb < 0)) return false;
    try {
      sock.serializeAttachment(next);
      return true;
    } catch (err) {
      // A failed write leaves a stale heartbeat, publication or permission on the socket.
      runtimeWarning('ws.attachment', err);
      this.wsSessions.delete(sock);
      try { sock.close(1011, 'state-write-failed'); } catch {}
      return false;
    }
  }

  retireSocket(sock, closeCode = null, closeReason = '') {
    this.wsSessions.delete(sock);
    const prev = sock?.deserializeAttachment?.() || null;
    const alreadyRetired = Boolean(!prev || prev.retired === true || prev.hb === 0);
    if (prev && !alreadyRetired) {
      try {
        sock.serializeAttachment?.({
          ...prev,
          retired: true,
          hb: 0,
          rtcOnline: false,
          cfSessionId: '',
          rcReady: false,
          acProtected: false,
          drawDisabled: false,
          rcPendingFrom: 0,
          rcGrantedTo: 0,
          watching: 0,
          tracks: {},
        });
      } catch {}
    }
    try {
      if (closeCode !== null) sock?.close?.(closeCode, closeReason);
      else sock?.close?.();
    } catch {}
    return { prev, alreadyRetired };
  }

  hasLiveSocketForUid(roomCode, uid, now = Date.now(), excludeWs = null) {
    if (!roomCode || !uid) return false;
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      if (sm?.uid === uid && this.isSocketLive(sock, sm, now)) return true;
    }
    return false;
  }

  notifyRetiredSocketDeparture(prev, ws = null, now = Date.now(), forceBroadcasts = false) {
    const roomCode = prev?.roomCode;
    if (!roomCode) return;
    const uid = Number(prev?.uid || 0);
    const stillLive = uid > 0 && this.hasLiveSocketForUid(roomCode, uid, now, ws);
    if (uid > 0 && !stillLive) {
      this.clearRcReferencesToPeer(roomCode, uid, ws, now);
    }
    this.broadcastWatchers(roomCode, ws, now);
    if (forceBroadcasts || prev?.rtcOnline) this.broadcastRtcPeers(roomCode, ws, now);
    if (forceBroadcasts || prev?.rcReady || prev?.acProtected || prev?.drawDisabled) this.broadcastRcHosts(roomCode, ws, now);
    if (uid > 0 && !stillLive) this.broadcastRcPeerLeft(roomCode, uid, ws, now);
  }

  runSqlTransaction(fn) {
    if (typeof this.ctx?.storage?.transactionSync !== 'function') {
      throw new Error('SQLITE_TRANSACTION_UNAVAILABLE');
    }
    return this.ctx.storage.transactionSync(fn);
  }

  cancelReaderBestEffort(reader) {
    if (!reader || typeof reader.cancel !== 'function') return;
    try {
      Promise.resolve(reader.cancel()).catch(() => {});
    } catch {}
  }

  hashSessionToken(token) {
    return createHash('sha256').update(String(token || '')).digest('hex');
  }

  beginUploadReservation(uploadId, roomCode, roomChannel) {
    if (this.doStagingCount >= MAX_STAGING_CONCURRENT_DO) {
      return { ok: false, status: 429, code: 'RATE_LIMITED', error: '服务器上传繁忙，请稍后再试' };
    }
    const roomStat = this.roomStagingStats.get(roomCode) || { count: 0, bytes: 0 };
    if (roomStat.count >= MAX_STAGING_CONCURRENT_PER_ROOM) {
      return { ok: false, status: 429, code: 'RATE_LIMITED', error: '房间同时上传过多，请稍后再试' };
    }
    roomStat.count += 1;
    this.roomStagingStats.set(roomCode, roomStat);
    this.doStagingCount += 1;
    const rec = { roomCode, roomChannel, bytes: 0, aborted: false };
    this.activeUploads.set(uploadId, rec);
    return { ok: true, rec };
  }

  addUploadReservationBytes(uploadId, delta) {
    const rec = this.activeUploads.get(uploadId);
    if (!rec || rec.aborted) return { ok: false, aborted: true };
    const roomStat = this.roomStagingStats.get(rec.roomCode) || { count: 1, bytes: 0 };
    if (roomStat.bytes + delta > MAX_STAGING_BYTES_PER_ROOM || this.doStagingBytes + delta > MAX_STAGING_BYTES_DO) {
      return { ok: false, aborted: false, status: 429, code: 'RATE_LIMITED', error: '房间上传缓冲已满，请稍后重试' };
    }
    rec.bytes += delta;
    roomStat.bytes += delta;
    this.roomStagingStats.set(rec.roomCode, roomStat);
    this.doStagingBytes += delta;
    return { ok: true };
  }

  releaseUploadReservation(uploadId) {
    const rec = this.activeUploads.get(uploadId);
    if (!rec) return;
    this.activeUploads.delete(uploadId);
    this.doStagingCount = Math.max(0, this.doStagingCount - 1);
    this.doStagingBytes = Math.max(0, this.doStagingBytes - rec.bytes);
    const roomStat = this.roomStagingStats.get(rec.roomCode);
    if (roomStat) {
      roomStat.count = Math.max(0, roomStat.count - 1);
      roomStat.bytes = Math.max(0, roomStat.bytes - rec.bytes);
      if (roomStat.count === 0 && roomStat.bytes === 0) {
        this.roomStagingStats.delete(rec.roomCode);
      }
    }
  }

  abortRoomActiveUploads(roomCode, roomChannel = '') {
    for (const [uploadId, rec] of [...this.activeUploads.entries()]) {
      if (rec.roomCode === roomCode && (!roomChannel || rec.roomChannel === roomChannel)) {
        rec.aborted = true;
        this.releaseUploadReservation(uploadId);
      }
    }
  }

  cleanupStagedUpload(fileId) {
    if (!fileId) return;
    try {
      this.runSqlTransaction(() => {
        const committed = this.sql.exec('SELECT 1 FROM files WHERE id = ? LIMIT 1', fileId).toArray().length > 0;
        if (!committed) {
          this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', fileId);
        }
        this.sql.exec('DELETE FROM upload_staging WHERE file_id = ?', fileId);
      });
    } catch (err) { runtimeWarning('sqlite.staging', err); }
  }

  cleanupStaleStaging(now, batchLimit = 20) {
    const cutoff = now - this.uploadStagingTtlMs;
    const rows = this.sql.exec(
      'SELECT file_id FROM upload_staging WHERE updated_at < ? ORDER BY updated_at ASC LIMIT ?',
      cutoff,
      batchLimit
    ).toArray();
    for (const row of rows) {
      if (!row?.file_id || this.activeUploads.has(row.file_id)) continue;
      this.cleanupStagedUpload(row.file_id);
    }
  }

  cleanupLegacyOrphanChunks(batchLimit = 32) {
    if (this.legacyOrphanChunksClean) return;
    const rows = this.sql.exec(
      `SELECT DISTINCT fc.file_id FROM file_chunks fc
       LEFT JOIN files f ON f.id = fc.file_id
       LEFT JOIN upload_staging s ON s.file_id = fc.file_id
       WHERE f.id IS NULL AND s.file_id IS NULL
       LIMIT ?`,
      batchLimit
    ).toArray();
    if (rows.length) {
      this.runSqlTransaction(() => {
        for (const row of rows) {
          if (!row?.file_id) continue;
          const stillReferenced =
            this.sql.exec('SELECT 1 FROM files WHERE id = ? LIMIT 1', row.file_id).toArray().length > 0 ||
            this.sql.exec('SELECT 1 FROM upload_staging WHERE file_id = ? LIMIT 1', row.file_id).toArray().length > 0;
          if (!stillReferenced) {
            this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', row.file_id);
          }
        }
      });
    }
    if (rows.length < batchLimit) {
      this.legacyOrphanChunksClean = true;
      try { this.setConfig('legacy_orphan_chunks_clean', '1'); } catch {}
    }
  }

  hasPendingCleanupWork() {
    if (this.sql.exec('SELECT 1 FROM rooms LIMIT 1').toArray().length > 0) return true;
    if (this.sql.exec('SELECT 1 FROM upload_staging LIMIT 1').toArray().length > 0) return true;
    return !this.legacyOrphanChunksClean;
  }

  deleteRoomData(roomCode) {
    const roomSessions = this.sql.exec(
      'SELECT id, cf_session_id FROM sessions WHERE room_code = ?',
      roomCode
    ).toArray();
    this.runSqlTransaction(() => {
      this.sql.exec('DELETE FROM file_chunks WHERE file_id IN (SELECT id FROM files WHERE room_code = ?)', roomCode);
      this.sql.exec('DELETE FROM file_chunks WHERE file_id IN (SELECT file_id FROM upload_staging WHERE room_code = ?)', roomCode);
      this.sql.exec('DELETE FROM upload_staging WHERE room_code = ?', roomCode);
      this.sql.exec('DELETE FROM files WHERE room_code = ?', roomCode);
      this.sql.exec('DELETE FROM messages WHERE room_code = ?', roomCode);
      this.mutateSessions('DELETE FROM sessions WHERE room_code = ?', roomCode);
      this.sql.exec('DELETE FROM rooms WHERE code = ?', roomCode);
      this.sql.exec('DELETE FROM room_music WHERE room_code = ?', roomCode);
      this.sql.exec('DELETE FROM room_sfx WHERE room_code = ?', roomCode);
    });
    // External & in-memory side effects run ONLY after the SQLite transaction commits.
    this.abortRoomActiveUploads(roomCode);
    for (const row of roomSessions) {
      if (row?.id) this.cfNewInFlight.delete(row.id);
      if (row?.cf_session_id) this.closeCfSfuSessionAsync(row.cf_session_id);
    }
    this.roomAmbient.delete(roomCode);
    this.roomMode.delete(roomCode);
    this.roomSpatialCoords.delete(roomCode);
    this.roomMusic.delete(roomCode);
    this.roomEngineCache.delete(roomCode);
    this.roomEngineEpoch.delete(roomCode);
    for (const [k, rec] of this.handoffs.entries()) {
      if (!rec || rec.roomCode === roomCode) this.handoffs.delete(k);
    }
    for (const ws of this.ctx.getWebSockets(roomCode)) {
      if (this.isSocketUnretiredOpen(ws, ws.deserializeAttachment?.())) {
        try { ws.send(JSON.stringify({ type: 'room-closed' })); } catch {}
      }
      this.retireSocket(ws, 1000, 'room-closed');
    }
  }

  cleanup(now) {
    // Refresh `seen` ONLY for sessions holding a live (OPEN + valid heartbeat within TTL) WebSocket.
    const liveTokens = new Set();
    const activeRoomsPre = this.sql.exec('SELECT code FROM rooms').toArray();
    for (const rm of activeRoomsPre) {
      for (const sock of this.ctx.getWebSockets(rm.code)) {
        const sm = sock.deserializeAttachment?.();
        if (sm?.token && this.isSocketLive(sock, sm, now)) {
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
        } catch (err) {
          runtimeWarning('sqlite.heartbeat', err);
          throw err; // Never purge a live room after a failed lease renewal.
        }
      } else {
        expiredSessions.push(s);
      }
    }
    if (expiredSessions.length) {
      for (const s of expiredSessions) {
        this.cfNewInFlight.delete(s.id);
        this.mutateSessions('DELETE FROM sessions WHERE id = ?', s.id);
      }
      const affectedRooms = new Map();
      for (const s of expiredSessions) {
        if (s.cf_session_id) this.closeCfSfuSessionAsync(s.cf_session_id);
        const uid = Number(s.member) * 2;
        if (!affectedRooms.has(s.room_code)) affectedRooms.set(s.room_code, new Set());
        affectedRooms.get(s.room_code).add(uid);
        this.roomSpatialCoords.get(s.room_code)?.delete(uid);
        for (const sock of this.ctx.getWebSockets(s.room_code)) {
          const sm = sock.deserializeAttachment?.();
          if (sm?.token === s.id) {
            this.retireSocket(sock, 4001, 'session-expired');
          }
        }
      }
      for (const [roomCode, uids] of affectedRooms.entries()) {
        const remaining = this.sql.exec('SELECT 1 FROM sessions WHERE room_code = ? LIMIT 1', roomCode).toArray().length;
        if (remaining === 0) {
          this.deleteRoomData(roomCode);
        } else {
          this.ensureRoomHost(roomCode);
          for (const uid of uids) {
            if (!this.hasLiveSocketForUid(roomCode, uid, now)) {
              this.clearRcReferencesToPeer(roomCode, uid, null, now);
            }
          }
          this.broadcastWatchers(roomCode, null, now);
          this.broadcastRtcPeers(roomCode, null, now);
          this.broadcastRcHosts(roomCode, null, now);
          for (const uid of uids) this.broadcastRcPeerLeft(roomCode, uid, null, now);
        }
      }
    }
    const expiredRooms = this.sql.exec('SELECT code FROM rooms WHERE seen < ?', now - ROOM_TTL).toArray();
    for (const rm of expiredRooms) {
      this.deleteRoomData(rm.code);
    }
    // Prune half-open zombie WebSockets whose heartbeat exceeded WS_HEARTBEAT_TTL across active rooms.
    const activeRooms = this.sql.exec('SELECT code FROM rooms').toArray();
    for (const rm of activeRooms) {
      this.pruneStaleSockets(rm.code, now);
    }
    this.cleanupStaleStaging(now, 20);
    this.cleanupLegacyOrphanChunks(32);
  }

  evictSingleStaleSocket(roomCode, sock, sm, liveTokens, liveUids, liveCfSids, now) {
    const tokenStillLive = Boolean(sm?.token && liveTokens.has(sm.token));
    const uidStillLive = Boolean(sm?.uid && liveUids.has(sm.uid));
    const oldCfSid = String(sm?.cfSessionId || '');
    // Never reverse-lookup sessions by token to close a newer SFU session; only close this socket's own old sid
    // and clear DB only when BOTH session id and old cf_session_id match.
    if (oldCfSid && !tokenStillLive && !liveCfSids.has(oldCfSid)) {
      this.closeCfSfuSessionAsync(oldCfSid);
      if (sm.token) {
        try {
          this.mutateSessions(
            "UPDATE sessions SET cf_session_id = '' WHERE id = ? AND cf_session_id = ?",
            sm.token,
            oldCfSid
          );
        } catch (err) { runtimeWarning('sqlite.detach-sfu', err); }
      }
    }
    this.retireSocket(sock, 4008, 'heartbeat-timeout');
    if (roomCode && sm?.uid && !uidStillLive) {
      this.clearRcReferencesToPeer(roomCode, sm.uid, sock, now);
      return sm.uid;
    }
    return 0;
  }

  evictStaleSocket(ws, now = Date.now()) {
    const sm = ws?.deserializeAttachment?.();
    const roomCode = sm?.roomCode || '';
    const liveTokens = new Set();
    const liveUids = new Set();
    const liveCfSids = new Set();
    if (roomCode) {
      for (const sock of this.ctx.getWebSockets(roomCode)) {
        if (sock === ws) continue;
        const m = sock.deserializeAttachment?.();
        if (!this.isSocketLive(sock, m, now)) continue;
        if (m.token) liveTokens.add(m.token);
        if (m.uid) liveUids.add(m.uid);
        if (m.cfSessionId) liveCfSids.add(String(m.cfSessionId));
      }
    }
    const evictedUid = this.evictSingleStaleSocket(roomCode, ws, sm, liveTokens, liveUids, liveCfSids, now);
    if (roomCode) {
      this.broadcastWatchers(roomCode, ws, now);
      this.broadcastRtcPeers(roomCode, ws, now);
      this.broadcastRcHosts(roomCode, ws, now);
      if (evictedUid) this.broadcastRcPeerLeft(roomCode, evictedUid, ws, now);
    }
  }

  pruneStaleSockets(roomCode, now = Date.now(), excludeWs = null) {
    if (!roomCode) return;
    const sockets = this.ctx.getWebSockets(roomCode);
    const liveTokens = new Set();
    const liveUids = new Set();
    const liveCfSids = new Set();
    for (const sock of sockets) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      if (!this.isSocketLive(sock, sm, now)) continue;
      if (sm.token) liveTokens.add(sm.token);
      if (sm.uid) liveUids.add(sm.uid);
      if (sm.cfSessionId) liveCfSids.add(String(sm.cfSessionId));
    }
    const evictedUids = new Set();
    let prunedAny = false;
    for (const sock of sockets) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      // Only genuinely 'stale' (OPEN + finite positive hb > TTL) sockets enter timeout eviction.
      // Already-retired (hb === 0 / retired: true) sockets NEVER re-enter the SFU-close branch.
      if (this.getSocketLifecycleState(sock, sm, now) !== 'stale') continue;
      prunedAny = true;
      const evictedUid = this.evictSingleStaleSocket(roomCode, sock, sm, liveTokens, liveUids, liveCfSids, now);
      if (evictedUid) evictedUids.add(evictedUid);
    }
    if (prunedAny) {
      this.broadcastWatchers(roomCode, null, now);
      this.broadcastRtcPeers(roomCode, null, now);
      this.broadcastRcHosts(roomCode, null, now);
      for (const uid of evictedUids) this.broadcastRcPeerLeft(roomCode, uid, null, now);
    }
  }

  onlineSessionTokensForRoom(roomCode, now = Date.now()) {
    const tokens = new Set();
    if (!roomCode) return tokens;
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      const sm = sock.deserializeAttachment?.();
      if (sm?.token && this.isSocketLive(sock, sm, now)) tokens.add(sm.token);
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
    if (this.hasPendingCleanupWork()) {
      try {
        await this.ctx.storage.setAlarm(now + 60 * 1000);
        this.alarmScheduled = true;
      } catch (err) {
        this.alarmScheduled = false;
        runtimeWarning('alarm.rearm', err);
        throw err;
      }
    }
  }

  scheduleCleanupAlarm(now = Date.now()) {
    if (this.alarmScheduled || this.alarmSchedulePromise) return this.alarmSchedulePromise;
    try {
      const p = Promise.resolve()
        .then(() => this.ctx.storage.getAlarm())
        .then(cur => {
          if (cur) return;
          return this.ctx.storage.setAlarm(Math.max(Date.now(), Number(now) || Date.now()) + 60 * 1000);
        })
        .then(() => {
          this.alarmScheduled = true;
        })
        .catch(err => {
          runtimeWarning('alarm.schedule', err);
          this.alarmScheduled = false;
        })
        .finally(() => {
          if (this.alarmSchedulePromise === p) this.alarmSchedulePromise = null;
        });
      this.alarmSchedulePromise = p;
      this.ctx.waitUntil?.(p);
      return p;
    } catch (err) {
      runtimeWarning('alarm.schedule', err);
      this.alarmScheduled = false;
      this.alarmSchedulePromise = null;
      return null;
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

  clearRcReferencesToPeer(roomCode, peerUid, excludeWs = null, now = Date.now()) {
    if (!peerUid) return;
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      // Clear stale unretired attachments too (without refreshing hb) so stale peers cannot keep old RC grants.
      if (!this.isSocketClearableUnretired(sock, sm)) continue;
      if (sm.rcPendingFrom === peerUid || sm.rcGrantedTo === peerUid) {
        this.writeLiveAttachment(sock, {
          rcPendingFrom: sm.rcPendingFrom === peerUid ? 0 : (sm.rcPendingFrom || 0),
          rcGrantedTo: sm.rcGrantedTo === peerUid ? 0 : (sm.rcGrantedTo || 0),
        });
      }
    }
  }

  closeCfSfuSessionAsync(cfSid) {
    const appId = this.env.CF_SFU_APP_ID || '';
    const appSecret = this.env.CF_SFU_APP_SECRET || '';
    const cleanSid = String(cfSid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!appId || !appSecret || !cleanSid) return;
    const job = (async () => {
      const deadlineAt = Date.now() + 8000;
      try {
        const infoRes = await fetchReadWithDeadline(
          `https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/${cleanSid}`,
          { method: 'GET', redirect: 'error', headers: { Authorization: `Bearer ${appSecret}` } },
          deadlineAt,
          'json',
          5000
        );
        if (!infoRes.ok) {
          if (infoRes.status !== 404) runtimeWarning('sfu.inspect', null, infoRes.status);
          return;
        }
        const info = infoRes.data;
        const mids = Array.isArray(info?.tracks)
          ? info.tracks.map(t => t?.mid).filter(m => typeof m === 'string' && m)
          : [];
        if (!mids.length) return;
        const closeHandle = await fetchWithDeadline(
          `https://rtc.live.cloudflare.com/v1/apps/${appId}/sessions/${cleanSid}/tracks/close`,
          {
            method: 'PUT',
            redirect: 'error',
            headers: {
              Authorization: `Bearer ${appSecret}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ tracks: mids.map(mid => ({ mid })), force: true }),
          },
          deadlineAt,
          5000
        );
        if (!closeHandle.resp.ok && closeHandle.resp.status !== 404) runtimeWarning('sfu.close', null, closeHandle.resp.status);
        try { cancelBodyBestEffort(closeHandle.resp.body); } finally { closeHandle.cleanup(); }
      } catch (err) { runtimeWarning('sfu.cleanup', err); }
    })();
    try { this.ctx.waitUntil(job); } catch {}
  }

  insertMessageRow(session, text, file = null, reply = null, now = Date.now()) {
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
    // Clean up orphaned committed files whose messages were trimmed above (never touches upload_staging).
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
    return {
      id,
      uid,
      nickname: session.nickname,
      text,
      file,
      ...(cleanReply ? { reply: cleanReply } : {}),
      createdAt: now,
    };
  }

  broadcastMessage(roomCode, msg, now = Date.now()) {
    const payload = JSON.stringify({ type: 'message', message: msg });
    this.broadcastRoom(roomCode, payload, null, null, now);
  }

  appendMessage(session, text, file = null, reply = null) {
    const now = Date.now();
    const msg = this.insertMessageRow(session, text, file, reply, now);
    this.broadcastMessage(session.room_code, msg, now);
    return msg;
  }

  getRoomEngine(roomCode) {
    if (!roomCode) return '';
    if (this.roomEngineCache.has(roomCode)) return this.roomEngineCache.get(roomCode);
    const eng = this.sql.exec('SELECT engine FROM rooms WHERE code = ?', roomCode).toArray()[0]?.engine || '';
    if (eng) this.roomEngineCache.set(roomCode, eng);
    return eng;
  }

  // Only heartbeat timestamps can change without invalidation. All other
  // session mutations (including moderation, kicks and rejoin) pass here.
  mutateSessions(query, ...args) {
    this.wsSessions = new WeakMap();
    return this.sql.exec(query, ...args);
  }

  getSocketSession(ws, token, now) {
    const cached = this.wsSessions.get(ws);
    if (cached?.row.id === token && now < cached.until) return cached.row;
    const row = this.getValidSession(token, now);
    if (row) {
      const until = Math.min(now + 1000, Number(row.seen) + 15000);
      this.wsSessions.set(ws, { row, until });
    } else {
      this.wsSessions.delete(ws);
    }
    return row;
  }

  getValidSession(token, now, touch = true) {
    if (!token) return null;
    const session = this.sql.exec('SELECT * FROM sessions WHERE id = ?', token).toArray()[0];
    if (!session || now - session.seen > SESSION_TTL) return null;
    if (touch && now - Number(session.seen || 0) >= 15000) {
      this.sql.exec('UPDATE sessions SET seen = ? WHERE id = ?', now, token);
      this.sql.exec('UPDATE rooms SET seen = ? WHERE code = ?', now, session.room_code);
      session.seen = now;
    }
    return session;
  }

  broadcastWatchers(roomCode, excludeWs = null, now = Date.now()) {
    const map = {};
    const sockets = this.ctx.getWebSockets(roomCode);
    const entries = [];
    for (const sock of sockets) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      entries.push({ sock, sm });
      if (this.isSocketLive(sock, sm, now) && sm.uid && sm.watching) map[sm.uid] = sm.watching;
    }
    const payload = JSON.stringify({ type: 'watchers', watchers: map });
    this.broadcastRoom(roomCode, payload, excludeWs, entries, now);
  }

  collectRtcPeers(roomCode, excludeWs = null, now = Date.now()) {
    const peers = [];
    const seen = new Set();
    const sockets = this.ctx.getWebSockets(roomCode);
    const entries = [];
    for (const sock of sockets) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      entries.push({ sock, sm });
      if (!this.isSocketLive(sock, sm, now)) continue;
      if (sm.uid && sm.rtcOnline && !seen.has(sm.uid)) {
        seen.add(sm.uid);
        peers.push({
          uid: sm.uid,
          cfSessionId: sm.cfSessionId || '',
          tracks: sm.tracks || {},
        });
      }
    }
    return { peers, sockets, entries };
  }

  broadcastRtcPeers(roomCode, excludeWs = null, now = Date.now()) {
    const { peers, entries } = this.collectRtcPeers(roomCode, excludeWs, now);
    const payload = JSON.stringify({ type: 'rtc-peers', peers });
    this.broadcastRoom(roomCode, payload, excludeWs, entries, now);
  }

  // Socket attachments retain spatial and ambient state. Music survives socket churn in SQLite.
  hydrateEphemeralRoomState(roomCode) {
    if (!this.roomMusic.has(roomCode)) {
      const saved = this.sql.exec('SELECT state FROM room_music WHERE room_code = ?', roomCode).toArray()[0];
      if (saved) {
        let state;
        try {
          state = JSON.parse(saved.state);
        } catch (err) {
          runtimeWarning('sqlite.playlist', err);
          // A damaged playlist must not block the rest of the room.
        }
        const valid = Array.isArray(state?.queue) && state.queue.length <= 30 &&
          state.queue.every(track => typeof track?.id === 'string') &&
          Number.isInteger(state.currentIndex) &&
          (state.queue.length ? state.currentIndex >= 0 && state.currentIndex < state.queue.length : state.currentIndex === -1);
        // A stored row supersedes old socket snapshots even when unreadable.
        // Leave it untouched until the next explicit music state change.
        this.roomMusic.set(roomCode, valid ? state : this.emptyMusicState());
      }
    }
    const sockets = this.ctx.getWebSockets(roomCode);
    let mode = this.roomMode.get(roomCode) || '';
    let amb = this.roomAmbient.get(roomCode) || '';
    const rmSfxRow = this.sql.exec('SELECT sfx_locked FROM rooms WHERE code = ? LIMIT 1', roomCode).toArray()[0];
    const sfxLocked = Number(rmSfxRow?.sfx_locked || 0) === 1;
    let coords = this.roomSpatialCoords.get(roomCode);
    const eligibleAttachments = [];
    for (const sock of sockets) {
      const sm = sock.deserializeAttachment?.();
      if (!this.isSocketRecoveryEligible(sock, sm)) continue;
      eligibleAttachments.push(sm);
      if (!mode && sm.roomMode === 'spatial') {
        mode = 'spatial';
      }
      if (!amb && sm.ambientScene && sm.ambientScene !== 'off') {
        amb = sm.ambientScene;
        this.roomAmbient.set(roomCode, amb);
      }
    }
    if (!mode) {
      mode = 'grid';
    }
    this.roomMode.set(roomCode, mode);
    for (const sm of eligibleAttachments) {
      if (mode === 'spatial' && sm.uid && sm.spatialPos && typeof sm.spatialPos === 'object') {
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
        // Older clients kept only the first few items. Never play a different
        // song automatically if the current one was already lost.
        if (!restored.queue[restored.currentIndex]) {
          restored.currentIndex = restored.queue.length ? 0 : -1;
          restored.position = 0;
          restored.playing = false;
        }
        this.saveMusicState(roomCode, restored);
        this.roomMusic.set(roomCode, restored);
      }
    }
    return { mode: mode || 'grid', amb: amb || '', sfxLocked: Boolean(sfxLocked), coords };
  }

  saveMusicState(roomCode, st) {
    // Persist on commands only. Resolve short-lived stream links again on wake.
    const state = JSON.stringify(st, (key, value) => key === 'streamUrl' ? '' : value);
    this.sql.exec(
      'INSERT INTO room_music (room_code, state) VALUES (?, ?) ON CONFLICT(room_code) DO UPDATE SET state = excluded.state',
      roomCode, state
    );
  }

  mirrorRoomAttachmentField(roomCode, patch) {
    for (const sock of this.ctx.getWebSockets(roomCode)) {
      this.writeLiveAttachment(sock, patch);
    }
  }

  emptyMusicState() {
    return {
      locked: false,
      queue: [],
      currentIndex: -1,
      playing: false,
      position: 0,
      updatedAt: Date.now(),
      playId: 1,
      loopMode: 'list', // 'off' | 'one' | 'list'
    };
  }

  getOrCreateMusicState(roomCode) {
    let st = this.roomMusic.get(roomCode);
    if (!st) {
      this.hydrateEphemeralRoomState(roomCode);
      st = this.roomMusic.get(roomCode);
    }
    if (!st) {
      st = this.emptyMusicState();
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

  isRoomSfxLocked(roomCode) {
    const row = this.sql.exec('SELECT sfx_locked FROM rooms WHERE code = ? LIMIT 1', roomCode).toArray()[0];
    return Number(row?.sfx_locked || 0) === 1;
  }

  broadcastMusicState(roomCode, extra = null) {
    const st = this.roomMusic.get(roomCode);
    if (!st) return;
    this.saveMusicState(roomCode, st);
    const payload = JSON.stringify({
      type: 'music-state',
      state: st,
      serverNow: Date.now(),
      ...(extra && typeof extra === 'object' ? extra : {}),
    });
    this.broadcastRoom(roomCode, payload);
  }

  broadcastRcHosts(roomCode, excludeWs = null, now = Date.now()) {
    const hosts = [];
    const acHosts = [];
    const drawOffHosts = [];
    const seen = new Set();
    const seenAc = new Set();
    const seenDrawOff = new Set();
    const sockets = this.ctx.getWebSockets(roomCode);
    const entries = [];
    for (const sock of sockets) {
      if (sock === excludeWs) continue;
      const sm = sock.deserializeAttachment?.();
      entries.push({ sock, sm });
      if (!this.isSocketLive(sock, sm, now)) continue;
      if (sm.uid && sm.rcReady && !seen.has(sm.uid)) {
        seen.add(sm.uid);
        hosts.push(sm.uid);
      }
      if (sm.uid && sm.acProtected && !seenAc.has(sm.uid)) {
        seenAc.add(sm.uid);
        acHosts.push(sm.uid);
      }
      if (sm.uid && sm.drawDisabled && !seenDrawOff.has(sm.uid)) {
        seenDrawOff.add(sm.uid);
        drawOffHosts.push(sm.uid);
      }
    }
    const payload = JSON.stringify({ type: 'rc-hosts', hosts, acHosts, drawOffHosts });
    this.broadcastRoom(roomCode, payload, excludeWs, entries, now);
  }

  async webSocketMessage(ws, raw) {
    if (!this.isSocketOpen(ws, true)) {
      this.wsSessions.delete(ws);
      return;
    }
    const meta = ws.deserializeAttachment?.();
    if (!meta?.token) return;
    const now = Date.now();
    const life = this.getSocketLifecycleState(ws, meta, now, true);
    if (life === 'retired' || life === 'invalid-hb') {
      this.wsSessions.delete(ws);
      return;
    }
    if (life === 'stale') {
      this.evictStaleSocket(ws, now);
      return;
    }
    const rawLen = typeof raw === 'string' ? raw.length : (raw?.byteLength || 0);
    if (rawLen > 65536) return;
    const session = this.getSocketSession(ws, meta.token, now);
    if (!session) {
      const { prev, alreadyRetired } = this.retireSocket(ws, 4001, 'session-expired');
      if (!alreadyRetired) this.notifyRetiredSocketDeparture(prev, ws, now, true);
      return;
    }
    // Refresh WS heartbeat timestamp (one-time backfill for missing-hb legacy attachments; throttled to 10s thereafter).
    const needHbPersist = life === 'missing-hb' || (now - Number(meta.hb || 0) >= 10000);
    if (needHbPersist && !this.alarmScheduled) {
      this.scheduleCleanupAlarm(now);
    }
    meta.hb = now;
    let data;
    try { data = JSON.parse(typeof raw === 'string' ? raw : new TextDecoder().decode(raw)); } catch {
      if (needHbPersist) this.writeLiveAttachment(ws, { hb: now }, true);
      return;
    }
    const isSelfSerializing = data?.type === 'watching' || data?.type === 'rtc-leave' || data?.type === 'rtc-join' || data?.type === 'rtc-tracks' || data?.type === 'rc-ready';
    if (needHbPersist && !isSelfSerializing) {
      if (!this.writeLiveAttachment(ws, { hb: now }, true)) return;
    }
    if (data?.type === 'ping') {
      try {
        ws.send(Number.isSafeInteger(data.probe)
          ? JSON.stringify({ type: 'pong', probe: data.probe })
          : '{"type":"pong"}');
      } catch (err) { runtimeWarning('ws.pong', err); }
      return;
    }
    if (data?.type === 'watching') {
      const target = Number(data.targetUid);
      const nextWatch = Number.isFinite(target) && target > 0 ? target : 0;
      if (this.writeLiveAttachment(ws, { uid: session.member * 2, watching: nextWatch, hb: now }, true)) {
        this.broadcastWatchers(session.room_code, null, now);
      }
      return;
    }
    if (data?.type === 'rtc-leave') {
      if (this.writeLiveAttachment(ws, {
        uid: session.member * 2,
        rtcOnline: false,
        cfSessionId: '',
        tracks: {},
        hb: now,
      }, true)) {
        if (this.getRoomEngine(session.room_code) !== 'agora') this.broadcastRtcPeers(session.room_code, null, now);
      }
      return;
    }
    if (data?.type === 'rtc-join' || data?.type === 'rtc-tracks') {
      const engine = this.getRoomEngine(session.room_code);
      const ownedCfSid = String(session.cf_session_id || '').slice(0, 128);
      const clientCfSid = typeof data.cfSessionId === 'string' ? data.cfSessionId.trim() : '';
      if (engine === 'agora' || (engine === 'p2p' && clientCfSid) || (engine === 'cf' && !clientCfSid)) {
        if (needHbPersist) this.writeLiveAttachment(ws, { hb: now }, true);
        try { ws.send(JSON.stringify({ type: 'engine-changed', engine, snapshot: true })); }
        catch (err) { runtimeWarning('ws.engine', err); }
        return;
      }
      // A delayed publication from the old PC must never acquire the replacement session's SID.
      if (clientCfSid && clientCfSid !== ownedCfSid) {
        if (needHbPersist) this.writeLiveAttachment(ws, { hb: now }, true);
        try { ws.send(JSON.stringify({ type: 'sfu-reset', staleSessionId: clientCfSid })); }
        catch (err) { runtimeWarning('ws.sfu-reset', err); }
        return;
      }
      const rawTracks = data.type === 'rtc-join' && !data.tracks ? meta.tracks : data.tracks;
      const cleanTracks = this.sanitizeRtcTracks(rawTracks, ownedCfSid);
      if (Number(session.server_muted)) delete cleanTracks.mic;
      if (this.writeLiveAttachment(ws, {
        uid: session.member * 2,
        rtcOnline: true,
        cfSessionId: ownedCfSid,
        tracks: cleanTracks,
        hb: now,
      }, true)) {
        this.broadcastRtcPeers(session.room_code, null, now);
      }
      return;
    }
    if (data?.type === 'rtc-signal') {
      if (!this.allowRate(this.rtcSignalRate, session.id, 120, 5000, now)) return;
      if (this.getRoomEngine(session.room_code) === 'agora') return;
      const toUid = Number(data.toUid);
      if (!Number.isFinite(toUid) || !data.signal) return;
      const msg = JSON.stringify({
        type: 'rtc-signal',
        fromUid: session.member * 2,
        signal: data.signal,
      });
      for (const sock of this.ctx.getWebSockets(session.room_code)) {
        const sm = sock.deserializeAttachment?.();
        if (this.isSocketLive(sock, sm, now) && sm.uid === toUid) {
          try { sock.send(msg); } catch (err) { runtimeWarning('ws.rtc-signal', err); }
        }
      }
      return;
    }
    if (data?.type === 'rc-ready') {
      const ready = Boolean(data.ready) && !Boolean(data.acProtected);
      const drawDisabled = Boolean(data.drawDisabled);
      // Persist draw_disabled in SQLite so viewers cannot bypass it during streamer WS reconnects.
      try { this.mutateSessions('UPDATE sessions SET draw_disabled = ? WHERE id = ?', drawDisabled ? 1 : 0, meta.token); } catch {}
      if (this.writeLiveAttachment(ws, {
        uid: session.member * 2,
        rcReady: ready,
        acProtected: Boolean(data.acProtected),
        drawDisabled,
        // Clear any pending/granted RC session if host disables RC or anti-cheat triggers.
        rcPendingFrom: ready ? (meta.rcPendingFrom || 0) : 0,
        rcGrantedTo: ready ? (meta.rcGrantedTo || 0) : 0,
        hb: now,
      }, true)) {
        this.broadcastRcHosts(session.room_code, null, now);
      }
      return;
    }
    if (['rc-request', 'rc-response', 'rc-revoke', 'rc-input'].includes(data?.type)) {
      const toUid = Number(data.toUid);
      const fromUid = session.member * 2;
      if (!Number.isFinite(toUid) || toUid <= 0 || toUid === fromUid) return;
      const sockets = this.ctx.getWebSockets(session.room_code);
      const targetSocks = [];
      const clearableTargets = [];
      for (const sock of sockets) {
        const sm = sock.deserializeAttachment?.();
        if (sm?.uid !== toUid) continue;
        if (this.isSocketClearableUnretired(sock, sm)) clearableTargets.push({ sock, sm });
        if (this.isSocketLive(sock, sm, now)) targetSocks.push({ sock, sm });
      }

      if (data.type === 'rc-revoke') {
        let authorized = false;
        // Host revoking granted or pending viewer: always clear locally even if viewer is already offline/stale.
        if (meta.rcGrantedTo === toUid || meta.rcPendingFrom === toUid) {
          authorized = true;
          this.writeLiveAttachment(ws, {
            rcPendingFrom: meta.rcPendingFrom === toUid ? 0 : (meta.rcPendingFrom || 0),
            rcGrantedTo: meta.rcGrantedTo === toUid ? 0 : (meta.rcGrantedTo || 0),
            hb: now,
          }, true);
        }
        // Viewer cancelling pending request or ending active control on host (also clears stale unretired peer without refreshing hb).
        for (const t of clearableTargets) {
          if (t.sm?.rcGrantedTo === fromUid || t.sm?.rcPendingFrom === fromUid) {
            authorized = true;
            this.writeLiveAttachment(t.sock, {
              rcPendingFrom: t.sm.rcPendingFrom === fromUid ? 0 : (t.sm.rcPendingFrom || 0),
              rcGrantedTo: t.sm.rcGrantedTo === fromUid ? 0 : (t.sm.rcGrantedTo || 0),
            });
          }
        }
        if (!authorized || !targetSocks.length) return;
        const out = { type: 'rc-revoke', fromUid, fromName: session.nickname || '' };
        if (typeof data.reason === 'string') out.reason = data.reason.slice(0, 64);
        const msg = JSON.stringify(out);
        for (const t of targetSocks) { try { t.sock.send(msg); } catch {} }
        return;
      }

      if (!targetSocks.length) {
        // Clear dangling local pending request if viewer vanished before host responded.
        if (data.type === 'rc-response' && meta.rcPendingFrom === toUid) {
          this.writeLiveAttachment(ws, { rcPendingFrom: 0, hb: now }, true);
        }
        return;
      }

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
        if (!this.writeLiveAttachment(readyHost.sock, { rcPendingFrom: fromUid })) return;
        const reqMsg = JSON.stringify({ type: 'rc-request', fromUid, fromName: session.nickname || '' });
        try { readyHost.sock.send(reqMsg); } catch {}
        return;
      }

      if (data.type === 'rc-response') {
        // Only the host with an active pending request from toUid may respond.
        if (meta.rcPendingFrom !== toUid) return;
        const accept = Boolean(data.accepted) && Boolean(meta.rcReady) && !Boolean(meta.acProtected);
        if (!this.writeLiveAttachment(ws, {
          rcPendingFrom: 0,
          rcGrantedTo: accept ? toUid : 0,
          hb: now,
        }, true)) return;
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
      const entries = [];
      let sawTargetSocket = false;
      for (const sock of sockets) {
        const sm = sock.deserializeAttachment?.();
        entries.push({ sock, sm });
        if (fromUid !== targetUid && this.isSocketLive(sock, sm, now) && sm.uid === targetUid) {
          sawTargetSocket = true;
          if (sm.drawDisabled) return;
        }
      }
      if (fromUid !== targetUid && !sawTargetSocket) {
        const targetMember = Math.floor(targetUid / 2);
        const dbDisabled = this.sql.exec(
          'SELECT 1 FROM sessions WHERE room_code = ? AND member = ? AND draw_disabled = 1 LIMIT 1',
          session.room_code,
          targetMember
        ).toArray().length > 0;
        if (dbDisabled) return;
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
      this.broadcastRoom(session.room_code, out, ws, entries, now);
      return;
    }
    if (data?.type === 'vibe-ambient') {
      if (!this.isRoomHost(session)) return;
      const scene = ['off', 'rain', 'fire', 'cafe'].includes(data.scene) ? data.scene : 'off';
      if (scene === 'off') this.roomAmbient.delete(session.room_code);
      else this.roomAmbient.set(session.room_code, scene);
      this.mirrorRoomAttachmentField(session.room_code, { ambientScene: scene === 'off' ? '' : scene });
      const out = JSON.stringify({ type: 'vibe-ambient', scene });
      this.broadcastRoom(session.room_code, out, ws);
      return;
    }
    if (data?.type === 'vibe-sfx-lock') {
      if (!this.isRoomHost(session)) return;
      const locked = Boolean(data.locked);
      this.sql.exec('UPDATE rooms SET sfx_locked = ? WHERE code = ? AND channel = ?', locked ? 1 : 0, session.room_code, session.channel);
      this.broadcastRoom(session.room_code, JSON.stringify({ type: 'vibe-sfx-lock', locked }));
      return;
    }
    if (data?.type === 'vibe-sfx-play') {
      if (Number(session.server_muted || 0) === 1) {
        try { ws.send(JSON.stringify({ type: 'vibe-sfx-denied', code: 'SERVER_MUTED' })); } catch {}
        return;
      }
      const isHost = this.isRoomHost(session);
      if (this.isRoomSfxLocked(session.room_code) && !isHost) {
        try { ws.send(JSON.stringify({ type: 'vibe-sfx-denied', code: 'LOCKED' })); } catch {}
        return;
      }
      if (!this.allowRate(this.sfxUserPlayRate, session.id, 3, 5000, now) ||
          !this.allowRate(this.sfxRoomPlayRate, session.room_code, 8, 5000, now)) {
        try { ws.send(JSON.stringify({ type: 'vibe-sfx-denied', code: 'RATE_LIMITED' })); } catch {}
        return;
      }
      const sfxId = typeof data.sfxId === 'string' ? data.sfxId.trim().slice(0, 64) : '';
      if (!sfxId) return;
      const row = this.sql.exec(
        'SELECT id, name, duration_ms FROM room_sfx WHERE id = ? AND room_code = ? AND room_channel = ? LIMIT 1',
        sfxId,
        session.room_code,
        session.channel
      ).toArray()[0];
      if (!row) {
        try { ws.send(JSON.stringify({ type: 'vibe-sfx-missing', sfxId })); } catch {}
        return;
      }
      const out = JSON.stringify({
        type: 'vibe-sfx-play',
        eventId: randomBytes(8).toString('base64url'),
        sfxId: row.id,
        name: String(row.name || '').slice(0, 40),
        durationMs: Number(row.duration_ms || 0),
        by: session.member * 2,
        byName: String(session.nickname || '').slice(0, 24),
        at: now,
      });
      this.broadcastRoom(session.room_code, out);
      return;
    }
    if (data?.type === 'music-cmd') {
      const reqId = typeof data.requestId === 'string' ? data.requestId.trim().slice(0, 48) : '';
      if (!this.allowRate(this.musicRate, session.id, 30, 10000, now)) {
        if (reqId) {
          try { ws.send(JSON.stringify({ type: 'music-denied', code: 'RATE_LIMITED', requestId: reqId })); } catch {}
        }
        return;
      }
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
        if (st.locked && !isHost) return;
        const tid = String(data.trackId || '');
        const cur = st.queue[st.currentIndex];
        if (!cur || cur.id !== tid) return;
        let changed = false;
        const rawDur = Number(data.duration);
        const dur = Number.isFinite(rawDur) && rawDur > 0 && rawDur <= 43200 ? Math.round(rawDur) : 0;
        if (dur > 0 && (!cur.duration || cur.duration <= 0)) { cur.duration = dur; changed = true; }
        const newTitle = typeof data.title === 'string' ? data.title.trim().slice(0, 120) : '';
        const isPlaceholderTitle = (cur.provider === 'youtube' && /^YouTube \(/i.test(cur.title))
          || (cur.provider === 'bilibili' && /^Bilibili\s+(BV|av)/i.test(cur.title));
        if (newTitle && isPlaceholderTitle) { cur.title = newTitle; changed = true; }
        const newAuthor = typeof data.author === 'string' ? data.author.trim().slice(0, 48) : '';
        const isPlaceholderAuthor = !cur.author || cur.author === 'YouTube' || cur.author === 'Bilibili';
        if (newAuthor && isPlaceholderAuthor) { cur.author = newAuthor; changed = true; }
        if (changed) this.broadcastMusicState(session.room_code);
        return;
      }
      if (action === 'track-ended') {
        const cur = st.queue[st.currentIndex];
        if (!cur || !st.playing || cur.id !== String(data.trackId || '')) return;
        // Dedupe concurrent track-ended reports strictly by positive integer playId.
        // Allow bypassing the 2s debounce ONLY when the authoritative position is genuinely at track end (e.g. near-end seek).
        const reportedPlayId = Number(data.playId);
        if (!Number.isInteger(reportedPlayId) || reportedPlayId <= 0 || reportedPlayId !== Number(st.playId || 1)) return;
        const nearTrackEnd = cur.duration > 0 && this.musicCurrentPosition(st, now) >= cur.duration - 1.5;
        if (now - (st.updatedAt || 0) < 2000 && !nearTrackEnd) return;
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
        try { ws.send(JSON.stringify({ type: 'music-denied', ...(reqId ? { requestId: reqId } : {}) })); } catch {}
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
        const rawPos = Number(data.position);
        const reqTrackId = typeof data.trackId === 'string' ? data.trackId : '';
        const hasBasePlayId = data.basePlayId !== undefined && data.basePlayId !== null;
        const staleTrack = Boolean(reqTrackId && (!cur || cur.id !== reqTrackId));
        const stalePlayId = Boolean(hasBasePlayId && Number(data.basePlayId) !== Number(st.playId || 1));
        if (!cur || !Number.isFinite(rawPos) || rawPos < 0 || staleTrack || stalePlayId) {
          try {
            ws.send(JSON.stringify({
              type: 'music-state',
              state: st,
              serverNow: now,
              ...(reqId ? { requestId: reqId, stale: true } : {}),
            }));
          } catch {}
          return;
        }
        const pos = Math.max(0, rawPos);
        st.position = cur.duration > 0 ? Math.min(cur.duration, pos) : Math.min(43200, pos);
        st.playId = (st.playId || 1) + 1;
        st.updatedAt = now;
        this.broadcastMusicState(session.room_code, {
          cause: 'seek',
          ...(reqId ? { requestId: reqId } : {}),
          by: session.member * 2,
        });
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
      this.broadcastRoom(session.room_code, out, ws);
      return;
    }
    if (data?.type === 'room_mode') {
      if (!this.allowRate(this.roomModeRate, session.id, 6, 5000, now)) return;
      const mode = data.mode === 'spatial' ? 'spatial' : 'grid';
      if (mode === 'grid') {
        this.roomMode.set(session.room_code, 'grid');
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
      this.broadcastRoom(session.room_code, out, ws);
      return;
    }
    if (data?.type === 'spatial-pos' || data?.type === 'spatial_move') {
      if (!this.allowRate(this.spatialRate, session.id, 18, 1000, now)) return;
      let curMode = this.roomMode.get(session.room_code);
      if (!curMode) {
        curMode = this.hydrateEphemeralRoomState(session.room_code).mode;
      }
      // Spatial coordinates can NEVER switch roomMode back to spatial.
      if (curMode !== 'spatial') return;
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
      this.writeLiveAttachment(ws, { spatialPos: posObj, hb: now }, true);
      const out = JSON.stringify({ type: 'spatial-pos', fromUid: uid, x, y, shout });
      this.broadcastRoom(session.room_code, out, ws);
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
      this.broadcastRoom(session.room_code, finalOut, ws);
      return;
    }
    if (data?.type === 'presence-update') {
      if (!this.allowRate(this.presenceRate, session.id, 10, 10000, now)) return;
      const game = typeof data.game === 'string' ? data.game.trim().slice(0, 32) : '';
      const afk = Boolean(data.afk);
      const out = JSON.stringify({ type: 'presence-update', fromUid: session.member * 2, game, afk });
      this.broadcastRoom(session.room_code, out, ws);
      return;
    }
    if (data?.type === 'send') {
      if (!this.allowRate(this.chatRate, session.id, 8, 5000, now)) return;
      const text = typeof data.text === 'string' ? data.text.trim().slice(0, 2000) : '';
      if (!text) return;
      this.appendMessage(session, text, null, data.reply);
    }
  }

  broadcastRcPeerLeft(roomCode, uid, excludeWs = null, now = Date.now()) {
    if (!uid || this.hasLiveSocketForUid(roomCode, uid, now, excludeWs)) return;
    const leftMsg = JSON.stringify({ type: 'rc-peer-left', uid });
    this.broadcastRoom(roomCode, leftMsg, excludeWs, null, now);
  }

  webSocketClose(ws) {
    const now = Date.now();
    const { prev, alreadyRetired } = this.retireSocket(ws);
    if (alreadyRetired || !prev?.roomCode) return;
    this.notifyRetiredSocketDeparture(prev, ws, now, false);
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
      const roomSockets = this.ctx.getWebSockets(session.room_code);
      const otherSockets = [];
      for (const oldSock of roomSockets) {
        const sm = oldSock.deserializeAttachment?.();
        if (sm?.token === token) {
          if (sm.retired !== true && sm.hb !== 0) {
            if (sm.rcGrantedTo) { rcPeersToNotify.add(sm.rcGrantedTo); supersededRcReset = true; }
            if (sm.rcPendingFrom) { rcPeersToNotify.add(sm.rcPendingFrom); supersededRcReset = true; }
          }
          this.retireSocket(oldSock, 4000, 'superseded');
        } else {
          otherSockets.push({ sock: oldSock, sm });
        }
      }
      const otherLiveSelfSockets = otherSockets.filter(({ sock, sm }) => sm?.uid === selfUid && this.isSocketLive(sock, sm, now));
      const otherLiveForSelf = otherLiveSelfSockets.length > 0;
      if (!otherLiveForSelf) {
        for (const { sock, sm } of otherSockets) {
          if (this.isSocketClearableUnretired(sock, sm) && (sm.rcGrantedTo === selfUid || sm.rcPendingFrom === selfUid)) {
            if (sm.uid) rcPeersToNotify.add(sm.uid);
            supersededRcReset = true;
          }
        }
        if (supersededRcReset) {
          this.clearRcReferencesToPeer(session.room_code, selfUid, null, now);
        }
      }
      if (supersededRcReset && rcPeersToNotify.size) {
        const revokeMsg = JSON.stringify({ type: 'rc-revoke', fromUid: selfUid, fromName: session.nickname || '', reason: 'ended' });
        for (const { sock, sm } of otherSockets) {
          if (!this.isSocketLive(sock, sm, now) || !sm.uid || !rcPeersToNotify.has(sm.uid)) continue;
          // Do not disrupt an active RC grant/pending held by another live socket of the same UID with this peer.
          const coveredBySibling = otherLiveSelfSockets.some(
            ({ sm: sib }) => sib.rcGrantedTo === sm.uid || sib.rcPendingFrom === sm.uid
          );
          if (coveredBySibling) continue;
          try { sock.send(revokeMsg); } catch {}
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
        rtcOnline: false,
        rcReady: false,
        acProtected: false,
        rcPendingFrom: 0,
        rcGrantedTo: 0,
        drawDisabled: Boolean(session.draw_disabled),
        roomMode: ephemeral.mode,
        ambientScene: ephemeral.amb,
        sfxLocked: Boolean(ephemeral.sfxLocked),
        spatialPos: ephemeral.coords?.get(selfUid) || null,
        hb: now,
        retired: false,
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
        server.send(JSON.stringify({ type: 'vibe-sfx-lock', locked: Boolean(ephemeral.sfxLocked) }));
        const activeMusic = this.roomMusic.get(session.room_code);
        if (activeMusic) {
          server.send(JSON.stringify({ type: 'music-state', state: activeMusic, serverNow: now }));
        }
      } catch (err) {
        runtimeWarning('ws.snapshot', err);
        this.retireSocket(server, 1011, 'snapshot-failed');
        return jsonResponse({ code: 'SNAPSHOT_FAILED' }, 503);
      }
      this.broadcastWatchers(session.room_code);
      this.broadcastRcHosts(session.room_code);
      return new Response(null, { status: 101, webSocket: client });
    }

    // Soundboard PCM16 download endpoint (strict Bearer-only, room-channel isolated, never cached publicly)
    if (request.method === 'GET' && p.startsWith('/api/sfx/')) {
      const sfxId = p.slice('/api/sfx/'.length).trim();
      const token = parseStrictBearer(request);
      const session = this.getValidSession(token, now);
      if (!session) return new Response('Unauthorized', { status: 401, headers: corsHeaders(request) });
      if (!sfxId || sfxId.length > 64) return new Response('Not Found', { status: 404, headers: corsHeaders(request) });
      const row = this.sql.exec(
        'SELECT data, sample_rate, duration_ms, bytes FROM room_sfx WHERE id = ? AND room_code = ? AND room_channel = ? LIMIT 1',
        sfxId,
        session.room_code,
        session.channel
      ).toArray()[0];
      if (!row?.data) return new Response('Not Found', { status: 404, headers: corsHeaders(request) });
      const bytes = row.data instanceof ArrayBuffer
        ? new Uint8Array(row.data)
        : new Uint8Array(row.data.buffer || row.data, row.data.byteOffset || 0, row.data.byteLength);
      const headers = new Headers({
        ...corsHeaders(request),
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(bytes.byteLength),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Sfx-Sample-Rate': String(row.sample_rate || SFX_SAMPLE_RATE),
        'X-Sfx-Duration-Ms': String(row.duration_ms || 0),
      });
      return new Response(bytes, { status: 200, headers });
    }

    // Soundboard PCM16 upload endpoint (24kHz mono Int16, <=15s / 720KB, isolated in room_sfx table)
    if (request.method === 'POST' && p === '/api/sfx/upload') {
      const token = parseStrictBearer(request);
      const session = this.getValidSession(token, now);
      if (!session) return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401, request);
      if (Number(session.server_muted || 0) === 1) {
        return jsonResponse({ error: '你已被房主禁言', code: 'SERVER_MUTED' }, 403, request);
      }
      const isHost = this.isRoomHost(session);
      if (this.isRoomSfxLocked(session.room_code) && !isHost) {
        return jsonResponse({ error: '房主已锁定音效板', code: 'SFX_LOCKED' }, 403, request);
      }
      if (!this.allowRate(this.sfxUploadRate, session.id, 8, 30000, now)) {
        return jsonResponse({ error: '上传太频繁，请稍后再试', code: 'RATE_LIMITED' }, 429, request);
      }
      const declaredLen = Number(request.headers.get('content-length') || 0);
      if (Number.isFinite(declaredLen) && declaredLen > SFX_MAX_BYTES) {
        return jsonResponse({ error: '音效时长不能超过 15 秒', code: 'SFX_TOO_LARGE' }, 413, request);
      }
      if (!request.body) {
        return jsonResponse({ error: '音效为空', code: 'BAD_JSON' }, 400, request);
      }
      const roomCode = session.room_code;
      const roomChannel = session.channel;
      const chanCnt = this.sfxUploadingByChannel.get(roomChannel) || 0;
      if (chanCnt >= SFX_MAX_CONCURRENT_PER_ROOM ||
          this.sfxDoUploadingCount >= SFX_MAX_CONCURRENT_DO ||
          this.sfxDoUploadingBytes + SFX_MAX_BYTES > SFX_MAX_INFLIGHT_BYTES_DO) {
        return jsonResponse({ error: '当前上传较多，请稍后再试', code: 'UPLOAD_BUSY' }, 429, request);
      }
      const sfxResv = { channel: roomChannel, reservedBytes: SFX_MAX_BYTES, released: false };
      this.sfxUploadingByChannel.set(roomChannel, chanCnt + 1);
      this.sfxDoUploadingCount += 1;
      this.sfxDoUploadingBytes += sfxResv.reservedBytes;
      const releaseSfxReservation = () => {
        if (sfxResv.released) return;
        sfxResv.released = true;
        const cur = this.sfxUploadingByChannel.get(sfxResv.channel) || 0;
        if (cur <= 1) this.sfxUploadingByChannel.delete(sfxResv.channel);
        else this.sfxUploadingByChannel.set(sfxResv.channel, cur - 1);
        this.sfxDoUploadingCount = Math.max(0, this.sfxDoUploadingCount - 1);
        this.sfxDoUploadingBytes = Math.max(0, this.sfxDoUploadingBytes - sfxResv.reservedBytes);
      };

      const rawName = request.headers.get('x-sfx-name') || 'SFX';
      let decodedName = rawName;
      try { decodedName = decodeURIComponent(rawName); } catch {}
      const cleanName = String(decodedName || 'SFX').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40) || 'SFX';

      let reader = null;
      try {
        reader = request.body.getReader();
        const fixedBuf = new Uint8Array(SFX_MAX_BYTES);
        let totalBytes = 0;
        const deadlineAt = Date.now() + SFX_UPLOAD_DEADLINE_MS;
        while (true) {
          const rem = deadlineAt - Date.now();
          if (rem <= 0) {
            this.cancelReaderBestEffort(reader);
            return jsonResponse({ error: '上传超时，请重试', code: 'UPLOAD_TIMEOUT' }, 408, request);
          }
          let tid = null;
          const readRes = await Promise.race([
            reader.read(),
            new Promise((_, reject) => {
              tid = setTimeout(() => reject(Object.assign(new Error('SFX_TIMEOUT'), { code: 'UPLOAD_TIMEOUT' })), rem);
            }),
          ]).finally(() => { if (tid !== null) clearTimeout(tid); });
          if (readRes.done) break;
          const chunk = readRes.value;
          if (!chunk || chunk.byteLength === 0) continue;
          if (totalBytes + chunk.byteLength > SFX_MAX_BYTES) {
            this.cancelReaderBestEffort(reader);
            return jsonResponse({ error: '音效时长不能超过 15 秒', code: 'SFX_TOO_LARGE' }, 413, request);
          }
          fixedBuf.set(chunk, totalBytes);
          totalBytes += chunk.byteLength;
        }
        if (totalBytes < SFX_MIN_BYTES || totalBytes > SFX_MAX_BYTES || (totalBytes % 2) !== 0) {
          return jsonResponse({ error: '无效的音效格式或时长', code: 'BAD_SFX_FORMAT' }, 400, request);
        }
        const merged = fixedBuf.subarray(0, totalBytes);
        const sha256 = createHash('sha256').update(merged).digest('hex');
        const samples = totalBytes / 2;
        const durationMs = Math.round((samples / SFX_SAMPLE_RATE) * 1000);
        const sfxId = randomBytes(12).toString('base64url');

        const txRes = this.runSqlTransaction(() => {
          const commitNow = Date.now();
          const rmRow = this.sql.exec('SELECT code, channel, host_member, sfx_locked FROM rooms WHERE code = ?', roomCode).toArray()[0];
          if (!rmRow || rmRow.channel !== roomChannel) {
            return { ok: false, status: 410, code: 'ROOM_CLOSED', error: '房间已关闭' };
          }
          const sessRow = this.sql.exec('SELECT * FROM sessions WHERE id = ?', token).toArray()[0];
          if (!sessRow || commitNow - Number(sessRow.seen || 0) > SESSION_TTL ||
              sessRow.room_code !== roomCode || sessRow.channel !== roomChannel) {
            return { ok: false, status: 401, code: 'SESSION_EXPIRED', error: '连接已过期，请重新进房' };
          }
          if (Number(sessRow.server_muted || 0) === 1) {
            return { ok: false, status: 403, code: 'SERVER_MUTED', error: '你已被房主禁言' };
          }
          const hostNow = Number(rmRow.host_member || 1) === Number(sessRow.member);
          if (Number(rmRow.sfx_locked || 0) === 1 && !hostNow) {
            return { ok: false, status: 403, code: 'SFX_LOCKED', error: '房主已锁定音效板' };
          }
          const dup = this.sql.exec(
            'SELECT id, name, duration_ms FROM room_sfx WHERE room_channel = ? AND sha256 = ? LIMIT 1',
            roomChannel,
            sha256
          ).toArray()[0];
          if (dup) {
            return { ok: true, id: dup.id, sha256, name: dup.name, durationMs: Number(dup.duration_ms || durationMs), reused: true };
          }
          const existing = this.sql.exec(
            'SELECT id, bytes FROM room_sfx WHERE room_code = ? ORDER BY created_at ASC, id ASC',
            roomCode
          ).toArray();
          let remCount = existing.length;
          let remBytes = 0;
          for (const r of existing) remBytes += Number(r.bytes || 0);
          for (const old of existing) {
            if (remCount < SFX_MAX_ROOM_COUNT && remBytes + totalBytes <= SFX_MAX_ROOM_BYTES) break;
            this.sql.exec('DELETE FROM room_sfx WHERE id = ?', old.id);
            remCount -= 1;
            remBytes -= Number(old.bytes || 0);
          }
          this.sql.exec(
            'INSERT INTO room_sfx (id, room_code, room_channel, sha256, name, sample_rate, samples, duration_ms, bytes, data, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
            sfxId,
            roomCode,
            roomChannel,
            sha256,
            cleanName,
            SFX_SAMPLE_RATE,
            samples,
            durationMs,
            totalBytes,
            merged,
            commitNow
          );
          return { ok: true, id: sfxId, sha256, name: cleanName, durationMs, reused: false };
        });

        if (!txRes?.ok) {
          return jsonResponse({ error: txRes?.error || '上传失败', code: txRes?.code || 'SERVER_ERROR' }, txRes?.status || 500, request);
        }
        return jsonResponse(txRes, 200, request);
      } catch (err) {
        this.cancelReaderBestEffort(reader);
        if (err?.code === 'UPLOAD_TIMEOUT') {
          return jsonResponse({ error: '上传超时，请重试', code: 'UPLOAD_TIMEOUT' }, 408, request);
        }
        return jsonResponse({ error: '音效上传失败，请重试', code: 'SERVER_ERROR' }, 500, request);
      } finally {
        releaseSfxReservation();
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
      if (total !== Number(meta.size) || !total) {
        runtimeWarning('sqlite.file-incomplete');
        return new Response(null, { status: 410, headers: corsHeaders(request) });
      }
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
            runtimeWarning('sqlite.file-evicted');
            controller.error(new Error('File no longer available'));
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
      return new Response(wrapFixedLengthIfKnown(bodyStream, headers), { status: isPartial ? 206 : 200, headers });
    }

    // Binary file upload endpoint: staged chunks with independent staging limits,
    // zero per-network-chunk SQLite SUM scans, and a single atomic commit transaction.
    if (request.method === 'POST' && p === '/api/upload') {
      const token = request.headers.get('authorization')?.replace(/^Bearer /, '') || '';
      const session = this.getValidSession(token, now);
      if (!session) return jsonResponse({ error: '连接已过期，请重新进房', code: 'SESSION_EXPIRED' }, 401);
      if (!this.allowRate(this.uploadRate, session.id, 6, 30000, now)) {
        return jsonResponse({ error: '上传太频繁，请稍后再试', code: 'RATE_LIMITED' }, 429);
      }
      const declaredLen = Number(request.headers.get('content-length') || 0);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_FILE_BYTES) {
        return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
      }
      if (!request.body) {
        return jsonResponse({ error: '文件为空', code: 'BAD_JSON' }, 400);
      }
      const rawName = request.headers.get('x-file-name') || 'file';
      let decodedName = rawName;
      try { decodedName = decodeURIComponent(rawName); } catch {}
      const fileName = sanitizeFilename(decodedName);
      const mime = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const roomCode = session.room_code;
      const roomChannel = session.channel;
      const sessionHash = this.hashSessionToken(token);
      const fileId = randomBytes(16).toString('base64url');

      const resv = this.beginUploadReservation(fileId, roomCode, roomChannel);
      if (!resv.ok) {
        return jsonResponse({ error: resv.error, code: resv.code }, resv.status, request);
      }
      const uploadRec = resv.rec;
      let reader = null;
      let committed = false;
      let commitRes = null;

      try {
        reader = request.body.getReader();
        let chunkBuf = new Uint8Array(CHUNK_BYTES);
        let chunkFill = 0;
        let chunkIdx = 0;
        let totalBytes = 0;
        const uploadStartedAt = Date.now();
        const totalDeadlineMs = Number(this.uploadTotalDeadlineMs || 0);
        const deadlineAt = totalDeadlineMs > 0 ? uploadStartedAt + totalDeadlineMs : 0;

        // Persist staging row BEFORE streaming first chunk so any crash/eviction is reclaimable.
        this.sql.exec(
          'INSERT INTO upload_staging (file_id, room_code, room_channel, session_hash, bytes, chunk_count, started_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?)',
          fileId,
          roomCode,
          roomChannel,
          sessionHash,
          uploadStartedAt,
          uploadStartedAt
        );
        this.scheduleCleanupAlarm(uploadStartedAt);

        const readWithDeadline = () => {
          const idleMs = Number(this.uploadReadIdleMs || 0);
          const remMs = deadlineAt > 0 ? deadlineAt - Date.now() : Infinity;
          if (deadlineAt > 0 && remMs <= 0) {
            return Promise.reject(Object.assign(new Error('UPLOAD_TOTAL_TIMEOUT'), { code: 'UPLOAD_TIMEOUT' }));
          }
          const waitMs = idleMs > 0 ? Math.min(idleMs, remMs) : remMs;
          if (!Number.isFinite(waitMs)) return reader.read();
          let tid = null;
          const timeoutP = new Promise((_, reject) => {
            tid = setTimeout(() => reject(Object.assign(new Error('UPLOAD_TIMEOUT'), { code: 'UPLOAD_TIMEOUT' })), Math.max(0, waitMs));
          });
          return Promise.race([reader.read(), timeoutP]).finally(() => {
            if (tid !== null) clearTimeout(tid);
          });
        };

        while (true) {
          const { done, value } = await readWithDeadline();
          if (uploadRec.aborted) {
            this.cancelReaderBestEffort(reader);
            return jsonResponse({ error: '房间已关闭', code: 'ROOM_CLOSED' }, 410);
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_FILE_BYTES) {
            this.cancelReaderBestEffort(reader);
            return jsonResponse({ error: '文件不能超过 10 MB', code: 'FILE_TOO_LARGE' }, 413);
          }
          const addRes = this.addUploadReservationBytes(fileId, value.byteLength);
          if (!addRes.ok) {
            this.cancelReaderBestEffort(reader);
            if (addRes.aborted) {
              return jsonResponse({ error: '房间已关闭', code: 'ROOM_CLOSED' }, 410);
            }
            return jsonResponse({ error: addRes.error, code: addRes.code }, addRes.status, request);
          }
          let offset = 0;
          while (offset < value.byteLength) {
            const take = Math.min(CHUNK_BYTES - chunkFill, value.byteLength - offset);
            chunkBuf.set(value.subarray(offset, offset + take), chunkFill);
            chunkFill += take;
            offset += take;
            if (chunkFill === CHUNK_BYTES) {
              const flushNow = Date.now();
              const owned = this.sql.exec(
                'SELECT 1 FROM upload_staging WHERE file_id = ? AND room_code = ? AND room_channel = ? LIMIT 1',
                fileId,
                roomCode,
                roomChannel
              ).toArray().length > 0;
              if (!owned || uploadRec.aborted) {
                this.cancelReaderBestEffort(reader);
                return jsonResponse({ error: '房间已关闭', code: 'ROOM_CLOSED' }, 410);
              }
              this.sql.exec('INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)', fileId, chunkIdx++, chunkBuf);
              this.sql.exec(
                'UPDATE upload_staging SET bytes = ?, chunk_count = ?, updated_at = ? WHERE file_id = ?',
                chunkIdx * CHUNK_BYTES,
                chunkIdx,
                flushNow,
                fileId
              );
              chunkBuf = new Uint8Array(CHUNK_BYTES);
              chunkFill = 0;
            }
          }
        }

        if (totalBytes === 0) {
          return jsonResponse({ error: '文件为空', code: 'BAD_JSON' }, 400);
        }
        if (uploadRec.aborted) {
          return jsonResponse({ error: '房间已关闭', code: 'ROOM_CLOSED' }, 410);
        }

        // Single synchronous atomic SQLite commit transaction:
        // re-verify session, room instance, staging ownership & chunk integrity, compute minimal FIFO eviction,
        // write final chunk/file/message, trim history, and remove staging row. Zero await, zero broadcast.
        commitRes = this.runSqlTransaction(() => {
          const commitNow = Date.now();
          const rmRow = this.sql.exec('SELECT code, channel FROM rooms WHERE code = ?', roomCode).toArray()[0];
          if (!rmRow || rmRow.channel !== roomChannel) {
            return { ok: false, status: 410, code: 'ROOM_CLOSED', error: '房间已关闭' };
          }
          const sessRow = this.sql.exec('SELECT * FROM sessions WHERE id = ?', token).toArray()[0];
          if (
            !sessRow ||
            commitNow - Number(sessRow.seen || 0) > SESSION_TTL ||
            sessRow.room_code !== roomCode ||
            sessRow.channel !== roomChannel
          ) {
            return { ok: false, status: 401, code: 'SESSION_EXPIRED', error: '连接已过期，请重新进房' };
          }
          const stRow = this.sql.exec(
            'SELECT room_code, room_channel, session_hash FROM upload_staging WHERE file_id = ?',
            fileId
          ).toArray()[0];
          if (
            !stRow ||
            stRow.room_code !== roomCode ||
            stRow.room_channel !== roomChannel ||
            stRow.session_hash !== sessionHash
          ) {
            return { ok: false, status: 410, code: 'ROOM_CLOSED', error: '上传已失效，请重试' };
          }
          const chunkStat = this.sql.exec(
            'SELECT COUNT(*) AS cnt, COALESCE(SUM(LENGTH(data)), 0) AS bytes FROM file_chunks WHERE file_id = ?',
            fileId
          ).toArray()[0];
          if (Number(chunkStat?.cnt || 0) !== chunkIdx || Number(chunkStat?.bytes || 0) + chunkFill !== totalBytes) {
            throw new Error('UPLOAD_INTEGRITY_MISMATCH');
          }
          if (chunkFill > 0) {
            this.sql.exec(
              'INSERT INTO file_chunks (file_id, idx, data) VALUES (?, ?, ?)',
              fileId,
              chunkIdx,
              chunkBuf.subarray(0, chunkFill)
            );
          }
          const existingFiles = this.sql.exec(
            'SELECT id, size FROM files WHERE room_code = ? ORDER BY created_at ASC, id ASC',
            roomCode
          ).toArray();
          let remCount = existingFiles.length;
          let remBytes = 0;
          for (const f of existingFiles) remBytes += Number(f.size || 0);
          const evictIds = [];
          for (const f of existingFiles) {
            if (remCount < MAX_ROOM_FILE_COUNT && remBytes + totalBytes <= MAX_ROOM_FILE_BYTES) break;
            evictIds.push(f.id);
            remCount -= 1;
            remBytes -= Number(f.size || 0);
          }
          if (remCount >= MAX_ROOM_FILE_COUNT || remBytes + totalBytes > MAX_ROOM_FILE_BYTES) {
            return { ok: false, status: 413, code: 'FILE_TOO_LARGE', error: '房间文件总容量已达上限（50 MB）' };
          }
          for (const oldId of evictIds) {
            this.sql.exec('DELETE FROM file_chunks WHERE file_id = ?', oldId);
            this.sql.exec('DELETE FROM files WHERE id = ?', oldId);
          }
          this.sql.exec(
            'INSERT INTO files (id, room_code, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            fileId,
            roomCode,
            fileName,
            mime,
            totalBytes,
            commitNow
          );
          const msg = this.insertMessageRow(
            sessRow,
            '',
            { id: fileId, name: fileName, type: mime, size: totalBytes },
            null,
            commitNow
          );
          this.sql.exec('DELETE FROM upload_staging WHERE file_id = ?', fileId);
          return { ok: true, msg, commitNow };
        });

        if (!commitRes?.ok) {
          return jsonResponse({ error: commitRes?.error || '上传失败', code: commitRes?.code || 'SERVER_ERROR' }, commitRes?.status || 500, request);
        }
        committed = true;
      } catch (err) {
        this.cancelReaderBestEffort(reader);
        if (err?.code === 'UPLOAD_TIMEOUT') {
          return jsonResponse({ error: '上传超时，请重试', code: 'UPLOAD_TIMEOUT' }, 408);
        }
        return jsonResponse({ error: '文件上传失败，请重试', code: 'SERVER_ERROR' }, 500);
      } finally {
        if (!committed) {
          this.cleanupStagedUpload(fileId);
        }
        this.releaseUploadReservation(fileId);
      }
      this.broadcastMessage(roomCode, commitRes.msg, commitRes.commitNow);
      return jsonResponse({ ok: true, message: commitRes.msg });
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
      this.roomEngineCache.set(code, engine);
      const sessionId = randomBytes(24).toString('base64url');
      this.mutateSessions(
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
      this.scheduleCleanupAlarm(Date.now());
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
        this.mutateSessions('DELETE FROM sessions WHERE room_code = ? AND client_id = ?', rm.code, clientId);
        for (const old of oldSessions) {
          if (old.id) this.cfNewInFlight.delete(old.id);
          const oldUid = Number(old.member) * 2;
          let cfSid = String(old.cf_session_id || '');
          for (const sock of this.ctx.getWebSockets(rm.code)) {
            const sm = sock.deserializeAttachment?.();
            if (sm?.token === old.id) {
              if (!cfSid && sm.retired !== true && sm.hb !== 0 && sm.cfSessionId) cfSid = String(sm.cfSessionId);
              this.retireSocket(sock, 4009, 'replaced');
            }
          }
          if (cfSid) this.closeCfSfuSessionAsync(cfSid);
          this.roomSpatialCoords.get(rm.code)?.delete(oldUid);
          if (!this.hasLiveSocketForUid(rm.code, oldUid, now)) {
            this.clearRcReferencesToPeer(rm.code, oldUid, null, now);
          }
          replacedUids.push(oldUid);
        }
      }

      if (hostTransferredToSelf) {
        this.sql.exec('UPDATE rooms SET next_member = ?, host_member = ?, seen = ? WHERE code = ?', member + 1, effectiveHostMember, now, rm.code);
      } else {
        this.sql.exec('UPDATE rooms SET next_member = ?, seen = ? WHERE code = ?', member + 1, now, rm.code);
      }
      const sessionId = randomBytes(24).toString('base64url');
      this.mutateSessions(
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
          this.broadcastRoom(rm.code, hostPayload);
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

    if (['/api/ticket', '/api/members', '/api/sample', '/api/leave', '/api/close', '/api/engine', '/api/lock', '/api/kick', '/api/moderate', '/api/handoff/create', '/api/music/auth', '/api/chat/send', '/api/chat/history', '/api/rtc/ice', '/api/rtc/cf'].includes(p)) {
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
          const st = this.getOrCreateMusicState(session.room_code);
          if (st?.locked && !this.isRoomHost(session) && !data.refreshOnly) {
            return jsonResponse({ error: '房主已鎖定點歌台，目前僅房主可點歌', code: 'FORBIDDEN' }, 403, request);
          }
        }
        return jsonResponse({ ok: true }, 200, request);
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
          this.mutateSessions("UPDATE sessions SET cf_session_id = '' WHERE room_code = ?", session.room_code);
        }
        this.sql.exec('UPDATE rooms SET engine = ?, seen = ? WHERE code = ?', nextEngine, now, session.room_code);
        this.roomEngineCache.set(session.room_code, nextEngine);
        this.roomEngineEpoch.set(session.room_code, (this.roomEngineEpoch.get(session.room_code) || 0) + 1);
        const payload = JSON.stringify({ type: 'engine-changed', engine: nextEngine });
        let hadRcHost = false;
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment?.();
          if (!this.isSocketClearableUnretired(sock, sm)) continue;
          if (sm.rcReady) hadRcHost = true;
          this.writeLiveAttachment(sock, {
            rtcOnline: false,
            cfSessionId: '',
            tracks: {},
            rcReady: false,
            rcPendingFrom: 0,
            rcGrantedTo: 0,
          });
          if (this.isSocketBroadcastEligible(sock, sm, now)) {
            try { sock.send(payload); } catch {}
          }
        }
        if (hadRcHost) this.broadcastRcHosts(session.room_code, null, now);
        return jsonResponse({ ok: true, engine: nextEngine });
      }

      if (p === '/api/rtc/ice') {
        const defaultStun = {
          urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.qq.com:3478'],
        };
        const fallback = (turnStatus) => ({ iceServers: [defaultStun], hasTurn: false, turnStatus });
        if (!this.allowRate(this.iceRate, session.id, 20, 60000, now)) {
          return jsonResponse(fallback('rate_limited'));
        }
        const turnId = String(this.env.CF_TURN_KEY_ID || '').trim();
        const turnSecret = String(this.env.CF_TURN_KEY_SECRET || '').trim();
        if (!turnId || !turnSecret) return jsonResponse(fallback('no_secret'));
        // Only keep Chromium-safe ports (Chromium blocks restricted ports like :53).
        const cfTurnUrls = [
          'turn:turn.cloudflare.com:3478?transport=udp',
          'turn:turn.cloudflare.com:3478?transport=tcp',
          'turns:turn.cloudflare.com:5349?transport=tcp',
          'turns:turn.cloudflare.com:443?transport=tcp',
        ];
        const isSafeIceUrl = u => typeof u === 'string' && u && !/:53(\?|$)/.test(u) && !/:80(\?|$)/.test(u);
        const normalizeIceServers = raw => {
          const list = Array.isArray(raw) ? raw : [raw];
          const out = [defaultStun];
          let hasTurn = false;
          for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const urls = (Array.isArray(item.urls) ? item.urls : [item.urls]).filter(isSafeIceUrl);
            if (!urls.length) continue;
            const hasCreds = Boolean(item.username && item.credential);
            const turnOnly = urls.filter(u => /^turns?:/i.test(u));
            if (hasCreds && turnOnly.length) {
              hasTurn = true;
              const isCfTurn = turnOnly.some(u => /turn\.cloudflare\.com/i.test(u));
              const merged = isCfTurn ? [...new Set([...turnOnly, ...cfTurnUrls])] : [...new Set(turnOnly)];
              out.push({ urls: merged, username: item.username, credential: item.credential });
            }
          }
          return { iceServers: out, hasTurn, turnStatus: hasTurn ? 'ok' : 'empty' };
        };
        let lastStatus = 'err';
        const iceDeadline = Date.now() + 6000;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const iceRes = await fetchReadWithDeadline(
              `https://rtc.live.cloudflare.com/v1/turn/keys/${turnId}/credentials/generate-ice-servers`,
              {
                method: 'POST',
                redirect: 'error',
                headers: {
                  Authorization: `Bearer ${turnSecret}`,
                  'Content-Type': 'application/json',
                },
                body: JSON.stringify({ ttl: 86400 }),
              },
              iceDeadline,
              'json',
              attempt === 0 ? 3500 : 6000
            );
            if (iceRes.ok && iceRes.data?.iceServers) {
              const normalized = normalizeIceServers(iceRes.data.iceServers);
              if (normalized.hasTurn) return jsonResponse(normalized);
              lastStatus = 'empty';
            } else {
              runtimeWarning('turn.credentials', null, iceRes.status);
              lastStatus = 'http_' + (iceRes.status || 0);
            }
          } catch (err) {
            runtimeWarning('turn.credentials', err);
            lastStatus = err?.code === 'UPSTREAM_TIMEOUT' ? 'timeout' : err?.name === 'TypeError' ? 'TypeError' : 'err';
          }
          if (attempt === 0) await new Promise(r => setTimeout(r, 300));
        }
        return jsonResponse(fallback(lastStatus));
      }

      if (p === '/api/rtc/cf') {
        const appId = String(this.env.CF_SFU_APP_ID || '').trim();
        const appSecret = String(this.env.CF_SFU_APP_SECRET || '').trim();
        if (!appId || !appSecret) {
          return jsonResponse({ error: 'Cloudflare SFU 未配置', code: 'NOT_CONFIGURED' }, 503);
        }
        const action = String(data.action || '');
        const sfuSessionId = String(data.sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        let method = 'POST';
        let path = '';
        let cfNewRoomCode = '';
        let cfNewRoomChannel = '';
        let cfNewEngineEpoch = 0;
        let cfNewMarker = null;
        if (action === 'new') {
          if (!this.allowRate(this.cfNewRate, session.id, 8, 60000, now)) {
            return jsonResponse({ error: '重建媒体会话过于频繁', code: 'RATE_LIMITED' }, 429);
          }
          const curRm = this.sql.exec('SELECT channel, engine FROM rooms WHERE code = ?', session.room_code).toArray()[0];
          if (!curRm || curRm.channel !== session.channel || curRm.engine !== 'cf') {
            return jsonResponse({ error: '当前房间未使用 SFU 线路', code: 'SFU_SESSION_STALE' }, 409);
          }
          cfNewRoomCode = session.room_code;
          cfNewRoomChannel = session.channel;
          cfNewEngineEpoch = this.roomEngineEpoch.get(cfNewRoomCode) || 0;
          cfNewMarker = {};
          this.cfNewInFlight.set(token, cfNewMarker);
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
        let upstreamStatus = 502;
        let upstreamOk = false;
        let text = '';
        try {
          try {
            const cfDeadline = Date.now() + 10000;
            const handle = await fetchWithDeadline(`https://rtc.live.cloudflare.com${path}`, {
              method,
              redirect: 'error',
              headers: {
                Authorization: `Bearer ${appSecret}`,
                'Content-Type': 'application/json',
              },
              body: hasPayload ? JSON.stringify(data.payload) : undefined,
            }, cfDeadline, 10000);
            try {
              upstreamStatus = handle.resp.status;
              upstreamOk = handle.resp.ok;
              const abortP = new Promise((_, reject) => {
                if (handle.signal.aborted) return reject(makeAbortErr());
                handle.signal.addEventListener('abort', () => reject(makeAbortErr()), { once: true });
              });
              abortP.catch(() => {});
              text = await Promise.race([handle.resp.text(), abortP]);
            } catch (err) {
              cancelBodyBestEffort(handle.resp.body);
              throw err;
            } finally {
              handle.cleanup();
            }
          } catch (err) {
            runtimeWarning('sfu.request', err);
            const timedOut = err?.code === 'UPSTREAM_TIMEOUT';
            return jsonResponse({ error: timedOut ? '连接 Cloudflare SFU 超时' : '连接 Cloudflare SFU 失败', code: 'UPSTREAM_ERROR' }, timedOut ? 504 : 502);
          }
          if (!upstreamOk) runtimeWarning('sfu.response', null, upstreamStatus);
          if (action === 'new' && upstreamOk) {
            let newSid = '';
            try {
              const parsed = JSON.parse(text);
              if (typeof parsed?.sessionId === 'string' && parsed.sessionId) {
                newSid = parsed.sessionId.slice(0, 128);
              }
            } catch {}
            if (!newSid) {
              runtimeWarning('sfu.invalid-session');
              return jsonResponse({ code: 'UPSTREAM_ERROR', error: '无效的 SFU 会话' }, 502);
            }
            const commitNow = Date.now();
            const isLatestReq = Boolean(cfNewMarker && this.cfNewInFlight.get(token) === cfNewMarker);
            const sameEpoch = (this.roomEngineEpoch.get(cfNewRoomCode) || 0) === cfNewEngineEpoch;
            const freshRm = this.sql.exec('SELECT channel, engine FROM rooms WHERE code = ?', cfNewRoomCode).toArray()[0];
            const freshSess = this.sql.exec('SELECT id, room_code, channel, seen, cf_session_id FROM sessions WHERE id = ?', token).toArray()[0];
            const stillOwned = Boolean(
              isLatestReq &&
              sameEpoch &&
              freshRm &&
              freshRm.channel === cfNewRoomChannel &&
              freshRm.engine === 'cf' &&
              freshSess &&
              commitNow - Number(freshSess.seen || 0) <= SESSION_TTL &&
              freshSess.room_code === cfNewRoomCode &&
              freshSess.channel === cfNewRoomChannel
            );
            if (!stillOwned) {
              // Lost ownership during await: reclaim ONLY this stale sid without touching DB or any newer sid.
              this.closeCfSfuSessionAsync(newSid);
              return jsonResponse({ error: '媒体会话已失效，请重试', code: 'SFU_SESSION_STALE' }, 409);
            }
            const prevSid = String(freshSess.cf_session_id || '');
            this.mutateSessions('UPDATE sessions SET cf_session_id = ? WHERE id = ?', newSid, token);
            if (prevSid && prevSid !== newSid) {
              this.closeCfSfuSessionAsync(prevSid);
            }
          }
          return new Response([204, 205, 304].includes(upstreamStatus) ? null : text, {
            status: upstreamStatus,
            headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() },
          });
        } finally {
          if (cfNewMarker && this.cfNewInFlight.get(token) === cfNewMarker) {
            this.cfNewInFlight.delete(token);
          }
        }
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
        this.broadcastRoom(session.room_code, payload);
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
          'SELECT id, cf_session_id FROM sessions WHERE room_code = ? AND member = ?',
          session.room_code,
          targetMember
        ).toArray();
        this.mutateSessions('DELETE FROM sessions WHERE room_code = ? AND member = ?', session.room_code, targetMember);
        for (const row of kickedRows) {
          if (row?.id) this.cfNewInFlight.delete(row.id);
          if (row?.cf_session_id) this.closeCfSfuSessionAsync(row.cf_session_id);
        }
        this.roomSpatialCoords.get(session.room_code)?.delete(targetUid);
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment?.();
          if (sm?.uid === targetUid) {
            if (this.isSocketUnretiredOpen(sock, sm)) {
              try { sock.send(JSON.stringify({ type: 'kicked' })); } catch {}
            }
            this.retireSocket(sock, 4003, 'kicked');
          }
        }
        if (!this.hasLiveSocketForUid(session.room_code, targetUid, now)) {
          this.clearRcReferencesToPeer(session.room_code, targetUid, null, now);
        }
        this.broadcastWatchers(session.room_code, null, now);
        this.broadcastRtcPeers(session.room_code, null, now);
        this.broadcastRcHosts(session.room_code, null, now);
        this.broadcastRcPeerLeft(session.room_code, targetUid, null, now);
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
        this.mutateSessions(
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
          this.mutateSessions("UPDATE sessions SET cf_session_id = '' WHERE id = ?", row.id);
        }
        const modPayload = JSON.stringify({
          type: 'member-moderated',
          uid: targetUid,
          serverMuted: Boolean(nextMuted),
          serverDeafened: Boolean(nextDeafened),
        });
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment?.();
          if (!this.isSocketClearableUnretired(sock, sm)) continue;
          const canSend = this.isSocketBroadcastEligible(sock, sm, now);
          if (sm.uid === targetUid && (nextMuted || needSfuReset)) {
            const nextTracks = sm.tracks && typeof sm.tracks === 'object' ? { ...sm.tracks } : {};
            if (nextMuted && nextTracks.mic) {
              delete nextTracks.mic;
              tracksChanged = true;
            }
            this.writeLiveAttachment(sock, {
              ...(needSfuReset ? { cfSessionId: '' } : {}),
              tracks: nextTracks,
            });
            if (needSfuReset && canSend) {
              try { sock.send(JSON.stringify({ type: 'sfu-reset' })); } catch {}
              tracksChanged = true;
            } else if (needSfuReset) {
              tracksChanged = true;
            }
          }
          if (canSend) {
            try { sock.send(modPayload); } catch {}
          }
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
        this.cfNewInFlight.delete(token);
        if (session.cf_session_id) this.closeCfSfuSessionAsync(session.cf_session_id);
        this.mutateSessions('DELETE FROM sessions WHERE id = ?', token);
        const selfUid = session.member * 2;
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment?.();
          if (sm?.token === token) {
            this.retireSocket(sock, 1000, 'left');
          }
        }
        const stillLiveForUid = this.hasLiveSocketForUid(session.room_code, selfUid, now);
        if (!stillLiveForUid) {
          this.roomSpatialCoords.get(session.room_code)?.delete(selfUid);
        }
        const remaining = this.sql.exec('SELECT 1 FROM sessions WHERE room_code = ? LIMIT 1', session.room_code).toArray().length;
        if (remaining === 0) {
          this.deleteRoomData(session.room_code);
        } else {
          this.ensureRoomHost(session.room_code);
          if (!stillLiveForUid) {
            this.clearRcReferencesToPeer(session.room_code, selfUid, null, now);
          }
          this.broadcastWatchers(session.room_code, null, now);
          this.broadcastRtcPeers(session.room_code, null, now);
          this.broadcastRcHosts(session.room_code, null, now);
          this.broadcastRcPeerLeft(session.room_code, selfUid, null, now);
        }
      }
      if (p === '/api/sample') {
        const rm = this.sql.exec('SELECT engine, host_member FROM rooms WHERE code = ?', session.room_code).toArray()[0];
        const onlineSet = new Set();
        const rtcOnlineSet = new Set();
        for (const sock of this.ctx.getWebSockets(session.room_code)) {
          const sm = sock.deserializeAttachment?.();
          if (!this.isSocketLive(sock, sm, now) || !sm.uid) continue;
          onlineSet.add(Number(sm.uid));
          if (sm.rtcOnline) rtcOnlineSet.add(Number(sm.uid));
        }
        return jsonResponse({
          ok: true,
          engine: rm?.engine || 'agora',
          hostMember: Number(rm?.host_member || 1),
          onlineUids: [...onlineSet],
          rtcOnlineUids: [...rtcOnlineSet],
        });
      }
      return jsonResponse({ ok: true });
    }

    return jsonResponse({ error: '没有这个页面', code: 'NOT_FOUND' }, 404);
  }
}

let edgeBiliCookie = { cookie: '', exp: 0 };
let edgeWbiKey = { key: '', exp: 0 };

const BILI_SENSITIVE_COOKIE_ORIGINS = new Set([
  'https://api.bilibili.com',
  'https://www.bilibili.com',
]);

function buildBiliRequestHeaders(targetUrl, cookies, isHtml = false) {
  let u;
  try { u = new URL(targetUrl); } catch { u = null; }
  const isSafeHttps = Boolean(u && u.protocol === 'https:' && !u.username && !u.password);
  const allowSensitive = isSafeHttps && BILI_SENSITIVE_COOKIE_ORIGINS.has(u.origin);
  const allowPublic = allowSensitive || (isSafeHttps && u.origin === 'https://api.biliapi.net');
  const cookieHeader = allowSensitive
    ? (cookies?.fullCookie || '')
    : (allowPublic ? (cookies?.publicCookie || '') : '');
  const headers = isHtml
    ? {
        'User-Agent': BILI_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      }
    : {
        'User-Agent': BILI_UA,
        Referer: 'https://www.bilibili.com/',
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      };
  if (cookieHeader) headers.Cookie = cookieHeader;
  return headers;
}

async function fetchBiliHtmlSameOrigin(initialUrl, cookies, deadlineAt, perReqCapMs = 5000, maxHops = 2) {
  let cur;
  try { cur = new URL(initialUrl); } catch { return { ok: false, status: 0, data: null }; }
  for (let hop = 0; hop <= maxHops; hop++) {
    if (cur.protocol !== 'https:' || cur.username || cur.password || cur.origin !== 'https://www.bilibili.com') {
      return { ok: false, status: 0, data: null };
    }
    const { resp, signal, cleanup } = await fetchWithDeadline(cur.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: buildBiliRequestHeaders(cur.toString(), cookies, true),
    }, deadlineAt, perReqCapMs);
    try {
      if (resp.status >= 300 && resp.status < 400) {
        cancelBodyBestEffort(resp.body);
        const loc = resp.headers?.get?.('location') || '';
        if (!loc || hop === maxHops) return { ok: false, status: resp.status, data: null };
        let next;
        try { next = new URL(loc, cur); } catch { return { ok: false, status: resp.status, data: null }; }
        if (next.protocol !== 'https:' || next.username || next.password || next.origin !== 'https://www.bilibili.com') {
          return { ok: false, status: resp.status, data: null };
        }
        cur = next;
        continue;
      }
      if (!resp.ok) {
        cancelBodyBestEffort(resp.body);
        return { ok: false, status: resp.status, data: null };
      }
      const abortP = new Promise((_, reject) => {
        if (signal.aborted) return reject(makeAbortErr());
        signal.addEventListener('abort', () => reject(makeAbortErr()), { once: true });
      });
      abortP.catch(() => {});
      const data = await Promise.race([resp.text(), abortP]);
      return { ok: true, status: resp.status, data };
    } catch (err) {
      cancelBodyBestEffort(resp.body);
      throw err;
    } finally {
      cleanup();
    }
  }
  return { ok: false, status: 0, data: null };
}

async function getEdgeBiliCookie(env, deadlineAt = Date.now() + 4000) {
  const now = Date.now();
  const sess = String(env?.BILI_SESSDATA || '').trim();
  const formatCookies = base => ({
    publicCookie: base,
    fullCookie: sess ? `${base}; SESSDATA=${sess}` : base,
  });
  if (edgeBiliCookie.cookie && edgeBiliCookie.exp > now) {
    return formatCookies(edgeBiliCookie.cookie);
  }
  if (deadlineAt - now > 0) {
    try {
      const res = await fetchReadWithDeadline(
        'https://api.bilibili.com/x/frontend/finger/spi',
        { redirect: 'error', headers: { 'User-Agent': BILI_UA } },
        deadlineAt,
        'json',
        3000
      );
      if (res.ok) {
        const b3 = res.data?.data?.b_3;
        const b4 = res.data?.data?.b_4;
        if (b3) {
          const base = `buvid3=${b3}${b4 ? `; buvid4=${b4}` : ''}; b_nut=${Math.floor(now / 1000)}`;
          edgeBiliCookie = { cookie: base, exp: now + 6 * 60 * 60 * 1000 };
          return formatCookies(base);
        }
      }
    } catch {}
  }
  const synthetic = `buvid3=${crypto.randomUUID().toUpperCase()}infoc; b_nut=${Math.floor(now / 1000)}`;
  edgeBiliCookie = { cookie: synthetic, exp: now + 60 * 60 * 1000 };
  return formatCookies(synthetic);
}

async function getEdgeWbiKey(cookies, deadlineAt = Date.now() + 4000) {
  const now = Date.now();
  if (edgeWbiKey.key && edgeWbiKey.exp > now) return edgeWbiKey.key;
  if (deadlineAt - now <= 0) return '';
  try {
    const navUrl = 'https://api.bilibili.com/x/web-interface/nav';
    const res = await fetchReadWithDeadline(
      navUrl,
      { redirect: 'error', headers: buildBiliRequestHeaders(navUrl, cookies, false) },
      deadlineAt,
      'json',
      3000
    );
    if (!res.ok) return '';
    const key = computeWbiMixinKey(res.data?.data?.wbi_img?.img_url, res.data?.data?.wbi_img?.sub_url);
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
  const totalBudgetMs = Math.max(50, Number(env?.MUSIC_RESOLVE_TIMEOUT_MS) || 12000);
  const deadlineAt = Date.now() + totalBudgetMs;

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
      if (Date.now() >= deadlineAt) break;
      try {
        const res = await fetchReadWithDeadline(metaUrl, { headers: { 'User-Agent': BILI_UA, Accept: 'application/json' } }, deadlineAt, 'json', 4000);
        if (res.ok) {
          const info = res.data;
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
    bili = await resolveBiliShortUrl(bili.shortUrl, deadlineAt, 5);
  }
  if (!bili?.bvid && !bili?.aid) {
    throw Object.assign(new Error('僅支援 YouTube 或 Bilibili（BV / av / b23.tv）影片連結'), { code: 'BAD_JSON', status: 400 });
  }

  const cookies = await getEdgeBiliCookie(env, deadlineAt);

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
    if (cid || Date.now() >= deadlineAt) break;
    try {
      const viewUrl = `https://${apiHost}/x/web-interface/view?${viewQuery}`;
      const viewRes = await fetchReadWithDeadline(
        viewUrl,
        { redirect: 'error', headers: buildBiliRequestHeaders(viewUrl, cookies, false) },
        deadlineAt,
        'json',
        4500
      );
      if (viewRes.ok) {
        const vj = viewRes.data;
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
  if ((!cid || !audioSrc) && Date.now() < deadlineAt) {
    try {
      const pageUrl = realBvid
        ? `https://www.bilibili.com/video/${encodeURIComponent(realBvid)}/${bili.page > 1 ? `?p=${bili.page}` : ''}`
        : `https://www.bilibili.com/video/av${bili.aid}/${bili.page > 1 ? `?p=${bili.page}` : ''}`;
      const htmlRes = await fetchBiliHtmlSameOrigin(pageUrl, cookies, deadlineAt, 5000, 2);
      if (htmlRes.ok) {
        const html = htmlRes.data;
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
  if (!cid && realBvid && Date.now() < deadlineAt) {
    for (const apiHost of ['api.bilibili.com', 'api.biliapi.net']) {
      if (cid || Date.now() >= deadlineAt) break;
      try {
        const plUrl = `https://${apiHost}/x/player/pagelist?bvid=${encodeURIComponent(realBvid)}`;
        const plRes = await fetchReadWithDeadline(
          plUrl,
          { redirect: 'error', headers: buildBiliRequestHeaders(plUrl, cookies, false) },
          deadlineAt,
          'json',
          3500
        );
        if (plRes.ok) {
          const pages = Array.isArray(plRes.data?.data) ? plRes.data.data : [];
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

  if (!audioSrc && cid && realBvid && Date.now() < deadlineAt) {
    const wbiKey = await getEdgeWbiKey(cookies, deadlineAt);
    const playParams = { bvid: realBvid, cid, qn: 64, fnval: 16, fnver: 0, fourk: 0, otype: 'json' };
    const playUrls = [
      ...(wbiKey ? [`https://api.bilibili.com/x/player/wbi/playurl?${signWbiQuery(playParams, wbiKey)}`] : []),
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=16&otype=json`,
      `https://api.biliapi.net/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=16&otype=json`,
      `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(realBvid)}&cid=${cid}&qn=64&fnval=1&platform=html5&high_quality=1`,
    ];
    for (const pUrl of playUrls) {
      if (audioSrc || Date.now() >= deadlineAt) break;
      try {
        const pRes = await fetchReadWithDeadline(
          pUrl,
          { redirect: 'error', headers: buildBiliRequestHeaders(pUrl, cookies, false) },
          deadlineAt,
          'json',
          3500
        );
        if (!pRes.ok) continue;
        const pJson = pRes.data;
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
      const connectMs = Math.max(20, Number(env?.MUSIC_STREAM_CONNECT_MS) || 8000);
      const idleMs = Math.max(20, Number(env?.MUSIC_STREAM_IDLE_MS) || 25000);
      const firstByteDeadline = Date.now() + connectMs;
      try {
        let curTarget = targetUrl;
        let opened = null;
        for (let hop = 0; hop <= 3; hop++) {
          const res = await openStreamWithFirstChunk(
            curTarget.toString(),
            { method: 'GET', redirect: 'manual', headers: reqHeaders },
            firstByteDeadline,
            connectMs,
            idleMs,
            [200, 206]
          );
          if (!res.ok && res.resp.status >= 300 && res.resp.status < 400) {
            const loc = res.resp.headers?.get?.('location') || '';
            if (!loc || hop === 3) {
              return new Response('Forbidden', { status: 403, headers: corsHeaders(request) });
            }
            let nextTarget;
            try { nextTarget = new URL(loc, curTarget); } catch {
              return new Response('Forbidden', { status: 403, headers: corsHeaders(request) });
            }
            if (nextTarget.protocol !== 'https:' || nextTarget.username || nextTarget.password || !isAllowedBiliAudioHost(nextTarget.hostname)) {
              return new Response('Forbidden', { status: 403, headers: corsHeaders(request) });
            }
            curTarget = nextTarget;
            continue;
          }
          opened = res;
          break;
        }
        const upstream = opened?.resp;
        if (!opened?.ok || !upstream) {
          return new Response('Upstream error', { status: upstream?.status === 403 ? 403 : 502, headers: corsHeaders(request) });
        }
        const outHeaders = new Headers(corsHeaders(request));
        const ct = (upstream.headers.get('content-type') || 'audio/mp4').toLowerCase();
        const isDashAudio = curTarget.pathname.includes('.m4s') || ct.includes('octet-stream') || ct.includes('video/mp4');
        outHeaders.set('Content-Type', isDashAudio ? 'audio/mp4' : ct);
        outHeaders.set('Accept-Ranges', 'bytes');
        outHeaders.set('Cache-Control', 'private, max-age=1800');
        const hasEncoding = Boolean(upstream.headers.get('content-encoding'));
        for (const h of ['content-length', 'content-range']) {
          if (h === 'content-length' && hasEncoding) continue;
          const v = upstream.headers.get(h);
          if (v) outHeaders.set(h, v);
        }
        const guardedBody = wrapFixedLengthIfKnown(opened.stream, upstream.headers);
        return new Response(guardedBody, { status: upstream.status, headers: outHeaders });
      } catch (err) {
        return new Response('Stream proxy error', { status: err?.code === 'UPSTREAM_TIMEOUT' ? 504 : 502, headers: corsHeaders(request) });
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
      const sdkDeadline = Date.now() + Math.max(40, Number(env?.SDK_PROXY_TIMEOUT_MS) || 10000);
      const perCdnCapMs = Math.max(20, Number(env?.SDK_CDN_CONNECT_MS) || 6000);
      const sdkIdleMs = Math.max(20, Number(env?.SDK_STREAM_IDLE_MS) || 15000);
      for (const cdn of cdnUrls) {
        if (Date.now() >= sdkDeadline) break;
        try {
          const opened = await openStreamWithFirstChunk(
            cdn,
            { method: 'GET', redirect: 'follow', cf: { cacheEverything: true, cacheTtl: 31536000 } },
            sdkDeadline,
            perCdnCapMs,
            sdkIdleMs,
            [200],
            true
          );
          if (opened.ok) {
            if (request.method === 'HEAD') {
              cancelBodyBestEffort(opened.stream);
              return new Response(null, {
                status: 200,
                headers: {
                  'Content-Type': 'application/javascript; charset=utf-8',
                  'Cache-Control': 'public, max-age=31536000, immutable',
                  'X-Content-Type-Options': 'nosniff',
                },
              });
            }
            return new Response(wrapFixedLengthIfKnown(opened.stream, opened.resp.headers), {
              status: 200,
              headers: {
                'Content-Type': 'application/javascript; charset=utf-8',
                'Cache-Control': 'public, max-age=31536000, immutable',
                'X-Content-Type-Options': 'nosniff',
              },
            });
          }
        } catch (err) { runtimeWarning('sdk.download', err); }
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
      const relConnectMs = Math.max(40, Number(env?.RELEASE_CONNECT_MS) || 10000);
      const relIdleMs = Math.max(40, Number(env?.RELEASE_IDLE_MS) || 30000);
      try {
        let upstream = null;
        let outBody = null;
        if (request.method === 'HEAD') {
          const handle = await fetchWithDeadline(upstreamUrl, {
            method: 'HEAD',
            headers: reqHeaders,
            redirect: 'follow',
          }, Date.now() + relConnectMs, relConnectMs);
          handle.cleanup();
          upstream = handle.resp;
          cancelBodyBestEffort(upstream.body);
          if (!upstream.ok && upstream.status !== 206 && upstream.status !== 304) {
            return new Response(null, { status: upstream.status === 404 ? 404 : 502 });
          }
        } else {
          const opened = await openStreamWithFirstChunk(
            upstreamUrl,
            { method: 'GET', headers: reqHeaders, redirect: 'follow' },
            Date.now() + relConnectMs,
            relConnectMs,
            relIdleMs,
            [200, 206, 304]
          );
          upstream = opened.resp;
          if (!opened.ok) {
            return new Response('Release asset unavailable', { status: upstream.status === 404 ? 404 : 502 });
          }
          outBody = opened.stream ? wrapFixedLengthIfKnown(opened.stream, upstream.headers) : null;
        }
        const headers = new Headers();
        const hasEncoding = Boolean(upstream.headers.get('content-encoding'));
        for (const h of ['Content-Type', 'Content-Length', 'Content-Range', 'Accept-Ranges', 'ETag', 'Last-Modified']) {
          if (h === 'Content-Length' && hasEncoding && request.method !== 'HEAD') continue;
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
        return new Response(request.method === 'HEAD' ? null : outBody, {
          status: upstream.status,
          headers,
        });
      } catch (err) {
        return new Response('Release proxy error', { status: err?.code === 'UPSTREAM_TIMEOUT' ? 504 : 502 });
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
    } else if (
      (url.pathname.endsWith('.js') || url.pathname.endsWith('.css') || url.pathname.endsWith('.wav') || url.pathname.endsWith('.wasm')) &&
      (url.searchParams.has('v') || url.search.includes('?v'))
    ) {
      headers.set('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (url.pathname.endsWith('.js') || url.pathname.endsWith('.css')) {
      headers.set('Cache-Control', 'no-cache');
    } else if (/\.(svg|png|jpe?g|webp|wav|wasm)$/i.test(url.pathname)) {
      headers.set('Cache-Control', 'public, max-age=604800');
    }
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
};
