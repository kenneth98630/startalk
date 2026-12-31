// StarTalk Custom Soundboard Module — User-Uploaded Short SFX (Zero Pre-Bundled Clips, Zero Idle Cost)
// Personal library persists locally in IndexedDB; room playback uses isolated 24kHz mono PCM16 (/api/sfx/*)
// or optional Mic-Mix injection for instant compatibility with unrefreshed clients.

const SFX_DB_NAME = 'startalk_sfx_db_v1';
const SFX_STORE_NAME = 'clips';
const SFX_VOL_KEY = 'startalk_sfx_board_vol_v1';
const SFX_MUTE_KEY = 'startalk_sfx_board_muted_v1';
const SFX_MIC_MIX_KEY = 'startalk_sfx_mic_mix_v1';
const SFX_MIC_SEND_VOL_KEY = 'startalk_sfx_mic_send_vol_v1';
const SFX_DOWNLOAD_TIMEOUT_MS = 10000;
const SFX_EVENT_TTL_MS = 15000;

export const SFX_SAMPLE_RATE = 24000;
export const SFX_MAX_RAW_BYTES = 1536 * 1024; // 1.5 MiB raw upload cap
export const SFX_MAX_DURATION_SEC = 15;
export const SFX_MAX_SAMPLES = SFX_SAMPLE_RATE * SFX_MAX_DURATION_SEC; // 360,000
export const SFX_MAX_PCM_BYTES = SFX_MAX_SAMPLES * 2; // 720,000 B
export const SFX_MIN_PCM_BYTES = 960; // 20ms @ 24kHz mono PCM16
export const SFX_MAX_LOCAL_CLIPS = 24;
const SFX_MAX_CONCURRENT = 3;
const SFX_MAX_CACHE = 16;
const SFX_MAX_SEEN_EVENTS = 64;

function openSfxDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IDB_UNAVAILABLE'));
      return;
    }
    try {
      const req = indexedDB.open(SFX_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(SFX_STORE_NAME)) {
          db.createObjectStore(SFX_STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IDB_OPEN_FAILED'));
    } catch (err) {
      reject(err);
    }
  });
}

async function idbGetAllClips() {
  const db = await openSfxDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SFX_STORE_NAME, 'readonly');
      const req = tx.objectStore(SFX_STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error || new Error('IDB_READ_FAILED'));
    });
  } finally {
    try { db.close(); } catch {}
  }
}

async function idbPutClip(clip) {
  const db = await openSfxDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SFX_STORE_NAME, 'readwrite');
      tx.objectStore(SFX_STORE_NAME).put(clip);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IDB_WRITE_FAILED'));
      tx.onabort = () => reject(tx.error || new Error('IDB_ABORT'));
    });
  } finally {
    try { db.close(); } catch {}
  }
}

async function idbDeleteClip(id) {
  const db = await openSfxDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(SFX_STORE_NAME, 'readwrite');
      tx.objectStore(SFX_STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IDB_DELETE_FAILED'));
    });
  } finally {
    try { db.close(); } catch {}
  }
}

