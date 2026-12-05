import { t, translateServerError, applyTranslations, bindLanguageSelect } from '/i18n.js';
import {
  createCloudflareSfuClient,
  createP2pClient,
  createLocalMicTrack,
  createLocalScreenTracks,
} from '/webrtc-rtc.js';

let audioCtx = null;
function getAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!audioCtx || audioCtx.state === 'closed') {
    try {
      audioCtx = new AudioCtx();
      if (prefs.speakerId && typeof audioCtx.setSinkId === 'function') {
        audioCtx.setSinkId(prefs.speakerId).catch(() => {});
      }
    } catch { return null; }
  }
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  return audioCtx;
}
function playTone(ac, { freq, endFreq = null, start = 0, duration = 0.12, gain = 0.14, type = 'sine', cutoff = 3200, endCutoff = null, attack = 0.007 }) {
  const t0 = ac.currentTime + start;
  const t1 = t0 + duration;
  const osc = ac.createOscillator();
  const filter = ac.createBiquadFilter();
  const amp = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t0);
  if (endFreq && endFreq !== freq) osc.frequency.exponentialRampToValueAtTime(endFreq, t1);
  filter.type = 'lowpass';
  filter.Q.value = 0.7;
  filter.frequency.setValueAtTime(cutoff, t0);
  if (endCutoff && endCutoff !== cutoff) filter.frequency.exponentialRampToValueAtTime(endCutoff, t1);
  amp.gain.setValueAtTime(0.0001, t0);
  amp.gain.linearRampToValueAtTime(gain, t0 + Math.min(attack, duration * 0.35));
  amp.gain.exponentialRampToValueAtTime(0.0001, t1);
  osc.connect(filter);
  filter.connect(amp);
  amp.connect(ac.destination);
  osc.start(t0);
  osc.stop(t1 + 0.015);
}
function playStarChime(ac, { freq, endFreq = null, start = 0, duration = 0.28, gain = 0.11, shimmer = 0.24, attack = 0.005 }) {
  // Fundamental crystal sine tone
  playTone(ac, { freq, endFreq, start, duration, gain, type: 'sine', cutoff: 5200, attack });
  // Ethereal octave bell shimmer (celesta / music-box overtone)
  if (shimmer > 0) {
    playTone(ac, {
      freq: freq * 2,
      endFreq: endFreq ? endFreq * 2 : null,
      start: start + 0.004,
      duration: duration * 0.72,
      gain: gain * shimmer,
      type: 'sine',
      cutoff: 6400,
      attack: 0.004,
    });
  }
}
function recordSfx(name) {
  if (Array.isArray(window.__tideSfxLog)) window.__tideSfxLog.push(name);
}
const sfx = {
  // StarTalk dreamy rising pentatonic starlight arpeggio (C6 -> E6 -> G6 -> B6)
  joinRoom() {
    recordSfx('joinRoom');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 523.25, start: 0.00, duration: 0.28, gain: 0.10, shimmer: 0.28 });
    playStarChime(ac, { freq: 659.25, start: 0.065, duration: 0.30, gain: 0.10, shimmer: 0.28 });
    playStarChime(ac, { freq: 783.99, start: 0.13, duration: 0.34, gain: 0.11, shimmer: 0.30 });
    playStarChime(ac, { freq: 1046.50, start: 0.20, duration: 0.44, gain: 0.11, shimmer: 0.22 });
  },
  // Crisp high-register starlight "ding-dong" (short & snappy, clearly Mic)
  micOn() {
    recordSfx('micOn');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 1046.50, start: 0.00, duration: 0.11, gain: 0.10, shimmer: 0.30, attack: 0.003 });
    playStarChime(ac, { freq: 1567.98, start: 0.048, duration: 0.16, gain: 0.10, shimmer: 0.25, attack: 0.003 });
  },
  // Snappy muted downward tap (clearly Mic Off)
  micOff() {
    recordSfx('micOff');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playTone(ac, { freq: 783.99, endFreq: 698.46, start: 0.00, duration: 0.075, gain: 0.09, type: 'sine', cutoff: 2400, attack: 0.003 });
    playTone(ac, { freq: 587.33, endFreq: 493.88, start: 0.048, duration: 0.11, gain: 0.09, type: 'sine', cutoff: 1600, attack: 0.003 });
  },
  // Warm low-mid muffled "earmuff / nebula hush" glide chord (distinct from Mic!)
  deafen() {
    recordSfx('deafen');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playTone(ac, { freq: 440.00, endFreq: 293.66, start: 0.00, duration: 0.24, gain: 0.11, type: 'triangle', cutoff: 1500, endCutoff: 420, attack: 0.01 });
    playTone(ac, { freq: 220.00, endFreq: 146.83, start: 0.00, duration: 0.26, gain: 0.10, type: 'sine', cutoff: 700, endCutoff: 280, attack: 0.012 });
  },
  // Broad warm-to-bright "curtain open" bloom chord (distinct from Mic!)
  undeafen() {
    recordSfx('undeafen');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playTone(ac, { freq: 329.63, endFreq: 493.88, start: 0.00, duration: 0.18, gain: 0.09, type: 'triangle', cutoff: 900, endCutoff: 3200, attack: 0.008 });
    playStarChime(ac, { freq: 659.25, start: 0.06, duration: 0.26, gain: 0.09, shimmer: 0.26 });
    playStarChime(ac, { freq: 987.77, start: 0.11, duration: 0.32, gain: 0.09, shimmer: 0.24 });
  },
  // Shimmering constellation chord for going live (E5 -> B5 -> E6 -> G#6)
  streamOn() {
    recordSfx('streamOn');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 659.25, start: 0.00, duration: 0.30, gain: 0.09, shimmer: 0.25 });
    playStarChime(ac, { freq: 987.77, start: 0.06, duration: 0.32, gain: 0.09, shimmer: 0.25 });
    playStarChime(ac, { freq: 1318.51, start: 0.12, duration: 0.38, gain: 0.10, shimmer: 0.20 });
    playStarChime(ac, { freq: 1567.98, start: 0.18, duration: 0.44, gain: 0.08, shimmer: 0.16 });
  },
  // Soft falling comet tail for stopping stream
  streamOff() {
    recordSfx('streamOff');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 1046.50, start: 0.00, duration: 0.22, gain: 0.09, shimmer: 0.18 });
    playStarChime(ac, { freq: 783.99, start: 0.07, duration: 0.26, gain: 0.09, shimmer: 0.15 });
    playStarChime(ac, { freq: 523.25, start: 0.14, duration: 0.34, gain: 0.09, shimmer: 0.12 });
  },
  // Clear starry music-box speaker test
  testSpeaker() {
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 587.33, start: 0.00, duration: 0.26, gain: 0.11, shimmer: 0.28 });
    playStarChime(ac, { freq: 880.00, start: 0.09, duration: 0.28, gain: 0.11, shimmer: 0.28 });
    playStarChime(ac, { freq: 1174.66, start: 0.18, duration: 0.40, gain: 0.12, shimmer: 0.24 });
  },
  // Delicate dewdrop star-chime for incoming chat message
  chatMsg() {
    recordSfx('chatMsg');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 1046.50, start: 0.00, duration: 0.16, gain: 0.075, shimmer: 0.22 });
    playStarChime(ac, { freq: 1567.98, start: 0.055, duration: 0.22, gain: 0.065, shimmer: 0.18 });
  },
  // Bright starry double-sparkle when someone @mentions you
  mentionPing() {
    recordSfx('mentionPing');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 880.00, start: 0.00, duration: 0.18, gain: 0.10, shimmer: 0.30 });
    playStarChime(ac, { freq: 1318.51, start: 0.06, duration: 0.22, gain: 0.11, shimmer: 0.30 });
    playStarChime(ac, { freq: 1760.00, start: 0.12, duration: 0.34, gain: 0.09, shimmer: 0.24 });
  },
  // Gentle descending starry farewell chime when leaving / hanging up
  leaveRoom() {
    recordSfx('leaveRoom');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 783.99, start: 0.00, duration: 0.20, gain: 0.10, shimmer: 0.20 });
    playStarChime(ac, { freq: 659.25, start: 0.07, duration: 0.22, gain: 0.10, shimmer: 0.18 });
    playStarChime(ac, { freq: 523.25, start: 0.14, duration: 0.28, gain: 0.10, shimmer: 0.15 });
    playStarChime(ac, { freq: 392.00, start: 0.22, duration: 0.36, gain: 0.09, shimmer: 0.12 });
  },
};

const $ = id => document.getElementById(id);
const sdk = window.AgoraRTC;
const desktopApp = window.tideDesktop || null;
if (desktopApp?.isElectron) {
  document.body.dataset.electron = 'true';
}

const rawHash = location.hash.slice(1).trim();
const savedInvite = sessionStorage.getItem('tide-invite') || '';
const initialInvite = rawHash || savedInvite;
if (location.hash) {
  sessionStorage.setItem('tide-invite', initialInvite);
  history.replaceState(null, '', location.pathname);
}
const isSixDigit = val => /^\d{6}$/.test(val.replace(/\s+/g, ''));
const normalizeDigits = val => val.replace(/\D/g, '').slice(0, 6);
const formatRoomCode = code => code.length === 6 ? code.slice(0, 3) + ' ' + code.slice(3) : code;
let legacyInvite = initialInvite && !isSixDigit(initialInvite) ? initialInvite : '';
let entryMode = 'join'; // 'join' | 'create'
const engineKey = 'tide-engine';
const VALID_ENGINES = ['cf', 'p2p', 'agora'];
let selectedCreateEngine = 'cf';
try {
  const savedEng = localStorage.getItem(engineKey);
  if (VALID_ENGINES.includes(savedEng)) selectedCreateEngine = savedEng;
} catch {}

const canShare = Boolean(navigator.mediaDevices?.getDisplayMedia || desktopApp?.isElectron);
const shareProfiles = {
  '480p': { width: 854, height: 480, fps: 24, bitrateMin: 400, bitrateMax: 1200 },
  '720p': { width: 1280, height: 720, fps: 30, bitrateMin: 1000, bitrateMax: 3500 },
  '720p60': { width: 1280, height: 720, fps: 60, bitrateMin: 1800, bitrateMax: 5000 },
  '1080p': { width: 1920, height: 1080, fps: 30, bitrateMin: 2000, bitrateMax: 6500 },
  '1080p60': { width: 1920, height: 1080, fps: 60, bitrateMin: 3000, bitrateMax: 8500 },
};
const shareQualitySelect = $('shareQuality');
const settingsShareQualitySelect = $('settingsShareQuality');
const shareQualityKey = 'tide-share-quality';
const nicknameKey = 'tide-nickname';
const prefsKey = 'tide-prefs';
const savedShareQuality = sessionStorage.getItem(shareQualityKey);
let shareQuality = Object.hasOwn(shareProfiles, savedShareQuality) ? savedShareQuality : '720p';
const SPEAKING_LEVEL_ON = 0.04;
const REMOTE_LEVEL_WHEN_SELF_ACTIVE = 0.09;
const SPEAKING_HOLD_MS = 240;

const supportsSinkId = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
const supportsAv1 = Boolean(
  window.RTCRtpSender?.getCapabilities?.('video')?.codecs?.some(c => /video\/av1/i.test(c.mimeType))
);
const allowedCodecs = supportsAv1 ? ['h264', 'av1', 'vp8'] : ['h264', 'vp8'];
const allowedOptModes = ['detail', 'balanced', 'motion'];

const prefs = {
  micId: '',
  speakerId: '',
  aec: true,
  ans: true,
  agc: true,
  codec: 'h264',
  optMode: 'detail',
  sfx: true,
  overlay: true,
  closeAction: 'tray',
};
try {
  const saved = JSON.parse(localStorage.getItem(prefsKey) || 'null');
  if (saved && typeof saved === 'object') {
    if (typeof saved.micId === 'string') prefs.micId = saved.micId;
    if (typeof saved.speakerId === 'string') prefs.speakerId = saved.speakerId;
    if (typeof saved.aec === 'boolean') prefs.aec = saved.aec;
    if (typeof saved.ans === 'boolean') prefs.ans = saved.ans;
    if (typeof saved.agc === 'boolean') prefs.agc = saved.agc;
    if (allowedCodecs.includes(saved.codec)) prefs.codec = saved.codec;
    if (allowedOptModes.includes(saved.optMode)) prefs.optMode = saved.optMode;
    if (typeof saved.sfx === 'boolean') prefs.sfx = saved.sfx;
    if (typeof saved.overlay === 'boolean') prefs.overlay = saved.overlay;
    if (saved.closeAction === 'tray' || saved.closeAction === 'quit') prefs.closeAction = saved.closeAction;
  }
} catch {}

function savePrefs() {
  try { localStorage.setItem(prefsKey, JSON.stringify(prefs)); } catch {}
}

const nicknameInput = $('nickname');
const roomCodeInput = $('roomCode');
const hostPinInput = $('hostPin');
const hostPinKey = 'tide-host-pin';
try {
  const savedNick = localStorage.getItem(nicknameKey);
  if (savedNick) nicknameInput.value = savedNick;
  const savedPin = localStorage.getItem(hostPinKey);
  if (savedPin && hostPinInput) hostPinInput.value = savedPin;
} catch {}
if (initialInvite && isSixDigit(initialInvite) && roomCodeInput) {
  roomCodeInput.value = formatRoomCode(normalizeDigits(initialInvite));
}
const isIosBrowser = /iPhone|iPad|iPod/i.test(navigator.userAgent)
  && !window.navigator.standalone
  && !window.matchMedia?.('(display-mode: standalone)')?.matches;
if (isIosBrowser && $('iosPwaHint')) {
  $('iosPwaHint').hidden = false;
}

let room = null;
let busy = false;
let wants = 'auto';
let shown = null;
let rendering = null;
let currentState = 'IDLE';
let lastMetricsData = {};
let lastNotice = null; // { key, vars } or { text }

const stateMap = {
  IDLE: ['stateIdle', 'idle'],
  CONNECTING: ['stateConnecting', 'pending'],
  CONNECTED: ['stateConnected', 'connected'],
  RECONNECTING: ['stateReconnecting', 'pending'],
  DISCONNECTING: ['stateDisconnecting', 'pending'],
  DISCONNECTED: ['stateDisconnected', 'disconnected'],
};

function setState(state) {
  currentState = state;
  const entry = stateMap[state];
  const label = entry ? t(entry[0]) : state;
  const tone = entry ? entry[1] : 'idle';
  const status = $('state');
  if (status.textContent !== label) status.textContent = label;
  status.dataset.status = tone;
}

function renderNotice() {
  let msg = '';
  if (lastNotice) {
    if (lastNotice.key) msg = t(lastNotice.key, lastNotice.vars);
    else if (lastNotice.error) msg = message(lastNotice.error);
    else msg = lastNotice.text || '';
  }
  $('note').textContent = msg;
  if ($('lobbyNote')) $('lobbyNote').textContent = msg;
}

function noteKey(key, vars) {
  lastNotice = key ? { key, vars } : null;
  renderNotice();
}

function noteError(err) {
  lastNotice = err ? { error: err } : null;
  renderNotice();
}

const isScreen = uid => Number(uid) % 2 === 1;
const baseUid = uid => {
  const n = Number(uid);
  return n - (n % 2);
};
const ownsScreen = (r, uid) => Number(uid) === r.uid + 1;

function displayName(r, uid) {
  const base = baseUid(uid);
  const nick = r?.names?.get(base);
  if (nick) return nick;
  return t('memberFallback', { n: Math.floor(base / 2) });
}

function createSvgIcon(symbolId, extraClass = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', extraClass ? 'icon ' + extraClass : 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', '#' + symbolId);
  svg.appendChild(use);
  return svg;
}

async function api(endpoint, data, auth) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth) headers.Authorization = 'Bearer ' + auth;
  const res = await fetch('/api/' + endpoint, { method: 'POST', headers, body: JSON.stringify(data) });
  const value = await res.json();
  if (!res.ok) {
    const err = new Error(value.error || value.errorDescription || value.errorCode || t('errRoomRequest'));
    err.serverCode = value.code;
    throw err;
  }
  return value;
}

function message(e) {
  if (e?.serverCode) return translateServerError(e.serverCode, e.message);
  if (e?.i18nKey) return t(e.i18nKey, e.i18nVars);
  const code = e?.code || e?.name;
  if (['PERMISSION_DENIED', 'NotAllowedError'].includes(code)) return t('errPermissionDenied');
  if (code === 'DEVICE_NOT_FOUND') return t('errDeviceNotFound');
  if (['CAN_NOT_GET_GATEWAY_SERVER', 'INVALID_VENDOR_KEY', 'CAN_NOT_GET_PROXY_SERVER'].includes(code)) return t('errAgoraGateway');
  return e?.message || String(e);
}