export async function sha256Hex(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (globalThis.crypto?.subtle?.digest) {
    const hash = await globalThis.crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
  }
  // Fallback deterministic FNV-style hex only if SubtleCrypto is absent in non-secure test context
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (bytes[i] + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

export function float32ToPcm16Buffer(samples) {
  const len = Math.min(SFX_MAX_SAMPLES, samples.length);
  const out = new Int16Array(len);
  for (let i = 0; i < len; i++) {
    const s = Math.max(-1, Math.min(1, samples[i] || 0));
    out[i] = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
  }
  return out.buffer;
}

export function pcm16ToAudioBuffer(ac, pcmBuf, sampleRate = SFX_SAMPLE_RATE) {
  if (!ac || !pcmBuf) return null;
  const byteLen = pcmBuf.byteLength || 0;
  if (byteLen < SFX_MIN_PCM_BYTES || byteLen > SFX_MAX_PCM_BYTES || (byteLen % 2) !== 0) return null;
  const int16 = new Int16Array(pcmBuf);
  const audioBuf = ac.createBuffer(1, int16.length, sampleRate);
  const ch = audioBuf.getChannelData(0);
  for (let i = 0; i < int16.length; i++) {
    ch[i] = int16[i] / 32768;
  }
  return audioBuf;
}

function resampleLinearMono(audioBuffer, targetRate) {
  const numCh = Math.max(1, audioBuffer.numberOfChannels || 1);
  const srcLen = audioBuffer.length;
  const srcRate = audioBuffer.sampleRate || targetRate;
  const targetLen = Math.min(SFX_MAX_SAMPLES, Math.max(1, Math.round((srcLen / srcRate) * targetRate)));
  const mono = new Float32Array(srcLen);
  for (let c = 0; c < numCh; c++) {
    const data = audioBuffer.getChannelData(c);
    for (let i = 0; i < srcLen; i++) mono[i] += data[i] / numCh;
  }
  if (srcRate === targetRate && srcLen <= SFX_MAX_SAMPLES) return mono;
  const out = new Float32Array(targetLen);
  const ratio = srcLen / targetLen;
  for (let i = 0; i < targetLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = mono[idx] || 0;
    const b = mono[Math.min(srcLen - 1, idx + 1)] || 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

async function decodeFileToStandardPcm16(file, getAudioContext, tt) {
  if (!file) throw new Error(tt('sfxEmptyFile', '請選擇有效的音訊檔案'));
  if (file.size <= 0) throw new Error(tt('sfxEmptyFile', '音訊檔案為空'));
  if (file.size > SFX_MAX_RAW_BYTES) {
    throw new Error(tt('sfxTooLarge', '檔案過大，單個音效不可超過 1.5 MB'));
  }
  const rawBuf = await file.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ac = getAudioContext?.() || (AudioCtx ? new AudioCtx() : null);
  const ownsAc = Boolean(ac && ac !== getAudioContext?.());
  if (!ac) throw new Error(tt('sfxDecodeErr', '目前瀏覽器不支援解碼此音訊格式'));
  let decoded;
  try {
    decoded = await ac.decodeAudioData(rawBuf.slice(0));
  } catch {
    throw new Error(tt('sfxDecodeErr', '無法解碼此音檔，請改用常見 MP3 / WAV / OGG / M4A 格式'));
  } finally {
    if (ownsAc) { try { ac.close().catch(() => {}); } catch {} }
  }
  const dur = Number(decoded?.duration || 0);
  const chCount = Number(decoded?.numberOfChannels || 0);
  if (!Number.isFinite(dur) || dur < 0.02 || chCount < 1 || chCount > 8) {
    throw new Error(tt('sfxBadAudio', '音訊內容無效或過短'));
  }
  if (dur > SFX_MAX_DURATION_SEC + 0.05) {
    throw new Error(tt('sfxTooLong', '音效長度不可超過 15 秒'));
  }
  const targetSamples = Math.min(SFX_MAX_SAMPLES, Math.max(480, Math.round(dur * SFX_SAMPLE_RATE)));
  let monoSamples;
  const OfflineCtx = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (OfflineCtx) {
    try {
      const offline = new OfflineCtx(1, targetSamples, SFX_SAMPLE_RATE);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start(0);
      const rendered = await offline.startRendering();
      monoSamples = rendered.getChannelData(0);
    } catch {
      monoSamples = resampleLinearMono(decoded, SFX_SAMPLE_RATE);
    }
  } else {
    monoSamples = resampleLinearMono(decoded, SFX_SAMPLE_RATE);
  }
  const pcm16 = float32ToPcm16Buffer(monoSamples);
  if (pcm16.byteLength < SFX_MIN_PCM_BYTES || pcm16.byteLength > SFX_MAX_PCM_BYTES) {
    throw new Error(tt('sfxBadAudio', '音效轉換後超出長度限制'));
  }
  const sha256 = await sha256Hex(pcm16);
  const durationMs = Math.round(((pcm16.byteLength / 2) / SFX_SAMPLE_RATE) * 1000);
  return { pcm16, sha256, durationMs };
}

function defaultClipName(fileName) {
  const base = String(fileName || 'SFX').replace(/\.[^.]+$/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base || 'SFX').slice(0, 32);
}

function formatSec(ms) {
  const s = Math.max(0.1, (Number(ms) || 0) / 1000);
  return s >= 10 ? `${Math.round(s)}s` : `${s.toFixed(1)}s`;
}

export function initSoundboard(ctx) {
  const {
    getRoom,
    sendWs,
    isHost,
    getAudioContext,
    getMasterGain,
    injectMicPcm16,
    canInjectMic,
    stopInjectedMicAudio,
    updateInjectedMicGain,
    hasActiveMicInject,
    onActiveChange,
    t: tr,
  } = ctx;
  const $ = id => document.getElementById(id);
  const tt = (key, fallback, vars) => {
    try {
      const val = tr?.(key, vars);
      if (val && val !== key) return val;
    } catch {}
    return fallback;
  };

  let sfxVol = 0.7;
  let sfxMuted = false;
  let micMixMode = false;
  let sfxMicSendVol = 0.7;
  try {
    const rv = localStorage.getItem(SFX_VOL_KEY);
    if (rv !== null && Number.isFinite(Number(rv))) sfxVol = Math.max(0, Math.min(1, Number(rv)));
    sfxMuted = localStorage.getItem(SFX_MUTE_KEY) === '1';
    micMixMode = localStorage.getItem(SFX_MIC_MIX_KEY) === '1';
    const rms = localStorage.getItem(SFX_MIC_SEND_VOL_KEY);
    if (rms !== null && Number.isFinite(Number(rms))) sfxMicSendVol = Math.max(0, Math.min(1, Number(rms)));
  } catch {}

  let localClips = []; // [{ id, name, sha256, pcm16, durationMs, createdAt }]
  let dbLoaded = false;
  let sfxLocked = false;
  let busyUpload = false;
  let inlineError = '';
  let nowPlayingText = '';
  let nowPlayingTimer = null;
  let editingClipId = '';
  let volSaveTimer = null;
  let micVolSaveTimer = null;
  let roomEpoch = 0;
  let sendCancelSeq = 0;
  let listenCancelSeq = 0;

  // Per-room ephemeral state (cleared on room leave; never wipes localClips)
  const uploadedBySha = new Map(); // sha256 -> { sfxId, channel }
  const uploadInFlight = new Map(); // sha256 -> Promise<sfxId>
  const downloadInFlight = new Map(); // sfxId -> Promise<AudioBuffer|null>
  const pendingRetryBySfxId = new Map(); // sfxId -> { clip, retried, timer }
  const decodedCache = new Map(); // sfxId -> AudioBuffer (LRU <= 16)
  const seenEventIds = new Set();
  const activeUploadCtrls = new Set(); // Set<AbortController>
  const activeDownloadCtrls = new Set(); // Set<AbortController>
  const activeSources = new Set(); // Set<{ src, gain }>

  function effectiveSfxGain() {
    const r = getRoom();
    if (!r?.joined || r.deafened || r.serverDeafened || sfxMuted) return 0;
    const master = typeof getMasterGain === 'function' ? Math.max(0, Math.min(1, Number(getMasterGain()))) : 1;
    return Math.max(0, Math.min(1, sfxVol * master));
  }

  function showNowPlaying(text, durationMs = 2600) {
    nowPlayingText = text || '';
    if (nowPlayingTimer) { clearTimeout(nowPlayingTimer); nowPlayingTimer = null; }
    const el = $('sfxNowBanner');
    if (el) {
      el.textContent = nowPlayingText;
      el.hidden = !nowPlayingText;
    }
    if (nowPlayingText) {
      nowPlayingTimer = setTimeout(() => {
        nowPlayingTimer = null;
        nowPlayingText = '';
        if ($('sfxNowBanner')) $('sfxNowBanner').hidden = true;
      }, Math.max(1500, Math.min(16000, Number(durationMs) || 2600)));
    }
  }

  function clearPendingRetry(sfxId = '') {
    if (sfxId) {
      const rec = pendingRetryBySfxId.get(sfxId);
      if (rec?.timer) clearTimeout(rec.timer);
      pendingRetryBySfxId.delete(sfxId);
      return;
    }
    for (const rec of pendingRetryBySfxId.values()) {
      if (rec?.timer) clearTimeout(rec.timer);
    }
    pendingRetryBySfxId.clear();
  }

  function cancelPendingSends() {
    sendCancelSeq++;
    for (const ctrl of activeUploadCtrls) {
      try { ctrl.abort(); } catch {}
    }
    activeUploadCtrls.clear();
    clearPendingRetry();
    stopInjectedMicAudio?.();
    syncStopBtn();
    onActiveChange?.();
  }

  function stopAllPlayback(cancelInflight = true) {
    if (cancelInflight) {
      sendCancelSeq++;
      listenCancelSeq++;
      for (const ctrl of activeUploadCtrls) {
        try { ctrl.abort(); } catch {}
      }
      activeUploadCtrls.clear();
      for (const ctrl of activeDownloadCtrls) {
        try { ctrl.abort(); } catch {}
      }
      activeDownloadCtrls.clear();
      downloadInFlight.clear();
      clearPendingRetry();
    }
    stopInjectedMicAudio?.();
    for (const entry of activeSources) {
      try { entry.src.onended = null; } catch {}
      try { entry.src.stop(); } catch {}
      try { entry.src.disconnect(); } catch {}
      try { entry.gain.disconnect(); } catch {}
    }
    activeSources.clear();
    if (nowPlayingTimer) { clearTimeout(nowPlayingTimer); nowPlayingTimer = null; }
    nowPlayingText = '';
    if ($('sfxNowBanner')) $('sfxNowBanner').hidden = true;
    syncStopBtn();
    onActiveChange?.();
  }

  function syncStopBtn() {
    const btn = $('sfxStopAllBtn');
    const active = activeSources.size > 0 || Boolean(hasActiveMicInject?.()) || uploadInFlight.size > 0;
    if (btn) btn.hidden = !active;
  }

  function playAudioBufferLocally(audioBuf, gainOverride = null) {
    if (!audioBuf) return false;
    const gainVal = gainOverride !== null ? gainOverride : effectiveSfxGain();
    if (gainVal <= 0.001) return false;
    const ac = getAudioContext?.();
    if (!ac || ac.state === 'closed') return false;
    try {
      if (ac.state === 'suspended') {
        ac.resume().catch(() => {});
      }
      // Enforce max concurrent overlapping SFX (evict oldest)
      while (activeSources.size >= SFX_MAX_CONCURRENT) {
        const oldest = activeSources.values().next().value;
        if (!oldest) break;
        activeSources.delete(oldest);
        try { oldest.src.onended = null; oldest.src.stop(); oldest.src.disconnect(); oldest.gain.disconnect(); } catch {}
      }
      const src = ac.createBufferSource();
      src.buffer = audioBuf;
      const gain = ac.createGain();
      gain.gain.value = gainVal;
      src.connect(gain);
      gain.connect(ac.destination);
      const entry = { src, gain };
      activeSources.add(entry);
      src.onended = () => {
        activeSources.delete(entry);
        try { src.disconnect(); gain.disconnect(); } catch {}
        syncStopBtn();
        onActiveChange?.();
      };
      src.start(0);
      syncStopBtn();
      onActiveChange?.();
      return true;
    } catch {
      return false;
    }
  }

  function cacheDecodedBuffer(sfxId, buf) {
    if (!sfxId || !buf) return;
    if (decodedCache.has(sfxId)) decodedCache.delete(sfxId);
    decodedCache.set(sfxId, buf);
    while (decodedCache.size > SFX_MAX_CACHE) {
      const oldestKey = decodedCache.keys().next().value;
      decodedCache.delete(oldestKey);
    }
  }

  async function ensureClipsLoaded() {
    if (dbLoaded) return;
    dbLoaded = true;
    try {
      const rows = await idbGetAllClips();
      rows.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
      localClips = rows.filter(c => c && c.id && c.pcm16 && c.sha256);
    } catch {
      // Private browsing / restricted storage: keep in-memory array working cleanly
    }
    renderUI();
  }

  async function handleFileSelection(fileList) {
    const files = Array.from(fileList || []);
    if (!files.length || busyUpload) return;
    busyUpload = true;
    inlineError = '';
    renderUI();
    try {
      for (const file of files) {
        if (localClips.length >= SFX_MAX_LOCAL_CLIPS) {
          inlineError = tt('sfxLibFull', '本機音效庫已達上限（最多 24 個），請先刪除不需要的音效');
          break;
        }
        const { pcm16, sha256, durationMs } = await decodeFileToStandardPcm16(file, getAudioContext, tt);
        const dup = localClips.find(c => c.sha256 === sha256);
        if (dup) {
          inlineError = tt('sfxDupClip', `已存在相同音效「${dup.name}」`);
          continue;
        }
        const clip = {
          id: `sfx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
          name: defaultClipName(file.name),
          sha256,
          pcm16,
          durationMs,
          createdAt: Date.now(),
        };
        localClips.push(clip);
        try {
          await idbPutClip(clip);
        } catch {
          inlineError = tt('sfxStorageWarn', '瀏覽器儲存空間受限，此音效僅在本次頁面有效');
        }
      }
    } catch (err) {
      inlineError = err?.message || tt('sfxDecodeErr', '無法載入音檔，請檢查格式與大小');
    } finally {
      busyUpload = false;
      renderUI();
    }
  }

  async function previewClipLocally(clip) {
    if (!clip?.pcm16) return;
    inlineError = '';
    const ac = getAudioContext?.();
    if (!ac) return;
    if (ac.state === 'suspended') {
      try { await ac.resume(); } catch {}
    }
    const buf = pcm16ToAudioBuffer(ac, clip.pcm16, SFX_SAMPLE_RATE);
    if (!buf) return;
    const previewVol = Math.max(0.15, sfxVol);
    playAudioBufferLocally(buf, previewVol);
    showNowPlaying(`${tt('sfxPreviewPrefix', '本機試聽')} · ${clip.name}`, clip.durationMs);
  }

  async function ensureClipUploadedToRoom(clip, myEpoch) {
    const r = getRoom();
    if (!r?.joined || !r.session) throw new Error(tt('sfxNotJoined', '尚未進房'));
    const channel = r.channel || r.roomCode || '';
    const cached = uploadedBySha.get(clip.sha256);
    if (cached && cached.channel === channel) return cached.sfxId;

    const inflight = uploadInFlight.get(clip.sha256);
    if (inflight) return await inflight;

    const ctrl = new AbortController();
    activeUploadCtrls.add(ctrl);
    const p = (async () => {
      const res = await fetch('/api/sfx/upload', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + r.session,
          'Content-Type': 'application/octet-stream',
          'X-Sfx-Name': encodeURIComponent(clip.name),
        },
        body: clip.pcm16,
        signal: ctrl.signal,
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.id) {
        throw new Error(json?.error || tt('sfxUploadFailed', '音效上傳失敗'));
      }
      if (myEpoch === roomEpoch && getRoom() === r) {
        uploadedBySha.set(clip.sha256, { sfxId: json.id, channel });
      }
      return json.id;
    })().finally(() => {
      activeUploadCtrls.delete(ctrl);
      if (uploadInFlight.get(clip.sha256) === p) uploadInFlight.delete(clip.sha256);
      syncStopBtn();
    });

    uploadInFlight.set(clip.sha256, p);
    syncStopBtn();
    return await p;
  }

  async function triggerRoomPlay(clip) {
    const r = getRoom();
    if (!r?.joined || !clip?.pcm16) return;
    inlineError = '';

    // Enforce server mute and host lock uniformly across BOTH delivery modes.
    if (r.serverMuted) {
      inlineError = tt('sfxServerMuted', '你已被房主禁言，暫時無法播放音效');
      renderUI();
      return;
    }
    if (sfxLocked && !isHost?.()) {
      inlineError = tt('sfxLockedNotice', '房主已鎖定音效板，目前僅房主可播放');
      renderUI();
      return;
    }

    // Mode 1: Mic-Mix injection (works immediately for unrefreshed friends without double-echo!)
    if (micMixMode) {
      if (sfxMicSendVol <= 0.001) {
        inlineError = tt('sfxMicSendZero', '混入麥克風發送音量為 0%，請調高發送音量');
        renderUI();
        return;
      }
      if (!r.mic || !canInjectMic?.()) {
        inlineError = tt('sfxMicNeedOpen', '「混入麥克風」需要先開麥；若不想開麥請取消勾選改用獨立音效頻道');
        renderUI();
        return;
      }
      const injected = injectMicPcm16?.(clip.pcm16, SFX_SAMPLE_RATE, sfxMicSendVol);
      if (!injected) {
        inlineError = tt('sfxMicBusUnavailable', '目前通話管線不支援麥克風混音，請取消勾選改用獨立音效頻道');
        renderUI();
        return;
      }
      // Local monitor obeys local listening volume/mute (never sends WS vibe-sfx-play so zero echo!)
      const ac = getAudioContext?.();
      if (ac && !sfxMuted && !r.deafened && !r.serverDeafened && effectiveSfxGain() > 0.001) {
        const buf = pcm16ToAudioBuffer(ac, clip.pcm16, SFX_SAMPLE_RATE);
        if (buf) playAudioBufferLocally(buf);
      }
      showNowPlaying(`${tt('sfxMicSentPrefix', '已透過麥克風播放')} · ${clip.name}`, clip.durationMs);
      syncStopBtn();
      onActiveChange?.();
      renderUI();
      return;
    }

    // Mode 2: Room-Synced Soundboard Channel (/api/sfx/* + WS vibe-sfx-play)
    const myEpoch = roomEpoch;
    const mySendSeq = sendCancelSeq;
    try {
      const sfxId = await ensureClipUploadedToRoom(clip, myEpoch);
      if (myEpoch !== roomEpoch || mySendSeq !== sendCancelSeq || getRoom() !== r || !r.joined) return;
      if (r.serverMuted || (sfxLocked && !isHost?.())) return;
      // Pre-populate local decoded cache so sender plays server echo instantly without re-downloading.
      const ac = getAudioContext?.();
      if (ac && !decodedCache.has(sfxId)) {
        const buf = pcm16ToAudioBuffer(ac, clip.pcm16, SFX_SAMPLE_RATE);
        if (buf) cacheDecodedBuffer(sfxId, buf);
      }
      clearPendingRetry(sfxId);
      const retryTimer = setTimeout(() => clearPendingRetry(sfxId), 10000);
      pendingRetryBySfxId.set(sfxId, { clip, retried: false, timer: retryTimer });
      const sent = sendWs({ type: 'vibe-sfx-play', sfxId });
      if (sent === false) {
        clearPendingRetry(sfxId);
        inlineError = tt('sfxSendFailed', '連線中斷，請稍後再試');
        renderUI();
      }
    } catch (err) {
      if (err?.name === 'AbortError' || myEpoch !== roomEpoch || mySendSeq !== sendCancelSeq) return;
      inlineError = err?.message || tt('sfxUploadFailed', '音效上傳失敗');
      renderUI();
    }
  }

  async function fetchDecodedSfx(r, sfxId, myEpoch) {
    const cached = decodedCache.get(sfxId);
    if (cached) return cached;
    const inflight = downloadInFlight.get(sfxId);
    if (inflight) return await inflight;

    const ctrl = new AbortController();
    activeDownloadCtrls.add(ctrl);
    const timeoutId = setTimeout(() => { try { ctrl.abort(); } catch {} }, SFX_DOWNLOAD_TIMEOUT_MS);
    const p = (async () => {
      const res = await fetch(`/api/sfx/${encodeURIComponent(sfxId)}`, {
        headers: { Authorization: 'Bearer ' + r.session },
        signal: ctrl.signal,
      });
      if (!res.ok) return null;
      const pcmBuf = await res.arrayBuffer();
      if (myEpoch !== roomEpoch || getRoom() !== r || !r.joined) return null;
      const ac = getAudioContext?.();
      if (!ac) return null;
      const buf = pcm16ToAudioBuffer(ac, pcmBuf, SFX_SAMPLE_RATE);
      if (!buf) return null;
      cacheDecodedBuffer(sfxId, buf);
      return buf;
    })().catch(() => null).finally(() => {
      clearTimeout(timeoutId);
      activeDownloadCtrls.delete(ctrl);
      if (downloadInFlight.get(sfxId) === p) downloadInFlight.delete(sfxId);
    });
    downloadInFlight.set(sfxId, p);
    return await p;
  }

  async function handleIncomingPlay(msg) {
    const r = getRoom();
    if (!r?.joined || !msg?.eventId || !msg?.sfxId) return;
    if (pendingRetryBySfxId.has(msg.sfxId)) clearPendingRetry(msg.sfxId);
    if (seenEventIds.has(msg.eventId)) return;
    seenEventIds.add(msg.eventId);
    while (seenEventIds.size > SFX_MAX_SEEN_EVENTS) {
      const first = seenEventIds.values().next().value;
      seenEventIds.delete(first);
    }
    if (Number.isFinite(Number(msg.at)) && Math.abs(Date.now() - Number(msg.at)) > SFX_EVENT_TTL_MS) return;

    const label = `${msg.byName ? msg.byName + ' · ' : ''}${msg.name || 'SFX'}`;
    if (r.deafened || r.serverDeafened || sfxMuted || effectiveSfxGain() <= 0.001) {
      return; // Do not fetch audio while muted/deafened
    }

    const myEpoch = roomEpoch;
    const myListenSeq = listenCancelSeq;
    const buf = await fetchDecodedSfx(r, msg.sfxId, myEpoch);
    if (!buf) return;

    // Re-check room, cancel seq, TTL, and mute/deafen right before playback
    const latestRoom = getRoom();
    if (myEpoch !== roomEpoch || myListenSeq !== listenCancelSeq || latestRoom !== r || !latestRoom?.joined) return;
    if (Number.isFinite(Number(msg.at)) && Math.abs(Date.now() - Number(msg.at)) > SFX_EVENT_TTL_MS) return;
    if (latestRoom.deafened || latestRoom.serverDeafened || sfxMuted || effectiveSfxGain() <= 0.001) return;

    if (playAudioBufferLocally(buf)) {
      showNowPlaying(label, msg.durationMs || buf.duration * 1000);
    }
  }

  async function handleMissingSfx(sfxId) {
    const rec = pendingRetryBySfxId.get(sfxId);
    if (!rec || rec.retried) {
      clearPendingRetry(sfxId);
      return;
    }
    rec.retried = true;
    uploadedBySha.delete(rec.clip.sha256);
    const myEpoch = roomEpoch;
    const mySendSeq = sendCancelSeq;
    try {
      const newId = await ensureClipUploadedToRoom(rec.clip, myEpoch);
      if (myEpoch !== roomEpoch || mySendSeq !== sendCancelSeq) return;
      clearPendingRetry(sfxId);
      sendWs({ type: 'vibe-sfx-play', sfxId: newId });
    } catch (err) {
      clearPendingRetry(sfxId);
      if (err?.name !== 'AbortError' && myEpoch === roomEpoch && mySendSeq === sendCancelSeq) {
        inlineError = err?.message || tt('sfxUploadFailed', '音效重新上傳失敗');
        renderUI();
      }
    }
  }

  function applyLiveVolumeToSources() {
    const v = effectiveSfxGain();
    for (const entry of activeSources) {
      try {
        entry.gain.gain.value = v;
      } catch {}
    }
    if (v <= 0.001) {
      // Zeroing local volume stops local monitor playback without killing an intentional mic send unless user clicks Stop.
      for (const entry of activeSources) {
        try { entry.src.onended = null; entry.src.stop(); entry.src.disconnect(); entry.gain.disconnect(); } catch {}
      }
      activeSources.clear();
      syncStopBtn();
      onActiveChange?.();
    }
  }

  function renderLocalControlsUI() {
    const pct = Math.round(sfxVol * 100);
    const volRange = $('sfxVolRange');
    if (volRange && volRange.value !== String(pct)) volRange.value = String(pct);
    if ($('sfxVolVal')) $('sfxVolVal').textContent = `${pct}%`;
    const muteBtn = $('sfxMuteBtn');
    if (muteBtn) {
      muteBtn.setAttribute('aria-pressed', String(sfxMuted));
      const useEl = muteBtn.querySelector('use');
      if (useEl) useEl.setAttribute('href', sfxMuted ? '#i-volume-off' : '#i-volume');
    }
    const micChk = $('sfxMicMixToggle');
    if (micChk) micChk.checked = micMixMode;
    const micRow = $('sfxMicSendRow');
    if (micRow) micRow.hidden = !micMixMode;
    const micHint = $('sfxMicMixHint');
    if (micHint) micHint.hidden = !micMixMode;
    const sendPct = Math.round(sfxMicSendVol * 100);
    const sendRange = $('sfxMicSendVolRange');
    if (sendRange && sendRange.value !== String(sendPct)) sendRange.value = String(sendPct);
    if ($('sfxMicSendVolVal')) $('sfxMicSendVolVal').textContent = `${sendPct}%`;
    syncStopBtn();
  }

  function persistSfxVolSoon(immediate = false) {
    if (volSaveTimer) { clearTimeout(volSaveTimer); volSaveTimer = null; }
    const write = () => {
      try { localStorage.setItem(SFX_VOL_KEY, String(sfxVol)); } catch {}
    };
    if (immediate) write();
    else volSaveTimer = setTimeout(write, 250);
  }

  function persistMicSendVolSoon(immediate = false) {
    if (micVolSaveTimer) { clearTimeout(micVolSaveTimer); micVolSaveTimer = null; }
    const write = () => {
      try { localStorage.setItem(SFX_MIC_SEND_VOL_KEY, String(sfxMicSendVol)); } catch {}
    };
    if (immediate) write();
    else micVolSaveTimer = setTimeout(write, 250);
  }

  function renderUI() {
    const hostOk = Boolean(isHost?.());
    const lockBtn = $('sfxLockBtn');
    if (lockBtn) {
      lockBtn.hidden = !hostOk;
      lockBtn.setAttribute('aria-pressed', String(sfxLocked));
      const lbl = lockBtn.querySelector('span');
      if (lbl) lbl.textContent = sfxLocked ? tt('musicLockedShort', '僅房主') : tt('musicOpenShort', '全房可控');
    }
    const lockNotice = $('sfxLockNotice');
    if (lockNotice) lockNotice.hidden = !(sfxLocked && !hostOk);
    const errEl = $('sfxErrorText');
    if (errEl) {
      errEl.hidden = !inlineError;
      errEl.textContent = inlineError;
    }
    const uploadBtn = $('sfxUploadBtn');
    if (uploadBtn) {
      uploadBtn.disabled = busyUpload || localClips.length >= SFX_MAX_LOCAL_CLIPS;
    }
    const countEl = $('sfxClipCount');
    if (countEl) countEl.textContent = `${localClips.length}/${SFX_MAX_LOCAL_CLIPS}`;

    const emptyEl = $('sfxEmptyState');
    const grid = $('sfxClipGrid');
    if (emptyEl) emptyEl.hidden = localClips.length > 0;
    if (grid) {
      grid.hidden = localClips.length === 0;
      const lockedOut = sfxLocked && !hostOk;
      grid.replaceChildren(...localClips.map(clip => {
        const card = document.createElement('div');
        card.className = 'sfx-clip-card';

        if (editingClipId === clip.id) {
          const form = document.createElement('form');
          form.className = 'sfx-rename-form';
          const inp = document.createElement('input');
          inp.type = 'text';
          inp.className = 'sfx-rename-input';
          inp.maxLength = 32;
          inp.value = clip.name;
          const saveBtn = document.createElement('button');
          saveBtn.type = 'submit';
          saveBtn.className = 'button primary sfx-mini-ok';
          saveBtn.textContent = '✓';
          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'button quiet sfx-mini-ok';
          cancelBtn.textContent = '×';
          cancelBtn.onclick = () => { editingClipId = ''; renderUI(); };
          form.onsubmit = async e => {
            e.preventDefault();
            const nextName = inp.value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32);
            if (nextName && nextName !== clip.name) {
              clip.name = nextName;
              uploadedBySha.delete(clip.sha256); // refresh server-side display name on next play if needed
              try { await idbPutClip(clip); } catch {}
            }
            editingClipId = '';
            renderUI();
          };
          form.append(inp, saveBtn, cancelBtn);
          card.appendChild(form);
          setTimeout(() => { try { inp.focus(); inp.select(); } catch {} }, 0);
          return card;
        }

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'sfx-play-tile';
        playBtn.disabled = lockedOut;
        playBtn.title = tt('sfxPlayRoomHint', '點擊播放給全房');
        playBtn.onclick = () => triggerRoomPlay(clip);

        const nameSpan = document.createElement('span');
        nameSpan.className = 'sfx-clip-name';
        nameSpan.textContent = clip.name;

        const durSpan = document.createElement('span');
        durSpan.className = 'sfx-clip-dur';
        durSpan.textContent = formatSec(clip.durationMs);

        playBtn.append(nameSpan, durSpan);

        const ops = document.createElement('div');
        ops.className = 'sfx-clip-ops';

        const prevBtn = document.createElement('button');
        prevBtn.type = 'button';
        prevBtn.className = 'sfx-op-btn';
        prevBtn.title = tt('sfxPreviewBtn', '試聽（僅自己）');
        prevBtn.setAttribute('aria-label', tt('sfxPreviewBtn', '試聽（僅自己）'));
        prevBtn.textContent = '▶';
        prevBtn.onclick = e => { e.stopPropagation(); previewClipLocally(clip); };

        const renBtn = document.createElement('button');
        renBtn.type = 'button';
        renBtn.className = 'sfx-op-btn';
        renBtn.title = tt('sfxRenameBtn', '改名');
        renBtn.setAttribute('aria-label', tt('sfxRenameBtn', '改名'));
        renBtn.textContent = '✎';
        renBtn.onclick = e => { e.stopPropagation(); editingClipId = clip.id; renderUI(); };

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'sfx-op-btn is-del';
        delBtn.title = tt('sfxDeleteBtn', '刪除');
        delBtn.setAttribute('aria-label', tt('sfxDeleteBtn', '刪除'));
        delBtn.textContent = '×';
        delBtn.onclick = async e => {
          e.stopPropagation();
          localClips = localClips.filter(c => c.id !== clip.id);
          uploadedBySha.delete(clip.sha256);
          for (const [k, rec] of pendingRetryBySfxId.entries()) {
            if (rec?.clip?.id === clip.id) clearPendingRetry(k);
          }
          try { await idbDeleteClip(clip.id); } catch {}
          renderUI();
        };

        ops.append(prevBtn, renBtn, delBtn);
        card.append(playBtn, ops);
        return card;
      }));
    }
    renderLocalControlsUI();
  }

  function bindUI() {
    ensureClipsLoaded();
    const uploadBtn = $('sfxUploadBtn');
    const fileInput = $('sfxFileInput');
    if (uploadBtn && fileInput && !uploadBtn.dataset.bound) {
      uploadBtn.dataset.bound = '1';
      uploadBtn.onclick = () => {
        if (busyUpload) return;
        fileInput.value = '';
        fileInput.click();
      };
      fileInput.onchange = () => {
        if (fileInput.files?.length) handleFileSelection(fileInput.files);
      };
    }
    const volRange = $('sfxVolRange');
    if (volRange && !volRange.dataset.bound) {
      volRange.dataset.bound = '1';
      volRange.oninput = () => {
        sfxVol = Math.max(0, Math.min(1, Number(volRange.value) / 100));
        if (sfxVol > 0 && sfxMuted) {
          sfxMuted = false;
          try { localStorage.setItem(SFX_MUTE_KEY, '0'); } catch {}
        }
        persistSfxVolSoon(false);
        renderLocalControlsUI();
        applyLiveVolumeToSources();
      };
      volRange.onchange = () => persistSfxVolSoon(true);
    }
    if ($('sfxMuteBtn') && !$('sfxMuteBtn').dataset.bound) {
      $('sfxMuteBtn').dataset.bound = '1';
      $('sfxMuteBtn').onclick = () => {
        sfxMuted = !sfxMuted;
        try { localStorage.setItem(SFX_MUTE_KEY, sfxMuted ? '1' : '0'); } catch {}
        renderLocalControlsUI();
        applyLiveVolumeToSources();
      };
    }
    if ($('sfxStopAllBtn') && !$('sfxStopAllBtn').dataset.bound) {
      $('sfxStopAllBtn').dataset.bound = '1';
      $('sfxStopAllBtn').onclick = () => stopAllPlayback(true);
    }
    const micChk = $('sfxMicMixToggle');
    if (micChk && !micChk.dataset.bound) {
      micChk.dataset.bound = '1';
      micChk.onchange = () => {
        micMixMode = Boolean(micChk.checked);
        try { localStorage.setItem(SFX_MIC_MIX_KEY, micMixMode ? '1' : '0'); } catch {}
        if (!micMixMode) cancelPendingSends();
        inlineError = '';
        renderUI();
      };
    }
    const sendRange = $('sfxMicSendVolRange');
    if (sendRange && !sendRange.dataset.bound) {
      sendRange.dataset.bound = '1';
      sendRange.oninput = () => {
        sfxMicSendVol = Math.max(0, Math.min(1, Number(sendRange.value) / 100));
        persistMicSendVolSoon(false);
        updateInjectedMicGain?.(sfxMicSendVol);
        renderLocalControlsUI();
      };
      sendRange.onchange = () => persistMicSendVolSoon(true);
    }
    if ($('sfxLockBtn') && !$('sfxLockBtn').dataset.bound) {
      $('sfxLockBtn').dataset.bound = '1';
      $('sfxLockBtn').onclick = () => {
        if (!isHost?.()) return;
        sendWs({ type: 'vibe-sfx-lock', locked: !sfxLocked });
      };
    }
    renderUI();
  }

  function handleWsMessage(msg) {
    if (!msg?.type) return false;
    if (msg.type === 'vibe-sfx-play') {
      handleIncomingPlay(msg);
      return true;
    }
    if (msg.type === 'vibe-sfx-lock') {
      sfxLocked = Boolean(msg.locked);
      if (sfxLocked && !isHost?.()) cancelPendingSends(); // cancels non-host sends without cutting off host SFX playback
      renderUI();
      return true;
    }
    if (msg.type === 'vibe-sfx-missing' && msg.sfxId) {
      handleMissingSfx(msg.sfxId);
      return true;
    }
    if (msg.type === 'vibe-sfx-denied') {
      clearPendingRetry();
      if (msg.code === 'RATE_LIMITED') inlineError = tt('sfxRateLimited', '播放太頻繁，請稍等兩秒再按');
      else if (msg.code === 'SERVER_MUTED') {
        cancelPendingSends();
        inlineError = tt('sfxServerMuted', '你已被房主禁言，暫時無法播放音效');
      } else {
        cancelPendingSends();
        inlineError = tt('sfxLockedNotice', '房主已鎖定音效板，目前僅房主可播放');
      }
      renderUI();
      return true;
    }
    return false;
  }

  function onLeaveRoom() {
    roomEpoch++;
    if (volSaveTimer) { clearTimeout(volSaveTimer); volSaveTimer = null; }
    if (micVolSaveTimer) { clearTimeout(micVolSaveTimer); micVolSaveTimer = null; }
    stopAllPlayback(true);
    uploadedBySha.clear();
    uploadInFlight.clear();
    decodedCache.clear();
    seenEventIds.clear();
    sfxLocked = false;
    inlineError = '';
    editingClipId = '';
    renderUI();
  }

  return {
    bindUI,
    renderUI,
    handleWsMessage,
    onVolumeOrDeafenChanged: () => applyLiveVolumeToSources(),
    onMicInjectChanged: () => { syncStopBtn(); onActiveChange?.(); },
    onServerMuted: () => cancelPendingSends(),
    onHostChanged: () => renderUI(),
    onLeaveRoom,
    isActive: () => activeSources.size > 0 || Boolean(hasActiveMicInject?.()),
  };
}