function trimmedNickname() {
  return nicknameInput.value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function currentJoinInvite() {
  if (legacyInvite) return legacyInvite;
  const digits = normalizeDigits(roomCodeInput?.value || '');
  return digits.length === 6 ? digits : '';
}

function canSubmitEntry() {
  if (busy || !window.isSecureContext || !trimmedNickname()) return false;
  if (entryMode === 'create') {
    return !(selectedCreateEngine === 'agora' && !sdk);
  }
  return Boolean(currentJoinInvite());
}

function setEntryMode(mode) {
  entryMode = mode === 'create' ? 'create' : 'join';
  if ($('modeJoinBtn')) $('modeJoinBtn').setAttribute('aria-selected', String(entryMode === 'join'));
  if ($('modeCreateBtn')) $('modeCreateBtn').setAttribute('aria-selected', String(entryMode === 'create'));
  if ($('codeFieldWrap')) $('codeFieldWrap').hidden = entryMode !== 'join' || Boolean(legacyInvite);
  if ($('pinFieldWrap')) $('pinFieldWrap').hidden = entryMode !== 'create';
  if ($('engineFieldWrap')) $('engineFieldWrap').hidden = entryMode !== 'create';
  if (!room?.joined) {
    $('stageHelp').textContent = t(entryMode === 'create' ? 'stageCreateHelp' : 'stageWatchHelp');
  }
  controls();
}

function engineShortLabel(eng) {
  if (eng === 'p2p') return t('engineP2pShort');
  if (eng === 'agora') return t('engineAgoraShort');
  return t('engineCfShort');
}

function engineFullLabel(eng) {
  if (eng === 'p2p') return t('engineP2pTitle');
  if (eng === 'agora') return t('engineAgoraTitle');
  return t('engineCfTitle');
}

let setupStatus = null;
function updateEngineSetupHint() {
  const hint = $('engineSetupHint');
  if (!hint || !setupStatus) return;
  if (selectedCreateEngine === 'cf' && !setupStatus.cfSfu) {
    hint.innerHTML = '尚未配置 Cloudflare SFU 密钥（无法建立 SFU 房间），<a href="/setup.html">点此前往 /setup.html 填写 →</a>';
    hint.hidden = false;
  } else if (selectedCreateEngine === 'p2p' && !setupStatus.cfTurn) {
    hint.innerHTML = '未配置 Cloudflare TURN（仅限同局域网直连，跨网/手机建议 <a href="/setup.html">前往填写 TURN →</a>）';
    hint.hidden = false;
  } else if (selectedCreateEngine === 'agora' && !setupStatus.agora) {
    hint.innerHTML = '尚未配置声网密钥，<a href="/setup.html">点此前往 /setup.html 填写 →</a>（也可在建房时填入）';
    hint.hidden = false;
  } else {
    hint.hidden = true;
  }
}

function renderCreateEnginePicker() {
  const picker = $('createEnginePicker');
  if (!picker) return;
  for (const btn of picker.querySelectorAll('.engine-opt[data-engine]')) {
    const active = btn.dataset.engine === selectedCreateEngine;
    btn.setAttribute('aria-checked', String(active));
  }
  updateEngineSetupHint();
}

if ($('createEnginePicker')) {
  for (const btn of $('createEnginePicker').querySelectorAll('.engine-opt[data-engine]')) {
    btn.onclick = () => {
      const next = btn.dataset.engine;
      if (!VALID_ENGINES.includes(next)) return;
      selectedCreateEngine = next;
      try { localStorage.setItem(engineKey, next); } catch {}
      renderCreateEnginePicker();
      controls();
    };
  }
  renderCreateEnginePicker();
}

function updateRoomEngineUI(r) {
  const wrap = $('roomEngine');
  if (!wrap) return;
  const joined = Boolean(r?.joined);
  wrap.hidden = !joined;
  if (!joined) {
    wrap.open = false;
    return;
  }
  const eng = r.engine || 'cf';
  wrap.dataset.engine = eng;
  if ($('roomEngineBadge')) $('roomEngineBadge').textContent = engineShortLabel(eng);
  const isHost = r.member === 1 && Boolean(r.roomCode);
  if ($('engineHostHint')) $('engineHostHint').hidden = isHost;
  const list = $('inRoomEngineList');
  if (list) {
    for (const btn of list.querySelectorAll('.engine-switch-btn[data-engine]')) {
      const active = btn.dataset.engine === eng;
      btn.setAttribute('aria-pressed', String(active));
      btn.disabled = !isHost || busy || Boolean(r.switchingEngine);
    }
  }
}

function updateRoomInviteBadge(r) {
  const wrap = $('roomInvite');
  if (!wrap) return;
  const code = r?.joined && r.roomCode ? String(r.roomCode) : '';
  wrap.hidden = !code;
  if (!code) {
    wrap.open = false;
    delete wrap.dataset.locked;
    return;
  }
  $('roomCodeBadge').textContent = formatRoomCode(code);
  $('roomCodeLarge').textContent = formatRoomCode(code);
  const locked = Boolean(r.locked);
  wrap.dataset.locked = String(locked);
  if ($('roomLockBadge')) $('roomLockBadge').hidden = !locked;
  if ($('lockRoomBtn')) {
    $('lockRoomBtn').hidden = r.member !== 1;
    $('lockRoomBtn').textContent = t(locked ? 'unlockRoomBtn' : 'lockRoomBtn');
    $('lockRoomBtn').setAttribute('aria-pressed', String(locked));
  }
  if ($('closeRoomBtn')) $('closeRoomBtn').hidden = r.member !== 1;
}

let screenMuted = false;
let lastScreenVol = 80;

function effectiveVoiceVolume(r, uid) {
  if (r.deafened) return 0;
  return r.memberVolumes.get(Number(uid)) ?? 100;
}

function effectiveScreenVolume() {
  if (screenMuted) return 0;
  return Number($('screenVol').value);
}

function updateScreenMuteUI() {
  const btn = $('screenMute');
  if (!btn) return;
  const muted = screenMuted || Number($('screenVol').value) === 0;
  btn.setAttribute('aria-pressed', String(muted));
  const label = muted ? t('screenUnmuteTitle') : t('screenMuteTitle');
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function applyAudioVolumes(r) {
  if (!r?.joined) return;
  const screenVol = effectiveScreenVolume();
  for (const u of r.client.remoteUsers) {
    if (ownsScreen(r, u.uid) || !u.audioTrack) continue;
    if (isScreen(u.uid)) {
      u.audioTrack.setVolume(screenVol);
    } else {
      u.audioTrack.setVolume(effectiveVoiceVolume(r, u.uid));
    }
  }
}

let drawerOpen = window.innerWidth >= 960;
let drawerTab = 'members'; // 'members' | 'chat'

const AVATAR_PRESETS = [
  { id: 'preset:pink',   circleSrc: '/avatars/girl-pink-circle.jpg',   popSrc: '/avatars/girl-pink-pop.png',   bg: '#382236', accent: '#f472b6', label: '樱花贝雷' },
  { id: 'preset:purple', circleSrc: '/avatars/girl-purple-circle.jpg', popSrc: '/avatars/girl-purple-pop.png', bg: '#292045', accent: '#a78bfa', label: '星空魔女' },
  { id: 'preset:blue',   circleSrc: '/avatars/girl-blue-circle.jpg',   popSrc: '/avatars/girl-blue-pop.png',   bg: '#1b314a', accent: '#38bdf8', label: '天空海风' },
  { id: 'preset:mint',   circleSrc: '/avatars/girl-mint-circle.jpg',   popSrc: '/avatars/girl-mint-pop.png',   bg: '#183631', accent: '#34d399', label: '薄荷开黑' },
  { id: 'preset:peach',  circleSrc: '/avatars/girl-peach-circle.jpg',  popSrc: '/avatars/girl-peach-pop.png',  bg: '#3c291f', accent: '#fbbf24', label: '蜜桃烘焙' },
  { id: 'preset:red',    circleSrc: '/avatars/girl-red-circle.jpg',    popSrc: '/avatars/girl-red-pop.png',    bg: '#401e29', accent: '#fb7185', label: '狐面巫女' },
];
function pickDefaultPreset(seedStr) {
  const str = String(seedStr || 'tide');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return AVATAR_PRESETS[Math.abs(h) % AVATAR_PRESETS.length];
}
const avatarPresetMap = new Map(AVATAR_PRESETS.map(p => [p.id, p]));
const avatarKey = 'tide-avatar';
const avatarBgKey = 'tide-avatar-bg';
const customAvatarKey = 'tide-avatar-custom';
const customAvatarBgKey = 'tide-avatar-custom-bg';

let customAvatar = '';
let customAvatarBg = '';
let selectedAvatar = '';
let selectedAvatarBg = '';
try {
  customAvatar = localStorage.getItem(customAvatarKey) || '';
  customAvatarBg = localStorage.getItem(customAvatarBgKey) || '';
  if (customAvatar && customAvatar.startsWith('data:image/')) {
    selectedAvatar = customAvatar;
    selectedAvatarBg = customAvatarBg || '#24233b';
  }
} catch {}

function saveSelectedAvatar(av, bg) {
  selectedAvatar = av;
  selectedAvatarBg = bg;
  try {
    if (av) localStorage.setItem(avatarKey, av);
    else localStorage.removeItem(avatarKey);
    if (bg) localStorage.setItem(avatarBgKey, bg);
    else localStorage.removeItem(avatarBgKey);
  } catch {}
}

function resolveAvatar(avatarVal, bgVal, fallbackName) {
  const initial = (fallbackName || '?').slice(0, 1).toUpperCase();
  if (avatarVal && avatarPresetMap.has(avatarVal)) {
    const p = avatarPresetMap.get(avatarVal);
    return { circleSrc: p.circleSrc, popSrc: p.popSrc, isPop: true, bg: bgVal || p.bg, accent: p.accent, initial };
  }
  if (avatarVal && avatarVal.startsWith('data:image/')) {
    return { circleSrc: avatarVal, popSrc: avatarVal, isPop: false, bg: bgVal || '#24233b', accent: '#a78bfa', initial };
  }
  const p = pickDefaultPreset(fallbackName);
  return { circleSrc: p.circleSrc, popSrc: p.popSrc, isPop: true, bg: bgVal || p.bg, accent: p.accent, initial };
}

function sampleImageBg(img) {
  try {
    const c = document.createElement('canvas');
    c.width = 12;
    c.height = 12;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, 0, 12, 12);
    const data = ctx.getImageData(0, 0, 12, 12).data;
    // Sample perimeter pixels first (matches image backdrop like Discord!)
    let r = 0, g = 0, b = 0, count = 0;
    for (let y = 0; y < 12; y++) {
      for (let x = 0; x < 12; x++) {
        if (x === 0 || y === 0 || x === 11 || y === 11) {
          const idx = (y * 12 + x) * 4;
          r += data[idx]; g += data[idx + 1]; b += data[idx + 2];
          count++;
        }
      }
    }
    if (!count) return '#262833';
    const toHex = n => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
    return '#' + toHex(r / count) + toHex(g / count) + toHex(b / count);
  } catch {
    return '#262833';
  }
}

function processAvatarFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('decode'));
      img.onload = () => {
        const size = 160;
        const c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        const ctx = c.getContext('2d');
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        let dataUrl = c.toDataURL('image/webp', 0.84);
        if (!dataUrl.startsWith('data:image/webp') || dataUrl.length > 42000) {
          dataUrl = c.toDataURL('image/jpeg', 0.82);
        }
        if (dataUrl.length > 44000) {
          dataUrl = c.toDataURL('image/jpeg', 0.68);
        }
        const bg = sampleImageBg(img);
        resolve({ dataUrl, bg });
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function updateLobbyPreview() {
  const card = $('lobbyCardPreview');
  const avWrap = $('lobbyAvatarPreview');
  const nameEl = $('lobbyNamePreview');
  if (!card || !avWrap || !nameEl) return;
  const nick = trimmedNickname() || t('nicknamePlaceholder');
  nameEl.textContent = nick;

  const hasCustom = Boolean(customAvatar && selectedAvatar === customAvatar);
  if (hasCustom) {
    card.style.setProperty('--card-bg', customAvatarBg || '#24233b');
    card.style.setProperty('--card-accent', '#a78bfa');
    avWrap.classList.remove('is-popout', 'is-gem');
    let img = avWrap.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      avWrap.replaceChildren(img);
    }
    img.src = customAvatar;
    img.alt = nick;
  } else {
    // Show our transparent StarTalk Starry Gem inside a clean circular frame!
    card.style.setProperty('--card-bg', '#1c1d38');
    card.style.setProperty('--card-accent', '#8b74ff');
    avWrap.classList.remove('is-popout');
    avWrap.classList.add('is-gem');
    let img = avWrap.querySelector('img');
    if (!img) {
      img = document.createElement('img');
      avWrap.replaceChildren(img);
    }
    img.src = '/gem.svg';
    img.alt = t('brand');
  }
}

function renderAvatarPicker() {
  const wrap = $('avatarOptions');
  if (!wrap) return;
  const nodes = [];
  const usingCustom = Boolean(customAvatar && selectedAvatar === customAvatar);

  // Circle 1: Starry Gem (default random unique anime character in room)
  const gemWrap = document.createElement('div');
  gemWrap.className = 'avatar-opt-wrap';
  const gemBtn = document.createElement('button');
  gemBtn.type = 'button';
  gemBtn.className = 'avatar-opt avatar-gem-opt';
  gemBtn.setAttribute('role', 'radio');
  gemBtn.setAttribute('aria-checked', String(!usingCustom));
  gemBtn.title = t('avatarRandomHint');
  gemBtn.setAttribute('aria-label', t('avatarDefault'));
  const gemImg = document.createElement('img');
  gemImg.src = '/gem.svg';
  gemImg.alt = t('avatarDefault');
  gemBtn.appendChild(gemImg);
  gemBtn.onclick = () => {
    saveSelectedAvatar('', '');
    renderAvatarPicker();
  };
  gemWrap.appendChild(gemBtn);
  nodes.push(gemWrap);

  // Circle 2: Uploaded custom photo (with X delete when selected) OR circular '+' import button
  if (customAvatar) {
    const wrapEl = document.createElement('div');
    wrapEl.className = 'avatar-opt-wrap';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'avatar-opt';
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', String(usingCustom));
    btn.title = t('avatarCustom');
    btn.setAttribute('aria-label', t('avatarCustom'));
    const img = document.createElement('img');
    img.src = customAvatar;
    img.alt = t('avatarCustom');
    btn.appendChild(img);
    btn.onclick = () => {
      saveSelectedAvatar(customAvatar, customAvatarBg || '#24233b');
      renderAvatarPicker();
    };
    wrapEl.appendChild(btn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'avatar-del-btn';
    delBtn.hidden = !usingCustom;
    delBtn.title = t('settingsClose');
    delBtn.setAttribute('aria-label', t('settingsClose'));
    delBtn.appendChild(createSvgIcon('i-close'));
    delBtn.onclick = e => {
      e.stopPropagation();
      customAvatar = '';
      customAvatarBg = '';
      try {
        localStorage.removeItem(customAvatarKey);
        localStorage.removeItem(customAvatarBgKey);
      } catch {}
      saveSelectedAvatar('', '');
      renderAvatarPicker();
    };
    wrapEl.appendChild(delBtn);
    nodes.push(wrapEl);
  } else {
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'avatar-opt avatar-add-btn';
    addBtn.title = t('avatarUploadBtn');
    addBtn.setAttribute('aria-label', t('avatarUploadBtn'));
    addBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    addBtn.onclick = () => $('avatarFileInput')?.click();
    nodes.push(addBtn);
  }

  wrap.replaceChildren(...nodes);
  updateLobbyPreview();
}

if ($('avatarFileInput')) {
  $('avatarFileInput').onchange = async () => {
    const file = $('avatarFileInput').files?.[0];
    $('avatarFileInput').value = '';
    if (!file) return;
    try {
      const { dataUrl, bg } = await processAvatarFile(file);
      customAvatar = dataUrl;
      customAvatarBg = bg;
      try {
        localStorage.setItem(customAvatarKey, dataUrl);
        localStorage.setItem(customAvatarBgKey, bg);
      } catch {}
      saveSelectedAvatar(dataUrl, bg);
      renderAvatarPicker();
      noteKey(null);
    } catch {
      noteKey('avatarBadImage');
    }
  };
}
renderAvatarPicker();

function syncWorkspaceLayout() {
  const joined = Boolean(room?.joined);
  const hasStream = Boolean(joined && (shown || room?.screen));
  document.body.dataset.joined = String(joined);
  document.body.dataset.hasStream = String(hasStream);

  const lobbyPage = $('lobbyPage');
  const roomMain = $('roomMain');
  const stageTopbar = $('stageTopbar');
  const playerWrap = $('playerWrap');
  const voiceStage = $('voiceStage');
  const drawerChatSlot = $('drawerChatSlot');
  const rightDrawer = $('rightDrawer');
  const membersPane = $('membersPane');
  const toggleMembers = $('toggleMembers');
  const toggleChat = $('toggleChat');
  const drawerTitle = $('drawerTitle');

  if (lobbyPage) lobbyPage.hidden = joined;
  if (roomMain) roomMain.hidden = !joined;
  if (stageTopbar) stageTopbar.hidden = !hasStream;
  if (playerWrap) playerWrap.hidden = !hasStream;
  if (voiceStage) voiceStage.hidden = !joined || hasStream;

  if (toggleMembers) {
    toggleMembers.hidden = !joined;
    toggleMembers.setAttribute('aria-pressed', String(joined && drawerOpen && drawerTab === 'members'));
  }
  if (toggleChat) {
    toggleChat.hidden = !joined;
    toggleChat.setAttribute('aria-pressed', String(joined && drawerOpen && drawerTab === 'chat'));
  }

  if (rightDrawer) {
    rightDrawer.hidden = !joined || !drawerOpen;
  }
  if (membersPane) membersPane.hidden = drawerTab !== 'members';
  if (drawerChatSlot) drawerChatSlot.hidden = drawerTab !== 'chat';
  if (drawerTitle) {
    drawerTitle.textContent = drawerTab === 'chat' ? t('chatHeading') : t('membersHeading');
  }
}

function updateLivePill(data = {}) {
  const pill = $('livePill');
  const spec = $('liveSpec');
  if (!pill || !spec) return;
  const active = Boolean(room?.joined && (shown || room?.screen));
  if (!active) return;
  const sendingOnly = !data.watching && data.sendingScreen;
  const h = sendingOnly ? data.sendHeight : data.height;
  const fpsVal = sendingOnly ? data.sendFps : data.fps;
  if (h && fpsVal) {
    spec.textContent = `${h}p ${Math.round(fpsVal)}FPS`;
  } else if (shown === 'mine' || room?.screen) {
    const p = shareProfiles[shareQuality] || shareProfiles['720p'];
    spec.textContent = `${p.height}p ${p.fps}FPS`;
  } else {
    spec.textContent = 'LIVE';
  }
}

function controls() {
  const r = room;
  const joined = Boolean(r?.joined);
  if ($('entryTabs')) $('entryTabs').hidden = joined || Boolean(legacyInvite);
  if ($('codeFieldWrap')) $('codeFieldWrap').hidden = joined || entryMode !== 'join' || Boolean(legacyInvite);
  if ($('pinFieldWrap')) $('pinFieldWrap').hidden = joined || entryMode !== 'create';
  if ($('engineFieldWrap')) $('engineFieldWrap').hidden = joined || entryMode !== 'create';
  $('joinForm').hidden = joined;
  nicknameInput.disabled = busy || joined;
  if (roomCodeInput) roomCodeInput.disabled = busy || joined;
  if (hostPinInput) hostPinInput.disabled = busy || joined;
  $('join').disabled = !canSubmitEntry();
  const idleLabel = entryMode === 'create' ? t('createBtn') : t('joinBtn');
  const busyLabel = entryMode === 'create' ? t('creatingBtn') : t('joiningBtn');
  $('join').textContent = busy && !joined ? busyLabel : idleLabel;
  updateRoomInviteBadge(r);
  updateRoomEngineUI(r);
  $('callDock').hidden = !joined;
  syncWorkspaceLayout();
  updateLivePill(lastMetricsData);
  const uiBusy = busy || Boolean(r?.switchingEngine);
  $('leave').disabled = uiBusy;
  $('mic').disabled = !joined || uiBusy;
  $('deafen').disabled = !joined || uiBusy;
  $('share').disabled = !joined || uiBusy || !canShare;
  if ($('stopShare')) {
    $('stopShare').hidden = !joined || !r?.screen;
    $('stopShare').disabled = uiBusy;
  }
  const pickerOpen = Boolean($('sourceDialog')?.open);
  if (shareQualitySelect) {
    shareQualitySelect.disabled = !canShare || (busy && !pickerOpen);
    if (!busy || pickerOpen) shareQualitySelect.value = shareQuality;
  }
  if (settingsShareQualitySelect) {
    settingsShareQualitySelect.disabled = !canShare;
    settingsShareQualitySelect.value = shareQuality;
  }
  updateScreenMuteUI();
  $('mic').setAttribute('aria-pressed', String(Boolean(r?.mic)));
  $('mic').title = r?.mic ? t('micCloseTitle') : t('micOpenTitle');
  $('deafen').setAttribute('aria-pressed', String(Boolean(r?.deafened)));
  $('deafen').title = r?.deafened ? t('deafenOnTitle') : t('deafenOffTitle');
  $('share').setAttribute('aria-pressed', String(Boolean(r?.screen)));
  $('share').title = !canShare ? t('shareDesktopOnlyTitle') : (r?.screen ? t('shareSwitchTitle') : t('shareStartTitle'));
}

async function action(fn) {
  if (busy) return;
  const previousFocus = document.activeElement;
  busy = true; controls(); noteKey(null);
  try { await fn(); } catch (e) { noteError(e); }
  finally {
    busy = false; controls();
    if (document.activeElement === document.body || document.activeElement === previousFocus) {
      if ((previousFocus === $('join') || previousFocus === nicknameInput) && room?.joined) $('mic').focus();
      if (previousFocus === $('leave') && !room?.joined) nicknameInput.focus();
      if (previousFocus === shareQualitySelect && !shareQualitySelect.disabled) shareQualitySelect.focus();
    }
  }
}

function syncNamesFromMap(r, membersObj, profilesObj) {
  let changed = false;
  if (membersObj && typeof membersObj === 'object') {
    for (const [uidStr, nick] of Object.entries(membersObj)) {
      const uid = Number(uidStr);
      if (Number.isFinite(uid) && typeof nick === 'string' && nick && r.names.get(uid) !== nick) {
        r.names.set(uid, nick);
        changed = true;
      }
    }
  }
  if (profilesObj && typeof profilesObj === 'object') {
    for (const [uidStr, prof] of Object.entries(profilesObj)) {
      const uid = Number(uidStr);
      if (!Number.isFinite(uid) || !prof || typeof prof !== 'object') continue;
      if (prof.name && r.names.get(uid) !== prof.name) {
        r.names.set(uid, prof.name);
        changed = true;
      }
      const prev = r.profiles.get(uid);
      const nextAv = prof.avatar || '';
      const nextBg = prof.bg || '';
      if (!prev || prev.avatar !== nextAv || prev.bg !== nextBg || prev.name !== (prof.name || '')) {
        r.profiles.set(uid, { name: prof.name || r.names.get(uid) || '', avatar: nextAv, bg: nextBg });
        changed = true;
      }
    }
  }
  return changed;
}

async function refreshMembers(r) {
  if (room !== r || !r.joined || r.fetchingMembers) return;
  r.fetchingMembers = true;
  try {
    const data = await api('members', {}, r.session);
    if (room === r && typeof data.locked === 'boolean' && Boolean(r.locked) !== data.locked) {
      r.locked = data.locked;
      updateRoomInviteBadge(r);
    }
    if (room === r && syncNamesFromMap(r, data.members, data.profiles)) {
      roster(r);
      sources(r);
    }
  } catch {
    // Ignore transient member list fetch errors; will retry on next event or interval.
  } finally {
    r.fetchingMembers = false;
  }
}

function pushDesktopOverlay(r) {
  if (!desktopApp?.updateOverlay) return;
  if (!r?.joined || !prefs.overlay) {
    desktopApp.updateOverlay({ enabled: Boolean(prefs.overlay), joined: false, members: [] });
    return;
  }
  const remotes = r.client.remoteUsers;
  const shares = new Set(remotes.filter(u => isScreen(u.uid) && u.hasVideo).map(u => Number(u.uid)));
  const remoteMembers = remotes.filter(u => !isScreen(u.uid));
  const raw = [
    { uid: r.uid, self: true, mic: Boolean(r.mic), sharing: Boolean(r.screen) },
    ...remoteMembers.map(u => ({
      uid: Number(u.uid), self: false, mic: Boolean(u.hasAudio), sharing: shares.has(Number(u.uid) + 1),
    })),
  ];
  const myScreenUid = r.uid + 1;
  const members = raw.map(m => {
    const nick = displayName(r, m.uid);
    const prof = r.profiles?.get(m.uid);
    const av = resolveAvatar(prof?.avatar, prof?.bg, nick);
    const watchingMe = Boolean(!m.self && r.screen && r.watchers?.get(m.uid) === myScreenUid);
    return {
      uid: m.uid,
      name: nick,
      avatarSrc: av.circleSrc || '',
      bg: av.bg || '#292045',
      mic: m.mic,
      speaking: m.mic && r.speaking.has(m.uid),
      sharing: m.sharing,
      watchingMe,
    };
  });
  desktopApp.updateOverlay({ enabled: true, joined: true, members });
}

function updateSpeakingUI(r) {
  if (!r?.joined) return;
  for (const row of $('people').querySelectorAll('.member-item[data-uid]')) {
    const uid = Number(row.dataset.uid);
    const isSpeaking = r.speaking.has(uid);
    row.toggleAttribute('data-speaking', isSpeaking);
    const micEl = row.querySelector('.member-mic');
    if (micEl) {
      micEl.toggleAttribute('data-speaking', isSpeaking);
      const micOn = row.dataset.mic === 'true';
      const label = isSpeaking ? t('memberSpeaking') : (micOn ? t('memberMicOn') : t('memberMicOff'));
      micEl.title = label;
      micEl.setAttribute('aria-label', label);
    }
  }
  const grid = $('voiceGrid');
  if (grid) {
    for (const card of grid.querySelectorAll('.dc-voice-card[data-uid]')) {
      const uid = Number(card.dataset.uid);
      const isSpeaking = r.speaking.has(uid);
      card.toggleAttribute('data-speaking', isSpeaking);
    }
  }
  pushDesktopOverlay(r);
}

let menuTargetUid = null;
const memberLastVolumes = new Map();

function closeMemberMenu() {
  menuTargetUid = null;
  const menu = $('memberMenu');
  if (menu) menu.hidden = true;
}

function updateMemberMenuUI(uid, vol) {
  const muted = vol === 0;
  $('memberMenuRange').value = String(vol);
  $('memberMenuValue').textContent = vol + '%';
  $('memberMenuMute').dataset.muted = String(muted);
  $('memberMenuIcon').setAttribute('href', muted ? '#i-volume-off' : '#i-volume');
}

function setMemberVolume(uid, nextVol) {
  const r = room;
  if (!r?.joined) return;
  const clamped = Math.max(0, Math.min(100, Number(nextVol) || 0));
  r.memberVolumes.set(uid, clamped);
  if (clamped > 0) memberLastVolumes.set(uid, clamped);
  updateMemberMenuUI(uid, clamped);
  const remote = r.client.remoteUsers.find(u => Number(u.uid) === uid);
  if (remote?.audioTrack) {
    remote.audioTrack.setVolume(effectiveVoiceVolume(r, uid));
  }
}

function openMemberMenu(uid, memberNick, clientX, clientY) {
  const r = room;
  const menu = $('memberMenu');
  if (!r?.joined || !menu) return;
  menuTargetUid = uid;
  const vol = r.memberVolumes.get(uid) ?? 100;
  $('memberMenuName').textContent = memberNick;
  $('memberMenuRange').setAttribute('aria-label', t('memberVolSlider', { name: memberNick }));
  updateMemberMenuUI(uid, vol);
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  const x = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 8));
  const y = Math.max(8, Math.min(clientY, window.innerHeight - rect.height - 8));
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';
  $('memberMenuRange').focus();
}

function renderVoiceGrid(r, members) {
  const grid = $('voiceGrid');
  if (!grid) return;
  if (!r?.joined || !members.length) {
    grid.replaceChildren();
    return;
  }
  const countKey = members.length === 1 ? '1' : (members.length === 2 ? '2' : (members.length <= 4 ? '4' : (members.length <= 6 ? '6' : 'many')));
  grid.dataset.count = countKey;

  const cards = members.map(member => {
    const memberNick = displayName(r, member.uid);
    const prof = r.profiles?.get(member.uid);
    const av = resolveAvatar(prof?.avatar, prof?.bg, memberNick);
    const isSpeaking = member.mic && r.speaking.has(member.uid);

    const card = document.createElement('div');
    card.className = 'dc-voice-card';
    card.dataset.uid = String(member.uid);
    card.dataset.mic = String(member.mic);
    if (!member.self) card.dataset.remote = 'true';
    card.toggleAttribute('data-speaking', isSpeaking);
    card.style.setProperty('--card-bg', av.bg);
    card.style.setProperty('--card-accent', av.accent || '#a78bfa');

    const avatarRing = document.createElement('div');
    avatarRing.className = 'dc-voice-avatar' + (av.isPop ? ' is-popout' : '');
    if (av.popSrc) {
      const img = document.createElement('img');
      img.src = av.popSrc;
      img.alt = memberNick;
      avatarRing.appendChild(img);
    } else {
      const init = document.createElement('span');
      init.className = 'dc-voice-initial';
      init.textContent = av.initial;
      avatarRing.appendChild(init);
    }

    const badge = document.createElement('div');
    badge.className = 'dc-voice-badge';
    if (!member.mic) {
      const mutedIcon = document.createElement('span');
      mutedIcon.className = 'dc-voice-muted-ic';
      mutedIcon.appendChild(createSvgIcon('i-mic-off'));
      badge.appendChild(mutedIcon);
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'dc-voice-name';
    nameEl.textContent = memberNick + (member.self ? t('memberSelfSuffix') : '');
    badge.appendChild(nameEl);

    card.append(avatarRing, badge);

    if (!member.self) {
      card.title = t('memberVolBtn', { name: memberNick });
      card.addEventListener('contextmenu', e => {
        e.preventDefault();
        openMemberMenu(member.uid, memberNick, e.clientX, e.clientY);
      });
      card.addEventListener('pointerup', e => {
        if (e.pointerType === 'touch') {
          openMemberMenu(member.uid, memberNick, e.clientX, e.clientY);
        }
      });
    }
    return card;
  });
  grid.replaceChildren(...cards);
}

function roster(r) {
  const count = $('memberCount');
  const people = $('people');
  count.hidden = !r?.joined;
  if (!r?.joined) {
    closeMemberMenu();
    const empty = document.createElement('li');
    empty.className = 'member-empty';
    empty.textContent = t('membersJoinVisible');
    people.replaceChildren(empty);
    renderVoiceGrid(r, []);
    pushDesktopOverlay(null);
    return;
  }

  const remotes = r.client.remoteUsers;
  const shares = new Set(remotes.filter(u => isScreen(u.uid) && u.hasVideo).map(u => Number(u.uid)));
  const remoteMembers = remotes.filter(u => !isScreen(u.uid));
  const members = [
    { uid: r.uid, self: true, mic: Boolean(r.mic), sharing: Boolean(r.screen) },
    ...remoteMembers.map(u => ({
      uid: Number(u.uid), self: false, mic: Boolean(u.hasAudio), sharing: shares.has(Number(u.uid) + 1),
    })),
  ];

  // If any remote member is missing a nickname/profile, fetch the member map.
  if (remoteMembers.some(u => !r.names.has(Number(u.uid)) || !r.profiles.has(Number(u.uid)))) {
    refreshMembers(r);
  }

  // Close context menu if that member left.
  if (menuTargetUid !== null && !remoteMembers.some(u => Number(u.uid) === menuTargetUid)) {
    closeMemberMenu();
  }

  count.textContent = t('memberCount', { n: members.length });
  const rows = members.map(member => {
    const item = document.createElement('li');
    item.className = 'member-item';
    item.dataset.uid = String(member.uid);
    item.dataset.mic = String(member.mic);
    if (!member.self) item.dataset.remote = 'true';
    const isSpeaking = member.mic && r.speaking.has(member.uid);
    item.toggleAttribute('data-speaking', isSpeaking);

    const row = document.createElement('div');
    row.className = 'member-row';

    const nameWrap = document.createElement('div');
    nameWrap.className = 'member-identity';

    const memberNick = displayName(r, member.uid);
    const prof = r.profiles?.get(member.uid);
    const av = resolveAvatar(prof?.avatar, prof?.bg, memberNick);

    const miniAv = document.createElement('span');
    miniAv.className = 'member-mini-avatar';
    miniAv.style.background = av.bg;
    if (av.circleSrc) {
      const avImg = document.createElement('img');
      avImg.src = av.circleSrc;
      avImg.alt = '';
      miniAv.appendChild(avImg);
    } else {
      miniAv.textContent = av.initial;
    }

    const label = document.createElement('span');
    label.className = 'member-name';
    label.textContent = memberNick + (member.self ? t('memberSelfSuffix') : '');
    label.title = member.self ? label.textContent : t('memberVolBtn', { name: memberNick });

    const micBadge = document.createElement('span');
    micBadge.className = 'member-mic';
    micBadge.dataset.mic = member.mic ? 'on' : 'off';
    micBadge.toggleAttribute('data-speaking', isSpeaking);
    const micLabel = isSpeaking ? t('memberSpeaking') : (member.mic ? t('memberMicOn') : t('memberMicOff'));
    micBadge.title = micLabel;
    micBadge.setAttribute('aria-label', micLabel);
    micBadge.appendChild(createSvgIcon(member.mic ? 'i-mic' : 'i-mic-off'));

    nameWrap.append(miniAv, label, micBadge);

    const actions = document.createElement('div');
    actions.className = 'member-actions';

    if (member.sharing) {
      const status = document.createElement('span');
      status.className = 'member-state';
      status.toggleAttribute('data-sharing', true);
      status.textContent = t('memberSharing');
      actions.appendChild(status);
    }

    if (!member.self) {
      if (r.member === 1 && r.roomCode) {
        const kickBtn = document.createElement('button');
        kickBtn.type = 'button';
        kickBtn.className = 'button quiet member-kick-btn';
        kickBtn.textContent = t('kickMemberBtn');
        kickBtn.title = t('kickMemberBtn') + ' ' + memberNick;
        kickBtn.addEventListener('pointerup', e => e.stopPropagation());
        kickBtn.onclick = e => {
          e.stopPropagation();
          action(() => kickMember(r, member.uid, memberNick));
        };
        actions.appendChild(kickBtn);
      }
      item.addEventListener('contextmenu', e => {
        e.preventDefault();
        openMemberMenu(member.uid, memberNick, e.clientX, e.clientY);
      });
      item.addEventListener('pointerup', e => {
        if (e.pointerType === 'touch') {
          openMemberMenu(member.uid, memberNick, e.clientX, e.clientY);
        }
      });
    }

    row.append(nameWrap, actions);
    item.appendChild(row);
    return item;
  });
  people.replaceChildren(...rows);
  renderVoiceGrid(r, members);
  pushDesktopOverlay(r);
}

let stageFit = 'contain';
let stageZoom = 1;
let stagePanX = 0;
let stagePanY = 0;

function clampStagePan(st, z, px, py) {
  if (!st || z <= 1) return [0, 0];
  const minX = st.clientWidth * (1 - z);
  const minY = st.clientHeight * (1 - z);
  return [
    Math.min(0, Math.max(minX, px)),
    Math.min(0, Math.max(minY, py)),
  ];
}

function applyStageTransform() {
  const st = $('stage');
  const vid = $('video');
  if (stageZoom <= 1) {
    stageZoom = 1;
    stagePanX = 0;
    stagePanY = 0;
  } else if (st) {
    [stagePanX, stagePanY] = clampStagePan(st, stageZoom, stagePanX, stagePanY);
  }
  if (st) {
    st.dataset.fit = stageFit;
    st.toggleAttribute('data-zoomed', stageZoom > 1);
  }
  if (vid) {
    vid.style.transform = stageZoom > 1
      ? `translate(${stagePanX.toFixed(1)}px, ${stagePanY.toFixed(1)}px) scale(${stageZoom})`
      : '';
  }
  if ($('stageFitBtn')) {
    const isCover = stageFit === 'cover';
    $('stageFitBtn').setAttribute('aria-pressed', String(isCover));
    $('stageFitBtn').title = t(isCover ? 'stageFitCover' : 'stageFitContain');
  }
  if ($('stageZoomLabel')) {
    $('stageZoomLabel').textContent = `${Number.isInteger(stageZoom) ? stageZoom : stageZoom.toFixed(1)}x`;
  }
  if ($('stageZoomBtn')) $('stageZoomBtn').setAttribute('aria-pressed', String(stageZoom > 1));
}

function zoomStageAt(nextZoom, clientX, clientY) {
  const st = $('stage');
  if (!st || !st.hasAttribute('data-playing')) return;
  const clamped = Math.min(4, Math.max(1, Math.round(nextZoom * 100) / 100));
  if (clamped <= 1) {
    stageZoom = 1;
    stagePanX = 0;
    stagePanY = 0;
    applyStageTransform();
    return;
  }
  const rect = st.getBoundingClientRect();
  const cx = Number.isFinite(clientX) ? clientX - rect.left : rect.width / 2;
  const cy = Number.isFinite(clientY) ? clientY - rect.top : rect.height / 2;
  const ux = (cx - stagePanX) / stageZoom;
  const uy = (cy - stagePanY) / stageZoom;
  stageZoom = clamped;
  stagePanX = cx - ux * stageZoom;
  stagePanY = cy - uy * stageZoom;
  applyStageTransform();
}

async function captureStageShot() {
  const v = $('video')?.querySelector('video');
  if (!v || !v.videoWidth || !v.videoHeight) return;
  const canvas = document.createElement('canvas');
  canvas.width = v.videoWidth;
  canvas.height = v.videoHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.drawImage(v, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
  if (!blob) return;
  try {
    if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      noteKey('stageShotCopied');
      return;
    }
  } catch {}
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `startalk-shot-${Date.now()}.png`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  noteKey('stageShotSaved');
}

function video(track) {
  if (rendering === track) return;
  rendering?.stop(); rendering = track || null;
  $('video').replaceChildren();
  if (track) track.play($('video'), { fit: 'contain', mirror: false });
  else stageZoom = 1;
  $('stage').toggleAttribute('data-playing', Boolean(track));
  if ($('empty')) $('empty').hidden = Boolean(track);
  $('full').disabled = !track;
  if ($('stageFitBtn')) $('stageFitBtn').disabled = !track;
  if ($('stageZoomBtn')) $('stageZoomBtn').disabled = !track;
  if ($('stageShotBtn')) $('stageShotBtn').disabled = !track;
  applyStageTransform();
}

function reportWatching(r) {
  if (!r?.joined || r.chatWs?.readyState !== WebSocket.OPEN) return;
  const targetUid = shown && shown !== 'mine' ? Number(shown) : 0;
  if (r.lastReportedWatch === targetUid) return;
  r.lastReportedWatch = targetUid;
  try {
    r.chatWs.send(JSON.stringify({ type: 'watching', targetUid }));
  } catch {}
}

function sources(r) {
  if (!r?.joined) {
    $('source').replaceChildren(new Option(t('noShare'), ''));
    $('source').disabled = true;
    $('stageTitle').textContent = t('stageWatchTitle');
    $('stageHelp').textContent = t(entryMode === 'create' ? 'stageCreateHelp' : 'stageWatchHelp');
    return;
  }
  const list = r.client.remoteUsers
    .filter(u => isScreen(u.uid) && !ownsScreen(r, u.uid) && u.hasVideo)
    .map(u => String(u.uid));
  if (r.screen) list.push('mine');
  if (!list.includes(wants)) wants = 'auto';
  shown = wants === 'auto' ? (list[0] || null) : wants;
  const options = list.length
    ? list.map(id => new Option(
        id === 'mine' ? t('myScreen') : t('memberScreen', { name: displayName(r, id) }),
        id
      ))
    : [new Option(t('noShare'), '')];
  $('source').replaceChildren(...options);
  $('source').value = shown || '';
  $('source').disabled = list.length < 2;
  $('stageTitle').textContent = shown === 'mine'
    ? t('stagePrepPreview')
    : (shown ? t('stageReceiving') : t('stageWaiting'));
  $('stageHelp').textContent = shown
    ? t('stageFirstConnect')
    : (canShare ? t('stageBothCanShare') : t('stageWaitRemote'));
  syncWorkspaceLayout();
  reportWatching(r);
}

async function reconcile(r) {
  if (room !== r || !r?.joined || !r.client || r.switchingEngine) return;
  const epoch = r.voiceEpoch || 0;
  roster(r); sources(r);
  // Subscribe to every microphone, but only the selected screen and its program audio.
  const selected = shown;
  const updates = r.client.remoteUsers.filter(u => !ownsScreen(r, u.uid)).flatMap(u => {
    const screen = isScreen(u.uid);
    const watching = String(u.uid) === selected;
    return ['audio', 'video'].map(async kind => {
      const audio = kind === 'audio';
      const desired = (audio ? u.hasAudio : u.hasVideo) && (screen ? watching : audio);
      let track = audio ? u.audioTrack : u.videoTrack;
      if (desired && !track) {
        await r.client.subscribe(u, kind);
        track = audio ? u.audioTrack : u.videoTrack;
      } else if (!desired && track) { await r.client.unsubscribe(u, kind); return; }
      if (room === r && desired && track && audio) {
        if (supportsSinkId && prefs.speakerId && track.setPlaybackDevice) {
          track.setPlaybackDevice(prefs.speakerId).catch(() => {});
        }
        const vol = screen ? effectiveScreenVolume() : effectiveVoiceVolume(r, u.uid);
        track.setVolume(vol);
        if (!track.isPlaying) track.play();
      }
    });
  });
  const results = await Promise.allSettled(updates);
  if (room !== r || r.switchingEngine || (r.voiceEpoch || 0) !== epoch) return;
  const failed = results.find(v => v.status === 'rejected');
  if (failed) {
    if (!r.retry) r.retry = setTimeout(() => { r.retry = null; schedule(r); }, 2200);
    noteKey('noteRetryMedia', { detail: message(failed.reason) });
  }
  const remote = r.client.remoteUsers.find(u => String(u.uid) === selected);
  video(selected === 'mine' ? r.screen?.video : remote?.videoTrack);
}

function schedule(r) {
  if (room !== r) return;
  r.sync = r.sync.then(() => reconcile(r)).catch(e => { if (room === r) noteError(e); });
}

function bind(r, client, screen) {
  // applyEngineSwitch bumps r.voiceEpoch, retiring every handler bound here.
  const epoch = r.voiceEpoch || 0;
  const stale = () => room !== r || (r.voiceEpoch || 0) !== epoch;
  const refresh = async expired => {
    if (room !== r || (screen && r.screen?.client !== client)) return;
    try {
      const tkt = await api('ticket', { screen }, r.session);
      if (expired && client.connectionState === 'DISCONNECTED') await client.join(tkt.appId, tkt.channel, tkt.token, tkt.uid);
      else await client.renewToken(tkt.token);
    } catch (e) { if (room === r) noteKey('noteRenewFailed', { detail: message(e) }); }
  };
  client.on('token-privilege-will-expire', () => refresh(false));
  client.on('token-privilege-did-expire', () => refresh(true));
  if (screen) return;

  // Fast 80ms real-time speaking detector via getVolumeLevel() (eliminates Agora's 2s volume-indicator lag!)
  const holdUntil = new Map();
  clearInterval(r.vadTimer);
  r.vadTimer = setInterval(() => {
    if (stale() || !r.joined || !r.client) return;
    const now = Date.now();
    let localRaw = 0;
    if (r.mic && typeof r.mic.getVolumeLevel === 'function') {
      try { localRaw = Number(r.mic.getVolumeLevel()) || 0; } catch {}
    }
    const localActive = Boolean(r.mic && localRaw >= SPEAKING_LEVEL_ON);
    if (localActive) holdUntil.set(r.uid, now + SPEAKING_HOLD_MS);

    const remoteThresh = localActive ? REMOTE_LEVEL_WHEN_SELF_ACTIVE : SPEAKING_LEVEL_ON;
    for (const u of r.client.remoteUsers) {
      const uid = Number(u.uid);
      if (!Number.isFinite(uid) || isScreen(uid)) continue;
      if (u.hasAudio && u.audioTrack && typeof u.audioTrack.getVolumeLevel === 'function') {
        let lvl = 0;
        try { lvl = Number(u.audioTrack.getVolumeLevel()) || 0; } catch {}
        if (lvl >= remoteThresh) holdUntil.set(uid, now + SPEAKING_HOLD_MS);
      }
    }

    const nextSpeaking = new Set();
    for (const [uid, until] of holdUntil) {
      if (until > now) {
        if (uid === r.uid) {
          if (r.mic) nextSpeaking.add(uid);
        } else if (r.client.remoteUsers.some(u => Number(u.uid) === uid && u.hasAudio)) {
          nextSpeaking.add(uid);
        } else {
          holdUntil.delete(uid);
        }
      } else {
        holdUntil.delete(uid);
      }
    }

    let changed = nextSpeaking.size !== r.speaking.size;
    if (!changed) {
      for (const uid of nextSpeaking) {
        if (!r.speaking.has(uid)) { changed = true; break; }
      }
    }
    if (changed) {
      r.speaking = nextSpeaking;
      updateSpeakingUI(r);
    }
  }, 80);

  client.on('user-joined', user => {
    if (stale()) return;
    if (room === r && user && !isScreen(user.uid)) {
      const uid = Number(user.uid);
      if (!r.knownMembers.has(uid)) {
        r.knownMembers.add(uid);
        if (r.joined && Date.now() - r.joinedAt > 500) sfx.joinRoom();
      }
    }
    refreshMembers(r);
    schedule(r);
  });
  client.on('user-left', user => {
    if (stale()) return;
    if (user) {
      const uid = Number(user.uid);
      if (isScreen(uid)) {
        if (r.activeRemoteScreens.delete(uid) && room === r && r.joined) sfx.streamOff();
      } else {
        r.speaking.delete(uid);
        if (r.knownMembers.delete(uid) && room === r && r.joined) sfx.leaveRoom();
      }
    }
    schedule(r);
  });
  client.on('user-published', (user, mediaType) => {
    if (stale()) return;
    if (room === r && user) {
      const uid = Number(user.uid);
      if (!isScreen(uid) && !r.knownMembers.has(uid)) {
        r.knownMembers.add(uid);
        if (r.joined && Date.now() - r.joinedAt > 500) sfx.joinRoom();
      }
      if (isScreen(uid) && !ownsScreen(r, uid) && (mediaType === 'video' || (!mediaType && user.hasVideo))) {
        if (!r.activeRemoteScreens.has(uid)) {
          r.activeRemoteScreens.add(uid);
          if (r.joined && Date.now() - r.joinedAt > 500) sfx.streamOn();
        }
      }
    }
    refreshMembers(r);
    schedule(r);
  });
  client.on('user-unpublished', (user, mediaType) => {
    if (stale()) return;
    if (user) {
      const uid = Number(user.uid);
      if (mediaType === 'audio' && !isScreen(uid)) {
        r.speaking.delete(uid);
      }
      if (isScreen(uid) && (mediaType === 'video' || (!mediaType && !user.hasVideo))) {
        if (r.activeRemoteScreens.delete(uid) && room === r && r.joined) sfx.streamOff();
      }
    }
    schedule(r);
  });
  client.on('connection-state-change', now => {
    if (stale()) return;
    setState(now);
    if (now === 'CONNECTED') { refreshMembers(r); schedule(r); }
  });
}

// --- Engine plumbing: one WS pipe, three interchangeable RTC clients ---------
// The chat socket also carries cf/p2p signalling, so writes made before it opens
// are parked in r.wsQueue and replayed by flushRoomWs() in ws.onopen.
function sendRoomWs(r, payload) {
  if (!r) return;
  const ws = r.chatWs;
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(payload)); return; } catch {}
  }
  if (!Array.isArray(r.wsQueue)) r.wsQueue = [];
  while (r.wsQueue.length >= 96) r.wsQueue.shift();
  r.wsQueue.push(payload);
}

function flushRoomWs(r) {
  const ws = r.chatWs;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const queued = Array.isArray(r.wsQueue) ? r.wsQueue.slice() : [];
  r.wsQueue = [];
  for (const payload of queued) {
    try { ws.send(JSON.stringify(payload)); } catch {}
  }
}

function createRtcClientForEngine(r, engine, isScreenClient = false) {
  if (engine !== 'cf' && engine !== 'p2p') {
    return sdk.createClient({ mode: 'rtc', codec: prefs.codec });
  }
  const client = (engine === 'p2p' ? createP2pClient : createCloudflareSfuClient)({
    apiFn: api,
    sessionToken: r.session,
    sendWs: payload => sendRoomWs(r, payload),
    isScreenClient,
  });
  // Screen publishers feed the voice client's track map so peers see one view.
  if (isScreenClient && r.client) client._mainClient = r.client;
  return client;
}

function isAudioReadError(err) {
  const code = err?.code || err?.name || '';
  const msg = String(err?.message || '');
  return code === 'NOT_READABLE' || code === 'NotReadableError' || /Could not start audio source/i.test(msg);
}

async function createMicTrackForEngine(engine) {
  if (engine !== 'agora') return createLocalMicTrack(micConfig());
  try {
    return await sdk.createMicrophoneAudioTrack(micConfig());
  } catch (err) {
    if (!isAudioReadError(err)) throw err;
    return await sdk.createMicrophoneAudioTrack();
  }
}

async function createScreenTrackForEngine(engine, opts, audioMode) {
  const spec = { encoderConfig: opts.encoderConfig, optimizationMode: opts.optimizationMode };
  if (engine !== 'agora') return createLocalScreenTracks(spec, audioMode);
  try {
    return await sdk.createScreenVideoTrack(spec, audioMode);
  } catch (err) {
    if (audioMode === 'disable' || !isAudioReadError(err)) throw err;
    try {
      const enc = spec.encoderConfig || { width: 1280, height: 720, frameRate: 30 };
      const w = enc.width?.ideal || enc.width || 1280;
      const h = enc.height?.ideal || enc.height || 720;
      const fps = enc.frameRate?.ideal || enc.frameRate || 30;
      const isElectron = Boolean(desktopApp?.isElectron);
      const videoCfg = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: fps, max: fps } };
      const stream = await navigator.mediaDevices.getDisplayMedia(
        isElectron
          ? { video: true, audio: true }
          : {
              video: videoCfg,
              audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
              systemAudio: 'include',
            }
      );
      const vTrack = stream.getVideoTracks()[0];
      if (isElectron && vTrack?.applyConstraints) await vTrack.applyConstraints(videoCfg).catch(() => {});
      const aTrack = stream.getAudioTracks()[0];
      if (vTrack && sdk.createCustomVideoTrack) {
        const cv = sdk.createCustomVideoTrack({ mediaStreamTrack: vTrack, optimizationMode: spec.optimizationMode });
        if (aTrack && sdk.createCustomAudioTrack) {
          const ca = sdk.createCustomAudioTrack({ mediaStreamTrack: aTrack });
          return [cv, ca];
        }
        return cv;
      }
    } catch {}
    return await sdk.createScreenVideoTrack(spec, 'disable');
  }
}

// Drops only the voice route. Chat socket, names, profiles, per-member volumes,
// watchers and deafen state all survive so members never leave the room.
async function teardownVoice(r) {
  const oldClient = r.client;
  const oldMic = r.mic;
  r.mic = null;
  clearInterval(r.vadTimer);
  clearTimeout(r.retry);
  r.vadTimer = null;
  r.retry = null;
  r.sync = Promise.resolve();
  r.speaking = new Set();
  r.knownMembers = new Set([r.uid]);
  r.activeRemoteScreens = new Set();
  r.lastReportedWatch = -1;
  closeMemberMenu();
  video(null);
  try { oldMic?.close(); } catch {}
  try { await oldClient?.leave(); } catch {}
}

// Hot-swaps the room's transport in place. Hosts call it after POST /api/engine;
// everyone else calls it from the broadcast `engine-changed` message.
async function applyEngineSwitch(r, nextEngine, attempt = 0) {
  if (!r?.joined || room !== r) return false;
  if (!VALID_ENGINES.includes(nextEngine)) return false;
  const previousEngine = r.engine || 'agora';
  if (r.switchingEngine) {
    if (nextEngine !== r.switchingEngine) r.pendingEngine = nextEngine;
    return false;
  }
  if (nextEngine === previousEngine) return false;
  if (nextEngine === 'agora' && !sdk) { noteKey('noteNoSdk'); return false; }

  const wantsMic = Boolean(r.mic) || Boolean(r.micWanted);
  r.switchingEngine = nextEngine;
  r.engine = nextEngine;
  noteKey('engineSwitchingNote', { name: engineFullLabel(nextEngine) });
  controls();

  let failure = null;
  let newClient = null;
  try {
    if (r.screen) await stopScreen(r, false);
    if (room !== r) return false;
    r.voiceEpoch = (r.voiceEpoch || 0) + 1;
    await teardownVoice(r);
    if (room !== r) return false;
    if (previousEngine !== 'agora') sendRoomWs(r, { type: 'rtc-tracks', cfSessionId: '', tracks: {} });

    let appId = '';
    let channel = r.channel;
    let token = '';
    let uid = r.uid;
    if (nextEngine === 'agora') {
      const tkt = await api('ticket', {}, r.session);
      if (room !== r) return false;
      appId = tkt.appId;
      channel = tkt.channel || channel;
      token = tkt.token;
      uid = tkt.uid;
    }

    const client = createRtcClientForEngine(r, nextEngine, false);
    newClient = client;
    r.client = client;
    bind(r, client, false);
    await client.join(appId, channel, token, uid);
    if (room !== r) { try { await client.leave(); } catch {} return false; }

    if (wantsMic) {
      const mic = await createMicTrackForEngine(nextEngine);
      if (room !== r) { try { mic.close(); } catch {} try { await client.leave(); } catch {} return false; }
      try {
        await client.publish(mic);
        r.mic = mic;
        r.micWanted = true;
      } catch (pubErr) {
        try { mic.close(); } catch {}
        throw pubErr;
      }
    }
    r.joinedAt = Date.now();
  } catch (e) {
    failure = e;
    if (room !== r && newClient) { try { await newClient.leave(); } catch {} }
  } finally {
    r.switchingEngine = null;
  }

  if (room !== r) return false;

  const queued = r.pendingEngine;
  r.pendingEngine = null;

  if (!failure) {
    if (!r.chatWs) connectChat(r, true);
    schedule(r);
    refreshMembers(r);
    sfx.joinRoom();
    noteKey('engineSwitchedNote', { name: engineFullLabel(nextEngine) });
    controls();
    if (queued && queued !== r.engine) applyEngineSwitch(r, queued, 0).catch(() => {});
    return true;
  }

  noteError(failure);
  if (attempt === 0) await applyEngineSwitch(r, previousEngine, 1).catch(() => {});
  controls();
  if (queued && queued !== r.engine) applyEngineSwitch(r, queued, 0).catch(() => {});
  return false;
}

async function join() {
  if (room) return;
  const nickname = trimmedNickname();
  if (!nickname) {
    noteKey('nicknameRequired');
    nicknameInput.focus();
    return;
  }
  const isCreating = entryMode === 'create' && !legacyInvite;
  const targetInvite = currentJoinInvite();
  if (!isCreating && !targetInvite) {
    noteKey('roomCodeRequired');
    roomCodeInput?.focus();
    return;
  }
  try { localStorage.setItem(nicknameKey, nickname); } catch {}
  setState('CONNECTING');
  $('join').textContent = t(isCreating ? 'creatingBtn' : 'joiningBtn');
  try {
    let res;
    if (isCreating) {
      const payload = { nickname, avatar: selectedAvatar, avatarBg: selectedAvatarBg, engine: selectedCreateEngine };
      const cloudWrap = $('cloudKeysWrap');
      if (cloudWrap && !cloudWrap.hidden) {
        const appId = $('cloudAppId')?.value.trim();
        const appCert = $('cloudAppCert')?.value.trim();
        if (appId && appCert) {
          payload.appId = appId;
          payload.appCert = appCert;
        }
      }
      try {
        res = await api('create', payload);
      } catch (err) {
        if (err?.serverCode === 'NOT_CONFIGURED' && cloudWrap) {
          cloudWrap.hidden = false;
        }
        throw err;
      }
      if (cloudWrap) cloudWrap.hidden = true;
      if ($('cloudAppCert')) $('cloudAppCert').value = '';
    } else {
      res = await api('join', { invite: targetInvite, nickname, avatar: selectedAvatar, avatarBg: selectedAvatarBg });
    }
    if (res.roomCode) {
      try { sessionStorage.setItem('tide-invite', res.roomCode); } catch {}
      if (roomCodeInput) roomCodeInput.value = formatRoomCode(res.roomCode);
      entryMode = 'join';
    }
    const engine = VALID_ENGINES.includes(res.engine) ? res.engine : 'agora';
    if (engine === 'agora' && !sdk) throw Object.assign(new Error(t('noteNoSdk')), { i18nKey: 'noteNoSdk' });
    const r = {
      ...res,
      engine,
      client: null,
      voiceEpoch: 1,
      switchingEngine: null,
      micWanted: false,
      wsQueue: [],
      sync: Promise.resolve(),
      joined: false,
      joinedAt: 0,
      mic: null,
      screen: null,
      deafened: false,
      names: new Map([[res.uid, res.nickname || nickname]]),
      profiles: new Map([[res.uid, { name: res.nickname || nickname, avatar: res.avatar || selectedAvatar, bg: res.avatarBg || selectedAvatarBg }]]),
      knownMembers: new Set([res.uid]),
      activeRemoteScreens: new Set(),
      speaking: new Set(),
      memberVolumes: new Map(),
      openVolumeUid: null,
      fetchingMembers: false,
      chatIds: new Set(),
      watchers: new Map(),
      lastReportedWatch: -1,
      chatWs: null,
      chatRetry: null,
      chatPing: null,
    };
    syncNamesFromMap(r, res.members, res.profiles);
    room = r;
    r.client = createRtcClientForEngine(r, engine, false);
    bind(r, r.client, false);
    // cf/p2p signal over the chat socket, so it must be up before the handshake.
    if (engine !== 'agora') connectChat(r);
    await r.client.join(res.appId, res.channel, res.token, res.uid);
    if (room !== r) {
      try { await r.client.leave(); } catch {}
      return;
    }
    for (const u of r.client.remoteUsers) {
      const uid = Number(u.uid);
      if (isScreen(uid) && u.hasVideo && !ownsScreen(r, uid)) r.activeRemoteScreens.add(uid);
      else if (!isScreen(uid)) r.knownMembers.add(uid);
    }
    r.joined = true;
    r.joinedAt = Date.now();
    sfx.joinRoom();
    if (!canShare) noteKey('noteMobileNoShare');
    schedule(r);
    refreshMembers(r);
    if (!r.chatWs) connectChat(r);
    r.timer = setInterval(() => measure(r), 2000);
  } catch (e) { await leave(); throw e; }
  finally { $('join').textContent = t(entryMode === 'create' ? 'createBtn' : 'joinBtn'); }
}

function micConfig() {
  const cfg = { AEC: prefs.aec, ANS: prefs.ans, AGC: prefs.agc };
  if (prefs.micId) cfg.microphoneId = prefs.micId;
  return cfg;
}

async function rebuildLiveMic() {
  const r = room;
  if (!r?.joined || !r.mic || r.rebuildingMic) return;
  r.rebuildingMic = true;
  const prev = r.mic;
  let next = null;
  try {
    next = await createMicTrackForEngine(r.engine);
    if (room !== r || !r.joined || r.mic !== prev) {
      next.close();
      return;
    }
    await r.client.unpublish(prev);
    prev.close();
    if (room !== r || !r.joined) {
      next.close();
      return;
    }
    await r.client.publish(next);
    r.mic = next;
  } catch (e) {
    next?.close();
    if (room === r && r.mic === prev) {
      r.mic = null;
      roster(r);
      controls();
    }
    throw e;
  } finally {
    r.rebuildingMic = false;
  }
}

async function microphone() {
  const r = room;
  if (!r?.joined) return;
  if (r.mic) {
    const track = r.mic;
    try { await r.client.unpublish(track); } finally {
      track.close();
      r.mic = null;
      r.micWanted = false;
      r.speaking.delete(r.uid);
    }
    sfx.micOff();
  } else {
    let track;
    try {
      track = await createMicTrackForEngine(r.engine);
    } catch (e) {
      if (prefs.micId) {
        prefs.micId = '';
        savePrefs();
        track = await createMicTrackForEngine(r.engine);
      } else throw e;
    }
    if (room !== r || !r.joined) {
      track.close();
      return;
    }
    try { await r.client.publish(track); r.mic = track; r.micWanted = true; }
    catch (e) { track.close(); throw e; }
    sfx.micOn();
    populateDevices(false);
  }
  roster(r);
}

function toggleDeafen() {
  const r = room;
  if (!r?.joined) return;
  r.deafened = !r.deafened;
  if (r.deafened) sfx.deafen();
  else sfx.undeafen();
  applyAudioVolumes(r);
  controls();
  noteKey(r.deafened ? 'deafenEnabledNote' : 'deafenDisabledNote');
}

async function stopScreen(r, playSound = true) {
  const s = r.screen;
  if (!s) return;
  const wasPublished = Boolean(s.published);
  r.screen = null;
  if (rendering === s.video) video(null);
  s.video.close(); s.audio?.close();
  try { await s.client.leave(); } finally {
    if (playSound && wasPublished && room === r) sfx.streamOff();
    updateCodecHint();
    schedule(r);
    controls();
  }
}

function shareEncoding(quality) {
  const { width, height, fps, bitrateMin, bitrateMax } = shareProfiles[quality];
  const cfg = {
    width: { ideal: width, max: width },
    height: { ideal: height, max: height },
    frameRate: { ideal: fps, max: fps },
    bitrateMin,
    bitrateMax,
  };
  if (prefs.optMode === 'detail') {
    cfg.minDownscaleWidth = width;
    cfg.minDownscaleHeight = height;
  }
  return cfg;
}

async function changeShareQuality(next) {
  const r = room;
  if (!canShare || next === shareQuality || !Object.hasOwn(shareProfiles, next)) return;
  const screen = r?.screen;
  if (screen) {
    try {
      await screen.video.setEncoderConfiguration(shareEncoding(next));
      await screen.video.setOptimizationMode?.(prefs.optMode);
    } catch {
      if (r.screen === screen) {
        // The SDK can apply capture constraints before it finishes updating the sender.
        await screen.video.setEncoderConfiguration(shareEncoding(shareQuality)).catch(() => {});
        if (r.screen === screen) {
          throw Object.assign(new Error(t('noteQualityFailed')), { i18nKey: 'noteQualityFailed' });
        }
      }
    }
  }
  shareQuality = next;
  if (shareQualitySelect) shareQualitySelect.value = next;
  if (settingsShareQualitySelect) settingsShareQualitySelect.value = next;
  try { sessionStorage.setItem(shareQualityKey, next); } catch {}
  if (r?.screen) measure(r);
}

async function chooseElectronSource() {
  const dialog = $('sourceDialog');
  const grid = $('captureGrid');
  const confirmBtn = $('confirmSourceBtn');
  const audioCheck = $('captureAudio');
  const tabScreens = $('pickerTabScreens');
  const tabWindows = $('pickerTabWindows');
  let activeKind = 'screen';
  let selectedId = '';
  let allSources = [];

  function renderCards() {
    tabScreens.setAttribute('aria-selected', String(activeKind === 'screen'));
    tabWindows.setAttribute('aria-selected', String(activeKind === 'window'));
    const filtered = allSources.filter(s => s.kind === activeKind);
    if (!filtered.some(s => s.id === selectedId)) {
      selectedId = filtered[0]?.id || '';
    }
    confirmBtn.disabled = !selectedId;
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'capture-empty';
      empty.textContent = t('pickerEmpty');
      grid.replaceChildren(empty);
      return;
    }
    const cards = filtered.map(src => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'capture-card';
      btn.setAttribute('aria-selected', String(src.id === selectedId));
      const thumb = document.createElement('img');
      thumb.className = 'capture-thumb';
      thumb.src = src.thumbnail || '';
      thumb.alt = src.name;
      const cap = document.createElement('div');
      cap.className = 'capture-caption';
      if (src.appIcon) {
        const ic = document.createElement('img');
        ic.className = 'capture-icon';
        ic.src = src.appIcon;
        ic.alt = '';
        cap.appendChild(ic);
      }
      const name = document.createElement('span');
      name.className = 'capture-name';
      name.textContent = src.name;
      name.title = src.name;
      cap.appendChild(name);
      btn.append(thumb, cap);
      btn.onclick = () => {
        selectedId = src.id;
        renderCards();
      };
      btn.ondblclick = () => {
        selectedId = src.id;
        finish(true);
      };
      return btn;
    });
    grid.replaceChildren(...cards);
  }

  let loading = false;
  async function loadSources(silent = false) {
    if (loading || !dialog.open) return;
    loading = true;
    try {
      const next = await desktopApp.listSources();
      if (!dialog.open) return;
      allSources = next;
      if (!silent && activeKind === 'window' && !allSources.some(s => s.kind === 'window')) activeKind = 'screen';
      renderCards();
    } finally {
      loading = false;
    }
  }

  let finish;
  let pollTimer = null;
  return new Promise(resolve => {
    finish = ok => {
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialog.close();
      resolve(ok && selectedId ? { id: selectedId, audio: audioCheck.checked } : null);
    };
    const onClose = () => finish(false);
    dialog.addEventListener('close', onClose, { once: true });
    tabScreens.onclick = () => { activeKind = 'screen'; renderCards(); };
    tabWindows.onclick = () => { activeKind = 'window'; renderCards(); };
    $('refreshSources').onclick = () => loadSources(false);
    $('cancelSourceBtn').onclick = () => finish(false);
    $('closeSourceDialog').onclick = () => finish(false);
    confirmBtn.onclick = () => finish(true);
    dialog.onclick = e => { if (e.target === dialog) finish(false); };
    if (shareQualitySelect) {
      shareQualitySelect.disabled = false;
      shareQualitySelect.value = shareQuality;
    }
    dialog.showModal();
    loadSources(false).catch(() => finish(false));
    pollTimer = setInterval(() => { loadSources(true).catch(() => {}); }, 2000);
  });
}

async function share() {
  const r = room;
  const engine = r?.engine || 'agora';
  const switching = Boolean(r.screen);
  const isElectronPicker = Boolean(desktopApp?.isElectron && desktopApp.listSources && desktopApp.prepareCapture);
  let audioMode = 'auto';
  if (isElectronPicker) {
    const picked = await chooseElectronSource();
    if (!picked || room !== r || !r.joined || r.engine !== engine) return;
    await desktopApp.prepareCapture(picked.id, picked.audio);
    audioMode = picked.audio ? 'auto' : 'disable';
    if (switching) {
      await stopScreen(r, false);
    }
  }
  // Invoke capture within the click gesture (on web, keep old stream live until the user picks a new one).
  const activeCodec = prefs.codec;
  const result = await createScreenTrackForEngine(engine, {
    encoderConfig: shareEncoding(shareQuality),
    optimizationMode: prefs.optMode,
  }, audioMode);
  const [v, a] = Array.isArray(result) ? result : [result, null];
  if (room !== r || !r.joined || r.engine !== engine) {
    try { v?.close(); } catch {}
    try { a?.close(); } catch {}
    return;
  }
  if (!isElectronPicker && switching && r.screen) {
    await stopScreen(r, false);
    await new Promise(res => setTimeout(res, 120));
    if (room !== r || !r.joined || r.engine !== engine) {
      try { v?.close(); } catch {}
      try { a?.close(); } catch {}
      return;
    }
  }
  const s = { client: createRtcClientForEngine(r, engine, true), video: v, audio: a, activeCodec };
  r.screen = s; bind(r, s.client, true);
  updateCodecHint();
  v.on('track-ended', () => { if (r.screen === s) stopScreen(r).catch(e => noteError(e)); });
  try {
    // Only Agora needs a signed screen ticket; cf/p2p publish over the voice pipe.
    let appId = '';
    let channel = r.channel;
    let token = '';
    let uid = r.uid + 1;
    if (engine === 'agora') {
      const tkt = await api('ticket', { screen: true }, r.session);
      appId = tkt.appId;
      channel = tkt.channel || channel;
      token = tkt.token;
      uid = tkt.uid;
    }
    if (r.screen !== s) return;
    await s.client.join(appId, channel, token, uid);
    if (r.screen !== s) { await s.client.leave(); return; }
    await s.client.publish(a ? [v, a] : [v]);
    s.published = true;
    sfx.streamOn();
    if (a) {
      noteKey('noteShareWithAudio');
    } else if (v?._audioFailReason && v._audioFailReason !== 'no-audio-track') {
      noteError(new Error(`${t('noteShareNoAudio')} (${v._audioFailReason})`));
    } else {
      noteKey('noteShareNoAudio');
    }
    schedule(r);
    measure(r);
  } catch (e) { if (r.screen === s) await stopScreen(r); throw e; }
}

const finite = n => Number.isFinite(n) ? n : null;
const kbps = bps => Number.isFinite(bps) ? Math.round(bps / 1000) : null;
const format = (n, unit) => Number.isFinite(n) ? n + unit : '—';

function metrics(data = {}) {
  lastMetricsData = data;
  const sendingOnly = !data.watching && data.sendingScreen;
  const w = sendingOnly ? data.sendWidth : data.width;
  const h = sendingOnly ? data.sendHeight : data.height;
  const fpsVal = sendingOnly ? data.sendFps : data.fps;
  const brVal = sendingOnly ? data.sendKbps : data.bitrateKbps;
  $('resolution').textContent = w && h ? w + ' × ' + h : '—';
  $('fps').textContent = format(fpsVal, ' fps');
  $('bitrate').textContent = format(brVal, ' kbps');
  $('freeze').textContent = format(data.freezeSeconds, t('unitSeconds'));
  const total = data.lostPackets + data.receivedPackets;
  $('loss').textContent = total > 0 ? (100 * data.lostPackets / total).toFixed(1) + '%' : '—';
  $('rtt').textContent = format(data.edgeRttMs, ' ms');
  $('statsHint').textContent = data.watching
    ? t('statsActive')
    : (sendingOnly ? t('statsSending') : t('statsIdle'));
  updateLivePill(data);
}

function measure(r) {
  if (!r?.joined || room !== r) return;
  const client = r.client;
  if (!client) return;
  const watching = Number(shown) || null;
  // cf/p2p sample on demand; the Agora SDK has no refreshStats, so this is a no-op there.
  client.refreshStats?.(watching);
  r.screen?.client?.refreshStats?.(0);
  const remote = watching ? client.getRemoteVideoStats()[watching] : null;
  const voice = Object.entries(client.getRemoteAudioStats()).filter(([uid]) => !isScreen(uid));
  const sent = r.screen?.client?.getLocalVideoStats();
  const trackSettings = r.screen?.video?.getMediaStreamTrackSettings?.()
    || r.screen?.video?.getMediaStreamTrack?.()?.getSettings?.() || {};
  const sendWidth = finite(sent?.sendResolutionWidth) || finite(trackSettings.width);
  const sendHeight = finite(sent?.sendResolutionHeight) || finite(trackSettings.height);
  const data = {
    watching: watching ? Math.floor(watching / 2) : null,
    sendingScreen: Boolean(r.screen),
    width: finite(remote?.receiveResolutionWidth),
    height: finite(remote?.receiveResolutionHeight),
    fps: finite(remote?.receiveFrameRate),
    bitrateKbps: kbps(remote?.receiveBitrate),
    freezeSeconds: finite(remote?.totalFreezeTime),
    lostPackets: finite(remote?.receivePacketsLost),
    receivedPackets: finite(remote?.receivePackets),
    edgeRttMs: finite(client.getRTCStats()?.RTT),
    voiceFreezeSeconds: voice.length ? Math.max(...voice.map(([, s]) => s.totalFreezeTime)) : null,
    sendWidth,
    sendHeight,
    sendFps: finite(sent?.sendFrameRate) ?? finite(trackSettings.frameRate ? Math.round(trackSettings.frameRate) : null),
    sendKbps: kbps(sent?.sendBitrate),
  };
  metrics(data);
  if (!r.sending) {
    r.sending = true;
    api('sample', data, r.session).then(() => { r.reportFailed = false; }).catch(() => {
      if (!r.reportFailed && room === r) noteKey('noteSampleFailed');
      r.reportFailed = true;
    }).finally(() => { r.sending = false; });
  }
}

async function closeRoom() {
  const r = room;
  if (!r?.joined || !r.roomCode) return;
  $('roomInvite').open = false;
  await api('close', {}, r.session);
  try { sessionStorage.removeItem('tide-invite'); } catch {}
  if (roomCodeInput) roomCodeInput.value = '';
  await leave(false);
  noteKey('roomClosedNote');
}

async function leave(notifyLeave = true) {
  const r = room;
  const wasJoined = Boolean(r?.joined);
  room = null; wants = 'auto'; shown = null;
  if (wasJoined) sfx.leaveRoom();
  if (r) {
    r.voiceEpoch = (r.voiceEpoch || 0) + 1;
    r.micWanted = false;
    r.switchingEngine = null;
    r.wsQueue = [];
    clearInterval(r.timer); clearInterval(r.vadTimer); clearTimeout(r.retry); video(null);
    disconnectChat(r);
    r.mic?.close();
    const tasks = [stopScreen(r), r.client ? r.client.leave() : Promise.resolve()];
    if (notifyLeave) tasks.push(api('leave', {}, r.session));
    await Promise.allSettled(tasks);
  }
  resetChatUI();
  roster(null); metrics(); video(null);
  setState('IDLE');
  sources(null);
  closeChatLightbox();
  if ($('chatEmojiPopover')) {
    $('chatEmojiPopover').hidden = true;
    $('chatEmojiBtn')?.setAttribute('aria-expanded', 'false');
  }
  $('unmute').hidden = true;
  controls();
}

function updateCodecHint() {
  const hint = $('codecHint');
  if (!hint) return;
  hint.hidden = !(room?.screen && room.screen.activeCodec !== prefs.codec);
}

async function applySpeakerDevice(deviceId) {
  if (!supportsSinkId) return;
  const sink = deviceId || '';
  if (audioCtx && typeof audioCtx.setSinkId === 'function') {
    audioCtx.setSinkId(sink).catch(() => {});
  }
  if (room?.joined) {
    const target = deviceId || 'default';
    for (const u of room.client.remoteUsers) {
      if (u.audioTrack?.setPlaybackDevice) {
        await u.audioTrack.setPlaybackDevice(target).catch(() => {});
      }
    }
  }
}

async function populateDevices(requestPermission = false) {
  const micSel = $('micSelect');
  const spkSel = $('speakerSelect');
  if (!micSel || !spkSel) return;

  let mics = [];
  let speakers = [];
  if (sdk?.getMicrophones) {
    try { mics = await sdk.getMicrophones(!requestPermission); } catch {}
  }
  if (supportsSinkId && sdk?.getPlaybackDevices) {
    try { speakers = await sdk.getPlaybackDevices(!requestPermission); } catch {}
  }
  if ((!mics.length || (supportsSinkId && !speakers.length)) && navigator.mediaDevices?.enumerateDevices) {
    try {
      const devs = await navigator.mediaDevices.enumerateDevices();
      if (!mics.length) mics = devs.filter(d => d.kind === 'audioinput');
      if (supportsSinkId && !speakers.length) speakers = devs.filter(d => d.kind === 'audiooutput');
    } catch {}
  }

  const micOptions = [new Option(t('settingsDefaultMic'), '')];
  mics.forEach((d, idx) => {
    if (d.deviceId && d.deviceId !== 'default') {
      micOptions.push(new Option(d.label || t('settingsMicUnnamed', { n: idx + 1 }), d.deviceId));
    }
  });
  micSel.replaceChildren(...micOptions);
  if (prefs.micId && [...micSel.options].some(o => o.value === prefs.micId)) {
    micSel.value = prefs.micId;
  } else {
    micSel.value = '';
  }

  if (!supportsSinkId) {
    spkSel.replaceChildren(new Option(t('settingsSpeakerUnsupported'), ''));
    spkSel.disabled = true;
    $('testSound').disabled = false;
  } else {
    const spkOptions = [new Option(t('settingsDefaultSpeaker'), '')];
    speakers.forEach((d, idx) => {
      if (d.deviceId && d.deviceId !== 'default') {
        spkOptions.push(new Option(d.label || t('settingsSpeakerUnnamed', { n: idx + 1 }), d.deviceId));
      }
    });
    spkSel.replaceChildren(...spkOptions);
    spkSel.disabled = false;
    if (prefs.speakerId && [...spkSel.options].some(o => o.value === prefs.speakerId)) {
      spkSel.value = prefs.speakerId;
    } else {
      spkSel.value = '';
    }
  }
}

function syncSettingsControls() {
  const av1Opt = $('codecAv1Opt');
  if (av1Opt) {
    av1Opt.disabled = !supportsAv1;
    av1Opt.dataset.i18n = supportsAv1 ? 'settingsCodecAv1' : 'settingsCodecAv1Unsupported';
  }
  $('optAec').checked = prefs.aec;
  $('optAns').checked = prefs.ans;
  $('optAgc').checked = prefs.agc;
  $('codecSelect').value = prefs.codec;
  $('optModeSelect').value = prefs.optMode;
  $('optSfx').checked = prefs.sfx;
  updateCodecHint();
}

function refreshLanguageUI() {
  syncSettingsControls();
  document.title = t('roomPageTitle');
  applyTranslations();
  $('codecSelect').value = prefs.codec;
  $('optModeSelect').value = prefs.optMode;
  populateDevices(false);
  setState(currentState);
  controls();
  roster(room);
  sources(room);
  metrics(lastMetricsData);
  renderNotice();
}

bindLanguageSelect($('lang'), refreshLanguageUI);

const settingsPanel = $('settingsPanel');
let activeSettingsTab = 'audio';
function switchSettingsTab(tab) {
  activeSettingsTab = tab;
  if (!settingsPanel) return;
  for (const btn of settingsPanel.querySelectorAll('.settings-nav-btn[data-stab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.stab === tab));
  }
  for (const sec of settingsPanel.querySelectorAll('.settings-section[data-spane]')) {
    sec.hidden = sec.dataset.spane !== tab;
  }
}
function openSettingsPanel() {
  populateDevices(false);
  syncSettingsControls();
  switchSettingsTab(activeSettingsTab);
  if (settingsPanel) {
    settingsPanel.hidden = false;
    requestAnimationFrame(() => settingsPanel.dataset.open = 'true');
  }
  $('openSettings')?.setAttribute('aria-pressed', 'true');
}
function closeSettingsPanel() {
  if (!settingsPanel || settingsPanel.hidden) return;
  settingsPanel.dataset.open = 'false';
  $('openSettings')?.setAttribute('aria-pressed', 'false');
  setTimeout(() => {
    if (settingsPanel.dataset.open === 'false') settingsPanel.hidden = true;
  }, 200);
}
$('openSettings').onclick = () => {
  if (settingsPanel && !settingsPanel.hidden) closeSettingsPanel();
  else openSettingsPanel();
};
$('closeSettings').onclick = () => closeSettingsPanel();
if (settingsPanel) {
  for (const btn of settingsPanel.querySelectorAll('.settings-nav-btn[data-stab]')) {
    btn.onclick = () => switchSettingsTab(btn.dataset.stab);
  }
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && settingsPanel && !settingsPanel.hidden) {
    closeSettingsPanel();
  }
});
$('refreshDevices').onclick = async () => {
  const btn = $('refreshDevices');
  btn.disabled = true;
  try { await populateDevices(true); } finally { btn.disabled = false; }
};
$('micSelect').onchange = async () => {
  prefs.micId = $('micSelect').value;
  savePrefs();
  if (room?.mic) {
    try {
      if (prefs.micId && room.mic.setDevice) await room.mic.setDevice(prefs.micId);
      else await rebuildLiveMic();
    } catch (e) { noteError(e); }
  }
};
$('speakerSelect').onchange = async () => {
  prefs.speakerId = $('speakerSelect').value;
  savePrefs();
  await applySpeakerDevice(prefs.speakerId);
};
$('testSound').onclick = async () => {
  await applySpeakerDevice(prefs.speakerId);
  sfx.testSpeaker();
};
for (const [id, key] of [['optAec', 'aec'], ['optAns', 'ans'], ['optAgc', 'agc']]) {
  $(id).onchange = async () => {
    prefs[key] = $(id).checked;
    savePrefs();
    if (room?.mic) {
      try { await rebuildLiveMic(); } catch (e) { noteError(e); }
    }
  };
}
$('codecSelect').onchange = () => {
  const val = $('codecSelect').value;
  if (!allowedCodecs.includes(val)) return;
  prefs.codec = val;
  savePrefs();
  updateCodecHint();
};
$('optModeSelect').onchange = async () => {
  const val = $('optModeSelect').value;
  if (!allowedOptModes.includes(val)) return;
  prefs.optMode = val;
  savePrefs();
  if (room?.screen) {
    try {
      await room.screen.video.setEncoderConfiguration(shareEncoding(shareQuality));
      await room.screen.video.setOptimizationMode?.(prefs.optMode);
    } catch (e) { noteError(e); }
  }
};
$('optSfx').onchange = () => {
  prefs.sfx = $('optSfx').checked;
  savePrefs();
  if (prefs.sfx) sfx.micOn();
};
if ($('optOverlayRow') && $('optOverlay')) {
  $('optOverlayRow').hidden = !desktopApp?.isElectron;
  $('optOverlay').checked = Boolean(prefs.overlay);
  $('optOverlay').onchange = () => {
    prefs.overlay = $('optOverlay').checked;
    savePrefs();
    pushDesktopOverlay(room);
  };
}
if ($('closeActionField') && $('closeActionSelect')) {
  $('closeActionField').hidden = !desktopApp?.isElectron;
  $('closeActionSelect').value = prefs.closeAction;
  desktopApp?.setCloseBehavior?.(prefs.closeAction);
  $('closeActionSelect').onchange = () => {
    prefs.closeAction = $('closeActionSelect').value === 'quit' ? 'quit' : 'tray';
    savePrefs();
    desktopApp?.setCloseBehavior?.(prefs.closeAction);
  };
}
navigator.mediaDevices?.addEventListener?.('devicechange', () => populateDevices(false));

$('joinForm').onsubmit = e => {
  e.preventDefault();
  return action(join);
};
nicknameInput.oninput = () => {
  if (selectedAvatar === 'preset:default') renderAvatarPicker();
  else updateLobbyPreview();
  controls();
};
if (roomCodeInput) {
  roomCodeInput.oninput = () => {
    const digits = normalizeDigits(roomCodeInput.value);
    roomCodeInput.value = digits.length > 3 ? digits.slice(0, 3) + ' ' + digits.slice(3) : digits;
    controls();
  };
}
if (hostPinInput) hostPinInput.oninput = () => controls();
if ($('cloudAppId')) $('cloudAppId').oninput = () => controls();
if ($('cloudAppCert')) $('cloudAppCert').oninput = () => controls();
if ($('modeJoinBtn')) $('modeJoinBtn').onclick = () => setEntryMode('join');
if ($('modeCreateBtn')) $('modeCreateBtn').onclick = () => setEntryMode('create');
if ($('copyCodeBtn')) {
  $('copyCodeBtn').onclick = async () => {
    const code = room?.roomCode;
    if (!code) return;
    try { await navigator.clipboard.writeText(code); } catch {}
    $('roomInvite').open = false;
    noteKey('copiedRoomCode', { code: formatRoomCode(code) });
  };
}
if ($('copyLinkBtn')) {
  $('copyLinkBtn').onclick = async () => {
    const code = room?.roomCode;
    if (!code) return;
    let baseOrigin = desktopApp?.webOrigin || location.origin;
    if (location.hostname === '127.0.0.1' || location.hostname === 'localhost') {
      try {
        const s = await fetch('/api/setup').then(r => r.ok ? r.json() : null);
        if (s?.publicOrigin) baseOrigin = s.publicOrigin;
      } catch {}
    }
    const url = baseOrigin.replace(/\/$/, '') + '/#' + code;
    try { await navigator.clipboard.writeText(url); } catch {}
    $('roomInvite').open = false;
    noteKey('copiedRoomLink');
  };
}
async function toggleRoomLock() {
  const r = room;
  if (!r?.joined || r.member !== 1 || !r.roomCode) return;
  const res = await api('lock', { locked: !r.locked }, r.session);
  r.locked = Boolean(res?.locked);
  controls();
  noteKey(r.locked ? 'roomLockedNote' : 'roomUnlockedNote');
}

async function kickMember(r, uid, name) {
  if (!r?.joined || r.member !== 1 || !r.roomCode) return;
  await api('kick', { uid }, r.session);
  r.knownMembers.delete(uid);
  r.names.delete(uid);
  r.profiles.delete(uid);
  roster(r);
  noteKey('kickedMemberNote', { name });
}

if ($('lockRoomBtn')) {
  $('lockRoomBtn').onclick = () => action(toggleRoomLock);
}
if ($('closeRoomBtn')) {
  $('closeRoomBtn').onclick = () => action(closeRoom);
}
window.addEventListener('pagehide', () => {
  if (!room?.session) return;
  try {
    fetch('/api/leave', {
      method: 'POST',
      keepalive: true,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + room.session },
      body: '{}',
    });
  } catch {}
});
document.addEventListener('click', e => {
  const inv = $('roomInvite');
  if (inv?.open && !inv.contains(e.target)) inv.open = false;
  const eng = $('roomEngine');
  if (eng?.open && !eng.contains(e.target)) eng.open = false;
});
// In-room route switch. Host-only; everyone else follows the `engine-changed` broadcast.
if ($('inRoomEngineList')) {
  for (const btn of $('inRoomEngineList').querySelectorAll('.engine-switch-btn[data-engine]')) {
    btn.onclick = () => {
      const next = btn.dataset.engine;
      const r = room;
      if (!VALID_ENGINES.includes(next) || !r?.joined || r.member !== 1) return;
      if (r.engine === next || r.switchingEngine || busy) return;
      if ($('roomEngine')) $('roomEngine').open = false;
      action(async () => {
        const res = await api('engine', { engine: next }, r.session);
        await applyEngineSwitch(r, res?.engine || next);
      });
    };
  }
}
for (const [id, fn] of Object.entries({ mic: microphone, share, stopShare: () => stopScreen(room), leave })) {
  if ($(id)) $(id).onclick = () => action(fn);
}
$('deafen').onclick = () => toggleDeafen();
$('source').onchange = () => { wants = $('source').value; schedule(room); };
if (shareQualitySelect) {
  shareQualitySelect.onchange = () => {
    const next = shareQualitySelect.value;
    if (settingsShareQualitySelect) settingsShareQualitySelect.value = next;
    if ($('sourceDialog')?.open) {
      shareQuality = next;
      try { sessionStorage.setItem(shareQualityKey, next); } catch {}
      return;
    }
    return action(() => changeShareQuality(next));
  };
}
if (settingsShareQualitySelect) {
  settingsShareQualitySelect.onchange = () => {
    const next = settingsShareQualitySelect.value;
    return action(() => changeShareQuality(next));
  };
}
$('memberMenuRange').oninput = () => {
  if (menuTargetUid !== null) setMemberVolume(menuTargetUid, Number($('memberMenuRange').value));
};
$('memberMenuMute').onclick = () => {
  if (menuTargetUid === null || !room?.joined) return;
  const cur = room.memberVolumes.get(menuTargetUid) ?? 100;
  const next = cur > 0 ? 0 : (memberLastVolumes.get(menuTargetUid) || 100);
  setMemberVolume(menuTargetUid, next);
};
document.addEventListener('pointerdown', e => {
  const menu = $('memberMenu');
  if (menu && !menu.hidden && !menu.contains(e.target)) closeMemberMenu();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('memberMenu')?.hidden) closeMemberMenu();
});
window.addEventListener('blur', closeMemberMenu);
$('screenMute').onclick = () => {
  const slider = $('screenVol');
  const current = Number(slider.value);
  if (!screenMuted && current > 0) {
    lastScreenVol = current;
    screenMuted = true;
    slider.value = '0';
  } else {
    screenMuted = false;
    slider.value = String(lastScreenVol || 80);
  }
  updateScreenMuteUI();
  if (room) applyAudioVolumes(room);
};
$('screenVol').oninput = () => {
  const v = Number($('screenVol').value);
  screenMuted = v === 0;
  if (v > 0) lastScreenVol = v;
  updateScreenMuteUI();
  if (room) applyAudioVolumes(room);
};
$('full').onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if ($('stage').requestFullscreen) await $('stage').requestFullscreen();
    else $('video').querySelector('video')?.webkitEnterFullscreen?.();
  } catch (e) { noteError(e); }
};
const resumeRemoteAudio = () => {
  if (!room?.client) return;
  for (const user of room.client.remoteUsers) {
    if (!user.audioTrack || ownsScreen(room, user.uid)) continue;
    if (isScreen(user.uid) && String(user.uid) !== shown) continue;
    user.audioTrack.play();
  }
  $('unmute').hidden = true;
};
sdk?.on('autoplay-failed', () => { $('unmute').hidden = false; });
window.addEventListener('tide:autoplay-failed', () => { if (room?.joined) $('unmute').hidden = false; });
$('unmute').onclick = resumeRemoteAudio;
document.addEventListener('pointerdown', () => {
  if (room?.joined && !$('unmute').hidden) resumeRemoteAudio();
});

const MAX_CHAT_FILE_BYTES = 10 * 1024 * 1024;
const INLINE_IMG_RE = /^image\/(png|jpeg|webp|gif)$/;

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return (bytes || 0) + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
}

function formatClock(ts) {
  const d = new Date(ts || Date.now());
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

function appendRichChatText(container, text, r) {
  const selfName = (r?.names?.get(r.uid) || trimmedNickname() || '').toLowerCase();
  let mentionedSelf = false;
  // Match URLs, @mentions, or [sticker:id]
  const tokenRe = /(https?:\/\/[^\s<>"{}|\\^`[\]]+)|(@[^\s@]{1,24})|(\[sticker:([a-z0-9_-]+)\])/gi;
  let last = 0;
  let m;
  while ((m = tokenRe.exec(text)) !== null) {
    if (m.index > last) container.appendChild(document.createTextNode(text.slice(last, m.index)));
    if (m[1]) {
      const a = document.createElement('a');
      a.href = m[1];
      a.textContent = m[1];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      container.appendChild(a);
    } else if (m[2]) {
      const tag = document.createElement('span');
      tag.className = 'chat-mention';
      tag.textContent = m[2];
      const target = m[2].slice(1).toLowerCase();
      if (target === 'all' || target === '全体成员' || target === '全體成員' || target === '所有人' || (selfName && target === selfName)) {
        tag.dataset.self = 'true';
        mentionedSelf = true;
      }
      container.appendChild(tag);
    } else if (m[4] && CHAT_STICKER_SET.has(m[4].toLowerCase())) {
      const stImg = document.createElement('img');
      stImg.className = 'chat-sticker-inline';
      stImg.src = `/stickers/${m[4].toLowerCase()}.svg`;
      stImg.alt = m[4];
      container.appendChild(stImg);
    } else {
      container.appendChild(document.createTextNode(m[0]));
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) container.appendChild(document.createTextNode(text.slice(last)));
  return mentionedSelf;
}

let mentionCandidates = [];
let mentionIndex = 0;
let mentionAnchor = -1;

function closeMentionMenu() {
  mentionCandidates = [];
  mentionIndex = 0;
  mentionAnchor = -1;
  const menu = $('mentionMenu');
  if (menu) { menu.hidden = true; menu.replaceChildren(); }
}

function getRoomMentionCandidates(r, query) {
  if (!r?.joined) return [];
  const q = String(query || '').toLowerCase();
  const list = [
    { name: '全体成员', isAll: true, av: null },
  ];
  const seen = new Set();
  const addMember = uid => {
    const base = baseUid(uid);
    if (seen.has(base)) return;
    seen.add(base);
    const name = displayName(r, base);
    const prof = r.profiles?.get(base);
    const av = resolveAvatar(prof?.avatar, prof?.bg, name);
    list.push({ name, isAll: false, uid: base, av });
  };
  addMember(r.uid);
  for (const u of r.client.remoteUsers) {
    if (!isScreen(u.uid)) addMember(u.uid);
  }
  return list.filter(c => !q || c.name.toLowerCase().includes(q) || (c.isAll && 'all'.includes(q)));
}

function applyMentionSelection(idx) {
  const input = $('chatInput');
  const item = mentionCandidates[idx];
  if (!input || !item || mentionAnchor < 0) return;
  const val = input.value;
  const caret = input.selectionStart ?? val.length;
  const before = val.slice(0, mentionAnchor);
  const after = val.slice(caret);
  const inserted = '@' + item.name + ' ';
  input.value = before + inserted + after;
  const nextPos = before.length + inserted.length;
  input.focus();
  input.setSelectionRange(nextPos, nextPos);
  closeMentionMenu();
}

function renderMentionMenu() {
  const menu = $('mentionMenu');
  if (!menu || !mentionCandidates.length) { closeMentionMenu(); return; }
  mentionIndex = Math.max(0, Math.min(mentionIndex, mentionCandidates.length - 1));
  const rows = mentionCandidates.map((c, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mention-item';
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', String(idx === mentionIndex));
    const avEl = document.createElement('span');
    avEl.className = 'mention-avatar';
    if (c.isAll) {
      avEl.textContent = '✦';
      avEl.dataset.all = 'true';
    } else if (c.av?.circleSrc) {
      avEl.style.background = c.av.bg;
      const img = document.createElement('img');
      img.src = c.av.circleSrc;
      img.alt = '';
      avEl.appendChild(img);
    } else {
      avEl.textContent = c.name.slice(0, 1).toUpperCase();
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'mention-name';
    nameEl.textContent = '@' + c.name;
    btn.append(avEl, nameEl);
    btn.onmousedown = e => {
      e.preventDefault();
      applyMentionSelection(idx);
    };
    return btn;
  });
  menu.replaceChildren(...rows);
  menu.hidden = false;
}

function updateMentionAutocomplete() {
  const input = $('chatInput');
  if (!input || !room?.joined) { closeMentionMenu(); return; }
  const caret = input.selectionStart ?? input.value.length;
  const prefix = input.value.slice(0, caret);
  const m = prefix.match(/(?:^|\s)@([^\s@]{0,20})$/);
  if (!m) { closeMentionMenu(); return; }
  mentionAnchor = caret - m[1].length - 1;
  mentionCandidates = getRoomMentionCandidates(room, m[1]);
  mentionIndex = 0;
  renderMentionMenu();
}

function resetChatUI() {
  closeMentionMenu();
  const feed = $('chatFeed');
  if (feed) {
    const note = document.createElement('p');
    note.className = 'chat-empty';
    note.dataset.i18n = 'chatEmpty';
    note.textContent = t('chatEmpty');
    feed.replaceChildren(note);
  }
  if ($('chatInput')) $('chatInput').value = '';
  if ($('chatStatus')) { $('chatStatus').hidden = true; $('chatStatus').textContent = ''; }
}

function renderChatMessage(r, msg, playPing = false) {
  if (!msg?.id || !r || room !== r || r.chatIds.has(msg.id)) return;
  r.chatIds.add(msg.id);
  const feed = $('chatFeed');
  if (!feed) return;
  const empty = feed.querySelector('.chat-empty');
  if (empty) empty.remove();

  const item = document.createElement('div');
  item.className = 'chat-msg';
  const isSelf = Number(msg.uid) === Number(r.uid);
  if (isSelf) item.dataset.self = 'true';

  const senderName = msg.nickname || displayName(r, msg.uid);
  const prof = r.profiles?.get(Number(msg.uid));
  const av = resolveAvatar(prof?.avatar, prof?.bg, senderName);

  const avWrap = document.createElement('div');
  avWrap.className = 'chat-msg-avatar';
  avWrap.style.background = av.bg;
  if (av.circleSrc) {
    const avImg = document.createElement('img');
    avImg.src = av.circleSrc;
    avImg.alt = senderName;
    avWrap.appendChild(avImg);
  } else {
    avWrap.textContent = av.initial;
  }

  const bodyCol = document.createElement('div');
  bodyCol.className = 'chat-msg-body';

  const meta = document.createElement('div');
  meta.className = 'chat-msg-meta';
  const author = document.createElement('span');
  author.className = 'chat-msg-author';
  author.textContent = senderName;
  const time = document.createElement('span');
  time.className = 'chat-msg-time';
  time.textContent = formatClock(msg.createdAt);
  meta.append(author, time);
  bodyCol.appendChild(meta);

  let mentionedSelf = false;
  if (msg.text) {
    const soloMatch = msg.text.trim().match(/^\[sticker:([a-z0-9_-]+)\]$/i);
    if (soloMatch && CHAT_STICKER_SET.has(soloMatch[1].toLowerCase())) {
      const stImg = document.createElement('img');
      stImg.className = 'chat-sticker-solo';
      stImg.src = `/stickers/${soloMatch[1].toLowerCase()}.svg`;
      stImg.alt = soloMatch[1];
      bodyCol.appendChild(stImg);
    } else {
      const bubble = document.createElement('div');
      bubble.className = 'chat-bubble';
      const p = document.createElement('div');
      p.className = 'chat-msg-text';
      mentionedSelf = appendRichChatText(p, msg.text, r);
      bubble.appendChild(p);
      bodyCol.appendChild(bubble);
    }
  }
  if (mentionedSelf && !isSelf) item.dataset.mentioned = 'true';

  if (msg.file?.id) {
    const fileUrl = '/api/file/' + encodeURIComponent(msg.file.id) + '?token=' + encodeURIComponent(r.session);
    if (INLINE_IMG_RE.test(msg.file.type || '')) {
      const link = document.createElement('a');
      link.className = 'chat-image-link';
      link.href = fileUrl;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.onclick = e => {
        e.preventDefault();
        openChatLightbox(fileUrl, msg.file.name || 'image.png');
      };
      const img = document.createElement('img');
      img.className = 'chat-image';
      img.src = fileUrl;
      img.alt = msg.file.name || 'image';
      img.loading = 'lazy';
      link.appendChild(img);
      bodyCol.appendChild(link);
    } else {
      const card = document.createElement('a');
      card.className = 'chat-file';
      card.href = fileUrl + '&download=1';
      card.download = msg.file.name || 'file';
      card.appendChild(createSvgIcon('i-file'));
      const fmeta = document.createElement('div');
      fmeta.className = 'chat-file-meta';
      const fname = document.createElement('span');
      fname.className = 'chat-file-name';
      fname.textContent = msg.file.name || 'file';
      fname.title = fname.textContent;
      const fsize = document.createElement('span');
      fsize.className = 'chat-file-size';
      fsize.textContent = formatBytes(msg.file.size);
      fmeta.append(fname, fsize);
      card.appendChild(fmeta);
      bodyCol.appendChild(card);
    }
  }
  item.append(avWrap, bodyCol);

  feed.appendChild(item);
  feed.scrollTop = feed.scrollHeight;
  if (playPing && !isSelf) {
    if (mentionedSelf) sfx.mentionPing();
    else sfx.chatMsg();
  }
}

function disconnectChat(r) {
  clearTimeout(r.chatRetry);
  clearInterval(r.chatPing);
  r.chatRetry = null;
  r.chatPing = null;
  r.wsQueue = [];
  if (r.chatWs) {
    try { r.chatWs.close(); } catch {}
    r.chatWs = null;
  }
}

function connectChat(r, isReconnect = false) {
  if (room !== r) return;
  if (!isReconnect) resetChatUI();
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const wsUrl = proto + location.host + '/api/chat/ws?token=' + encodeURIComponent(r.session);
  try {
    const ws = new WebSocket(wsUrl);
    r.chatWs = ws;
    ws.onopen = () => {
      r.chatEverOpened = true;
      r.chatRetryDelay = 2500;
      r.lastReportedWatch = -1;
      // cf/p2p may have signalled before the socket finished opening.
      flushRoomWs(r);
      if (r.joined) r.client?.reannounce?.();
      reportWatching(r);
      clearInterval(r.chatPing);
      r.chatPing = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send('{"type":"ping"}');
      }, 25000);
    };
    ws.onmessage = ev => {
      if (room !== r) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'history' && Array.isArray(msg.messages)) {
        for (const item of msg.messages) renderChatMessage(r, item, false);
      } else if (msg.type === 'message' && msg.message) {
        renderChatMessage(r, msg.message, true);
      } else if (msg.type === 'watchers' && msg.watchers && typeof msg.watchers === 'object') {
        r.watchers = new Map();
        for (const [k, v] of Object.entries(msg.watchers)) {
          const uid = Number(k);
          const target = Number(v);
          if (Number.isFinite(uid) && Number.isFinite(target) && target > 0) {
            r.watchers.set(uid, target);
          }
        }
        pushDesktopOverlay(r);
      } else if (msg.type === 'rtc-peers' || msg.type === 'rtc-signal') {
        // The voice client owns the track map; Agora clients ignore this.
        r.client?.handleWsMessage?.(msg);
      } else if (msg.type === 'engine-changed' && typeof msg.engine === 'string') {
        if (VALID_ENGINES.includes(msg.engine)) applyEngineSwitch(r, msg.engine).catch(() => {});
      } else if (msg.type === 'room-locked') {
        r.locked = Boolean(msg.locked);
        controls();
        noteKey(r.locked ? 'roomLockedNote' : 'roomUnlockedNote');
      } else if (msg.type === 'kicked') {
        leave(false).then(() => noteKey('kickedNote')).catch(() => {});
      }
    };
    ws.onclose = () => {
      clearInterval(r.chatPing);
      if (r.chatWs === ws) r.chatWs = null;
      if (room !== r || !r.joined) return;
      if (r.chatEverOpened) {
        const delay = r.chatRetryDelay || 2500;
        r.chatRetryDelay = Math.min(10000, Math.round(delay * 1.6));
        r.chatRetry = setTimeout(() => connectChat(r, true), delay);
      } else {
        // Fallback for local HTTP server without WebSocket upgrade
        api('chat/history', {}, r.session).then(res => {
          if (room === r && Array.isArray(res.messages)) {
            for (const item of res.messages) renderChatMessage(r, item, false);
          }
        }).catch(() => {});
      }
    };
    ws.onerror = () => {};
  } catch {}
}

async function sendChatText() {
  const r = room;
  const input = $('chatInput');
  if (!r?.joined || !input) return;
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  if (r.chatWs?.readyState === WebSocket.OPEN) {
    r.chatWs.send(JSON.stringify({ type: 'send', text }));
  } else {
    try {
      const res = await api('chat/send', { text }, r.session);
      if (res.message) renderChatMessage(r, res.message, false);
    } catch (e) { noteError(e); }
  }
}

async function uploadChatFile(file) {
  const r = room;
  if (!r?.joined || !file) return;
  if (file.size > MAX_CHAT_FILE_BYTES) {
    noteKey('chatFileTooLarge');
    return;
  }
  const status = $('chatStatus');
  if (status) {
    status.textContent = t('chatUploading', { name: file.name || 'image.png' });
    status.hidden = false;
  }
  try {
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + r.session,
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name || 'image.png'),
      },
      body: file,
    });
    const data = await res.json();
    if (!res.ok) {
      const err = new Error(data.error || t('errRoomRequest'));
      err.serverCode = data.code;
      throw err;
    }
    if (data.message) renderChatMessage(r, data.message, false);
  } catch (e) {
    noteError(e);
  } finally {
    if (status) { status.hidden = true; status.textContent = ''; }
  }
}

if ($('toggleMembers')) {
  $('toggleMembers').onclick = () => {
    if (drawerOpen && drawerTab === 'members') drawerOpen = false;
    else { drawerOpen = true; drawerTab = 'members'; }
    syncWorkspaceLayout();
  };
}
if ($('toggleChat')) {
  $('toggleChat').onclick = () => {
    if (drawerOpen && drawerTab === 'chat') drawerOpen = false;
    else { drawerOpen = true; drawerTab = 'chat'; }
    syncWorkspaceLayout();
    if (drawerOpen && drawerTab === 'chat') $('chatInput')?.focus();
  };
}
if ($('closeDrawer')) {
  $('closeDrawer').onclick = () => {
    drawerOpen = false;
    syncWorkspaceLayout();
  };
}
if ($('drawerResizer') && $('rightDrawer')) {
  const resizer = $('drawerResizer');
  const drawer = $('rightDrawer');
  const drawerWidthKey = 'tide-drawer-width';
  const applyDrawerWidth = w => {
    const maxW = Math.min(580, Math.floor(window.innerWidth * 0.58));
    const clamped = Math.max(280, Math.min(maxW, Math.round(w)));
    drawer.style.width = clamped + 'px';
    return clamped;
  };
  try {
    const savedW = Number(localStorage.getItem(drawerWidthKey));
    if (savedW >= 280) applyDrawerWidth(savedW);
  } catch {}
  window.addEventListener('resize', () => {
    if (window.innerWidth <= 880) return;
    const cur = parseInt(drawer.style.width, 10);
    if (cur >= 280) applyDrawerWidth(cur);
  });

  resizer.addEventListener('pointerdown', e => {
    if (window.innerWidth <= 880) return;
    e.preventDefault();
    resizer.setPointerCapture?.(e.pointerId);
    resizer.dataset.dragging = 'true';
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const onMove = ev => {
      const nextW = window.innerWidth - ev.clientX;
      applyDrawerWidth(nextW);
    };
    const onUp = () => {
      delete resizer.dataset.dragging;
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      const finalW = parseInt(drawer.style.width, 10);
      if (finalW >= 280) {
        try { localStorage.setItem(drawerWidthKey, String(finalW)); } catch {}
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}
document.addEventListener('click', e => {
  const q = $('quality');
  if (q?.open && !q.contains(e.target)) q.open = false;
  const ep = $('chatEmojiPopover');
  const eb = $('chatEmojiBtn');
  if (ep && !ep.hidden && !ep.contains(e.target) && (!eb || !eb.contains(e.target))) {
    ep.hidden = true;
    eb?.setAttribute('aria-expanded', 'false');
  }
});

function openChatLightbox(url, name = 'image.png') {
  const box = $('chatLightbox');
  const img = $('chatLightboxImg');
  const dl = $('chatLightboxDownload');
  if (!box || !img) return;
  img.src = url;
  img.alt = name;
  if (dl) {
    dl.href = url + (url.includes('?') ? '&download=1' : '?download=1');
    dl.download = name;
  }
  box.hidden = false;
}

function closeChatLightbox() {
  const box = $('chatLightbox');
  const img = $('chatLightboxImg');
  if (!box || box.hidden) return;
  box.hidden = true;
  if (img) img.src = '';
}

if ($('chatLightbox')) {
  $('chatLightbox').onclick = e => {
    if (e.target === $('chatLightbox')) closeChatLightbox();
  };
}
if ($('chatLightboxClose')) $('chatLightboxClose').onclick = closeChatLightbox;
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    closeChatLightbox();
    if ($('chatEmojiPopover') && !$('chatEmojiPopover').hidden) {
      $('chatEmojiPopover').hidden = true;
      $('chatEmojiBtn')?.setAttribute('aria-expanded', 'false');
    }
  }
});

if ($('stageFitBtn')) {
  $('stageFitBtn').onclick = () => {
    stageFit = stageFit === 'contain' ? 'cover' : 'contain';
    applyStageTransform();
  };
}
if ($('stageZoomBtn')) {
  $('stageZoomBtn').onclick = () => {
    zoomStageAt(stageZoom > 1 ? 1 : 2);
  };
}
if ($('stage')) {
  const st = $('stage');
  st.addEventListener('wheel', e => {
    if (!st.hasAttribute('data-playing')) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    const next = stageZoom * factor;
    zoomStageAt(next < 1.05 ? 1 : next, e.clientX, e.clientY);
  }, { passive: false });

  st.addEventListener('dblclick', () => {
    if (stageZoom > 1) zoomStageAt(1);
  });

  st.addEventListener('pointerdown', e => {
    if (stageZoom <= 1 || e.button !== 0 || !st.hasAttribute('data-playing')) return;
    e.preventDefault();
    st.setPointerCapture?.(e.pointerId);
    st.dataset.panning = 'true';
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = stagePanX;
    const origY = stagePanY;
    const onMove = ev => {
      [stagePanX, stagePanY] = clampStagePan(st, stageZoom, origX + (ev.clientX - startX), origY + (ev.clientY - startY));
      applyStageTransform();
    };
    const onUp = () => {
      delete st.dataset.panning;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });
}
if ($('stageShotBtn')) {
  $('stageShotBtn').onclick = () => captureStageShot().catch(e => noteError(e));
}

const CHAT_STICKERS = ['hi', 'love', 'lol', 'cry', 'angry', 'gg', 'shock', 'sleep', 'cheer', 'peek', 'dizzy', 'star'];
const CHAT_STICKER_SET = new Set(CHAT_STICKERS);
if ($('chatEmojiPopover') && $('chatEmojiBtn') && $('chatInput')) {
  const pop = $('chatEmojiPopover');
  const btn = $('chatEmojiBtn');
  const input = $('chatInput');
  pop.replaceChildren(...CHAT_STICKERS.map(id => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chat-sticker-btn';
    b.title = id;
    const img = document.createElement('img');
    img.src = `/stickers/${id}.svg`;
    img.alt = id;
    b.appendChild(img);
    b.onclick = () => {
      const token = `[sticker:${id}]`;
      if (!input.value.trim()) {
        input.value = token;
        pop.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
        sendChatText();
        return;
      }
      const pos = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? pos;
      input.value = input.value.slice(0, pos) + token + input.value.slice(end);
      const nextPos = pos + token.length;
      input.focus();
      input.setSelectionRange(nextPos, nextPos);
    };
    return b;
  }));
  btn.onclick = () => {
    const nextHidden = !pop.hidden;
    pop.hidden = nextHidden;
    btn.setAttribute('aria-expanded', String(!nextHidden));
  };
}
if ($('chatForm')) {
  $('chatForm').onsubmit = e => {
    e.preventDefault();
    sendChatText();
  };
}
if ($('chatAttach') && $('chatFileInput')) {
  $('chatAttach').onclick = () => $('chatFileInput').click();
  $('chatFileInput').onchange = () => {
    const file = $('chatFileInput').files?.[0];
    $('chatFileInput').value = '';
    if (file) uploadChatFile(file);
  };
}
if ($('chatInput')) {
  const ci = $('chatInput');
  ci.addEventListener('input', updateMentionAutocomplete);
  ci.addEventListener('click', updateMentionAutocomplete);
  ci.addEventListener('blur', () => setTimeout(closeMentionMenu, 120));
  ci.addEventListener('keydown', e => {
    if (!mentionCandidates.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      mentionIndex = (mentionIndex + 1) % mentionCandidates.length;
      renderMentionMenu();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      mentionIndex = (mentionIndex - 1 + mentionCandidates.length) % mentionCandidates.length;
      renderMentionMenu();
    } else if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      applyMentionSelection(mentionIndex);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeMentionMenu();
    }
  });
  ci.addEventListener('paste', e => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of items) {
      if (item.kind === 'file') {
        const file = item.getAsFile();
        if (file) {
          e.preventDefault();
          uploadChatFile(file);
          return;
        }
      }
    }
  });
}
if ($('chatMentionBtn') && $('chatInput')) {
  $('chatMentionBtn').onclick = () => {
    const ci = $('chatInput');
    const val = ci.value;
    const pos = ci.selectionStart ?? val.length;
    const needsSpace = pos > 0 && !/\s$/.test(val.slice(0, pos));
    const insert = (needsSpace ? ' @' : '@');
    ci.value = val.slice(0, pos) + insert + val.slice(pos);
    const nextPos = pos + insert.length;
    ci.focus();
    ci.setSelectionRange(nextPos, nextPos);
    updateMentionAutocomplete();
  };
}
if ($('chatPanel')) {
  let dragDepth = 0;
  const panel = $('chatPanel');
  const overlay = $('chatDropOverlay');
  panel.addEventListener('dragenter', e => {
    if (!room?.joined || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dragDepth++;
    if (overlay) overlay.hidden = false;
  });
  panel.addEventListener('dragover', e => {
    if (!room?.joined || !e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
  });
  panel.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0 && overlay) overlay.hidden = true;
  });
  panel.addEventListener('drop', e => {
    e.preventDefault();
    dragDepth = 0;
    if (overlay) overlay.hidden = true;
    const file = e.dataTransfer?.files?.[0];
    if (file) uploadChatFile(file);
  });
}

if (!sdk) noteKey('noteNoSdk');
else if (!window.isSecureContext) noteKey('noteNeedHttps');
refreshLanguageUI();
fetch('/api/setup').then(r => r.ok ? r.json() : null).then(s => {
  if (!s) return;
  setupStatus = s;
  if (!s.cfSfu && !s.cfTurn && !s.agora && $('setupBanner')) $('setupBanner').hidden = false;
  let hasSavedEngine = false;
  try { hasSavedEngine = Boolean(localStorage.getItem(engineKey)); } catch {}
  if (!hasSavedEngine && !s.cfSfu && selectedCreateEngine === 'cf') {
    selectedCreateEngine = 'p2p';
    renderCreateEnginePicker();
  } else {
    updateEngineSetupHint();
  }
}).catch(() => {});
