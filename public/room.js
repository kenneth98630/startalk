import { t, translateServerError, applyTranslations, bindLanguageSelect } from '/i18n.js?v=129';
import { initVibeModule } from '/vibe.js?v=132';
import { initSpacesModule } from '/spaces.js?v=113';
import { attachAiDenoiseChain } from '/ai-denoise.js?v=111';
import {
  createCloudflareSfuClient,
  createP2pClient,
  createLocalMicTrack,
  createLocalScreenTracks,
  wrapLocalAudioTrack,
  resumeAudioEngine,
  suspendOrCloseMeterCtx,
} from '/webrtc-rtc.js?v=133';

let audioCtx = null;
function getAudioContext() {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!audioCtx || audioCtx.state === 'closed' || audioCtx.state === 'interrupted') {
    if (audioCtx && audioCtx.state === 'interrupted') {
      try { audioCtx.close().catch(() => {}); } catch {}
    }
    try {
      audioCtx = new AudioCtx();
      if (prefs.speakerId && typeof audioCtx.setSinkId === 'function') {
        audioCtx.setSinkId(prefs.speakerId).catch(() => {});
      }
    } catch { return null; }
  }
  if (audioCtx.state === 'suspended' || audioCtx.state === 'interrupted') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}
function playTone(ac, { freq, endFreq = null, start = 0, duration = 0.12, gain = 0.14, type = 'sine', cutoff = 3200, endCutoff = null, attack = 0.007 }) {
  try {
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
  } catch {}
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
  // Clean, soft falling fifth mirror of micOn (G5 -> C5, zero slide-whistle)
  micOff() {
    recordSfx('micOff');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 783.99, start: 0.00, duration: 0.095, gain: 0.085, shimmer: 0.12, attack: 0.004 });
    playStarChime(ac, { freq: 523.25, start: 0.052, duration: 0.14, gain: 0.085, shimmer: 0.08, attack: 0.004 });
  },
  // Soft, warm noise-cancelling hush triad (E5 -> B4 -> E4, pure sine, no cartoon pitch-bend)
  deafen() {
    recordSfx('deafen');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playTone(ac, { freq: 659.25, start: 0.00, duration: 0.11, gain: 0.075, type: 'sine', cutoff: 1600, attack: 0.006 });
    playTone(ac, { freq: 493.88, start: 0.055, duration: 0.13, gain: 0.08, type: 'sine', cutoff: 1300, attack: 0.006 });
    playTone(ac, { freq: 329.63, start: 0.11, duration: 0.20, gain: 0.085, type: 'sine', cutoff: 950, attack: 0.008 });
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
  // Crisp Discord-inspired starry chime when a viewer tunes into your live stream (desktop only)
  viewerJoin() {
    recordSfx('viewerJoin');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 587.33, start: 0.00, duration: 0.16, gain: 0.085, shimmer: 0.20, attack: 0.004 });
    playStarChime(ac, { freq: 880.00, start: 0.07, duration: 0.24, gain: 0.095, shimmer: 0.24, attack: 0.004 });
  },
  // Gentle descending starry mirror when a viewer closes your live stream (desktop only)
  viewerLeave() {
    recordSfx('viewerLeave');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playStarChime(ac, { freq: 880.00, start: 0.00, duration: 0.15, gain: 0.075, shimmer: 0.14, attack: 0.004 });
    playStarChime(ac, { freq: 587.33, start: 0.075, duration: 0.22, gain: 0.08, shimmer: 0.10, attack: 0.004 });
  },
  // Clear starry music-box speaker test
  async testSpeaker(deviceId = '') {
    const ac = getAudioContext(); if (!ac) return;
    try { if (ac.state === 'suspended') await ac.resume(); } catch {}
    if (supportsSinkId && typeof ac.setSinkId === 'function') {
      try { await ac.setSinkId(deviceId || ''); } catch {}
    }
    playStarChime(ac, { freq: 587.33, start: 0.02, duration: 0.28, gain: 0.28, shimmer: 0.30 });
    playStarChime(ac, { freq: 880.00, start: 0.13, duration: 0.30, gain: 0.28, shimmer: 0.30 });
    playStarChime(ac, { freq: 1174.66, start: 0.24, duration: 0.44, gain: 0.30, shimmer: 0.26 });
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
  // Distinct attention chime when a viewer requests remote screen control
  rcRequest() {
    recordSfx('rcRequest');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    if (ac.state === 'suspended') ac.resume().catch(() => {});
    playStarChime(ac, { freq: 783.99, start: 0.00, duration: 0.18, gain: 0.14, shimmer: 0.30 });
    playStarChime(ac, { freq: 1046.50, start: 0.08, duration: 0.22, gain: 0.15, shimmer: 0.32 });
    playStarChime(ac, { freq: 1318.51, start: 0.16, duration: 0.26, gain: 0.15, shimmer: 0.28 });
    playStarChime(ac, { freq: 1567.98, start: 0.30, duration: 0.36, gain: 0.14, shimmer: 0.26 });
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
  toggleOn() {
    recordSfx('toggleOn');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playTone(ac, { freq: 520, endFreq: 840, start: 0, duration: 0.085, gain: 0.10, type: 'sine', cutoff: 3600, attack: 0.008 });
  },
  toggleOff() {
    recordSfx('toggleOff');
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playTone(ac, { freq: 520, endFreq: 340, start: 0, duration: 0.085, gain: 0.10, type: 'sine', cutoff: 2800, attack: 0.008 });
  },
};

// Recorded StarTalk sound set (/sfx/*.wav). Falls back to the synthesized tones above until a file has loaded.
const SFX_FILE_NAMES = ['joinRoom', 'leaveRoom', 'micOn', 'micOff', 'deafen', 'undeafen', 'streamOn', 'streamOff', 'viewerJoin', 'viewerLeave', 'chatMsg', 'mentionPing', 'rcRequest', 'testSpeaker', 'toggleOn', 'toggleOff'];
const SFX_MUTED_WHEN_DEAFENED = new Set(['joinRoom', 'leaveRoom', 'streamOn', 'streamOff', 'viewerJoin', 'viewerLeave', 'chatMsg', 'mentionPing', 'rcRequest']);
const SFX_FILE_VERSION = '3';
const sfxBuffers = new Map();
let sfxPreloadStarted = false;
async function preloadSfxFiles() {
  if (sfxPreloadStarted) return;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return;
  sfxPreloadStarted = true;
  const ac = getAudioContext();
  if (!ac) { sfxPreloadStarted = false; return; }
  await Promise.all(SFX_FILE_NAMES.map(async name => {
    try {
      const res = await fetch(`/sfx/${name}.wav?v=${SFX_FILE_VERSION}`);
      if (!res.ok) return;
      const buf = await ac.decodeAudioData(await res.arrayBuffer());
      sfxBuffers.set(name, buf);
    } catch {}
  }));
}
function playSfxBuffer(ac, buffer) {
  try {
    const src = ac.createBufferSource();
    src.buffer = buffer;
    src.connect(ac.destination);
    src.start();
  } catch {}
}
for (const name of SFX_FILE_NAMES) {
  const synth = sfx[name];
  if (name === 'testSpeaker') {
    sfx.testSpeaker = async function (deviceId = '') {
      const buffer = sfxBuffers.get(name);
      if (!buffer) return synth.call(sfx, deviceId);
      const ac = getAudioContext(); if (!ac) return;
      try { if (ac.state === 'suspended') await ac.resume(); } catch {}
      if (supportsSinkId && typeof ac.setSinkId === 'function') {
        try { await ac.setSinkId(deviceId || ''); } catch {}
      }
      playSfxBuffer(ac, buffer);
    };
    continue;
  }
  sfx[name] = function (...args) {
    if (SFX_MUTED_WHEN_DEAFENED.has(name) && (room?.deafened || room?.serverDeafened)) return;
    const buffer = sfxBuffers.get(name);
    if (!buffer) return synth.apply(sfx, args);
    recordSfx(name);
    if (!prefs.sfx) return;
    const ac = getAudioContext(); if (!ac) return;
    playSfxBuffer(ac, buffer);
  };
}
// Browsers keep an AudioContext suspended until a user gesture, so start decoding on the first one.
window.__t = t;
window.__playSfx = name => { if (typeof sfx[name] === 'function') sfx[name](); };
for (const evt of ['pointerdown', 'keydown', 'touchstart']) {
  window.addEventListener(evt, () => { preloadSfxFiles(); }, { once: true, capture: true, passive: true });
}

const $ = id => document.getElementById(id);
let sdk = window.AgoraRTC || null;
let sdkLoadPromise = null;
let sdkAutoplayBound = false;
function bindSdkAutoplayOnce() {
  if (sdk && !sdkAutoplayBound) {
    sdkAutoplayBound = true;
    sdk.on('autoplay-failed', () => { $('unmute').hidden = false; });
  }
}
bindSdkAutoplayOnce();
async function ensureAgoraSdk() {
  if (sdk) return sdk;
  if (window.AgoraRTC) {
    sdk = window.AgoraRTC;
    bindSdkAutoplayOnce();
    return sdk;
  }
  if (!sdkLoadPromise) {
    sdkLoadPromise = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      const deadline = setTimeout(() => el.onerror?.(), 12000);
      el.src = '/sdk.js';
      el.async = true;
      el.onload = () => {
        clearTimeout(deadline);
        sdk = window.AgoraRTC || null;
        if (sdk) {
          bindSdkAutoplayOnce();
          resolve(sdk);
        } else {
          sdkLoadPromise = null;
          reject(Object.assign(new Error(t('noteNoSdk')), { i18nKey: 'noteNoSdk' }));
        }
      };
      el.onerror = () => {
        clearTimeout(deadline);
        el.onload = el.onerror = null;
        el.remove();
        sdkLoadPromise = null;
        reject(Object.assign(new Error(t('noteNoSdk')), { i18nKey: 'noteNoSdk' }));
      };
      document.head.appendChild(el);
    });
  }
  return sdkLoadPromise;
}
const desktopApp = window.tideDesktop || null;
if (desktopApp?.isElectron) {
  document.body.dataset.electron = 'true';
}

const rawHash = location.hash.slice(1).trim();
let savedInvite = '';
try { savedInvite = sessionStorage.getItem('tide-invite') || ''; } catch {}
const initialInvite = rawHash || savedInvite;
if (location.hash) {
  try { sessionStorage.setItem('tide-invite', initialInvite); } catch {}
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

const canShare = Boolean(navigator.mediaDevices?.getDisplayMedia || desktopApp?.isElectron) && !window.iosApp?.isNativeIos;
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
let savedShareQuality = null;
try { savedShareQuality = sessionStorage.getItem(shareQualityKey); } catch {}
let shareQuality = Object.hasOwn(shareProfiles, savedShareQuality) ? savedShareQuality : '720p60';
const SPEAKING_LEVEL_ON = 0.09;
const REMOTE_LEVEL_WHEN_SELF_ACTIVE = 0.13;
const SPEAKING_HOLD_MS = 240;
const NATIVE_SPEAKING_HOLD_MS = 420;

function normalizeAudioLevel(engine, raw) {
  const v = Number(raw) || 0;
  if (v <= 0) return 0;
  if (engine !== 'agora') return v;
  // Agora SDK getVolumeLevel() returns log-dBFS mapped to [0, 1]: (10*log10(rms^2) + 100) / 100.
  // Convert back to linear RMS * 2.6 so Agora matches WebRTC's scale and hardware-muted noise floors (-90..-50 dBFS) stay silent.
  const rms = Math.pow(10, 5 * (Math.min(1, v) - 1));
  return Math.min(1, rms * 2.6);
}

const supportsSinkId = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype;
const supportsAv1 = Boolean(
  window.RTCRtpSender?.getCapabilities?.('video')?.codecs?.some(c => /video\/av1/i.test(c.mimeType))
);
const supportsH264 = (() => {
  const codecs = window.RTCRtpSender?.getCapabilities?.('video')?.codecs;
  if (!codecs?.length) return true;
  return codecs.some(c => /video\/h264/i.test(c.mimeType));
})();
const allowedCodecs = [
  ...(supportsH264 ? ['h264'] : []),
  ...(supportsAv1 ? ['av1'] : []),
  'vp8',
];
const allowedOptModes = ['detail', 'balanced', 'motion'];

const prefs = {
  micId: '',
  speakerId: '',
  aec: true,
  ans: true,
  aiDenoise: true,
  gameMode: false,
  backgroundAudio: false,
  agc: true,
  codec: supportsH264 ? 'h264' : 'vp8',
  optMode: 'detail',
  adaptiveVideo: false,
  sfx: true,
  overlay: true,
  closeAction: 'tray',
  micGain: 100,
  outputGain: 100,
  streamGain: 160,
  danmaku: true,
  micHotkey: '',
  drawColor: '#c084fc',
};
try {
  const saved = JSON.parse(localStorage.getItem(prefsKey) || 'null');
  if (saved && typeof saved === 'object') {
    if (typeof saved.micId === 'string') prefs.micId = saved.micId;
    if (typeof saved.speakerId === 'string') prefs.speakerId = saved.speakerId;
    if (typeof saved.aec === 'boolean') prefs.aec = saved.aec;
    if (typeof saved.ans === 'boolean') prefs.ans = saved.ans;
    if (typeof saved.aiDenoise === 'boolean') prefs.aiDenoise = saved.aiDenoise;
    prefs.gameMode = saved.gameMode === true;
    prefs.backgroundAudio = saved.backgroundAudio === true;
    if (typeof saved.agc === 'boolean') prefs.agc = saved.agc;
    if (allowedCodecs.includes(saved.codec)) prefs.codec = saved.codec;
    prefs.adaptiveVideo = saved.adaptiveVideo === true;
    if (allowedOptModes.includes(saved.optMode)) prefs.optMode = saved.optMode;
    if (typeof saved.sfx === 'boolean') prefs.sfx = saved.sfx;
    if (typeof saved.overlay === 'boolean') prefs.overlay = saved.overlay;
    if (saved.closeAction === 'tray' || saved.closeAction === 'quit') prefs.closeAction = saved.closeAction;
    if (saved.micGain !== null && saved.micGain !== '' && Number.isFinite(Number(saved.micGain))) {
      prefs.micGain = Math.max(0, Math.min(200, Math.round(Number(saved.micGain) / 5) * 5));
    }
    if (saved.outputGain !== null && saved.outputGain !== '' && Number.isFinite(Number(saved.outputGain))) {
      prefs.outputGain = Math.max(0, Math.min(100, Math.round(Number(saved.outputGain) / 5) * 5));
    }
    if (saved.streamGain !== null && saved.streamGain !== '' && Number.isFinite(Number(saved.streamGain))) {
      prefs.streamGain = Math.max(100, Math.min(300, Math.round(Number(saved.streamGain) / 10) * 10));
    }
    if (typeof saved.danmaku === 'boolean') prefs.danmaku = saved.danmaku;
    if (typeof saved.micHotkey === 'string') prefs.micHotkey = saved.micHotkey;
    if (typeof saved.drawColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(saved.drawColor)) {
      prefs.drawColor = saved.drawColor;
    }
  }
} catch {}

function savePrefs() {
  try { localStorage.setItem(prefsKey, JSON.stringify(prefs)); } catch {}
}

const nicknameInput = $('nickname');
let startMuted=true, startDeaf=false;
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
if (isIosBrowser && !window.iosApp?.isNativeIos && $('iosPwaHint')) {
  $('iosPwaHint').hidden = false;
}

let room = null;
let busy = false;
let wants = 'none';
let shown = null;
let rendering = null;
let multiAudioTarget = null;
let currentStreamList = [];
const multiPlaying = new Map();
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
const WATCHER_UID_BASE = 100000000;
const isViewerShadowUid = uid => Number(uid) >= WATCHER_UID_BASE;
const isWatcherUid = isViewerShadowUid;
const isNativeAgoraVoice = r => Boolean(window.iosApp?.hasNativeVoice && r?.engine === 'agora');
const isIgnoredRemoteUid = (r, uid) => isViewerShadowUid(uid) || (isNativeAgoraVoice(r) && Number(uid) === Number(r?.uid));
const nativeSpeakingHoldUntil = new Map();

function createNativeMicStub(initialMuted = false) {
  const stub = {
    _native: true,
    muted: Boolean(initialMuted),
    async setMuted(m) {
      stub.muted = Boolean(m);
      try { window.iosApp?.voiceSetMute?.(stub.muted); } catch {}
    },
    setVolume(v) {
      try { window.iosApp?.voiceSetMicGain?.(Math.max(0, Math.min(200, Number(v) || 0))); } catch {}
    },
    getVolumeLevel() { return 0; },
    close() {
      stub.muted = true;
      try { window.iosApp?.voiceSetMute?.(true); } catch {}
    },
  };
  return stub;
}

function collectAllNativeVoiceUids(r) {
  const uids = new Set();
  if (!r) return uids;
  for (const uid of (r.knownMembers || [])) uids.add(Number(uid));
  for (const uid of (r.memberVolumes?.keys?.() || [])) uids.add(Number(uid));
  for (const uid of spatialMultipliers.keys()) uids.add(Number(uid));
  for (const u of (r.client?.remoteUsers || [])) {
    const uid = Number(u.uid);
    if (Number.isFinite(uid) && uid > 0 && !isScreen(uid) && !isIgnoredRemoteUid(r, uid)) uids.add(uid);
  }
  uids.delete(Number(r.uid));
  return uids;
}

async function joinAgoraWithHybridSupport(r, client, voiceTicket) {
  if (!isNativeAgoraVoice(r)) {
    await client.join(voiceTicket.appId, voiceTicket.channel, voiceTicket.token, voiceTicket.uid);
    return;
  }
  const userVolumes = {};
  for (const uid of collectAllNativeVoiceUids(r)) {
    if (Number.isFinite(uid) && uid > 0) userVolumes[String(uid)] = effectiveVoiceVolume(r, uid);
  }
  window.iosApp.voiceJoin({
    appId: voiceTicket.appId,
    channel: voiceTicket.channel,
    token: voiceTicket.token,
    uid: Number(voiceTicket.uid),
    muted: true,
    deafened: Boolean(r.deafened || r.serverDeafened),
    micGain: Math.max(0, Math.min(200, Number(prefs.micGain ?? 100))),
    userVolumes,
  });
  const watchTkt = await api('ticket', { watchOnly: true }, r.session);
  if (room !== r) return;
  await client.join(watchTkt.appId, watchTkt.channel, watchTkt.token, watchTkt.uid);
}

window.addEventListener('tide:native-voice', e => {
  const detail = e?.detail;
  const r = room;
  if (!detail || !r?.joined || !isNativeAgoraVoice(r)) return;
  if (detail.type === 'volume-indication' && Array.isArray(detail.speakers)) {
    const now = Date.now();
    for (const s of detail.speakers) {
      const uid = Number(s?.uid);
      const lvl = Number(s?.level) || 0;
      if (!Number.isFinite(uid) || uid <= 0 || isScreen(uid) || isWatcherUid(uid)) continue;
      if (lvl >= 0.08) nativeSpeakingHoldUntil.set(uid, now + NATIVE_SPEAKING_HOLD_MS);
    }
  } else if (detail.type === 'user-joined') {
    const uid = Number(detail.uid);
    if (Number.isFinite(uid) && uid > 0 && !isScreen(uid) && !isWatcherUid(uid)) {
      try { window.iosApp.voiceSetUserVolume(uid, effectiveVoiceVolume(r, uid)); } catch {}
    }
  } else if (detail.type === 'token-will-expire' || detail.type === 'token-did-expire' || detail.type === 'connection-lost') {
    const epoch = r.voiceEpoch || 0;
    const isRejoin = detail.type !== 'token-will-expire';
    const attemptRenew = (retryLeft) => {
      api('ticket', { screen: false }, r.session).then(tkt => {
        if (room !== r || !r.joined || (r.voiceEpoch || 0) !== epoch || !isNativeAgoraVoice(r)) return;
        if (isRejoin) {
          const userVolumes = {};
          for (const uid of collectAllNativeVoiceUids(r)) {
            if (Number.isFinite(uid) && uid > 0) userVolumes[String(uid)] = effectiveVoiceVolume(r, uid);
          }
          window.iosApp.voiceJoin({
            appId: tkt.appId,
            channel: tkt.channel,
            token: tkt.token,
            uid: Number(tkt.uid),
            muted: !r.mic || Boolean(r.mic.muted) || Boolean(r.serverMuted),
            deafened: Boolean(r.deafened || r.serverDeafened),
            micGain: Math.max(0, Math.min(200, Number(prefs.micGain ?? 100))),
            userVolumes,
          });
        } else {
          window.iosApp.voiceRenewToken(tkt.token);
        }
      }).catch(() => {
        if (retryLeft > 0 && room === r && r.joined && (r.voiceEpoch || 0) === epoch) {
          setTimeout(() => attemptRenew(retryLeft - 1), 2500);
        }
      });
    };
    attemptRenew(2);
  }
});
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
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), 15000) : null;
  let res;
  try {
    res = await fetch('/api/' + endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(data),
      signal: ctrl?.signal,
    });
  } catch (e) {
    if (e?.name === 'AbortError') throw Object.assign(new Error(t('errRoomRequest')), { i18nKey: 'errRoomRequest' });
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
  const raw = await res.text();
  let value = {};
  if (raw) {
    try { value = JSON.parse(raw); } catch {}
  }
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
  if (isAudioReadError(e)) return t(e?._isScreenShare ? 'errScreenAudioRead' : 'errAudioRead');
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
    return Boolean(hostPinInput?.value.trim());
  }
  return Boolean(currentJoinInvite());
}

function setEntryMode(mode) {
  const form=$('joinForm'), oldHeight=form.offsetHeight;
  const changed=mode!==entryMode;
  form.classList.toggle('createA',mode==='create');
  if(changed) requestAnimationFrame(()=>{
    const h=form.offsetHeight;
    if(!oldHeight||!h||matchMedia('(prefers-reduced-motion:reduce)').matches)return;
    if(h!==oldHeight)form.animate([{height:oldHeight+'px',overflow:'clip'},{height:h+'px',overflow:'clip'}],{duration:200,easing:'ease-out'});
    form.querySelector('.swapZone').animate([{opacity:0,transform:'translateY(4px)'},{opacity:1,transform:'none'}],{duration:170})
  });
  entryMode = mode === 'create' ? 'create' : 'join';
  if ($('modeJoinBtn')) $('modeJoinBtn').setAttribute('aria-selected', String(entryMode === 'join'));
  if ($('modeCreateBtn')) $('modeCreateBtn').setAttribute('aria-selected', String(entryMode === 'create'));
  if ($('codeFieldWrap')) $('codeFieldWrap').hidden = entryMode !== 'join' || Boolean(legacyInvite);
  if ($('pinFieldWrap')) $('pinFieldWrap').hidden = entryMode !== 'create';
  // Route picker only matters when creating a room (keeps the join card compact).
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

function renderCreateEnginePicker() {
  const picker = $('createEnginePicker');
  if (!picker) return;
  for (const btn of picker.querySelectorAll('.engine-opt[data-engine]')) {
    const active = btn.dataset.engine === selectedCreateEngine;
    btn.setAttribute('aria-checked', String(active));
  }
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

function isRoomHost(r) {
  return Boolean(r?.roomCode && Number(r.member) === Number(r.hostMember || 1));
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
  renderNetwork(r);
  const repair = $('reconnectVoice');
  if (repair) repair.disabled = busy || Boolean(r.switchingEngine || r.retryEngine || r.leaving || r.rebuildingMic);
  const eng = r.engine || 'cf';
  wrap.dataset.engine = eng;
  if ($('roomEngineBadge')) {
    const compact = window.innerWidth <= 740;
    $('roomEngineBadge').textContent = compact
      ? (eng === 'p2p' ? 'P2P' : eng === 'agora' ? t('engineAgoraShort') : 'SFU')
      : engineShortLabel(eng);
  }
  const isHost = isRoomHost(r);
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
    $('lockRoomBtn').hidden = !isRoomHost(r);
    $('lockRoomBtn').textContent = t(locked ? 'unlockRoomBtn' : 'lockRoomBtn');
    $('lockRoomBtn').setAttribute('aria-pressed', String(locked));
  }
  if ($('closeRoomBtn')) $('closeRoomBtn').hidden = !isRoomHost(r);
}

let screenMuted = false;
let lastScreenVol = 100;

const spatialMultipliers = new Map();
function effectiveVoiceVolume(r, uid) {
  if (r.deafened || r.serverDeafened) return 0;
  const base = r.memberVolumes.get(Number(uid)) ?? 100;
  const master = Math.max(0, Math.min(100, Number(prefs.outputGain ?? 100))) / 100;
  const sp = spatialMultipliers.get(Number(uid)) ?? 1;
  return Math.round(base * master * sp);
}

function effectiveScreenVolume() {
  if (room?.deafened || room?.serverDeafened || screenMuted) return 0;
  const master = Math.max(0, Math.min(100, Number(prefs.outputGain ?? 100))) / 100;
  return Math.round(Number($('screenVol').value) * master);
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
  if (isNativeAgoraVoice(r)) {
    try { window.iosApp.voiceSetDeafen(Boolean(r.deafened || r.serverDeafened)); } catch {}
    for (const uid of collectAllNativeVoiceUids(r)) {
      if (Number.isFinite(uid) && uid > 0) {
        try { window.iosApp.voiceSetUserVolume(uid, effectiveVoiceVolume(r, uid)); } catch {}
      }
    }
  }
  for (const u of (r.client?.remoteUsers || [])) {
    if (ownsScreen(r, u.uid) || isIgnoredRemoteUid(r, u.uid) || !u.audioTrack) continue;
    if (isScreen(u.uid)) {
      u.audioTrack.setVolume(screenVol);
    } else if (!isNativeAgoraVoice(r)) {
      u.audioTrack.setVolume(effectiveVoiceVolume(r, u.uid));
    }
  }
  vibeMod?.onDeafenChanged?.();
}

let drawerOpen = window.innerWidth >= 960;
let drawerTab = 'members'; // 'members' | 'chat'
let drawerCloseTimer = null;
const detailsCloseTimers = new WeakMap();
const prefersReducedMotion = () => Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);

function cancelDetailsClose(el) {
  const timer = el ? detailsCloseTimers.get(el) : null;
  if (timer) {
    clearTimeout(timer);
    detailsCloseTimers.delete(el);
  }
  if (el?.dataset?.closing) delete el.dataset.closing;
}

function closeDetailsPopover(el, immediate = false) {
  if (!el) return;
  if (immediate || prefersReducedMotion() || !el.open) {
    cancelDetailsClose(el);
    el.open = false;
    return;
  }
  if (el.dataset.closing === 'true') return;
  el.dataset.closing = 'true';
  const prev = detailsCloseTimers.get(el);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    detailsCloseTimers.delete(el);
    if (el.dataset.closing === 'true') {
      delete el.dataset.closing;
      el.open = false;
    }
  }, 180);
  detailsCloseTimers.set(el, timer);
}

function bindDetailsCloseAnimation(el, popoverSelector) {
  const summary = el?.querySelector('summary');
  if (!el || !summary) return;
  summary.addEventListener('click', e => {
    if (el.dataset.closing === 'true') {
      e.preventDefault();
      cancelDetailsClose(el);
      const pop = popoverSelector ? el.querySelector(popoverSelector) : null;
      if (pop) {
        pop.style.setProperty('animation', 'none', 'important');
        void pop.offsetWidth;
        pop.style.removeProperty('animation');
      }
      return;
    }
    if (el.open) {
      e.preventDefault();
      closeDetailsPopover(el);
    }
  });
}

const AVATAR_PRESETS = [
  { id: 'preset:pink', circleSrc: '/avatars/star-pink.webp', popSrc: '/avatars/star-pink.webp', bg: '#382236', accent: '#f472b6', label: '粉髮雙馬尾' },
  { id: 'preset:purple', circleSrc: '/avatars/star-purple.webp', popSrc: '/avatars/star-purple.webp', bg: '#292045', accent: '#a78bfa', label: '紫髮貓耳' },
  { id: 'preset:blue', circleSrc: '/avatars/star-blue.webp', popSrc: '/avatars/star-blue.webp', bg: '#1b314a', accent: '#38bdf8', label: '藍髮耳機' },
  { id: 'preset:mint', circleSrc: '/avatars/star-mint.webp', popSrc: '/avatars/star-mint.webp', bg: '#183631', accent: '#34d399', label: '水母泡泡' },
  { id: 'preset:peach', circleSrc: '/avatars/star-peach.webp', popSrc: '/avatars/star-peach.webp', bg: '#3c291f', accent: '#fbbf24', label: '金髮鯛魚燒' },
  { id: 'preset:red', circleSrc: '/avatars/star-red.webp', popSrc: '/avatars/star-red.webp', bg: '#401e29', accent: '#fb7185', label: '櫻桃糖' },
  { id: 'preset:indigo', circleSrc: '/avatars/star-indigo.webp', popSrc: '/avatars/star-indigo.webp', bg: '#1b2347', accent: '#818cf8', label: '深藍高馬尾' },
  { id: 'preset:sage', circleSrc: '/avatars/star-sage.webp', popSrc: '/avatars/star-sage.webp', bg: '#203320', accent: '#84cc16', label: '星月書房' },
  { id: 'preset:berry', circleSrc: '/avatars/star-berry.webp', popSrc: '/avatars/star-berry.webp', bg: '#3b1b32', accent: '#e879f9', label: '櫻花和服' },
  { id: 'preset:lemon', circleSrc: '/avatars/star-lemon.webp', popSrc: '/avatars/star-lemon.webp', bg: '#3a3519', accent: '#fde047', label: '耳麥小犬' },
  { id: 'preset:coral', circleSrc: '/avatars/star-coral.webp', popSrc: '/avatars/star-coral.webp', bg: '#3e231c', accent: '#fb923c', label: '橘子雙丸子' },
  { id: 'preset:silver', circleSrc: '/avatars/star-silver.webp', popSrc: '/avatars/star-silver.webp', bg: '#232c38', accent: '#e2e8f0', label: '白髮抱兔' },
  { id: 'preset:starcat', circleSrc: '/avatars/star-starcat.webp', popSrc: '/avatars/star-starcat.webp', bg: '#382236', accent: '#f472b6', label: '金眼呆貓' },
  { id: 'preset:sleepy', circleSrc: '/avatars/star-sleepy.webp', popSrc: '/avatars/star-sleepy.webp', bg: '#1b314a', accent: '#93c5fd', label: '睏睏金毛' },
  { id: 'preset:mist', circleSrc: '/avatars/star-mist.webp', popSrc: '/avatars/star-mist.webp', bg: '#1b314a', accent: '#93c5fd', label: '銀髮微笑' },
  { id: 'preset:bonnet', circleSrc: '/avatars/star-bonnet.webp', popSrc: '/avatars/star-bonnet.webp', bg: '#1b314a', accent: '#93c5fd', label: '金髮白帽' },
  { id: 'preset:phrolova-q', circleSrc: '/avatars/star-phrolova-q.webp', popSrc: '/avatars/star-phrolova-q.webp', bg: '#1b314a', accent: '#93c5fd', label: '弗洛洛 Q 版' },
  { id: 'preset:phrolova', circleSrc: '/avatars/star-phrolova.webp', popSrc: '/avatars/star-phrolova.webp', bg: '#1b314a', accent: '#93c5fd', label: '弗洛洛' },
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
  const savedAv = localStorage.getItem(avatarKey);
  const savedBg = localStorage.getItem(avatarBgKey) || '';
  if(avatarPresetMap.has(savedAv)){selectedAvatar=savedAv;selectedAvatarBg=avatarPresetMap.get(savedAv).bg;}else if (savedAv && savedAv.startsWith('data:image/')) {
    selectedAvatar = savedAv;
    selectedAvatarBg = savedBg || customAvatarBg || '#24233b';
  } else if (savedAv === null && customAvatar && customAvatar.startsWith('data:image/')) {
    selectedAvatar = customAvatar;
    selectedAvatarBg = customAvatarBg || '#24233b';
  }
} catch {}

function saveSelectedAvatar(av, bg) {
  selectedAvatar = av;
  selectedAvatarBg = bg;
  try {
    localStorage.setItem(avatarKey, av);
    if (bg) localStorage.setItem(avatarBgKey, bg);
    else localStorage.removeItem(avatarBgKey);
  } catch {}
}

function resolveAvatar(avatarVal, bgVal, fallbackName) {
  const initial = (fallbackName || '?').slice(0, 1).toUpperCase();
  const safeBg = typeof bgVal === 'string' && /^#[0-9a-f]{6}$/i.test(bgVal.trim()) ? bgVal.trim() : '';
  if (avatarVal && avatarPresetMap.has(avatarVal)) {
    const p = avatarPresetMap.get(avatarVal);
    return { circleSrc: p.circleSrc, popSrc: p.popSrc, isPop: true, bg: safeBg || p.bg, accent: p.accent, initial };
  }
  if (typeof avatarVal === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,/i.test(avatarVal)) {
    return { circleSrc: avatarVal, popSrc: avatarVal, isPop: false, bg: safeBg || '#24233b', accent: '#a78bfa', initial };
  }
  const p = pickDefaultPreset(fallbackName);
  return { circleSrc: p.circleSrc, popSrc: p.popSrc, isPop: true, bg: safeBg || p.bg, accent: p.accent, initial };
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

  const isRandom = !selectedAvatar;
  const avatar = isRandom ? null : resolveAvatar(selectedAvatar, selectedAvatarBg, nick);
  card.style.setProperty('--card-bg', avatar?.bg || '#1c1d38');
  card.style.setProperty('--card-accent', avatar?.accent || '#8b74ff');
  avWrap.classList.toggle('is-gem', isRandom);
  let img = avWrap.querySelector('img');
  if (!img) {
    img = document.createElement('img');
    avWrap.replaceChildren(img);
  }
  img.src = avatar?.popSrc || '/gem.svg';
  img.alt = isRandom ? t('avatarDefault') : nick;
  const status = $('lobbyAvatarStatus');
  const message = isRandom ? t('avatarRandomOnJoin') : '';
  if (status && status.textContent !== message) status.textContent = message;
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
  gemBtn.setAttribute('aria-checked', String(!selectedAvatar));
  gemBtn.title = t('avatarRandomOnJoin');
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
  for(const p of AVATAR_PRESETS){
    const b=document.createElement('button'),img=new Image();
    b.type='button';b.className='avatar-opt';b.title=p.label;b.setAttribute('aria-checked',String(selectedAvatar===p.id));
    img.src=p.circleSrc;img.alt=p.label;b.append(img);
    b.onclick=()=>{saveSelectedAvatar(p.id,p.bg);renderAvatarPicker()};nodes.push(b)
  }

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
  const hasStream = Boolean(joined && shown);
  document.body.dataset.joined = String(joined);
  document.body.dataset.hasStream = String(hasStream);

  const lobbyPage = $('entryA');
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
  if ($('topSpacesWrap')) {
    $('topSpacesWrap').hidden = !joined;
    if (!joined) {
      if ($('topSpacesPopover')) $('topSpacesPopover').hidden = true;
      $('topSpacesBtn')?.setAttribute('aria-expanded', 'false');
    }
  }
  if ($('topVibeWrap')) {
    $('topVibeWrap').hidden = !joined;
    if (!joined) {
      if ($('topVibePopover')) $('topVibePopover').hidden = true;
      $('topVibeBtn')?.setAttribute('aria-expanded', 'false');
    }
  }
  if ($('topMoreWrap')) {
    $('topMoreWrap').hidden = !joined;
    if (!joined) {
      if ($('topMorePopover')) $('topMorePopover').hidden = true;
      $('topMoreBtn')?.setAttribute('aria-expanded', 'false');
    }
  }
  if (!joined && typeof setStageToolsOpen === 'function') setStageToolsOpen(false);

  if (rightDrawer) {
    if (!joined) {
      if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
      delete rightDrawer.dataset.closing;
      rightDrawer.hidden = true;
    } else if (drawerOpen) {
      if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
      const wasClosing = rightDrawer.dataset.closing === 'true';
      delete rightDrawer.dataset.closing;
      rightDrawer.hidden = false;
      if (wasClosing) {
        rightDrawer.style.setProperty('animation', 'none', 'important');
        void rightDrawer.offsetWidth;
        rightDrawer.style.removeProperty('animation');
      }
    } else if (!rightDrawer.hidden) {
      if (prefersReducedMotion()) {
        if (drawerCloseTimer) { clearTimeout(drawerCloseTimer); drawerCloseTimer = null; }
        delete rightDrawer.dataset.closing;
        rightDrawer.hidden = true;
      } else if (rightDrawer.dataset.closing !== 'true') {
        rightDrawer.dataset.closing = 'true';
        if (drawerCloseTimer) clearTimeout(drawerCloseTimer);
        drawerCloseTimer = setTimeout(() => {
          drawerCloseTimer = null;
          if (rightDrawer.dataset.closing === 'true') {
            delete rightDrawer.dataset.closing;
            rightDrawer.hidden = true;
          }
        }, 210);
      }
    }
  }
  if (membersPane) membersPane.hidden = drawerTab !== 'members';
  if (drawerChatSlot) drawerChatSlot.hidden = drawerTab !== 'chat';
  if (joined) queueChatPaint(room);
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
  let label;
  if (h && fpsVal) {
    label = `${h}p · ${Math.round(fpsVal)} FPS`;
  } else if (shown === 'mine' || room?.screen) {
    const p = shareProfiles[shareQuality] || shareProfiles['720p60'];
    label = `${p.height}p · ${p.fps} FPS`;
  } else {
    label = 'LIVE';
  }
  if (spec.textContent !== label) spec.textContent = label;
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
  $('optAdaptiveVideo').disabled = uiBusy;
  $('optModeSelect').disabled = uiBusy;
  $('leave').disabled = uiBusy;
  $('mic').disabled = !joined || uiBusy || Boolean(r?.voiceRepairFailed);
  $('deafen').disabled = !joined || uiBusy;
  if ($('micMenuBtn')) $('micMenuBtn').disabled = !joined || uiBusy;
  if ($('deafenMenuBtn')) $('deafenMenuBtn').disabled = !joined || uiBusy;
  $('share').hidden = !canShare;
  $('share').disabled = !joined || uiBusy || !canShare || Boolean(r?.voiceRepairFailed);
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
    settingsShareQualitySelect.disabled = !canShare || uiBusy;
    settingsShareQualitySelect.value = shareQuality;
  }
  updateScreenMuteUI();
  $('mic').setAttribute('aria-pressed', String(Boolean(r?.mic)));
  $('mic').dataset.serverLocked = String(Boolean(r?.serverMuted));
  $('mic').title = r?.serverMuted ? t('serverMutedTitle') : (r?.mic ? t('micCloseTitle') : t('micOpenTitle'));
  $('micPairWrap')?.classList.toggle('is-off', !r?.mic || Boolean(r?.serverMuted));
  $('deafen').setAttribute('aria-pressed', String(Boolean(r?.deafened || r?.serverDeafened)));
  $('deafen').dataset.serverLocked = String(Boolean(r?.serverDeafened));
  $('deafen').title = r?.serverDeafened ? t('serverDeafenedTitle') : (r?.deafened ? t('deafenOnTitle') : t('deafenOffTitle'));
  $('deafenPairWrap')?.classList.toggle('is-off', Boolean(r?.deafened || r?.serverDeafened));
  $('share').setAttribute('aria-pressed', String(Boolean(r?.screen)));
  $('share').title = !canShare ? t('shareDesktopOnlyTitle') : (r?.screen ? t('shareSwitchTitle') : t('shareStartTitle'));
  updateStreamViewersUI(r);
}

const isDesktopViewerNoticeSupported = () => !window.iosApp?.isNativeIos && !isIosBrowser && canShare;

function closeStreamViewersPop() {
  const pop = $('streamViewersPop');
  const btn = $('streamViewersBtn');
  if (pop) pop.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function updateStreamViewersUI(r, { playDiffSfx = false } = {}) {
  const bar = $('streamViewersBar');
  const btn = $('streamViewersBtn');
  const avWrap = $('streamViewersAvatars');
  const label = $('streamViewersLabel');
  const countEl = $('streamViewersPopCount');
  const listEl = $('streamViewersList');
  if (!bar) return;

  if (!r?.joined || !r.screen || !isDesktopViewerNoticeSupported()) {
    bar.hidden = true;
    closeStreamViewersPop();
    if (r?.myStreamViewers) r.myStreamViewers.clear();
    return;
  }

  const myScreenUid = r.uid + 1;
  const nextSet = new Set();
  if (r.watchers instanceof Map) {
    for (const [uid, target] of r.watchers.entries()) {
      if (uid !== r.uid && target === myScreenUid) nextSet.add(uid);
    }
  }

  if (playDiffSfx && r.myStreamViewers instanceof Set) {
    let anyJoined = false;
    let anyLeft = false;
    for (const uid of nextSet) {
      if (!r.myStreamViewers.has(uid)) { anyJoined = true; break; }
    }
    for (const uid of r.myStreamViewers) {
      if (!nextSet.has(uid)) { anyLeft = true; break; }
    }
    if (anyJoined) sfx.viewerJoin();
    else if (anyLeft) sfx.viewerLeave();
  }
  r.myStreamViewers = nextSet;

  const viewerUids = [...nextSet];
  const n = viewerUids.length;
  bar.hidden = false;
  if (btn) btn.dataset.hasViewers = String(n > 0);
  if (label) {
    const livePrefix = t('streamViewersLive');
    const countTxt = n > 0 ? t('streamViewersCount', { n }) : t('streamViewersZero');
    label.textContent = `${livePrefix} · ${countTxt}`;
  }
  if (countEl) countEl.textContent = String(n);

  if (avWrap) {
    const miniNodes = viewerUids.slice(0, 3).map(uid => {
      const nick = displayName(r, uid);
      const prof = r.profiles?.get(uid);
      const av = resolveAvatar(prof?.avatar, prof?.bg, nick);
      const chip = document.createElement('span');
      chip.className = 'sv-av';
      if (av.bg) chip.style.background = av.bg;
      if (av.circleSrc) {
        const img = document.createElement('img');
        img.src = av.circleSrc;
        img.alt = '';
        chip.appendChild(img);
      } else {
        chip.textContent = av.initial;
      }
      return chip;
    });
    avWrap.replaceChildren(...miniNodes);
  }

  if (listEl) {
    if (n === 0) {
      const empty = document.createElement('p');
      empty.className = 'sv-pop-empty';
      empty.textContent = t('streamViewersEmpty');
      listEl.replaceChildren(empty);
    } else {
      const rows = viewerUids.map(uid => {
        const nick = displayName(r, uid);
        const prof = r.profiles?.get(uid);
        const av = resolveAvatar(prof?.avatar, prof?.bg, nick);
        const row = document.createElement('div');
        row.className = 'sv-pop-row';
        const avEl = document.createElement('span');
        avEl.className = 'sv-pop-av';
        if (av.bg) avEl.style.background = av.bg;
        if (av.circleSrc) {
          const img = document.createElement('img');
          img.src = av.circleSrc;
          img.alt = nick;
          avEl.appendChild(img);
        } else {
          avEl.textContent = av.initial;
        }
        const nameEl = document.createElement('span');
        nameEl.className = 'sv-pop-name';
        nameEl.textContent = nick;
        row.append(avEl, nameEl);
        return row;
      });
      listEl.replaceChildren(...rows);
    }
  }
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
      const nextSM = Boolean(prof.serverMuted);
      const nextSD = Boolean(prof.serverDeafened);
      if (
        !prev || prev.avatar !== nextAv || prev.bg !== nextBg || prev.name !== (prof.name || '') ||
        Boolean(prev.serverMuted) !== nextSM || Boolean(prev.serverDeafened) !== nextSD
      ) {
        r.profiles.set(uid, {
          name: prof.name || r.names.get(uid) || '',
          avatar: nextAv,
          bg: nextBg,
          serverMuted: nextSM,
          serverDeafened: nextSD,
        });
        changed = true;
      }
      if (uid === Number(r.uid) && r.joined && (Boolean(r.serverMuted) !== nextSM || Boolean(r.serverDeafened) !== nextSD)) {
        applySelfModerationState(r, nextSM, nextSD, false);
      }
    }
  }
  return changed;
}

const MEMBER_PRUNE_GRACE_MS = 120_000;

function pruneDepartedMembersFromAuthoritativeRoster(r, membersObj, now = Date.now()) {
  if (!r || !membersObj || typeof membersObj !== 'object') return;
  if (!r.departedAt) r.departedAt = new Map();
  const liveUids = new Set([Number(r.uid)]);
  for (const uidStr of Object.keys(membersObj)) {
    const uid = Number(uidStr);
    if (Number.isFinite(uid) && uid > 0) liveUids.add(uid);
  }
  for (const uid of liveUids) r.departedAt.delete(uid);

  const tracked = new Set();
  for (const uid of (r.memberVolumes?.keys?.() || [])) tracked.add(Number(uid));
  for (const uid of (r.profiles?.keys?.() || [])) tracked.add(Number(uid));
  for (const uid of (r.names?.keys?.() || [])) tracked.add(Number(uid));
  for (const uid of r.departedAt.keys()) tracked.add(Number(uid));

  let chatReferencedUids = null;
  for (const uid of tracked) {
    if (!Number.isFinite(uid) || uid <= 0 || liveUids.has(uid)) continue;
    const firstMissing = r.departedAt.get(uid);
    if (!firstMissing) {
      r.departedAt.set(uid, now);
      continue;
    }
    if (now - firstMissing < MEMBER_PRUNE_GRACE_MS) continue;
    r.departedAt.delete(uid);
    r.memberVolumes?.delete(uid);
    memberLastVolumes.delete(uid);
    if (!chatReferencedUids) {
      chatReferencedUids = new Set();
      for (const m of (r.chat?.messages || [])) {
        const mu = Number(m?.uid);
        if (Number.isFinite(mu) && mu > 0) chatReferencedUids.add(mu);
      }
    }
    // Keep historical sender profiles/names while still referenced in chat history so avatars stay intact.
    if (!chatReferencedUids.has(uid)) {
      r.profiles?.delete(uid);
      r.names?.delete(uid);
    }
  }
}

async function refreshMembers(r) {
  if (room !== r || !r.joined || r.leaving) return;
  if (r.fetchingMembers) {
    // Queue one follow-up fetch so 3-4 simultaneous joins/switches never drop member #3/#4's profile or engine sync.
    r.needRefreshMembers = true;
    return;
  }
  r.fetchingMembers = true;
  r.needRefreshMembers = false;
  try {
    const epoch = r.engineEpoch;
    const moderationEpoch = r.moderationEpoch;
    const data = await api('members', {}, r.session);
    if (room === r && Number.isFinite(Number(data.hostMember)) && Number(r.hostMember || 1) !== Number(data.hostMember)) {
      r.hostMember = Number(data.hostMember);
      updateRoomEngineUI(r);
      updateRoomInviteBadge(r);
      roster(r);
    }
    if (room === r && typeof data.locked === 'boolean' && Boolean(r.locked) !== data.locked) {
      r.locked = data.locked;
      updateRoomInviteBadge(r);
    }
    if (room === r && epoch === r.engineEpoch && typeof data.engine === 'string' && VALID_ENGINES.includes(data.engine) && r.engine !== data.engine && !r.switchingEngine) {
      applyEngineSwitch(r, data.engine).catch(() => {});
    }
    if (room === r && moderationEpoch !== r.moderationEpoch) {
      r.needRefreshMembers = true;
    } else if (room === r) {
      const namesChanged = syncNamesFromMap(r, data.members, data.profiles);
      if (data.members && typeof data.members === 'object') {
        pruneDepartedMembersFromAuthoritativeRoster(r, data.members);
      }
      if (namesChanged) {
        roster(r);
        sources(r);
      }
    }
  } catch (err) {
    if (err?.serverCode === 'SESSION_EXPIRED' && room === r && r.joined) {
      handleSessionExpired(r);
    }
  } finally {
    r.fetchingMembers = false;
    if (room === r && r.joined && r.needRefreshMembers) {
      r.needRefreshMembers = false;
      refreshMembers(r);
    }
  }
}

function pushDesktopOverlay(r) {
  if (!desktopApp?.updateOverlay) return;
  if (!r?.joined || !prefs.overlay) {
    if (r) r.overlayMembers = null;
    desktopApp.updateOverlay({ enabled: Boolean(prefs.overlay), joined: false, members: [] });
    return;
  }
  const remotes = r.client?.remoteUsers || [];
  const shares = new Set(remotes.filter(u => isScreen(u.uid) && u.hasVideo).map(u => Number(u.uid)));
  const remoteMembers = remotes.filter(u => !isScreen(u.uid) && !isIgnoredRemoteUid(r, u.uid));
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
      speaking: m.mic && !prof?.serverMuted && r.speaking.has(m.uid),
      sharing: m.sharing,
      watchingMe,
    };
  });
  const prev = r.overlayMembers;
  if (prev?.length === members.length && members.every((m, i) =>
    Object.keys(m).every(key => prev[i][key] === m[key]))) return;
  r.overlayMembers = members;
  desktopApp.updateOverlay({ enabled: true, joined: true, members });
}

function updateSpeakingUI(r, notifyOverlay = true) {
  if (!r?.joined) return;
  // roster() already indexes rows, badges and voice cards by numeric uid.
  for (const [uid, view] of r.memberViews || []) {
    const { row, card, micBadge } = view;
    const muted = r.profiles?.get(uid)?.serverMuted;
    const speaking = r.speaking.has(uid) && !muted;
    if (card) {
      const active = card.dataset.mic === 'true' && speaking;
      if (card.hasAttribute('data-speaking') !== active) card.toggleAttribute('data-speaking', active);
    }
    if (!row) continue;
    const micOn = row.dataset.mic === 'true';
    const active = micOn && speaking;
    if (row.hasAttribute('data-speaking') === active) continue;
    row.toggleAttribute('data-speaking', active);
    if (micBadge) {
      micBadge.toggleAttribute('data-speaking', active);
      const label = muted ? t('serverMutedBadge')
        : active ? t('memberSpeaking') : (micOn ? t('memberMicOn') : t('memberMicOff'));
      micBadge.title = label;
      micBadge.setAttribute('aria-label', label);
    }
  }
  if (notifyOverlay && prefs.overlay) pushDesktopOverlay(r);
}

let menuTargetUid = null;
let menuTargetNick = '';
const memberLastVolumes = new Map();

function closeMemberMenu() {
  menuTargetUid = null;
  menuTargetNick = '';
  const menu = $('memberMenu');
  if (menu) menu.hidden = true;
}

function updateMemberMenuUI(uid, vol) {
  const muted = vol === 0;
  $('memberMenuRange').value = String(vol);
  $('memberMenuValue').textContent = vol + '%';
  $('memberMenuMute').dataset.muted = String(muted);
  $('memberMenuIcon').setAttribute('href', muted ? '#i-volume-off' : '#i-volume');
  const hostBox = $('memberMenuHost');
  if (hostBox) {
    const r = room;
    const canMod = Boolean(r?.joined && isRoomHost(r) && Number(uid) !== Number(r.uid));
    hostBox.hidden = !canMod;
    if (canMod) {
      const prof = r.profiles?.get(Number(uid));
      const sm = Boolean(prof?.serverMuted);
      const sd = Boolean(prof?.serverDeafened);
      if ($('memberMenuServerMute')) $('memberMenuServerMute').setAttribute('aria-checked', String(sm));
      if ($('memberMenuServerDeafen')) $('memberMenuServerDeafen').setAttribute('aria-checked', String(sd));
    }
  }
}

function setMemberVolume(uid, nextVol) {
  const r = room;
  if (!r?.joined) return;
  const clamped = Math.max(0, Math.min(100, Number(nextVol) || 0));
  r.memberVolumes.set(uid, clamped);
  if (clamped > 0) memberLastVolumes.set(uid, clamped);
  updateMemberMenuUI(uid, clamped);
  if (isNativeAgoraVoice(r)) {
    try { window.iosApp.voiceSetUserVolume(uid, effectiveVoiceVolume(r, uid)); } catch {}
  }
  const remote = (r.client?.remoteUsers || []).find(u => Number(u.uid) === uid);
  if (remote?.audioTrack && !isNativeAgoraVoice(r)) {
    remote.audioTrack.setVolume(effectiveVoiceVolume(r, uid));
  }
}

function openMemberMenu(uid, memberNick, clientX, clientY) {
  const r = room;
  const menu = $('memberMenu');
  if (!r?.joined || !menu) return;
  menuTargetUid = uid;
  menuTargetNick = memberNick;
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

// Preserve focus, loaded avatars and speaking effects for unchanged members.
// Cache only the current room's rows and cards. Compare avatar strings directly
// so custom data URLs need not be copied into serialized cache keys.
function prepareMemberViews(r, members) {
  const previous = r.memberViews;
  const next = new Map();
  const host = isRoomHost(r);
  for (const member of members) {
    const uid = member.uid;
    const profile = r.profiles?.get(uid);
    const presence = memberPresenceMap.get(uid);
    const fields = [document.documentElement.lang, displayName(r, uid), profile?.avatar, profile?.bg,
      profile?.serverMuted, profile?.serverDeafened, presence?.game, presence?.afk,
      member.self, member.mic, member.sharing, host,
      member.sharing && shown === (member.self ? 'mine' : String(uid + 1))];
    const old = previous?.get(uid);
    next.set(uid, old && fields.every((value, i) => old.fields[i] === value) ? old : { fields });
  }
  r.memberViews = next;
}

function syncChildNodes(container, nodes) {
  const desired = new Set(nodes);
  for (const node of Array.from(container.children)) {
    if (!desired.has(node)) node.remove();
  }
  for (let i = 0; i < nodes.length; i++) {
    const current = container.children[i];
    if (current !== nodes[i]) container.insertBefore(nodes[i], current || null);
  }
}

function renderVoiceGrid(r, members) {
  const grid = $('voiceGrid');
  if (!grid) return;
  if (!r?.joined || !members.length) {
    grid.replaceChildren();
    return;
  }
  const countKey = members.length === 1 ? '1' : (members.length === 2 ? '2' : (members.length <= 4 ? '4' : (members.length <= 6 ? '6' : 'many')));
  if (grid.dataset.count !== countKey) grid.dataset.count = countKey;

  const cards = members.map(member => {
    const view = r.memberViews.get(member.uid);
    if (view.card) return view.card;
    const memberNick = displayName(r, member.uid);
    const prof = r.profiles?.get(member.uid);
    const av = resolveAvatar(prof?.avatar, prof?.bg, memberNick);
    const isSpeaking = member.mic && !r.profiles?.get(member.uid)?.serverMuted && r.speaking.has(member.uid);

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
    const isServerMuted = Boolean(prof?.serverMuted);
    const isServerDeafened = Boolean(prof?.serverDeafened);
    if (!member.mic || isServerMuted) {
      const mutedIcon = document.createElement('span');
      mutedIcon.className = 'dc-voice-muted-ic' + (isServerMuted ? ' is-server-mod' : '');
      if (isServerMuted) mutedIcon.title = t('serverMutedBadge');
      mutedIcon.appendChild(createSvgIcon('i-mic-off'));
      badge.appendChild(mutedIcon);
    }
    if (isServerDeafened) {
      const deafIcon = document.createElement('span');
      deafIcon.className = 'dc-voice-muted-ic is-server-mod';
      deafIcon.title = t('serverDeafenedBadge');
      deafIcon.appendChild(createSvgIcon('i-headphones-off'));
      badge.appendChild(deafIcon);
    }
    const nameEl = document.createElement('span');
    nameEl.className = 'dc-voice-name';
    nameEl.textContent = memberNick + (member.self ? t('memberSelfSuffix') : '');
    badge.appendChild(nameEl);

    const pres = memberPresenceMap.get(member.uid);
    if (pres && (pres.game || pres.afk)) {
      const pEl = document.createElement('span');
      pEl.className = 'dc-voice-presence';
      pEl.textContent = pres.afk ? t('presenceAfk') : `🎮 ${pres.game}`;
      card.appendChild(pEl);
    }

    card.append(avatarRing, badge);

    if (member.sharing) {
      const targetId = member.self ? 'mine' : String(member.uid + 1);
      const liveBtn = document.createElement('button');
      liveBtn.type = 'button';
      liveBtn.className = 'dc-voice-live-btn';
      const dot = document.createElement('span');
      dot.className = 'dc-voice-live-dot';
      const txt = document.createElement('span');
      txt.textContent = member.self ? t('previewSelfBtn') : t('watchStreamBtn');
      liveBtn.append(dot, txt);
      liveBtn.addEventListener('pointerup', e => e.stopPropagation());
      liveBtn.onclick = e => {
        e.stopPropagation();
        selectWatchTarget(targetId);
      };
      card.appendChild(liveBtn);
    }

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
    view.card = card;
    return card;
  });
  syncChildNodes(grid, cards);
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

  const remotes = r.client?.remoteUsers || [];
  const shares = new Set(remotes.filter(u => isScreen(u.uid) && u.hasVideo).map(u => Number(u.uid)));
  const remoteMembers = remotes.filter(u => !isScreen(u.uid) && !isIgnoredRemoteUid(r, u.uid));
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

  const label = window.innerWidth <= 740 ? String(members.length) : t('memberCount', { n: members.length });
  if (count.textContent !== label) count.textContent = label;
  if (count.dataset.rawCount !== String(members.length)) count.dataset.rawCount = String(members.length);
  prepareMemberViews(r, members);
  const rows = members.map(member => {
    const view = r.memberViews.get(member.uid);
    if (view.row) return view.row;
    const item = document.createElement('li');
    item.className = 'member-item';
    item.dataset.uid = String(member.uid);
    item.dataset.mic = String(member.mic);
    if (!member.self) item.dataset.remote = 'true';
    const isSpeaking = member.mic && !r.profiles?.get(member.uid)?.serverMuted && r.speaking.has(member.uid);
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

    const isServerMuted = Boolean(prof?.serverMuted);
    const isServerDeafened = Boolean(prof?.serverDeafened);
    const micBadge = document.createElement('span');
    micBadge.className = 'member-mic' + (isServerMuted ? ' is-server-mod' : '');
    micBadge.dataset.mic = member.mic ? 'on' : 'off';
    micBadge.toggleAttribute('data-speaking', isSpeaking);
    const micLabel = isServerMuted
      ? t('serverMutedBadge')
      : (isSpeaking ? t('memberSpeaking') : (member.mic ? t('memberMicOn') : t('memberMicOff')));
    micBadge.title = micLabel;
    micBadge.setAttribute('aria-label', micLabel);
    micBadge.appendChild(createSvgIcon(member.mic ? 'i-mic' : 'i-mic-off'));

    nameWrap.append(miniAv, label, micBadge);
    if (isServerDeafened) {
      const deafBadge = document.createElement('span');
      deafBadge.className = 'member-mic member-mod-deafen is-server-mod';
      const deafLabel = t('serverDeafenedBadge');
      deafBadge.title = deafLabel;
      deafBadge.setAttribute('aria-label', deafLabel);
      deafBadge.appendChild(createSvgIcon('i-headphones-off'));
      nameWrap.appendChild(deafBadge);
    }

    const actions = document.createElement('div');
    actions.className = 'member-actions';

    if (member.sharing) {
      const targetId = member.self ? 'mine' : String(member.uid + 1);
      const isWatchingThis = shown === targetId;
      const watchBtn = document.createElement('button');
      watchBtn.type = 'button';
      watchBtn.className = 'member-watch-btn';
      watchBtn.dataset.watching = String(isWatchingThis);
      watchBtn.textContent = isWatchingThis
        ? t('watchingNowBtn')
        : (member.self ? t('previewSelfBtn') : t('watchStreamBtn'));
      watchBtn.addEventListener('pointerup', e => e.stopPropagation());
      watchBtn.onclick = e => {
        e.stopPropagation();
        selectWatchTarget(isWatchingThis ? 'none' : targetId);
      };
      actions.appendChild(watchBtn);
    }

    if (!member.self) {
      if (isRoomHost(r)) {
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
    view.row = item;
    view.micBadge = micBadge;
    return item;
  });
  syncChildNodes(people, rows);
  renderVoiceGrid(r, members);
  updateSpeakingUI(r, false);
  spacesMod?.onRosterChanged?.();
  updateStreamViewersUI(r);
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
  const zoomTxt = `${Number.isInteger(stageZoom) ? stageZoom : stageZoom.toFixed(1)}×`;
  if ($('stageZoomLabel')) {
    $('stageZoomLabel').textContent = zoomTxt;
  }
  if ($('osdZoomBtn')) {
    $('osdZoomBtn').textContent = zoomTxt;
    $('osdZoomBtn').setAttribute('aria-pressed', String(stageZoom > 1));
  }
  if ($('stageZoomBtn')) $('stageZoomBtn').setAttribute('aria-pressed', String(stageZoom > 1));
  invalidateStageDrawBox();
}

function syncDanmakuButtons() {
  const on = String(Boolean(prefs.danmaku));
  if ($('stageDanmakuBtn')) $('stageDanmakuBtn').setAttribute('aria-pressed', on);
  if ($('osdDanmakuBtn')) $('osdDanmakuBtn').setAttribute('aria-pressed', on);
}

function exitImmersiveMedia() {
  try {
    if (document.fullscreenElement && typeof document.exitFullscreen === 'function') {
      document.exitFullscreen().catch(() => {});
    }
  } catch {}
  try {
    if (document.pictureInPictureElement && typeof document.exitPictureInPicture === 'function') {
      document.exitPictureInPicture().catch(() => {});
    }
  } catch {}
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
  if (typeof window.iosApp?.saveImage === 'function') {
    try {
      const dataUrl = canvas.toDataURL('image/png');
      window.iosApp.saveImage(dataUrl, `startalk-shot-${Date.now()}.png`);
      noteKey('stageShotSaved');
      return;
    } catch {}
  }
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
  $('full').disabled = !track;
  if ($('stageFitBtn')) $('stageFitBtn').disabled = !track;
  if ($('stageZoomBtn')) $('stageZoomBtn').disabled = !track;
  if ($('stageShotBtn')) $('stageShotBtn').disabled = !track;
  spacesMod?.onStreamChanged?.(Boolean(track));
  if ($('stagePipBtn')) $('stagePipBtn').disabled = !track;
  if ($('stageDrawBtn')) {
    $('stageDrawBtn').disabled = !track;
    if (!track) setStageDrawMode(false);
  }
  clearStageDrawings();
  if ($('stageDanmakuLayer')) $('stageDanmakuLayer').replaceChildren();
  if ($('stageDanmakuBtn')) {
    $('stageDanmakuBtn').disabled = !track;
  }
  syncDanmakuButtons();
  applyStageTransform();
  renderRcUi(room);
}

function clearMultiVideoGrid() {
  for (const entry of multiPlaying.values()) {
    try { entry.track?.stop?.(); } catch {}
    try { entry.tileEl?.remove(); } catch {}
  }
  multiPlaying.clear();
  const grid = $('multiVideoGrid');
  if (grid) {
    grid.replaceChildren();
    grid.hidden = true;
  }
}

function syncMultiVideoGrid(r, list) {
  const grid = $('multiVideoGrid');
  if (!grid || !r?.joined) return;
  const ids = list.slice(0, 4);
  if ($('video')) $('video').hidden = true;
  grid.hidden = false;
  grid.dataset.count = String(ids.length);
  $('stage').toggleAttribute('data-playing', ids.length > 0);
  $('full').disabled = ids.length === 0;
  spacesMod?.onStreamChanged?.(ids.length > 0);

  for (const [id, entry] of Array.from(multiPlaying.entries())) {
    if (!ids.includes(id)) {
      try { entry.track?.stop?.(); } catch {}
      try { entry.tileEl?.remove(); } catch {}
      multiPlaying.delete(id);
    }
  }

  for (const id of ids) {
    const isMine = id === 'mine';
    const track = isMine
      ? r.screen?.video
      : (r.client?.remoteUsers || []).find(u => String(u.uid) === id)?.videoTrack;
    const labelText = isMine ? t('myScreen') : t('memberScreen', { name: displayName(r, id) });
    let entry = multiPlaying.get(id);
    if (!entry) {
      const tile = document.createElement('div');
      tile.className = 'multi-tile';
      tile.title = t('multiTileFocusTitle');
      tile.dataset.focusHint = t('multiTileFocusTitle');
      tile.onclick = () => selectWatchTarget(id);

      const mount = document.createElement('div');
      mount.className = 'multi-tile-video';

      const overlay = document.createElement('div');
      overlay.className = 'multi-tile-overlay';

      const label = document.createElement('div');
      label.className = 'multi-tile-label';
      const dot = document.createElement('span');
      dot.className = 'multi-tile-dot';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = labelText;
      label.append(dot, nameSpan);

      const acts = document.createElement('div');
      acts.className = 'multi-tile-actions';
      let audioBtn = null;
      if (!isMine) {
        audioBtn = document.createElement('button');
        audioBtn.type = 'button';
        audioBtn.className = 'multi-tile-btn';
        audioBtn.title = t('multiTileAudioTitle');
        audioBtn.appendChild(createSvgIcon('i-volume'));
        audioBtn.onclick = e => {
          e.stopPropagation();
          multiAudioTarget = id;
          schedule(r);
        };
        acts.appendChild(audioBtn);
      }

      overlay.append(label, acts);
      tile.append(mount, overlay);
      grid.appendChild(tile);
      entry = { track: null, tileEl: tile, mountEl: mount, nameSpan, audioBtn };
      multiPlaying.set(id, entry);
    } else {
      entry.nameSpan.textContent = labelText;
      entry.tileEl.title = t('multiTileFocusTitle');
      entry.tileEl.dataset.focusHint = t('multiTileFocusTitle');
    }

    const isAudioFocused = !isMine && multiAudioTarget === id;
    entry.tileEl.dataset.audio = String(isAudioFocused);
    if (entry.audioBtn) entry.audioBtn.dataset.active = String(isAudioFocused);

    if (entry.track !== track) {
      try { entry.track?.stop?.(); } catch {}
      entry.mountEl.replaceChildren();
      entry.track = track || null;
      if (track) {
        try { track.play(entry.mountEl, { fit: 'contain', mirror: false }); } catch {}
      }
    }
  }
}

function reportWatching(r) {
  if (!r?.joined || r.chatWs?.readyState !== WebSocket.OPEN) return;
  const targetUid = shown === 'multi'
    ? (Number(multiAudioTarget) || 0)
    : (shown && shown !== 'mine' ? Number(shown) : 0);
  if (r.lastReportedWatch === targetUid) return;
  r.lastReportedWatch = targetUid;
  try {
    r.chatWs.send(JSON.stringify({ type: 'watching', targetUid }));
  } catch {}
}

function sources(r) {
  if (!r?.joined) {
    currentStreamList = [];
    $('source').replaceChildren(new Option(t('noShare'), ''));
    $('source').disabled = true;
    if ($('stageMultiBtn')) $('stageMultiBtn').hidden = true;
    if ($('stageStopWatchBtn')) $('stageStopWatchBtn').hidden = true;
    if ($('voiceMultiBar')) $('voiceMultiBar').hidden = true;
    $('stageTitle').textContent = t('stageWatchTitle');
    $('stageHelp').textContent = t(entryMode === 'create' ? 'stageCreateHelp' : 'stageWatchHelp');
    return;
  }
  const list = (r.client?.remoteUsers || [])
    .filter(u => isScreen(u.uid) && !ownsScreen(r, u.uid) && !isViewerShadowUid(u.uid) && u.hasVideo)
    .map(u => String(u.uid));
  if (r.screen) list.push('mine');
  currentStreamList = list;
  if (wants === 'multi' && list.length < 2) {
    wants = list[0] || 'none';
  } else if (wants !== 'none' && wants !== 'multi' && !list.includes(wants)) {
    wants = 'none';
  }
  shown = wants === 'none' ? null : wants;
  if (shown === 'multi') {
    const visibleRemoteList = list.slice(0, 4).filter(id => id !== 'mine');
    if (!multiAudioTarget || !visibleRemoteList.includes(multiAudioTarget)) {
      multiAudioTarget = visibleRemoteList[0] || null;
    }
  }
  const options = list.length
    ? [
        new Option(t('notWatching'), 'none'),
        ...(list.length >= 2 ? [new Option(t('multiViewOption', { count: Math.min(4, list.length) }), 'multi')] : []),
        ...list.map(id => new Option(
          id === 'mine' ? t('myScreen') : t('memberScreen', { name: displayName(r, id) }),
          id
        )),
      ]
    : [new Option(t('noShare'), '')];
  $('source').replaceChildren(...options);
  $('source').value = list.length ? (shown || 'none') : '';
  $('source').disabled = list.length === 0;
  if ($('stageMultiBtn')) {
    $('stageMultiBtn').hidden = list.length < 2;
    $('stageMultiBtn').setAttribute('aria-pressed', String(shown === 'multi'));
    const multiLbl = $('stageMultiBtn').querySelector('.aab-pill-txt');
    const multiTxt = shown === 'multi' ? t('multiViewExitBtn') : t('multiViewBtn');
    if (multiLbl) multiLbl.textContent = multiTxt;
    else $('stageMultiBtn').textContent = multiTxt;
  }
  if ($('stageStopWatchBtn')) $('stageStopWatchBtn').hidden = !shown;
  if ($('voiceMultiBar') && $('voiceMultiBtn')) {
    const showVoiceMulti = !shown && list.length >= 2;
    $('voiceMultiBar').hidden = !showVoiceMulti;
    if (showVoiceMulti) {
      $('voiceMultiBtn').textContent = t('voiceMultiHint', { count: list.length });
    }
  }
  $('stageTitle').textContent = shown === 'mine'
    ? t('stagePrepPreview')
    : (shown ? t('stageReceiving') : t('stageWaiting'));
  $('stageHelp').textContent = shown
    ? t('stageFirstConnect')
    : (canShare ? t('stageBothCanShare') : t('stageWaitRemote'));
  if (!shown) exitImmersiveMedia();
  syncWorkspaceLayout();
  reportWatching(r);
  renderRcUi(r);
}

function roomInBackground() {
  return document.hidden || (typeof document.hasFocus === 'function' && !document.hasFocus());
}

function needsLiveVideo(r) {
  return Boolean(document.pictureInPictureElement || r.rcState || r.rcPendingOut || r.rcPendingIn ||
    $('stageClipBtn')?.getAttribute('aria-pressed') === 'true');
}

function syncIdleCapture(r) {
  const video = r?.screen?.video;
  if (r?.engine !== 'p2p' || !video?.setIdleCapture) return;
  // A visible preview on a second monitor must stay smooth, even without focus.
  const preview = shown === 'mine' || (shown === 'multi' && currentStreamList.slice(0, 4).includes('mine'));
  const allowed = prefs.gameMode && r.screen.published && !r.leaving && roomInBackground() &&
    (document.hidden || !preview || r.videoParked) && !needsLiveVideo(r);
  video.setIdleCapture(Boolean(allowed));
}

function canParkVideo(r) {
  return Boolean(prefs.backgroundAudio && r?.joined && !r.leaving && roomInBackground() &&
    !needsLiveVideo(r));
}

// Keep the selected stream and all audio subscriptions. Only incoming video
// and local preview can sleep. Never disable a published capture track.
function syncBackgroundVideo() {
  const r = room;
  if (!r) return;
  syncIdleCapture(r);
  if (!canParkVideo(r)) {
    clearTimeout(r.parkTimer);
    r.parkTimer = null;
    if (r.videoParked) {
      r.videoParked = false;
      if (r.joined && !r.leaving && shown) schedule(r);
    }
    return;
  }
  if (r.parkTimer || r.videoParked) return;
  r.parkTimer = setTimeout(() => {
    r.parkTimer = null;
    if (room !== r || !canParkVideo(r)) return;
    r.videoParked = true;
    if (shown) schedule(r);
  }, 5000);
}
window.addEventListener('blur', syncBackgroundVideo);
window.addEventListener('focus', syncBackgroundVideo);
document.addEventListener('visibilitychange', syncBackgroundVideo);
document.addEventListener('enterpictureinpicture', syncBackgroundVideo, true);
document.addEventListener('leavepictureinpicture', syncBackgroundVideo, true);

async function reconcile(r) {
  if (room !== r || !r?.joined || !r.client || r.switchingEngine) return;
  const epoch = r.voiceEpoch || 0;
  sources(r); roster(r);
  syncIdleCapture(r);
  // Subscribe to every microphone, plus either one focused screen or all screens (up to 4) in multi-view.
  const selected = shown;
  const parked = Boolean(r.videoParked && canParkVideo(r));
  const isMulti = selected === 'multi';
  const selectedAudio = multiAudioTarget;
  const stale = () => room !== r || r.leaving || r.switchingEngine || (r.voiceEpoch || 0) !== epoch;
  const switched = () => (wants === 'none' ? null : wants) !== selected ||
    (isMulti && selectedAudio !== multiAudioTarget);
  const multiIds = isMulti ? currentStreamList.slice(0, 4) : [];
  if (!r.client) return;
  const updates = r.client.remoteUsers.filter(u => !ownsScreen(r, u.uid) && !isIgnoredRemoteUid(r, u.uid)).flatMap(u => {
    const screen = isScreen(u.uid);
    const id = String(u.uid);
    const wantVideo = !parked && (isMulti ? multiIds.includes(id) : id === selected);
    const wantAudio = isMulti ? (id === selectedAudio) : (id === selected);
    return ['audio', 'video'].map(async kind => {
      const audio = kind === 'audio';
      const desired = (audio ? u.hasAudio : u.hasVideo) && (screen ? (audio ? wantAudio : wantVideo) : (audio && !isNativeAgoraVoice(r)));
      let track = audio ? u.audioTrack : u.videoTrack;
      if (desired && !track) {
        await r.client.subscribe(u, kind);
        track = audio ? u.audioTrack : u.videoTrack;
      } else if (!desired && (track || (screen && r.client.hasScreenSubscription?.(u.uid, kind)))) {
        await r.client.unsubscribe(u, kind);
        return;
      }
      if (desired && track && audio && !stale() && (!screen || !switched())) {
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
  if (stale() || switched()) return;
  const failed = results.find(v => v.status === 'rejected');
  if (failed) {
    if (!r.retry) r.retry = setTimeout(() => { r.retry = null; schedule(r); }, 2200);
    noteKey('noteRetryMedia', { detail: message(failed.reason) });
  }
  if (parked !== Boolean(r.videoParked && canParkVideo(r))) {
    schedule(r);
    return;
  }
  if (parked) {
    clearMultiVideoGrid();
    video(null);
    return;
  }
  if (isMulti) {
    video(null);
    syncMultiVideoGrid(r, multiIds);
  } else {
    clearMultiVideoGrid();
    if ($('video')) $('video').hidden = false;
    const remote = (r.client?.remoteUsers || []).find(u => String(u.uid) === selected);
    video(selected === 'mine' ? r.screen?.video : remote?.videoTrack);
  }
}

function schedule(r) {
  if (!r || room !== r || r.leaving || r.reconcileQueued) return;
  // Collapse bursts of publications while preserving one follow-up during an await.
  const epoch = r.voiceEpoch || 0;
  r.reconcileQueued = true;
  r.sync = r.sync.then(() => {
    if ((r.voiceEpoch || 0) !== epoch) return;
    r.reconcileQueued = false;
    if (!r.leaving) return reconcile(r);
  }).catch(e => { if (room === r) noteError(e); });
}

function bind(r, client, screen) {
  // applyEngineSwitch bumps r.voiceEpoch, retiring every handler bound here.
  const epoch = r.voiceEpoch || 0;
  const stale = () => room !== r || r.leaving || (screen
    ? r.screen?.client !== client : (r.voiceEpoch || 0) !== epoch || r.client !== client);
  const refresh = async expired => {
    if (stale() || (screen ? r.screen?.client !== client : r.client !== client)) return;
    try {
      const watchOnly = !screen && isNativeAgoraVoice(r);
      const tkt = await api('ticket', watchOnly ? { watchOnly: true } : { screen }, r.session);
      if (stale() || (screen ? r.screen?.client !== client : r.client !== client)) return;
      if (expired) {
        if (client.connectionState !== 'DISCONNECTED') {
          try { await client.leave(); } catch {}
        }
        if (stale() || (screen ? r.screen?.client !== client : r.client !== client)) return;
        await client.join(tkt.appId, tkt.channel, tkt.token, tkt.uid);
        if (stale()) return;
        if (screen && r.screen?.published) {
          const pubTracks = [r.screen.video, r.screen.audio].filter(Boolean);
          if (pubTracks.length) {
            try { await client.publish(pubTracks); } catch {}
          }
        } else if (!screen && !isNativeAgoraVoice(r) && r.mic && r.micWanted && !r.serverMuted) {
          try { await client.publish(r.mic); } catch {}
        }
      } else {
        await client.renewToken(tkt.token);
      }
    } catch (e) {
      if (room === r && !stale()) {
        noteKey('noteRenewFailed', { detail: message(e) });
        if (expired || client.connectionState === 'DISCONNECTED') {
          clearTimeout(r.agoraRetryTimer);
          r.agoraRetryTimer = setTimeout(() => {
            if (!stale() && r.joined && r.engine === 'agora' && !r.switchingEngine) {
              ensureAgoraConnected(r).catch(err => {
                if (err?.serverCode === 'SESSION_EXPIRED') handleSessionExpired(r);
              });
            }
          }, 2500);
        }
      }
    }
  };
  client.on('token-privilege-will-expire', () => refresh(false));
  client.on('token-privilege-did-expire', () => refresh(true));
  if (screen) return;

  // Rebuild Cloudflare SFU session automatically if server evicted it during background throttle.
  client.on('sfu-session-reset', () => {
    if (stale() || !r.joined || r.engine !== 'cf' || r.switchingEngine) return;
    applyEngineSwitch(r, 'cf', 0, true).catch(() => {
      if (stale() || !r.joined || r.engine !== 'cf') return;
      clearTimeout(r.sfuResetRetry);
      r.sfuResetRetry = setTimeout(() => {
        if (!stale() && r.joined && r.engine === 'cf' && !r.switchingEngine) {
          applyEngineSwitch(r, 'cf', 0, true).catch(() => {});
        }
      }, 4000);
    });
  });

  // Keep the fast detector for foreground UI and active speech ducking.
  const holdUntil = new Map();
  const foregroundLevels = new Map();
  let period = 80;
  let metersIdle = false;
  const sampleLevels = () => {
    if (stale() || !r.joined || !r.client || r.leaving) return;
    const background = roomInBackground();
    const light = prefs.gameMode && background;
    const ducking = light && vibeMod?.needsSpeechLevels?.();
    const skip = light && !ducking && !(desktopApp?.updateOverlay && prefs.overlay) && document.hidden;
    const nextPeriod = skip ? 500 : (light && !ducking ? 200 : 80);
    if (period !== nextPeriod) {
      clearInterval(r.vadTimer);
      period = nextPeriod;
      r.vadTimer = setInterval(sampleLevels, period);
    }
    if (skip) {
      if (!metersIdle) {
        // Disconnect analyser branches only. Playback and capture stay live.
        r.mic?.releaseLevelMeter?.();
        for (const user of r.client.remoteUsers) user.audioTrack?.releaseLevelMeter?.();
        metersIdle = true;
      }
      return;
    }
    metersIdle = false;
    const now = Date.now();
    const levelMap = background || $('voiceStage')?.hidden ? null : foregroundLevels;
    levelMap?.clear();
    const remotes = r.client.remoteUsers;
    if (isNativeAgoraVoice(r)) {
      for (const [uid, until] of nativeSpeakingHoldUntil) {
        if (until > now) {
          holdUntil.set(uid, Math.max(holdUntil.get(uid) || 0, until));
          levelMap?.set(uid, 0.36);
        } else nativeSpeakingHoldUntil.delete(uid);
      }
    } else {
      let localRaw = 0;
      const localMediaTrack = r.mic?.getMediaStreamTrack?.();
      const rawMicTrack = r.mic?._rawTrack || localMediaTrack;
      const localTrackLive = Boolean(
        r.mic && !r.mic.muted &&
        (!localMediaTrack || (localMediaTrack.readyState === 'live' && localMediaTrack.enabled)) &&
        (!rawMicTrack || (rawMicTrack.readyState === 'live' && rawMicTrack.enabled && !rawMicTrack.muted))
      );
      if (localTrackLive && typeof r.mic.getVolumeLevel === 'function') {
        try { localRaw = normalizeAudioLevel(r.engine, r.mic.getVolumeLevel()); } catch {}
      }
      if (localTrackLive && localRaw > 0.02) levelMap?.set(r.uid, localRaw);
      const localActive = Boolean(localTrackLive && localRaw >= SPEAKING_LEVEL_ON);
      if (localActive) holdUntil.set(r.uid, now + SPEAKING_HOLD_MS);

      const remoteThresh = localActive ? REMOTE_LEVEL_WHEN_SELF_ACTIVE : SPEAKING_LEVEL_ON;
      for (const u of remotes) {
        const uid = Number(u.uid);
        if (!Number.isFinite(uid) || isScreen(uid) || isIgnoredRemoteUid(r, uid)) continue;
        if (u.hasAudio && !r.profiles.get(uid)?.serverMuted && u.audioTrack && typeof u.audioTrack.getVolumeLevel === 'function') {
          let lvl = 0;
          try { lvl = normalizeAudioLevel(r.engine, u.audioTrack.getVolumeLevel()); } catch {}
          if (lvl > 0.02) levelMap?.set(uid, lvl);
          if (lvl >= remoteThresh) holdUntil.set(uid, now + SPEAKING_HOLD_MS);
        }
      }
    }

    if (holdUntil.size === 0 && r.speaking.size === 0) {
      vibeMod?.onAudioLevels?.(levelMap, false);
      return;
    }
    const nextSpeaking = new Set();
    for (const [uid, until] of holdUntil) {
      if (until > now) {
        if (uid === r.uid) {
          if (r.mic) nextSpeaking.add(uid);
        } else if (remotes.some(u => Number(u.uid) === uid && u.hasAudio)) {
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
    vibeMod?.onAudioLevels?.(levelMap, nextSpeaking.size > 0);
  };
  clearInterval(r.vadTimer);
  r.vadTimer = setInterval(sampleLevels, period);

  client.on('user-joined', user => {
    if (stale()) return;
    if (user && isIgnoredRemoteUid(r, user.uid)) return;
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
    if (user && isIgnoredRemoteUid(r, user.uid)) return;
    if (user) {
      const uid = Number(user.uid);
      if (isScreen(uid)) {
        if (r.activeRemoteScreens.delete(uid) && room === r && r.joined) sfx.streamOff();
      } else {
        r.speaking.delete(uid);
        memberPresenceMap.delete(uid);
        spatialMultipliers.delete(uid);
        try { window.iosApp?.setSpatialPosition?.(uid, 0, 1); } catch {}
        if (r.knownMembers.delete(uid) && room === r && r.joined) sfx.leaveRoom();
      }
    }
    schedule(r);
  });
  client.on('user-published', (user, mediaType) => {
    if (stale()) return;
    if (user && isIgnoredRemoteUid(r, user.uid)) return;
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
    if (user && isIgnoredRemoteUid(r, user.uid)) return;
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
    if (now !== 'CONNECTED') r.netMedia = null;
    renderNetwork(r);
    if (now === 'DISCONNECTED') {
      r.speaking.clear();
      roster(r);
      // Prevent silent solo-room split-brain on Agora: automatically schedule reconnect with backoff.
      if (r.engine === 'agora' && r.joined && !r.switchingEngine) {
        r.agoraDisconnectCount = (r.agoraDisconnectCount || 0) + 1;
        if (r.agoraDisconnectCount === 1) sfx.leaveRoom();
        clearTimeout(r.agoraRetryTimer);
        const delay = Math.min(10000, 1500 * Math.pow(1.6, Math.min(4, r.agoraDisconnectCount - 1)));
        r.agoraRetryTimer = setTimeout(() => {
          if (stale() || !r.joined || r.engine !== 'agora' || r.switchingEngine) return;
          ensureAgoraConnected(r).catch(err => {
            if (err?.serverCode === 'SESSION_EXPIRED') handleSessionExpired(r);
          });
        }, delay);
      }
    } else if (now === 'CONNECTED') {
      r.agoraDisconnectCount = 0;
      clearTimeout(r.agoraRetryTimer);
      refreshMembers(r);
      schedule(r);
    }
  });
}

async function ensureAgoraConnected(r) {
  if (!r || room !== r || !r.joined || r.switchingEngine || r.engine !== 'agora' || !r.client) return;
  const needVoice = r.client.connectionState === 'DISCONNECTED';
  const needScreen = Boolean(r.screen?.published && r.screen.client?.connectionState === 'DISCONNECTED');
  if (!needVoice && !needScreen) return;
  if (r.agoraRejoinPromise) return r.agoraRejoinPromise;
  const epoch = r.voiceEpoch || 0;
  r.agoraRejoinPromise = (async () => {
    try {
      if (needVoice) {
        const tkt = await api('ticket', isNativeAgoraVoice(r) ? { watchOnly: true } : { screen: false }, r.session);
        if (room !== r || !r.joined || r.switchingEngine || (r.voiceEpoch || 0) !== epoch || !r.client) return;
        if (r.client.connectionState === 'DISCONNECTED') {
          await r.client.join(tkt.appId, tkt.channel, tkt.token, tkt.uid);
        }
        if (room !== r || !r.joined || r.switchingEngine || (r.voiceEpoch || 0) !== epoch) return;
        if (!isNativeAgoraVoice(r) && r.mic && r.micWanted && !r.serverMuted && r.client.connectionState === 'CONNECTED') {
          try { await r.client.publish(r.mic); } catch {}
        }
      }
      if (needScreen && r.screen?.published && r.screen.client?.connectionState === 'DISCONNECTED') {
        const s = r.screen;
        const stkt = await api('ticket', { screen: true }, r.session);
        if (room !== r || !r.joined || r.switchingEngine || (r.voiceEpoch || 0) !== epoch || r.screen !== s) return;
        if (s.client.connectionState === 'DISCONNECTED') {
          await s.client.join(stkt.appId, stkt.channel, stkt.token, stkt.uid);
        }
        if (room !== r || !r.joined || r.screen !== s) return;
        const pubTracks = [s.video, s.audio].filter(Boolean);
        if (pubTracks.length && s.client.connectionState === 'CONNECTED') {
          try { await s.client.publish(pubTracks); } catch {}
        }
      }
      refreshMembers(r);
      schedule(r);
    } finally {
      if (r.agoraRejoinPromise) r.agoraRejoinPromise = null;
    }
  })();
  return r.agoraRejoinPromise;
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
    getPreferredCodec: () => r.screen?.activeCodec || prefs.codec,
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

let activeMicGainNode = null;
let activeMicGainCtx = null;
const liveMicWraps = new Set();

function canInjectMicAudio() {
  const r = room;
  const mic = r?.mic;
  return Boolean(
    r?.joined &&
    !r.leaving &&
    !r.switchingEngine &&
    !r.rebuildingMic &&
    r.micWanted &&
    !r.serverMuted &&
    !micTestState &&
    mic &&
    !mic.muted &&
    !mic._closed &&
    mic._injectComp &&
    mic._gainCtx &&
    mic._gainCtx.state !== 'closed' &&
    mic._injectComp.context === mic._gainCtx
  );
}

function hasActiveMicInject() {
  for (const w of liveMicWraps) {
    if (w?._injectSources?.size > 0) return true;
  }
  return Boolean(room?.mic?._injectSources?.size > 0);
}

function stopInjectedMicAudio(targetTrack = null) {
  const targets = targetTrack ? [targetTrack] : [...liveMicWraps];
  if (!targetTrack && room?.mic && !liveMicWraps.has(room.mic)) targets.push(room.mic);
  let stoppedAny = false;
  for (const track of targets) {
    const sources = track?._injectSources;
    if (!sources || !sources.size) continue;
    for (const entry of sources) {
      stoppedAny = true;
      try { entry.src.onended = null; } catch {}
      try { entry.src.stop(); } catch {}
      try { entry.src.disconnect(); } catch {}
      try { entry.gain.disconnect(); } catch {}
    }
    sources.clear();
  }
  if (stoppedAny && typeof vibeMod !== 'undefined') vibeMod?.onMicInjectChanged?.();
}

function updateInjectedMicGain(gainVal) {
  const linear = Number(gainVal);
  if (!Number.isFinite(linear) || linear <= 0.001) {
    stopInjectedMicAudio();
    return;
  }
  const clamped = Math.max(0, Math.min(1, linear));
  const targets = [...liveMicWraps];
  if (room?.mic && !liveMicWraps.has(room.mic)) targets.push(room.mic);
  for (const track of targets) {
    const sources = track?._injectSources;
    const ctx = track?._gainCtx;
    if (!sources || !sources.size) continue;
    for (const entry of sources) {
      try {
        const gp = entry.gain?.gain;
        if (!gp) continue;
        if (ctx && ctx.state !== 'closed' && typeof gp.setTargetAtTime === 'function') {
          gp.cancelScheduledValues?.(ctx.currentTime);
          gp.setTargetAtTime(clamped, ctx.currentTime, 0.02);
        } else {
          gp.value = clamped;
        }
      } catch {}
    }
  }
}

function injectMicPcm16(pcmBuf, sampleRate = 24000, gainVal = 0.7) {
  if (!canInjectMicAudio() || !pcmBuf) return false;
  const byteLen = pcmBuf.byteLength || 0;
  if (byteLen < 960 || byteLen > 720000 || (byteLen % 2) !== 0) return false;
  const linear = Number(gainVal);
  if (!Number.isFinite(linear) || linear <= 0.001) return false;
  const clampedGain = Math.max(0, Math.min(1, linear));
  const track = room.mic;
  const ctx = track._gainCtx;
  const comp = track._injectComp;
  const sources = track._injectSources;
  if (!ctx || !comp || !sources || comp.context !== ctx || ctx.state === 'closed') return false;
  try {
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      ctx.resume().catch(() => {});
    }
    while (sources.size >= 3) {
      const oldest = sources.values().next().value;
      if (!oldest) break;
      sources.delete(oldest);
      try { oldest.src.onended = null; oldest.src.stop(); oldest.src.disconnect(); oldest.gain.disconnect(); } catch {}
    }
    const int16 = new Int16Array(pcmBuf);
    const audioBuf = ctx.createBuffer(1, int16.length, sampleRate);
    const ch = audioBuf.getChannelData(0);
    for (let i = 0; i < int16.length; i++) ch[i] = int16[i] / 32768;
    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    const gain = ctx.createGain();
    gain.gain.value = clampedGain;
    src.connect(gain);
    gain.connect(comp);
    const entry = { src, gain };
    sources.add(entry);
    src.onended = () => {
      sources.delete(entry);
      try { src.disconnect(); gain.disconnect(); } catch {}
      if (typeof vibeMod !== 'undefined') vibeMod?.onMicInjectChanged?.();
    };
    src.start(0);
    if (typeof vibeMod !== 'undefined') vibeMod?.onMicInjectChanged?.();
    return true;
  } catch {
    return false;
  }
}

function applyLiveMicGain() {
  const val = Math.max(0, Math.min(200, Number(prefs.micGain ?? 100)));
  if (micTestState?.gainNode && micTestState?.ctx && micTestState.ctx.state !== 'closed') {
    const linear = val / 100;
    try {
      micTestState.gainNode.gain.setTargetAtTime(linear, micTestState.ctx.currentTime, 0.015);
    } catch {
      micTestState.gainNode.gain.value = linear;
    }
  }
  if (isNativeAgoraVoice(room)) {
    try { window.iosApp.voiceSetMicGain(val); } catch {}
    return;
  }
  if (activeMicGainNode && activeMicGainCtx && activeMicGainCtx.state !== 'closed') {
    const linear = val / 100;
    try {
      activeMicGainNode.gain.setTargetAtTime(linear, activeMicGainCtx.currentTime, 0.015);
    } catch {
      activeMicGainNode.gain.value = linear;
    }
    return;
  }
  if (room?.engine === 'agora' && room?.mic?.setVolume) {
    try { room.mic.setVolume(val); } catch {}
  }
}

function shouldUseAiDenoise() {
  return Boolean(!prefs.gameMode && prefs.aiDenoise && typeof AudioWorkletNode !== 'undefined');
}

function createMicAudioContext(AudioCtx) {
  try {
    return new AudioCtx({ latencyHint: 'interactive', sampleRate: 48000 });
  } catch {
    return new AudioCtx({ latencyHint: 'interactive' });
  }
}

async function wrapMicAudioWithGain(engine, audioTrack) {
  if (!audioTrack) return audioTrack;
  const val = Math.max(0, Math.min(200, Number(prefs.micGain ?? 100)));
  const useAi = shouldUseAiDenoise();
  if (engine === 'agora' && (!useAi || typeof sdk?.createCustomAudioTrack !== 'function')) {
    try { audioTrack.setVolume?.(val); } catch {}
    return audioTrack;
  }
  const raw = audioTrack.getMediaStreamTrack?.();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!raw || !AudioCtx) return audioTrack;
  let ctx = null;
  let gain = null;
  let aiChain = null;
  try {
    ctx = createMicAudioContext(AudioCtx);
    activeMicGainCtx = ctx;
    let isMicMuted = false;
    ctx.onstatechange = () => {
      if (!isMicMuted && activeMicGainCtx === ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
        ctx.resume().catch(() => {});
      }
    };
    if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
      await Promise.race([
        ctx.resume().catch(() => {}),
        new Promise(res => setTimeout(res, 250)),
      ]);
    }
    if (ctx.state !== 'running') {
      if (activeMicGainCtx === ctx) activeMicGainCtx = null;
      ctx.close().catch(() => {});
      return audioTrack;
    }
    const src = ctx.createMediaStreamSource(new MediaStream([raw]));
    let preGain = src;
    if (useAi) {
      aiChain = await attachAiDenoiseChain(ctx, src);
      preGain = aiChain.tail;
    }
    gain = ctx.createGain();
    gain.gain.value = val / 100;
    activeMicGainNode = gain;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -1.5;
    comp.knee.value = 6;
    comp.ratio.value = 12;
    comp.attack.value = 0.002;
    comp.release.value = 0.08;
    const dest = ctx.createMediaStreamDestination();
    preGain.connect(gain);
    gain.connect(comp);
    comp.connect(dest);
    const outTrack = dest.stream.getAudioTracks()[0];
    if (!outTrack) throw new Error('no-mic-gain-track');
    const wrapped = engine === 'agora'
      ? sdk.createCustomAudioTrack({ mediaStreamTrack: outTrack, encoderConfig: 'speech_standard' })
      : wrapLocalAudioTrack(outTrack);
    wrapped._rawTrack = raw;
    wrapped._gainCtx = ctx;
    wrapped._injectComp = comp;
    wrapped._injectSources = new Set();
    wrapped._closed = false;
    wrapped._aiDenoiseActive = Boolean(aiChain?.aiActive);
    liveMicWraps.add(wrapped);
    const onRawIssue = () => {
      if (closed) return;
      scheduleLocalMicRecovery(room);
    };
    try {
      // Only trigger mic rebuild on real track 'ended' — hardware mute switches emit 'mute' transiently and must not thrash capture.
      raw.addEventListener('ended', onRawIssue);
    } catch {}
    const origSetMuted = typeof wrapped.setMuted === 'function' ? wrapped.setMuted.bind(wrapped) : null;
    wrapped.setMuted = async muted => {
      const m = Boolean(muted);
      isMicMuted = m;
      if (m) stopInjectedMicAudio(wrapped);
      try { raw.enabled = !m; } catch {}
      // Do not call Agora MicrophoneAudioTrack.setMuted(true) when wrapped in WebAudio, as Agora SDK may recreate the underlying track and detach MediaStreamAudioSourceNode.
      if (engine !== 'agora') {
        try { await audioTrack.setMuted?.(m); } catch {}
      }
      if (ctx && ctx.state !== 'closed') {
        try {
          if (m && ctx.state === 'running') await ctx.suspend();
          else if (!m && (ctx.state === 'suspended' || ctx.state === 'interrupted')) await ctx.resume();
        } catch {}
      }
      if (origSetMuted) return await origSetMuted(m);
    };
    const origClose = wrapped.close.bind(wrapped);
    let closed = false;
    wrapped.close = () => {
      if (closed) return;
      closed = true;
      wrapped._closed = true;
      stopInjectedMicAudio(wrapped);
      liveMicWraps.delete(wrapped);
      try {
        raw.removeEventListener('ended', onRawIssue);
      } catch {}
      if (activeMicGainNode === gain) activeMicGainNode = null;
      if (activeMicGainCtx === ctx) activeMicGainCtx = null;
      try { ctx.onstatechange = null; } catch {}
      try { aiChain?.destroy?.(); } catch {}
      try { src.disconnect(); gain.disconnect(); comp.disconnect(); } catch {}
      try { ctx.close().catch(() => {}); } catch {}
      try { audioTrack.close(); } catch {}
      try { origClose(); } catch {}
    };
    return wrapped;
  } catch {
    try { aiChain?.destroy?.(); } catch {}
    if (gain && activeMicGainNode === gain) activeMicGainNode = null;
    if (ctx && activeMicGainCtx === ctx) activeMicGainCtx = null;
    try { ctx?.close?.().catch(() => {}); } catch {}
    return audioTrack;
  }
}

async function createMicTrackForEngine(engine) {
  if (typeof window.__stopSoundLabMic === 'function' && window.__stopSoundLabMic()) {
    await new Promise(res => setTimeout(res, 150));
  }
  if (engine !== 'agora') {
    const raw = await createLocalMicTrack(micConfig());
    return await wrapMicAudioWithGain(engine, raw);
  }
  let track;
  try {
    track = await sdk.createMicrophoneAudioTrack(micConfig());
  } catch (err) {
    if (!isAudioReadError(err)) throw err;
    await new Promise(res => setTimeout(res, 150));
    track = await sdk.createMicrophoneAudioTrack();
  }
  return await wrapMicAudioWithGain(engine, track);
}

async function createScreenTrackForEngine(engine, opts, audioMode) {
  const spec = { encoderConfig: opts.encoderConfig, optimizationMode: opts.optimizationMode };
  if (engine !== 'agora') return createLocalScreenTracks({ ...spec, prepareVideoOnly: opts.prepareVideoOnly }, audioMode);
  try {
    return await sdk.createScreenVideoTrack(spec, audioMode);
  } catch (err) {
    if (audioMode === 'disable' || !isAudioReadError(err)) throw err;
    if (desktopApp?.isElectron && opts.prepareVideoOnly) {
      if (!await opts.prepareVideoOnly()) throw err;
      return sdk.createScreenVideoTrack(spec, 'disable');
    }
    try {
      const enc = spec.encoderConfig || { width: 1280, height: 720, frameRate: 30 };
      const w = enc.width?.ideal || enc.width || 1280;
      const h = enc.height?.ideal || enc.height || 720;
      const fps = enc.frameRate?.ideal || enc.frameRate || 30;
      const isElectron = Boolean(desktopApp?.isElectron);
      const videoCfg = { width: { ideal: w }, height: { ideal: h }, frameRate: { ideal: fps, max: fps } };
      let stream = null;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia(
          isElectron
            ? { video: true, audio: true }
            : {
                video: videoCfg,
                audio: true,
                systemAudio: 'include',
              }
        );
        const vTrack = stream.getVideoTracks()[0];
        if (isElectron && vTrack?.applyConstraints) await vTrack.applyConstraints(videoCfg).catch(() => {});
        const aTrack = stream.getAudioTracks()[0];
        if (vTrack && sdk.createCustomVideoTrack) {
          const cv = sdk.createCustomVideoTrack({ mediaStreamTrack: vTrack, optimizationMode: spec.optimizationMode });
          if (aTrack && sdk.createCustomAudioTrack) {
            const ca = sdk.createCustomAudioTrack({ mediaStreamTrack: aTrack, encoderConfig: 'high_quality_stereo' });
            return [cv, ca];
          }
          try { aTrack?.stop(); } catch {}
          return cv;
        }
        stream.getTracks().forEach(tr => { try { tr.stop(); } catch {} });
      } catch {
        stream?.getTracks?.().forEach(tr => { try { tr.stop(); } catch {} });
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
  if (typeof stopInjectedMicAudio === 'function') stopInjectedMicAudio(oldMic);
  const epoch = r.engineEpoch;
  r.mic = null;
  clearInterval(r.vadTimer);
  clearTimeout(r.retry);
  clearTimeout(r.agoraRetryTimer);
  clearTimeout(r.sfuResetRetry);
  r.vadTimer = null;
  r.retry = null;
  r.sync = Promise.resolve();
  r.reconcileQueued = false;
  if (Array.isArray(r.wsQueue) && r.wsQueue.length) {
    r.wsQueue = r.wsQueue.filter(m => !['rtc-join', 'rtc-tracks', 'rtc-signal', 'rtc-leave'].includes(m?.type));
  }
  r.speaking = new Set();
  r.knownMembers = new Set([r.uid]);
  wants = 'none';
  shown = null;
  multiAudioTarget = null;
  clearMultiVideoGrid();
  r.activeRemoteScreens = new Set();
  r.lastReportedWatch = -1;
  closeMemberMenu();
  video(null);
  try { oldMic?.close(); } catch {}
  try { window.iosApp?.voiceLeave?.(); } catch {}
  nativeSpeakingHoldUntil.clear();
  try { await oldClient?.leave(); } catch {}
  if (r.client === oldClient) r.client = null;
  if (room === r && r.engineEpoch === epoch && !r.client) {
    try { suspendOrCloseMeterCtx(); } catch {}
  }
}

// Hot-swaps the room's transport in place. Hosts call it after POST /api/engine;
// everyone else calls it from the broadcast `engine-changed` message.
async function applyEngineSwitch(r, nextEngine, attempt = 0, forceSame = false,
  repair = forceSame && r?.engine === nextEngine, restoreMuted = null) {
  if (!r?.joined || room !== r) return false;
  if (!VALID_ENGINES.includes(nextEngine)) return false;
  const previousEngine = r.engine || 'agora';
  if (r.switchingEngine) {
    if (nextEngine !== r.switchingEngine) r.pendingEngine = nextEngine;
    else r.pendingEngine = null;
    return false;
  }
  if (r.leaving || (!forceSame && nextEngine === previousEngine && (r.client || r.retryEngine === nextEngine))) return false;
  r.retryEngine = null;
  const epoch = r.engineEpoch = (r.engineEpoch || 0) + 1;

  // Acquire the switch lock SYNCHRONOUSLY before any `await` so concurrent WS `engine-changed`
  // + HTTP `/api/engine` responses can NEVER spawn two Agora clients and trigger UID_CONFLICT.
  r.switchingEngine = nextEngine;
  const wasMicMuted = restoreMuted ?? (Boolean(r.mic?.muted) && !micTestState?.pausedRoomMic);
  const retained = repair && r.screen?.published ? r.screen : null;
  r.ghostMissCount = 0;
  r.ghostPeerKey = '';
  r.agoraStalledAt = 0;
  r.absentSocket = null;
  r.voiceSamples = null;
  noteKey('engineSwitchingNote', { name: engineFullLabel(nextEngine) });
  controls();

  let failure = null;
  let newClient = null;
  try {
    await stopMicTest(false);
    if (room !== r || !r.joined) return false;
    if (r.screen && !retained) await stopScreen(r, false);
    if (room !== r || r.leaving) return false;
    // Bumping the epoch silences every handler still bound to the old client,
    // so its teardown events cannot chime or repaint anything.
    r.voiceEpoch = (r.voiceEpoch || 0) + 1;
    await teardownVoice(r);
    if (room !== r) return false;
    if (previousEngine !== 'agora') sendRoomWs(r, { type: 'rtc-leave' });
    r.engine = nextEngine;

    let appId = '';
    let channel = r.channel;
    let token = '';
    let uid = r.uid;
    if (nextEngine === 'agora') {
      await ensureAgoraSdk();
      if (room !== r || r.leaving || !r.joined) return false;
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
    if (nextEngine === 'agora') {
      await joinAgoraWithHybridSupport(r, client, { appId, channel, token, uid });
    } else {
      await client.join(appId, channel, token, uid);
    }
    if (room !== r || r.leaving || !r.joined) { try { await client.leave(); } catch {} return false; }

    // Agora's screen transport is independent. WebRTC screen clients belong to the old
    // voice PC. Re-publish the existing capture on its replacement without reopening the picker.
    if (retained && r.screen === retained && nextEngine !== 'agora') {
      try {
        const child = createRtcClientForEngine(r, nextEngine, true);
        retained.client = child;
        bind(r, child, true);
        await child.join('', channel, '', Number(uid) + 1);
        if (room === r && !r.leaving && r.screen === retained) {
          await child.publish([retained.video, retained.audio].filter(Boolean));
        }
        if (room !== r || r.leaving || r.screen !== retained) await child.leave();
      } catch (err) {
        if (room === r && r.screen === retained) {
          await stopScreen(r, false).catch(() => {});
          noteError(err);
        }
      }
      if (room !== r || r.leaving) return false;
    }

    if (r.micWanted && !r.serverMuted) {
      if (isNativeAgoraVoice(r)) {
        const stub = createNativeMicStub(wasMicMuted);
        try { window.iosApp.voiceSetMute(wasMicMuted); } catch {}
        r.mic = stub;
        r.micWanted = true;
      } else {
        // Give OS audio drivers (Windows WASAPI / iOS CoreAudio) a brief moment to release the old engine's mic
        // before the new engine grabs it, and isolate mic restore so a driver/gesture error NEVER tears down the joined room.
        await new Promise(res => setTimeout(res, 150));
        if (room !== r) { try { await client.leave(); } catch {} return false; }
        if (r.micWanted && !r.serverMuted) {
          try {
            const mic = await createMicTrackForEngine(nextEngine);
            if (room !== r || r.serverMuted) { try { mic.close(); } catch {} if (room !== r) { try { await client.leave(); } catch {} return false; } }
            else {
              try {
                if (wasMicMuted && mic.setMuted) await mic.setMuted(true);
                if (room === r && !r.leaving && r.micWanted && !r.serverMuted) await client.publish(mic);
                if (room !== r || r.leaving || r.serverMuted || !r.micWanted) {
                  mic.close();
                  try { await client.unpublish(mic); } catch {}
                  if (room !== r || r.leaving) return false;
                } else {
                  r.mic = mic;
                }
              } catch (pubErr) {
                try { mic.close(); } catch {}
                throw pubErr;
              }
            }
          } catch (micErr) {
            r.mic = null;
            r.micWanted = false;
            r.speaking.delete(r.uid);
            noteError(micErr);
          }
        }
      }
    }
    saveActiveRoomSnapshot(r, true);
    // Fresh join time keeps the incoming member chimes quiet while peers re-announce.
    r.joinedAt = Date.now();
  } catch (e) {
    failure = e;
    clearInterval(r.vadTimer);
    try { window.iosApp?.voiceLeave?.(); } catch {}
    if (newClient) { try { await newClient.leave(); } catch {} }
    if (r.client === newClient) r.client = null;
  } finally {
    r.switchingEngine = null;
  }

  if (room !== r) return false;

  const queued = r.pendingEngine;
  r.pendingEngine = null;

  if (!failure) {
    r.voiceRepairFailed = false;
    if (!r.chatWs) connectChat(r, true);
    else if (r.engine !== 'agora' && r.chatWs.readyState === 1) r.client?.reannounce?.();
    schedule(r);
    refreshMembers(r);
    sfx.joinRoom();
    if (!forceSame) noteKey('engineSwitchedNote', { name: engineFullLabel(nextEngine) });
    else if (repair && typeof lastNotice !== 'undefined' && lastNotice?.key === 'engineSwitchingNote') noteKey('voiceRejoined');
    controls();
    if (queued && queued !== r.engine) applyEngineSwitch(r, queued, 0).catch(() => {});
    return true;
  }

  noteError(failure);
  // A newer server decision owns both the retry and any final room cleanup.
  if (queued) return applyEngineSwitch(r, queued, 0, true);
  if (attempt === 0) {
    r.retryEngine = nextEngine;
    await new Promise(resolve => setTimeout(resolve, 750));
    if (room !== r || !r.joined || r.leaving || r.engineEpoch !== epoch) return false;
    return applyEngineSwitch(r, nextEngine, 1, true, repair, wasMicMuted);
  }
  if (room === r && !r.leaving && r.engineEpoch === epoch) {
    if (repair) {
      // A failed local repair is not a request to relinquish the room/host session.
      if (retained && nextEngine !== 'agora' && r.screen === retained) await stopScreen(r, false).catch(() => {});
      if (room === r) { r.voiceRepairFailed = true; controls(); noteKey('voiceRepairFailed'); }
      return false;
    }
    await leave().catch(() => {});
    if (!room) noteError(failure);
  }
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
  const pin = hostPinInput?.value.trim() || '';
  if (isCreating && !pin) {
    noteKey('hostPinRequired');
    hostPinInput?.focus();
    return;
  }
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
    const clientId = getClientId();
    if (isCreating) {
      const payload = { pin, nickname, avatar: selectedAvatar, avatarBg: selectedAvatarBg, engine: selectedCreateEngine, clientId };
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
        if (err?.serverCode === 'NOT_CONFIGURED' && cloudWrap && selectedCreateEngine==='agora') {
          cloudWrap.hidden = false;
        }
        throw err;
      }
      if (cloudWrap) cloudWrap.hidden = true;
      if ($('cloudAppCert')) $('cloudAppCert').value = '';
    } else {
      res = await api('join', { invite: targetInvite, nickname, avatar: selectedAvatar, avatarBg: selectedAvatarBg, clientId });
    }
    if (isCreating) {
      try { localStorage.setItem(hostPinKey, pin); } catch {}
    }
    if (res.roomCode) {
      try { sessionStorage.setItem('tide-invite', res.roomCode); } catch {}
      if (roomCodeInput) roomCodeInput.value = formatRoomCode(res.roomCode);
      setEntryMode('join'); // also syncs the Join/Create tab + fields (was only setting the variable)
    }
    const engine = VALID_ENGINES.includes(res.engine) ? res.engine : 'agora';
    if (engine === 'agora') await ensureAgoraSdk();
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
      deafened: Boolean(res.serverDeafened),
      serverMuted: Boolean(res.serverMuted),
      serverDeafened: Boolean(res.serverDeafened),
      names: new Map([[res.uid, res.nickname || nickname]]),
      profiles: new Map([[res.uid, { name: res.nickname || nickname, avatar: res.avatar || selectedAvatar, bg: res.avatarBg || selectedAvatarBg }]]),
      knownMembers: new Set([res.uid]),
      activeRemoteScreens: new Set(),
      speaking: new Set(),
      memberVolumes: new Map(),
      openVolumeUid: null,
      fetchingMembers: false,
      chat: newChatHistory(),
      chatUploads: new Set(),
      watchers: new Map(),
      myStreamViewers: new Set(),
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
    if (engine === 'agora') {
      await joinAgoraWithHybridSupport(r, r.client, { appId: res.appId, channel: res.channel, token: res.token, uid: res.uid });
    } else {
      await r.client.join(res.appId, res.channel, res.token, res.uid);
    }
    if (room !== r) {
      try { await r.client.leave(); } catch {}
      try { window.iosApp?.voiceLeave?.(); } catch {}
      return;
    }
    for (const u of r.client.remoteUsers) {
      const uid = Number(u.uid);
      if (isIgnoredRemoteUid(r, uid)) continue;
      if (isScreen(uid) && u.hasVideo && !ownsScreen(r, uid)) r.activeRemoteScreens.add(uid);
      else if (!isScreen(uid)) r.knownMembers.add(uid);
    }
    if (desktopApp?.setMicHotkey && prefs.micHotkey) {
      desktopApp.setMicHotkey(prefs.micHotkey).catch(() => {});
    }
    r.joined = true;
    syncBackgroundVideo();
    if(startDeaf&&!r.deafened) toggleDeafen();
    r.joinedAt = Date.now();
    saveActiveRoomSnapshot(r, true);
    vibeMod?.onJoinRoom?.();
    spacesMod?.onJoinRoom?.();
    updateMediaSession(r);
    sfx.joinRoom();
    if (!canShare) noteKey('noteMobileNoShare');
    schedule(r);
    refreshMembers(r);
    if (!r.chatWs && !r.chatRetry) connectChat(r);
    r.timer = setInterval(() => measure(r), 2000);
    if (!startMuted && !r.mic) {
      $('preMic').click();
      await microphone().catch(noteError);
    }
    if (room === r && r.pendingEngine && r.pendingEngine !== r.engine && !r.switchingEngine) {
      const queuedJoinEngine = r.pendingEngine;
      r.pendingEngine = null;
      applyEngineSwitch(r, queuedJoinEngine).catch(() => {});
    }
  } catch (e) { await leave(); throw e; }
  finally { $('join').textContent = t(entryMode === 'create' ? 'createBtn' : 'joinBtn'); }
}

function micConfig() {
  // Disable crude browser spectral NS when our local GTCRN AI denoiser is active so it doesn't pre-degrade voice.
  const cfg = { AEC: prefs.aec, ANS: shouldUseAiDenoise() ? false : prefs.ans, AGC: prefs.agc };
  if (prefs.micId) cfg.microphoneId = prefs.micId;
  return cfg;
}

// Replacing a device and recovering after sleep both yield to moderation,
// manual mute, room exit and engine changes at every asynchronous step.
function canReplaceMic(r, client, prev) {
  return room === r && r.joined && !r.leaving && !r.switchingEngine &&
    r.client === client && r.mic === prev && r.micWanted && !r.serverMuted;
}

async function rebuildLiveMic() {
  const r = room;
  if (!r?.joined || !r.mic || !r.client || r.rebuildingMic || micRecoverInFlight) return;
  if (isNativeAgoraVoice(r) || r.mic._native) {
    syncLocalMicPublishState(r);
    return;
  }
  r.rebuildingMic = true;
  const prev = r.mic;
  if (typeof stopInjectedMicAudio === 'function') stopInjectedMicAudio(prev);
  const client = r.client;
  const valid = () => canReplaceMic(r, client, prev);
  const prevGainNode = activeMicGainNode;
  const prevGainCtx = activeMicGainCtx;
  const wasMuted = Boolean(prev.muted);
  let next = null;
  let prevClosed = false;
  try {
    next = await createMicTrackForEngine(r.engine);
    if (!valid()) {
      next.close();
      if (!activeMicGainNode && prevGainNode) activeMicGainNode = prevGainNode;
      if (!activeMicGainCtx && prevGainCtx) activeMicGainCtx = prevGainCtx;
      return;
    }
    if (wasMuted && next.setMuted) await next.setMuted(true);
    if (!valid()) { next.close(); return; }
    let swapped = false;
    if (typeof client.replaceMicTrack === 'function') {
      try { swapped = await client.replaceMicTrack(next); } catch {}
      if (!valid()) { next.close(); return; }
    }
    if (!swapped) await client.unpublish(prev);
    prev.close();
    prevClosed = true;
    if (!valid()) { next.close(); return; }
    if (!swapped) {
      await client.publish(next);
      if (!valid()) { next.close(); return; }
    }
    r.mic = next;
  } catch (e) {
    next?.close();
    if (!prevClosed) {
      // Old mic is still alive and published — keep r.mic pointing to prev so UI never hides a hot mic!
      if (prevGainNode && (!activeMicGainNode || activeMicGainCtx?.state === 'closed')) {
        activeMicGainNode = prevGainNode;
        activeMicGainCtx = prevGainCtx;
      }
    } else if (room === r && r.mic === prev) {
      r.mic = null;
      r.micWanted = false;
      saveActiveRoomSnapshot(r, true);
      roster(r);
      controls();
    }
    throw e;
  } finally {
    r.rebuildingMic = false;
  }
}

async function applySelfModerationState(r, nextMuted, nextDeafened, notify = true) {
  if (!r || room !== r) return;
  const prevMuted = Boolean(r.serverMuted);
  const prevDeafened = Boolean(r.serverDeafened);
  r.serverMuted = Boolean(nextMuted);
  r.serverDeafened = Boolean(nextDeafened);
  if (r.serverMuted) {
    r.micWanted = false;
    if (typeof vibeMod !== 'undefined') vibeMod?.onServerMuted?.();
  }
  if (r.serverDeafened) {
    r.deafened = true;
    if (!prevDeafened && notify) sfx.deafen();
  } else if (prevDeafened) {
    r.deafened = false;
    if (notify) sfx.undeafen();
  }
  if (r.serverMuted !== prevMuted || r.serverDeafened !== prevDeafened) saveActiveRoomSnapshot(r, true);

  if (r.serverMuted && r.mic) {
    const track = r.mic;
    if (typeof stopInjectedMicAudio === 'function') stopInjectedMicAudio(track);
    r.mic = null;
    r.speaking.delete(r.uid);
    try { if (!track._native) await r.client.unpublish(track); } catch {}
    try { track.close(); } catch {}
    sfx.micOff();
  }
  applyAudioVolumes(r);
  vibeMod?.onDeafenChanged?.();
  controls();
  roster(r);
  if (notify) {
    if (r.serverDeafened !== prevDeafened) {
      noteKey(r.serverDeafened ? 'serverDeafenedByHostNote' : 'serverUndeafenedByHostNote');
    } else if (r.serverMuted !== prevMuted) {
      noteKey(r.serverMuted ? 'serverMutedByHostNote' : 'serverUnmutedByHostNote');
    }
  }
}

async function microphone() {
  const r = room;
  if (!r?.joined) return;
  if (!r.mic && r.serverMuted) {
    noteKey('serverMutedBlockedNote');
    return;
  }
  if (r.leaving || r.switchingEngine || !r.client) return;
  const client = r.client;
  const turningOff = r.mic;
  if (turningOff) {
    // Commit the user's choice and stop any mic-injected SFX before any async shutdown.
    if (typeof stopInjectedMicAudio === 'function') stopInjectedMicAudio(turningOff);
    r.micWanted = false;
    saveActiveRoomSnapshot(r, true);
  }
  await stopMicTest(false);
  if (room !== r || r.leaving || client !== r.client || r.switchingEngine || r.mic !== turningOff) return;
  if (turningOff) {
    const track = turningOff;
    try {
      if (!track._native) await r.client.unpublish(track);
    } catch {} finally {
      try { track.close(); } catch {}
      if (r.mic === track) r.mic = null;
      r.speaking.delete(r.uid);
    }
    sfx.micOff();
  } else if (r.serverMuted) {
    return;
  } else if (isNativeAgoraVoice(r)) {
    const stub = createNativeMicStub(false);
    try { window.iosApp.voiceSetMute(false); } catch {}
    r.mic = stub;
    r.micWanted = true;
    sfx.micOn();
  } else {
    if (r.engine === 'agora' && r.client?.connectionState === 'DISCONNECTED') {
      await ensureAgoraConnected(r);
    }
    if (room !== r || !r.joined) return;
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
    const stale = () => room !== r || r.leaving || !r.joined || r.serverMuted || client !== r.client || r.switchingEngine;
    if (stale()) {
      track.close();
      return;
    }
    try { await client.publish(track); }
    catch (e) { track.close(); throw e; }
    if (stale()) {
      track.close();
      try { await client.unpublish(track); } catch {}
      return;
    }
    r.mic = track;
    r.micWanted = true;
    sfx.micOn();
    populateDevices(false);
  }
  saveActiveRoomSnapshot(r, true);
  roster(r);
}

function toggleDeafen() {
  const r = room;
  if (!r?.joined) return;
  if (r.serverDeafened) {
    noteKey('serverDeafenedBlockedNote');
    return;
  }
  r.deafened = !r.deafened;
  saveActiveRoomSnapshot(r, true);
  if (r.deafened) sfx.deafen();
  else sfx.undeafen();
  window.iosApp?.haptic?.('medium');
  applyAudioVolumes(r);
  vibeMod?.onDeafenChanged?.();
  controls();
  noteKey(r.deafened ? 'deafenEnabledNote' : 'deafenDisabledNote');
}

let stageOverlayRequestSeq = 0;

function clearDesktopStageOverlay(r) {
  if (r?.stageOverlayIdleTimer) {
    clearTimeout(r.stageOverlayIdleTimer);
    r.stageOverlayIdleTimer = null;
  }
  if (r) {
    r.stageOverlayReqGen = (r.stageOverlayReqGen || 0) + 1;
    r.stageOverlayAwake = false;
    r.stageOverlayReady = false;
    r.stageOverlayScreen = null;
    r.stageOverlayRequestId = 0;
    r.stageOverlayQueue = [];
  }
  desktopApp?.setStageOverlay?.({ active: false }).catch(() => {});
}

function handleDesktopStageOverlayInvalidated(requestId) {
  const r = room;
  if (!r || !requestId || r.stageOverlayRequestId !== requestId) return;
  if (r.stageOverlayScreen && r.screen !== r.stageOverlayScreen) return;
  if (r.stageOverlayIdleTimer) {
    clearTimeout(r.stageOverlayIdleTimer);
    r.stageOverlayIdleTimer = null;
  }
  r.stageOverlayReqGen = (r.stageOverlayReqGen || 0) + 1;
  r.stageOverlayAwake = false;
  r.stageOverlayReady = false;
  r.stageOverlayScreen = null;
  r.stageOverlayRequestId = 0;
  r.stageOverlayQueue = [];
}

function pushDesktopStageOverlayLazy(r, pushFn) {
  const screen = r?.screen;
  if (!screen?.published || screen?.rcMeta?.kind !== 'screen' || r.selfAcBlocked) return;
  if (!desktopApp?.setStageOverlay) return;
  if (r.stageOverlayScreen && r.stageOverlayScreen !== screen) {
    r.stageOverlayReqGen = (r.stageOverlayReqGen || 0) + 1;
    r.stageOverlayAwake = false;
    r.stageOverlayReady = false;
    r.stageOverlayScreen = null;
    r.stageOverlayRequestId = 0;
    r.stageOverlayQueue = [];
  }
  const resetIdle = () => {
    if (r.stageOverlayIdleTimer) clearTimeout(r.stageOverlayIdleTimer);
    r.stageOverlayIdleTimer = setTimeout(() => {
      r.stageOverlayIdleTimer = null;
      if (room === r && r.stageOverlayAwake) {
        r.stageOverlayReqGen = (r.stageOverlayReqGen || 0) + 1;
        r.stageOverlayAwake = false;
        r.stageOverlayReady = false;
        r.stageOverlayScreen = null;
        r.stageOverlayRequestId = 0;
        r.stageOverlayQueue = [];
        desktopApp?.setStageOverlay?.({ active: false }).catch(() => {});
      }
    }, 7500);
  };
  if (r.stageOverlayReady && r.stageOverlayScreen === screen) {
    resetIdle();
    pushFn();
    return;
  }
  if (!Array.isArray(r.stageOverlayQueue)) r.stageOverlayQueue = [];
  if (r.stageOverlayQueue.length < 24) r.stageOverlayQueue.push(pushFn);
  resetIdle();
  if (r.stageOverlayAwake && r.stageOverlayScreen === screen) return;
  const reqGen = (r.stageOverlayReqGen = (r.stageOverlayReqGen || 0) + 1);
  const requestId = ++stageOverlayRequestSeq;
  r.stageOverlayAwake = true;
  r.stageOverlayReady = false;
  r.stageOverlayScreen = screen;
  r.stageOverlayRequestId = requestId;
  const resetFailed = () => {
    if (room !== r || r.stageOverlayReqGen !== reqGen) return;
    if (r.stageOverlayIdleTimer) {
      clearTimeout(r.stageOverlayIdleTimer);
      r.stageOverlayIdleTimer = null;
    }
    r.stageOverlayAwake = false;
    r.stageOverlayReady = false;
    r.stageOverlayScreen = null;
    r.stageOverlayRequestId = 0;
    r.stageOverlayQueue = [];
  };
  const finishReady = () => {
    if (
      room !== r ||
      r.stageOverlayReqGen !== reqGen ||
      r.stageOverlayRequestId !== requestId ||
      r.screen !== screen ||
      !r.screen?.published ||
      r.selfAcBlocked ||
      !r.stageOverlayAwake
    ) return;
    r.stageOverlayReady = true;
    resetIdle();
    const queued = r.stageOverlayQueue || [];
    r.stageOverlayQueue = [];
    for (const fn of queued) { try { fn(); } catch {} }
  };
  desktopApp.setStageOverlay({
    active: true,
    requestId,
    sourceId: screen.rcMeta.sourceId || '',
    displayId: screen.rcMeta.displayId || '',
  }).then(ok => {
    if (room !== r || r.stageOverlayReqGen !== reqGen || r.stageOverlayRequestId !== requestId) return;
    if (ok === false) {
      resetFailed();
      return;
    }
    if (r.screen !== screen || !r.screen?.published || r.selfAcBlocked || !r.stageOverlayAwake) {
      resetFailed();
      return;
    }
    if (desktopApp.stageOverlayReadyAck) {
      finishReady();
    } else {
      setTimeout(finishReady, 160);
    }
  }).catch(() => {
    resetFailed();
  });
}

async function stopScreen(r, playSound = true) {
  const s = r.screen;
  if (!s) return;
  const wasPublished = Boolean(s.published);
  r.screen = null;
  if (r.rcState?.role === 'host' || r.rcPendingIn) {
    stopRemoteControl(r, 'ended', true);
  }
  clearDesktopStageOverlay(r);
  sendRcReady(r, false);
  if (rendering === s.video) video(null);
  try { s.video?.close(); } catch {}
  try { s.audio?.close(); } catch {}
  try { await s.client.leave(); } finally {
    if (playSound && wasPublished && room === r) sfx.streamOff();
    if (r.myStreamViewers) r.myStreamViewers.clear();
    updateStreamViewersUI(r);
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
  if (room?.engine === 'p2p' || room?.engine === 'cf') {
    cfg.adaptive = prefs.adaptiveVideo;
    cfg.mode = prefs.optMode;
  }
  if (prefs.optMode === 'detail') {
    cfg.minDownscaleWidth = width;
    cfg.minDownscaleHeight = height;
  }
  return cfg;
}

async function changeShareQuality(next, force = false) {
  const r = room;
  if (!canShare || (!force && next === shareQuality) || !Object.hasOwn(shareProfiles, next)) return;
  const screen = r?.screen;
  if (screen) {
    try {
      await screen.video.setEncoderConfiguration(shareEncoding(next));
      await screen.video.setOptimizationMode?.(prefs.optMode);
    } catch {
      if (room === r && r.screen === screen) {
        if (shareQualitySelect) shareQualitySelect.value = shareQuality;
        if (settingsShareQualitySelect) settingsShareQualitySelect.value = shareQuality;
        // WebRTC rolls back internally. Agora can partially commit on failure.
        if (r.engine === 'agora') await screen.video.setEncoderConfiguration(shareEncoding(shareQuality)).catch(() => {});
        if (r.screen === screen) {
          throw Object.assign(new Error(t('noteQualityFailed')), { i18nKey: 'noteQualityFailed' });
        }
      }
    }
  }
  if (screen && (room !== r || r.screen !== screen)) return;
  shareQuality = next;
  if (shareQualitySelect) shareQualitySelect.value = next;
  if (settingsShareQualitySelect) settingsShareQualitySelect.value = next;
  try { sessionStorage.setItem(shareQualityKey, next); } catch {}
  if (r?.screen) measure(r);
}

let activeLoopbackCtx = null;
let activeStreamGainNode = null;
function applyLiveStreamGain() {
  if (activeStreamGainNode && activeLoopbackCtx && activeLoopbackCtx.state !== 'closed') {
    const target = Math.max(1, Math.min(3, (prefs.streamGain || 160) / 100));
    try {
      activeStreamGainNode.gain.setTargetAtTime(target, activeLoopbackCtx.currentTime, 0.02);
    } catch {
      activeStreamGainNode.gain.value = target;
    }
  }
}
let softClipCurve = null;
function getSoftClipCurve() {
  if (softClipCurve) return softClipCurve;
  const n = 2048;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    // Smooth tanh soft clipper capped near 0.98 to catch <3ms compressor attack transients.
    curve[i] = Math.tanh(x * 1.45) * 0.98;
  }
  softClipCurve = curve;
  return curve;
}
function createStreamSoftLimiter(ctx) {
  const gain = ctx.createGain();
  gain.gain.value = Math.max(1, Math.min(3, (prefs.streamGain || 160) / 100));
  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = -6;
  comp.knee.value = 6;
  comp.ratio.value = 12;
  comp.attack.value = 0.003;
  comp.release.value = 0.12;
  const shaper = ctx.createWaveShaper();
  shaper.curve = getSoftClipCurve();
  shaper.oversample = 'none';
  gain.connect(comp);
  comp.connect(shaper);
  return { gain, comp: shaper };
}
async function wrapScreenAudioWithGain(engine, audioTrack) {
  if (!audioTrack) return audioTrack;
  if (!desktopApp?.isElectron && (Number(prefs.streamGain) || 160) <= 100) return audioTrack;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const rawTrack = audioTrack.getMediaStreamTrack?.();
  if (!AudioCtx || !rawTrack) return audioTrack;
  let ctx = null;
  let gain = null;
  let closed = false;
  try {
    ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' });
    activeLoopbackCtx = ctx;
    ctx.onstatechange = () => {
      if (!closed && ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
        ctx.resume().catch(() => {});
      }
    };
    if (ctx.state === 'suspended') {
      await Promise.race([
        ctx.resume().catch(() => {}),
        new Promise(res => setTimeout(res, 250)),
      ]);
    }
    // If browser autoplay policy kept the new AudioContext suspended (e.g. user spent >5s in picker),
    // fall back to the raw audio track so stream audio is NEVER transmitted as 100% silence!
    if (ctx.state !== 'running') {
      ctx.onstatechange = null;
      if (activeLoopbackCtx === ctx) activeLoopbackCtx = null;
      ctx.close().catch(() => {});
      return audioTrack;
    }
    const src = ctx.createMediaStreamSource(new MediaStream([rawTrack]));
    const chain = createStreamSoftLimiter(ctx);
    gain = chain.gain;
    const comp = chain.comp;
    activeStreamGainNode = gain;
    const dest = ctx.createMediaStreamDestination();
    src.connect(gain);
    comp.connect(dest);
    const outTrack = dest.stream.getAudioTracks()[0];
    if (!outTrack) {
      ctx.onstatechange = null;
      if (activeStreamGainNode === gain) activeStreamGainNode = null;
      if (activeLoopbackCtx === ctx) activeLoopbackCtx = null;
      ctx.close().catch(() => {});
      return audioTrack;
    }
    const wrapped = engine === 'agora'
      ? sdk.createCustomAudioTrack({ mediaStreamTrack: outTrack, encoderConfig: 'high_quality_stereo' })
      : wrapLocalAudioTrack(outTrack);
    const origClose = wrapped.close.bind(wrapped);
    wrapped.close = () => {
      if (closed) return;
      closed = true;
      if (activeStreamGainNode === gain) activeStreamGainNode = null;
      if (activeLoopbackCtx === ctx) activeLoopbackCtx = null;
      if (ctx) ctx.onstatechange = null;
      try { src.disconnect(); gain.disconnect(); comp.disconnect(); } catch {}
      try { ctx.close().catch(() => {}); } catch {}
      try { audioTrack.close(); } catch {}
      try { origClose(); } catch {}
    };
    return wrapped;
  } catch {
    if (gain && activeStreamGainNode === gain) activeStreamGainNode = null;
    if (ctx && activeLoopbackCtx === ctx) activeLoopbackCtx = null;
    if (ctx) ctx.onstatechange = null;
    try { ctx?.close?.().catch(() => {}); } catch {}
    return audioTrack;
  }
}
let localLoopbackOwnerGen = 0;
async function createDesktopLoopbackAudioTrack(engine, sourceId, isolateWindow) {
  if (!desktopApp?.startAudioLoopback || !desktopApp?.onAudioLoopbackChunk) return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  const ownerGen = ++localLoopbackOwnerGen;
  let started = false;
  let phase = 'starting'; // 'starting' | 'ready' | 'retrying' | 'closed'
  let isLegacy = false;
  let activeSessionId = null;
  let ctx = null;
  let node = null;
  let unsub = null;
  let unsubEnd = null;
  let workletUrl = '';
  let wrapped = null;
  let outputTrack = null;
  let deviceRetries = 0;
  let restartTimer = null;
  const earlyEndedById = new Map(); // sessionId -> reason (bounded)
  let earlyEndedLegacyReason = null;

  const stopOwnLoopback = sid => {
    if (!desktopApp?.stopAudioLoopback) return;
    try {
      if (sid != null) {
        desktopApp.stopAudioLoopback({ sessionId: sid }).catch(() => {});
      } else if (ownerGen === localLoopbackOwnerGen) {
        // Legacy desktop exe without sessionId: guard with local owner generation so old cleanup avoids stopping a newer track.
        desktopApp.stopAudioLoopback().catch(() => {});
      }
    } catch {}
  };

  const replayBufferedEnded = () => {
    if (phase !== 'ready') return;
    const reason = isLegacy
      ? earlyEndedLegacyReason
      : (activeSessionId != null ? earlyEndedById.get(activeSessionId) : null);
    earlyEndedById.clear();
    earlyEndedLegacyReason = null;
    if (reason) {
      queueMicrotask(() => handleEnded(reason, isLegacy ? undefined : activeSessionId));
    }
  };

  const handleEnded = (reason, sid) => {
    if (phase === 'closed') return;
    if (phase === 'starting' || phase === 'retrying') {
      // Buffer early ended events arriving during initial start/worklet await OR during retry startAudioLoopback await.
      if (sid != null) {
        if (phase === 'retrying' && activeSessionId != null && sid === activeSessionId) return;
        if (earlyEndedById.size >= 8) {
          const oldest = earlyEndedById.keys().next().value;
          earlyEndedById.delete(oldest);
        }
        earlyEndedById.set(sid, reason);
      } else if (ownerGen === localLoopbackOwnerGen) {
        earlyEndedLegacyReason = reason;
      }
      return;
    }
    // phase === 'ready'
    if (isLegacy) {
      if (sid != null || ownerGen !== localLoopbackOwnerGen) return;
    } else {
      if (sid == null || sid !== activeSessionId) return;
    }
    const isOwnOrMounting = !room?.screen?.audio || room.screen.audio === wrapped;
    if (!wrapped || !isOwnOrMounting) return;
    // Auto-restart WASAPI loopback on audio device switch (AUDCLNT_E_DEVICE_INVALIDATED) without dropping WebRTC track.
    const giveUp = () => {
      if (phase === 'closed') return;
      if (room?.screen?.audio === wrapped) {
        const screen = room.screen;
        screen.audio = null;
        try { Promise.resolve(screen.client?.unpublish?.([wrapped])).catch(() => {}); } catch {}
      }
      try { wrapped.close(); } catch {}
      if (ownerGen === localLoopbackOwnerGen) noteKey('audioLoopbackLostNote');
    };
    if (reason === 'device-invalidated' && deviceRetries < 3 && desktopApp.startAudioLoopback) {
      deviceRetries += 1;
      const expectedPreviousId = isLegacy ? null : activeSessionId;
      clearTimeout(restartTimer);
      restartTimer = setTimeout(async () => {
        if (phase === 'closed' || ownerGen !== localLoopbackOwnerGen || (room?.screen?.audio && room.screen.audio !== wrapped)) return;
        phase = 'retrying';
        earlyEndedById.clear();
        earlyEndedLegacyReason = null;
        const retryPayload = expectedPreviousId != null
          ? { sourceId, isolateWindow, expectedPreviousId }
          : { sourceId, isolateWindow };
        const retryRes = await desktopApp.startAudioLoopback(retryPayload).catch(() => null);
        if (phase === 'closed' || ownerGen !== localLoopbackOwnerGen || (room?.screen?.audio && room.screen.audio !== wrapped)) {
          if (retryRes?.ok) stopOwnLoopback(retryRes.sessionId ?? null);
          return;
        }
        if (retryRes?.ok) {
          activeSessionId = retryRes.sessionId ?? null;
          isLegacy = activeSessionId == null;
          phase = 'ready';
          replayBufferedEnded();
          return;
        }
        phase = 'ready';
        earlyEndedById.clear();
        earlyEndedLegacyReason = null;
        giveUp();
      }, 450);
      return;
    }
    giveUp();
  };

  try {
    // Register listeners BEFORE startAudioLoopback so ended events arriving during startup/worklet await are never missed.
    unsub = desktopApp.onAudioLoopbackChunk((chunk, sid) => {
      if (phase !== 'ready' || !node || !ctx || !chunk) return;
      if (isLegacy) {
        if (sid != null || ownerGen !== localLoopbackOwnerGen) return;
      } else {
        if (sid == null || sid !== activeSessionId) return;
      }
      const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      if (!u8.byteLength) return;
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const copy = new Uint8Array(u8.byteLength);
      copy.set(u8);
      const i16 = new Int16Array(copy.buffer, 0, Math.floor(copy.byteLength / 2));
      try { node.port.postMessage(i16, [i16.buffer]); } catch {}
    });
    if (desktopApp.onAudioLoopbackEnded) {
      unsubEnd = desktopApp.onAudioLoopbackEnded((reason, sid) => handleEnded(reason, sid));
    }

    const res = await desktopApp.startAudioLoopback({ sourceId, isolateWindow });
    if (!res?.ok) {
      phase = 'closed';
      try { unsub?.(); } catch {}
      try { unsubEnd?.(); } catch {}
      return null;
    }
    started = true;
    activeSessionId = res.sessionId ?? null;
    isLegacy = activeSessionId == null;
    if (ownerGen !== localLoopbackOwnerGen) {
      phase = 'closed';
      stopOwnLoopback(activeSessionId);
      try { unsub?.(); } catch {}
      try { unsubEnd?.(); } catch {}
      return null;
    }

    ctx = new AudioCtx({ sampleRate: res.sampleRate || 48000, latencyHint: 'interactive' });
    activeLoopbackCtx = ctx;
    if (ctx.state === 'suspended') {
      await Promise.race([
        ctx.resume().catch(() => {}),
        new Promise(r => setTimeout(r, 250)),
      ]);
    }
    if (ctx.state !== 'running') throw new Error('audioctx-suspended');
    if (!ctx.audioWorklet) throw new Error('no-audioworklet');

    const workletCode = `
      class PcmRingProcessor extends AudioWorkletProcessor {
        constructor() {
          super();
          this.cap = 14400; // 300ms capacity
          this.prebuf = 1440; // 30ms jitter prebuffer on sound onset
          this.highWater = 4800; // 100ms drift ceiling
          this.targetWater = 2400; // trim back to 50ms on positive clock drift
          this.priming = true;
          this.fadeIn = 0;
          this.fadeOut = 0;
          this.lastL = 0;
          this.lastR = 0;
          this.l = new Float32Array(this.cap);
          this.r = new Float32Array(this.cap);
          this.rd = 0;
          this.wr = 0;
          this.avail = 0;
          this.port.onmessage = e => {
            const pcm = e.data;
            if (!pcm || !pcm.length) return;
            const totalFrames = pcm.length >> 1;
            const startFrame = totalFrames > this.cap ? (totalFrames - this.cap) : 0;
            const frames = totalFrames - startFrame;
            if (frames >= this.cap) {
              this.rd = 0; this.wr = 0; this.avail = 0;
            } else if (this.avail + frames > this.cap) {
              const drop = this.avail + frames - this.cap;
              this.rd = (this.rd + drop) % this.cap;
              this.avail -= drop;
            }
            for (let i = 0; i < frames; i++) {
              const idx = (startFrame + i) * 2;
              this.l[this.wr] = pcm[idx] / 32768;
              this.r[this.wr] = pcm[idx + 1] / 32768;
              this.wr = (this.wr + 1) % this.cap;
            }
            this.avail += frames;
            if (this.avail > this.highWater) {
              const trim = this.avail - this.targetWater;
              this.rd = (this.rd + trim) % this.cap;
              this.avail -= trim;
              this.fadeIn = 32;
            }
            if (this.priming && this.avail >= this.prebuf) {
              this.priming = false;
              this.fadeIn = 32;
            }
          };
        }
        process(_inputs, outputs) {
          const out = outputs[0];
          if (!out || !out[0]) return true;
          const outL = out[0];
          const outR = out[1] || out[0];
          const n = outL.length;
          if (this.priming) {
            for (let i = 0; i < n; i++) {
              if (this.fadeOut > 0) {
                const g = --this.fadeOut / 32;
                outL[i] = this.lastL * g;
                outR[i] = this.lastR * g;
              } else {
                outL[i] = 0;
                outR[i] = 0;
              }
            }
            return true;
          }
          for (let i = 0; i < n; i++) {
            if (this.avail > 0) {
              let sL = this.l[this.rd];
              let sR = this.r[this.rd];
              this.rd = (this.rd + 1) % this.cap;
              this.avail--;
              if (this.fadeIn > 0) {
                const g = (32 - --this.fadeIn) / 32;
                sL *= g;
                sR *= g;
              }
              this.lastL = sL;
              this.lastR = sR;
              outL[i] = sL;
              outR[i] = sR;
            } else {
              if (!this.priming) {
                this.priming = true;
                this.fadeOut = 32;
              }
              if (this.fadeOut > 0) {
                const g = --this.fadeOut / 32;
                outL[i] = this.lastL * g;
                outR[i] = this.lastR * g;
              } else {
                outL[i] = 0;
                outR[i] = 0;
              }
            }
          }
          return true;
        }
      }
      registerProcessor('startalk-pcm-ring', PcmRingProcessor);
    `;
    workletUrl = URL.createObjectURL(new Blob([workletCode], { type: 'application/javascript' }));
    await ctx.audioWorklet.addModule(workletUrl);
    URL.revokeObjectURL(workletUrl);
    workletUrl = '';

    if (ownerGen !== localLoopbackOwnerGen) throw new Error('superseded');

    node = new AudioWorkletNode(ctx, 'startalk-pcm-ring', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    const { gain, comp } = createStreamSoftLimiter(ctx);
    activeStreamGainNode = gain;
    const dest = ctx.createMediaStreamDestination();
    node.connect(gain);
    comp.connect(dest);

    const msTrack = outputTrack = dest.stream.getAudioTracks()[0];
    if (!msTrack) throw new Error('no-dest-track');

    wrapped = engine === 'agora'
      ? sdk.createCustomAudioTrack({ mediaStreamTrack: msTrack, encoderConfig: 'high_quality_stereo' })
      : wrapLocalAudioTrack(msTrack);

    const origClose = wrapped.close.bind(wrapped);
    wrapped.close = () => {
      if (phase === 'closed') return;
      phase = 'closed';
      clearTimeout(restartTimer);
      if (activeStreamGainNode === gain) activeStreamGainNode = null;
      if (activeLoopbackCtx === ctx) activeLoopbackCtx = null;
      try { unsub?.(); } catch {}
      try { unsubEnd?.(); } catch {}
      stopOwnLoopback(activeSessionId);
      try { node.disconnect(); gain.disconnect(); comp.disconnect(); } catch {}
      try { ctx.close().catch(() => {}); } catch {}
      try { origClose(); } catch {}
    };

    wrapped._loopbackEnded = () => phase === 'closed';
    phase = 'ready';
    // Replay any ended event that arrived during the startAudioLoopback -> worklet setup await window.
    replayBufferedEnded();

    return wrapped;
  } catch (err) {
    console.warn('[StarTalk] process loopback unavailable:', err?.name || 'error');
    try { outputTrack?.stop(); } catch {}
    try { node?.disconnect(); } catch {}
    phase = 'closed';
    clearTimeout(restartTimer);
    if (activeLoopbackCtx === ctx) {
      activeLoopbackCtx = null;
      activeStreamGainNode = null;
    }
    if (workletUrl) try { URL.revokeObjectURL(workletUrl); } catch {}
    try { unsub?.(); } catch {}
    try { unsubEnd?.(); } catch {}
    try { ctx?.close?.().catch(() => {}); } catch {}
    if (started) stopOwnLoopback(activeSessionId);
    return null;
  }
}

async function chooseElectronSource() {
  const dialog = $('sourceDialog');
  const grid = $('captureGrid');
  const confirmBtn = $('confirmSourceBtn');
  const audioCheck = $('captureAudio');
  const isolateRow = $('captureIsolateRow');
  const isolateCheck = $('captureIsolateAudio');
  const tabScreens = $('pickerTabScreens');
  const tabWindows = $('pickerTabWindows');
  let activeKind = 'screen';
  // null selects the initial default. Empty means a previous choice vanished.
  let selectedId = null;
  let allSources = [];
  let finished = false;
  const cardsById = new Map();

  function syncIsolateRow() {
    if (!isolateRow) return;
    const show = Boolean(desktopApp?.startAudioLoopback && activeKind === 'window' && audioCheck?.checked);
    isolateRow.hidden = !show;
  }

  function renderCards() {
    tabScreens.setAttribute('aria-selected', String(activeKind === 'screen'));
    tabWindows.setAttribute('aria-selected', String(activeKind === 'window'));
    syncIsolateRow();
    const filtered = allSources.filter(s => s.kind === activeKind);
    const ids = new Set(filtered.map(s => s.id));
    if (selectedId === null) selectedId = filtered[0]?.id ?? null;
    else if (!ids.has(selectedId)) selectedId = '';
    confirmBtn.disabled = !selectedId;
    for (const id of cardsById.keys()) if (!ids.has(id)) cardsById.delete(id);
    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'capture-empty';
      empty.textContent = t('pickerEmpty');
      grid.replaceChildren(empty);
      return;
    }
    const cards = filtered.map(src => {
      const id = src.id;
      const cached = cardsById.get(id);
      if (cached && cached.icon === src.appIcon) {
        if (cached.thumbnail !== src.thumbnail) {
          cached.thumb.src = src.thumbnail || '';
          cached.thumbnail = src.thumbnail;
        }
        if (cached.name.title !== src.name) {
          cached.thumb.alt = cached.name.title = cached.name.textContent = src.name;
        }
        const selected = String(id === selectedId);
        if (cached.btn.getAttribute('aria-selected') !== selected) cached.btn.setAttribute('aria-selected', selected);
        return cached.btn;
      }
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
        if (finished || cardsById.get(id)?.btn !== btn) return;
        cardsById.get(selectedId)?.btn.setAttribute('aria-selected', 'false');
        selectedId = id;
        btn.setAttribute('aria-selected', 'true');
        confirmBtn.disabled = false;
      };
      btn.ondblclick = () => {
        if (!finished && selectedId === id && cardsById.get(id)?.btn === btn) finish(true);
      };
      cardsById.set(id, { btn, name, thumb, icon: src.appIcon, thumbnail: src.thumbnail });
      return btn;
    });
    syncChildNodes(grid, cards);
  }

  let loading = false;
  async function loadSources(silent = false) {
    if (finished || loading || !dialog.open || (silent && document.hidden)) return;
    loading = true;
    try {
      const next = await desktopApp.listSources();
      if (finished || !dialog.open) return;
      allSources = next;
      renderCards();
    } finally {
      loading = false;
    }
  }

  let finish;
  let pollTimer = null;
  return new Promise(resolve => {
    finish = ok => {
      if (finished) return;
      finished = true;
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
      dialog.removeEventListener('close', onClose);
      if (dialog.open) dialog.close();
      const pickedSrc = allSources.find(s => s.id === selectedId);
      allSources = [];
      cardsById.clear();
      grid.replaceChildren();
      confirmBtn.disabled = true;
      resolve(ok && selectedId && pickedSrc?.kind === activeKind ? {
        id: selectedId,
        displayId: pickedSrc?.displayId || '',
        kind: pickedSrc.kind,
        audio: audioCheck.checked,
        isolateAudio: Boolean(isolateCheck?.checked),
        allowDraw: $('captureAllowDraw') ? Boolean($('captureAllowDraw').checked) : true,
        allowDanmaku: $('captureAllowDanmaku') ? Boolean($('captureAllowDanmaku').checked) : true,
        quality: shareQualitySelect?.value || shareQuality,
      } : null);
    };
    const onClose = () => { if (!dialog.open) finish(false); };
    dialog.addEventListener('close', onClose);
    confirmBtn.disabled = true;
    if (audioCheck) audioCheck.onchange = syncIsolateRow;
    syncIsolateRow();
    function selectKind(kind) {
      if (kind === activeKind) return;
      activeKind = kind;
      selectedId = null;
      renderCards();
    }
    tabScreens.onclick = () => selectKind('screen');
    tabWindows.onclick = () => selectKind('window');
    $('refreshSources').onclick = () => loadSources(false).catch(noteError);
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
  if (!r?.joined || r.leaving || r.capturePending || r.switchingEngine || r.retryEngine || r.voiceRepairFailed) return;
  r.capturePending = true;
  try { return await captureAndPublish(r); }
  finally { r.capturePending = false; }
}

async function captureAndPublish(r) {
  const epoch = r.engineEpoch;
  const engine = r.engine || 'agora';
  const valid = () => room === r && r.joined && !r.leaving && !r.switchingEngine && r.engineEpoch === epoch && r.engine === engine;
  const switching = Boolean(r.screen);
  const isElectronPicker = Boolean(desktopApp?.isElectron && desktopApp.listSources && desktopApp.prepareCapture);
  let audioMode = 'auto';
  let rcMeta = null;
  let customAudio = null;
  let isolateRequested = false;
  let isolateFallback = false;
  let requestedQuality = shareQuality;
  if (isElectronPicker) {
    const picked = await chooseElectronSource();
    if (!picked || !valid()) return;
    if (picked.quality && Object.hasOwn(shareProfiles, picked.quality)) {
      requestedQuality = picked.quality;
    }
    rcMeta = {
      sourceId: picked.id,
      displayId: picked.displayId || '',
      kind: picked.kind || 'window',
      allowDraw: picked.allowDraw !== false,
      allowDanmaku: picked.allowDanmaku !== false,
    };
    if (switching) {
      await stopScreen(r, false);
      if (engine === 'agora') await new Promise(res => setTimeout(res, 120));
      if (!valid()) return;
    }
    // Fail-closed privacy: evaluate per-window isolation request independently of whether startAudioLoopback exists.
    isolateRequested = Boolean(picked.audio && picked.kind === 'window' && picked.isolateAudio);
    if (picked.audio && desktopApp.startAudioLoopback) {
      customAudio = await createDesktopLoopbackAudioTrack(engine, picked.id, isolateRequested);
      if (!valid()) {
        try { customAudio?.close(); } catch {}
        return;
      }
    }
    if (isolateRequested && !customAudio) {
      isolateFallback = true;
    }
    const useNativeLoopback = Boolean(picked.audio && !isolateRequested && !customAudio);
    try {
      const prepared = await desktopApp.prepareCapture(picked.id, useNativeLoopback);
      if (prepared === false || !valid()) {
        try { customAudio?.close(); } catch {}
        return;
      }
    } catch (prepErr) {
      try { customAudio?.close(); } catch {}
      throw prepErr;
    }
    audioMode = useNativeLoopback ? 'auto' : 'disable';
  }
  // Invoke capture within the click gesture (on web, keep old stream live until the user picks a new one).
  const activeCodec = prefs.codec;
  let result;
  try {
    const capturePromise = createScreenTrackForEngine(engine, {
      prepareVideoOnly: isElectronPicker ? async () => {
        if (!valid()) return false;
        const ok = await desktopApp.prepareCapture(rcMeta.sourceId, false);
        return ok !== false && valid();
      } : undefined,
      encoderConfig: shareEncoding(requestedQuality),
      optimizationMode: prefs.optMode,
    }, audioMode);
    if (IS_IOS_DEVICE && !isElectronPicker) {
      // iOS WebKit hangs getDisplayMedia() forever if the user dismisses the broadcast sheet by tapping outside.
      // Unlock UI cleanly when focus/interaction returns to the page and dispose any late-resolving tracks.
      let settled = false;
      let cancelTimer = null;
      let onInteract = null;
      result = await new Promise((resolve, reject) => {
        const cleanup = () => {
          clearTimeout(cancelTimer);
          if (onInteract) {
            document.removeEventListener('pointerdown', onInteract, true);
            window.removeEventListener('focus', onInteract);
          }
        };
        const abortCancelled = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(null);
        };
        capturePromise.then(res => {
          if (settled) {
            const list = Array.isArray(res) ? res : [res];
            for (const tr of list) { try { tr?.close?.(); } catch {} }
            return;
          }
          settled = true;
          cleanup();
          resolve(res);
        }, err => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        });
        cancelTimer = setTimeout(() => {
          if (settled) return;
          onInteract = () => abortCancelled();
          document.addEventListener('pointerdown', onInteract, true);
          window.addEventListener('focus', onInteract);
        }, 450);
      });
      if (!result) {
        try { customAudio?.close(); } catch {}
        return;
      }
    } else {
      result = await capturePromise;
    }
  } catch (err) {
    if (err && typeof err === 'object') err._isScreenShare = true;
    try { customAudio?.close(); } catch {}
    throw err;
  }
  let [v, a] = Array.isArray(result) ? result : [result, null];
  if (customAudio) {
    if (a && a !== customAudio) {
      try { a.close(); } catch {}
    }
    a = customAudio._loopbackEnded?.() ? null : customAudio;
    if (!a && isolateRequested) isolateFallback = true;
  } else if (isolateRequested) {
    // Privacy guard: never publish an unintended non-isolated system audio track when window isolation was requested.
    if (a) {
      try { a.close(); } catch {}
      a = null;
    }
  } else if (a) {
    a = await wrapScreenAudioWithGain(engine, a);
  }
  if (!valid()) {
    try { v?.close(); } catch {}
    try { a?.close(); } catch {}
    return;
  }
  if (!isElectronPicker && switching && r.screen) {
    await stopScreen(r, false);
    await new Promise(res => setTimeout(res, 120));
    if (!valid()) {
      try { v?.close(); } catch {}
      try { a?.close(); } catch {}
      return;
    }
  }
  let s;
  try {
    if (!valid() || !v) {
      try { v?.close(); } catch {}
      try { a?.close(); } catch {}
      return;
    }
    s = { client: createRtcClientForEngine(r, engine, true), video: v, audio: a, activeCodec, rcMeta };
    r.screen = s;
    bind(r, s.client, true);
    updateCodecHint();
    v.on('track-ended', () => { if (r.screen === s) stopScreen(r).catch(e => noteError(e)); });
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
    await s.client.publish(s.audio ? [v, s.audio] : [v]);
    if (room !== r || r.leaving || r.screen !== s || r.engine !== engine) return;
    s.published = true;
    if (shareQuality !== requestedQuality) {
      shareQuality = requestedQuality;
      if (settingsShareQualitySelect) settingsShareQualitySelect.value = shareQuality;
      if (shareQualitySelect) shareQualitySelect.value = shareQuality;
      try { sessionStorage.setItem(shareQualityKey, shareQuality); } catch {}
    }
    if (r.rcState?.role === 'viewer') stopRemoteControl(r, 'ended', true);
    else if (r.rcPendingOut) {
      sendRoomWs(r, { type: 'rc-revoke', toUid: r.rcPendingOut, reason: 'cancelled' });
      r.rcPendingOut = 0;
    }
    wants = 'mine';
    let acNow = false;
    if (desktopApp?.getAntiCheatStatus) {
      acNow = Boolean(await desktopApp.getAntiCheatStatus().catch(() => false));
    }
    if (room !== r || !r.joined || r.screen !== s) return;
    r.selfAcBlocked = acNow;
    const canRcHost = Boolean(desktopApp?.isElectron && desktopApp?.rcSetActive && s.rcMeta?.kind === 'screen' && !acNow);
    const drawOff = s.rcMeta?.allowDraw === false;
    sendRcReady(r, canRcHost, acNow, drawOff);
    // Keep desktop stageOverlayWindow lazy-created on demand (only when draw/danmaku arrives)
    // so full-screen transparent overlay never breaks Windows MPO / Independent Flip during gaming!
    clearDesktopStageOverlay(r);
    sfx.streamOn();
    updateStreamViewersUI(r);
    if (s.audio) {
      noteKey('noteShareWithAudio');
    } else if (isolateFallback) {
      noteKey('pickerIsolateFallbackNote');
    } else if (v?._audioFailReason && v._audioFailReason !== 'no-audio-track') {
      const audioErr = new Error(`${t('noteShareNoAudio')} (${v._audioFailReason})`);
      audioErr._isScreenShare = true;
      noteError(audioErr);
    } else {
      noteKey(isElectronPicker ? 'noteShareNoAudio' : 'noteShareNoAudioWeb');
    }
    schedule(r);
    measure(r);
  } catch (e) {
    if (s && r.screen === s) await stopScreen(r).catch(() => {});
    else if (!s) {
      try { v?.close(); } catch {}
      try { a?.close(); } catch {}
    }
    throw e;
  }
}

const finite = n => Number.isFinite(n) ? n : null;
const kbps = bps => Number.isFinite(bps) ? Math.round(bps / 1000) : null;
const format = (n, unit) => Number.isFinite(n) ? n + unit : '—';

function metrics(data = {}) {
  lastMetricsData = data;
  const put = (id, text) => {
    const el = $(id);
    if (el.textContent !== text) el.textContent = text;
  };
  const sendingOnly = !data.watching && data.sendingScreen;
  const w = sendingOnly ? data.sendWidth : data.width;
  const h = sendingOnly ? data.sendHeight : data.height;
  const fpsVal = sendingOnly ? data.sendFps : data.fps;
  const brVal = sendingOnly ? data.sendKbps : data.bitrateKbps;
  put('resolution', w && h ? w + ' × ' + h : '—');
  put('fps', format(fpsVal, ' fps'));
  put('bitrate', format(brVal, ' kbps'));
  put('freeze', format(data.freezeSeconds, t('unitSeconds')));
  const total = data.lostPackets + data.receivedPackets;
  put('loss', total > 0 ? (100 * data.lostPackets / total).toFixed(1) + '%' : '—');
  put('rtt', format(data.edgeRttMs, ' ms'));
  put('voiceLoss', Number.isFinite(data.voiceLoss) ? data.voiceLoss.toFixed(1) + '%' : '—');
  put('voiceJitter', format(data.voiceJitter, ' ms'));
  const hideVoice = room?.engine === 'agora';
  for (const id of ['voiceLossRow', 'voiceJitterRow']) {
    const row = $(id);
    if (row.hidden !== hideVoice) row.hidden = hideVoice;
  }
  put('statsHint', data.watching
    ? t('statsActive')
    : (sendingOnly ? t('statsSending') : t('statsIdle')));
  updateLivePill(data);
}

let autoRejoining = false;
let lastAutoRejoinAt = 0;

async function handleSessionExpired(r) {
  if (!r || room !== r || !r.joined || r.leaving || autoRejoining) return;
  const code = r.roomCode || '';
  const wantMic = Boolean(r.micWanted && !r.serverMuted);
  const wantDeaf = Boolean(r.deafened && !r.serverDeafened);
  const now = Date.now();
  // Try seamless silent re-join once if we know the room code and haven't looped within 15s.
  if (code && now - lastAutoRejoinAt > 15000) {
    autoRejoining = true;
    lastAutoRejoinAt = now;
    const prevStartMuted = startMuted;
    const prevStartDeaf = startDeaf;
    try {
      await leave(false);
      legacyInvite = '';
      setEntryMode('join');
      if (roomCodeInput) roomCodeInput.value = formatRoomCode(code);
      startMuted = !wantMic;
      startDeaf = wantDeaf;
      await join();
      startMuted = prevStartMuted;
      startDeaf = prevStartDeaf;
      controls();
      if (room?.joined) noteKey('sessionAutoRejoinedNote');
      return;
    } catch {
      startMuted = prevStartMuted;
      startDeaf = prevStartDeaf;
      controls();
      // Room closed, locked, or offline — fall through to clean leave alert.
    } finally {
      autoRejoining = false;
    }
  }
  await leave(false).catch(() => {});
  noteKey('sessionExpiredLeftNote');
}

// A server round trip and the RTC media path measure different things.
// A P2P sample cannot attribute a slowdown to either participant.
function networkSnapshot(r, now) {
  const state = r.client?.connectionState;
  const offline = navigator.onLine === false || r.chatWs?.readyState !== WebSocket.OPEN;
  const down = r.voiceRepairFailed || state === 'DISCONNECTED' || state === 'RECONNECTING';
  const waiting = r.switchingEngine || state === 'CONNECTING';
  const timedOut = !offline && (r.netTimeout || (r.probe && now - r.probe.at >= 4000));
  const service = !offline && !timedOut && now - r.netAt < 14000 ? r.netMs : null;
  const sample = r.netMedia;
  const media = !offline && !down && !waiting && sample && sample.epoch === r.engineEpoch &&
    now - sample.at < 20000 ? sample : null;
  const hasMediaRtt = Number.isFinite(media?.rtt);
  const mediaRtt = hasMediaRtt ? media.rtt : 0;
  const serviceRtt = service ?? 0;
  const jitter = media?.jitter ?? 0;
  const loss = media?.loss ?? 0;
  const p2pStalled = Boolean(r.engine === 'p2p' && media?.peerUid && !hasMediaRtt && (media.relayForced || media.iceState === 'failed'));
  let level = 'good';
  if (offline) level = 'offline';
  else if (waiting) level = 'waiting';
  else if (down || p2pStalled) level = 'down';
  else if (timedOut || (hasMediaRtt ? mediaRtt >= 250 : serviceRtt >= 500) || jitter >= 60 || loss >= 5) level = 'bad';
  else if ((hasMediaRtt ? (mediaRtt >= 120 || serviceRtt >= 800) : serviceRtt >= 120) || jitter >= 30 || loss >= 2) level = 'fair';
  else if (service == null && !hasMediaRtt) level = 'waiting';
  return { level, service, timedOut, media };
}

function probeRoom(r, interval = 6000) {
  if (r.chatWs?.readyState !== WebSocket.OPEN || navigator.onLine === false) return;
  const now = Date.now();
  if (r.probe && now - r.probe.at < 4000) return;
  if (now - r.lastProbeSent < interval) return;
  const id = (r.probeId || 0) + 1;
  try {
    r.chatWs.send(JSON.stringify({ type: 'ping', probe: id }));
    if (!r.lastWsProbeAt) r.lastWsProbeAt = now;
    r.probeId = id;
    if (r.probe) r.netTimeout = true;
    r.probe = { id, at: now, start: performance.now() };
    r.lastProbeSent = now;
  } catch { r.netTimeout = true; }
}

function acceptProbe(r, msg) {
  if (!r.probe || r.probe.id !== msg.probe) return false;
  r.netMs = Math.max(0, Math.round(performance.now() - r.probe.start));
  r.netAt = Date.now();
  r.netTimeout = false;
  r.probe = null;
  return true;
}

function resetNetwork(r) {
  r.netAt = r.lastProbeSent = undefined;
  r.netMedia = r.probe = null;
  r.netTimeout = false;
}

function renderNetwork(r) {
  if (!r?.joined || r !== room || r.leaving) return;
  const icon = $('netSignal');
  if (!icon) return;
  const { level, service, timedOut, media } = networkSnapshot(r, Date.now());
  const status = t('net_' + level);
  const summary = icon.parentElement;
  const label = [engineShortLabel(r.engine), status, t('engineTitle')].join(' · ');
  if (icon.dataset.state !== level) icon.dataset.state = level;
  if (summary.getAttribute('aria-label') !== label) summary.setAttribute('aria-label', label);
  if (!$('roomEngine').open && !r.netPeek) return;
  const put = (id, text) => {
    const el = $(id);
    if (el.textContent !== text) el.textContent = text;
  };
  const ms = n => Number.isFinite(n) ? Math.round(n) + ' ms' : '—';
  put('netStatus', status);
  put('netService', timedOut ? t('netTimeout') : ms(service));
  put('netRoute', media?.peerUid ? ('P2P' + (media.relayed ? ' (TURN)' : '') + ' ↔ ' + displayName(r, media.peerUid)) : t('netMedia') + ' · ' + engineShortLabel(r.engine));
  put('netMedia', ms(media?.rtt));
  put('netJitter', ms(media?.jitter));
  put('netLoss', Number.isFinite(media?.loss) ? Number(media.loss.toFixed(1)) + '%' : '—');
  let hintKey = r.engine === 'p2p' ? 'netP2p' : 'netRelay';
  let hintExtra = '';
  if (r.engine === 'p2p') {
    const live = r.client?.getRTCStats?.() || media;
    const hasPeer = Boolean(live?.peerUid || media?.peerUid);
    const hasRtt = Number.isFinite(media?.rtt);
    if (hasPeer && !hasRtt) {
      hintKey = live.hasTurn === false ? 'netP2pNoTurn' : (live.relayForced ? 'netP2pRelaying' : 'netP2pConnecting');
      const parts = [];
      if (live.turnStatus) parts.push('TURN:' + live.turnStatus);
      parts.push('L:' + (live.localCands || 'none'));
      parts.push('R:' + (live.remoteCands || 'none'));
      if (live.iceState) parts.push(live.iceState);
      hintExtra = ' [' + parts.join(' · ') + ']';
    } else if (media?.relayed) {
      hintKey = 'netP2pTurnHint';
    }
  }
  put('netHint', t(hintKey) + hintExtra);
}

function bindNetworkPreview() {
  const panel = $('roomEngine');
  const trigger = panel.querySelector('summary');
  const readout = $('netReadout');
  const holder = readout.parentElement;
  let timer, previewRoom;
  function hide() {
    clearTimeout(timer);
    if (!previewRoom) return;
    previewRoom.netPeek = false;
    previewRoom = null;
    readout.classList.remove('net-peek');
    readout.style.removeProperty('left');
    readout.style.removeProperty('top');
    holder.prepend(readout);
  }
  function refresh() {
    if (!room?.joined) return;
    renderNetwork(room);
    if (!room.measuring && (!room.lastInspectAt || Date.now() - room.lastInspectAt > 1200)) {
      room.lastInspectAt = Date.now();
      measure(room);
    }
  }
  trigger.addEventListener('pointerenter', e => {
    if (e.pointerType !== 'mouse' || panel.open) return;
    const r = room;
    timer = setTimeout(() => {
      if (panel.open || panel.hidden || !r?.joined || room !== r || r.leaving) return;
      const rect = trigger.getBoundingClientRect();
      previewRoom = r;
      r.netPeek = true;
      readout.classList.add('net-peek');
      document.body.append(readout);
      readout.style.left = Math.max(8, Math.min(innerWidth - readout.offsetWidth - 8,
        rect.left + (rect.width - readout.offsetWidth) / 2)) + 'px';
      readout.style.top = rect.bottom + 8 + 'px';
      refresh();
    }, 160);
  });
  trigger.addEventListener('pointerleave', hide);
  trigger.addEventListener('click', hide);
  panel.addEventListener('toggle', () => {
    hide();
    if (panel.open) refresh();
  });
  window.addEventListener('blur', hide);
  window.addEventListener('resize', hide);
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      hide();
      if (panel.open) closeDetailsPopover(panel);
    }
  });
  return hide;
}


function measure(r) {
  if (!r?.joined || r.leaving || room !== r || r.switchingEngine) return;
  syncIdleCapture(r);
  const inspecting = r.netPeek || $('roomEngine')?.open;
  if (!document.hidden && (!prefs.gameMode || !roomInBackground() || inspecting)) {
    if (chatSocketStalled(r)) {
      expireChatSocket(r, r.chatWs, 'ping-timeout');
    } else {
      probeRoom(r, inspecting ? 1800 : 6000);
    }
  } else if (r.chatWs?.readyState === WebSocket.OPEN && navigator.onLine !== false) {
    // Keep server WS heartbeat safely under the 95s TTL even when Chromium throttles background intervals.
    probeRoom(r, 25000);
  }
  if (r.measuring) { r.measureAgain = true; return; }
  r.measuring = true;
  collectMetrics(r).catch(() => {}).finally(() => {
    r.measuring = false;
    renderNetwork(r);
    if (r.measureAgain) {
      r.measureAgain = false;
      measure(r);
    }
  });
}

function reconcileGhostPeers(r, res, now = Date.now()) {
  if (!r || room !== r || !r.joined || r.leaving || r.switchingEngine || r.retryEngine || !r.client) return;
  if (!Array.isArray(res?.onlineUids)) return;
  const selfUid = Number(r.uid);
  const rtc = r.engine !== 'agora' && Array.isArray(res.rtcOnlineUids) ? new Set(res.rtcOnlineUids.map(Number)) : null;
  const users = new Set((r.client.remoteUsers || []).map(u => Number(u.uid)));
  const missing = res.onlineUids.map(Number).filter(uid => Number.isFinite(uid) && uid > 0 &&
    uid !== selfUid && !isScreen(uid) && !isIgnoredRemoteUid(r, uid) && (!rtc || rtc.has(uid)) && !users.has(uid));
  // A socket may still say OPEN long after the server has retired it. Require two
  // fresh samples on the same socket before replacing just the signalling channel.
  const ws = r.chatWs;
  if (ws?.readyState === WebSocket.OPEN && !res.onlineUids.some(id => Number(id) === selfUid)) {
    const prev = r.absentSocket;
    if (prev?.ws === ws && now - prev.at >= 12000 && now - prev.at <= 90000 &&
        (!r.socketHealedAt || now - r.socketHealedAt >= 45000)) {
      r.absentSocket = null;
      r.socketHealedAt = now;
      r.ghostMissCount = 0;
      connectChat(r, true);
      return;
    }
    if (prev?.ws !== ws || now - prev.at > 90000) r.absentSocket = { ws, at: now };
  } else r.absentSocket = null;
  // Agora can stay RECONNECTING even with a populated cached roster.
  const stalled = r.engine === 'agora' && ['DISCONNECTED','RECONNECTING'].includes(r.client.connectionState);
  if (!stalled) r.agoraStalledAt = 0;
  else if (!r.agoraStalledAt) r.agoraStalledAt = now;
  if (stalled && now - r.agoraStalledAt >= 30000) missing.push(selfUid);
  const selfMissing = rtc && !rtc.has(selfUid);
  if (selfMissing && r.chatWs?.readyState === WebSocket.OPEN) r.client.reannounce?.();
  if (r.engine !== 'agora' && r.chatWs?.readyState !== WebSocket.OPEN) {
    r.ghostMissCount = 0;
    if (!r.chatRetry && (!r.chatWs || r.chatWs.readyState >= 2)) connectChat(r, true);
    return;
  }
  const key = r.engine + ':' + missing.sort((a,b) => a-b).join(',');
  if (r.ghostPeerKey !== key || now - r.ghostSince > 90000) r.ghostMissCount = 0;
  r.ghostPeerKey = key;
  if (!missing.length) { r.ghostMissCount = 0; return; }
  if (!r.ghostMissCount) {
    r.ghostMissCount = 1;
    r.ghostSince = now;
    if (r.engine === 'agora') ensureAgoraConnected(r).catch(() => {});
    else if (!selfMissing) r.client.reannounce?.();
    return;
  }
  // Detailed metrics may poll every second. Require sustained absence of the SAME peers.
  if (now - r.ghostSince < 12000 || (r.lastGhostHealAt && now - r.lastGhostHealAt < 45000)) return;
  if (r.rebuildingMic || r.agoraRejoinPromise || r.capturePending || (typeof busy !== 'undefined' && busy)) return;
  r.lastGhostHealAt = now;
  r.ghostMissCount = 0;
  if (r.screen && r.engine !== 'agora') {
    r.client.reannounce?.();
    r.client.recoverConnection?.(true);
    return;
  }
  applyEngineSwitch(r, r.engine, 0, true).catch(() => {});
}

async function reconnectVoice(r) {
  if (!r?.joined || room !== r || r.leaving || r.switchingEngine || r.retryEngine || r.rebuildingMic || r.capturePending) return;
  closeDetailsPopover($('roomEngine'));
  if (r.engine !== 'agora' && r.chatWs?.readyState !== WebSocket.OPEN) {
    if (!r.chatWs || r.chatWs.readyState >= 2) connectChat(r, true);
  }
  if (r.screen && r.client && r.engine !== 'agora') {
    r.client.reannounce?.();
    await r.client.recoverConnection?.(true);
    if (room === r && !r.leaving) noteKey('voiceRepairSent');
    return;
  }
  await applyEngineSwitch(r, r.engine, 0, true);
}

async function collectMetrics(r) {
  const epoch = r.engineEpoch;
  saveActiveRoomSnapshot(r);
  const adapt = Boolean(prefs.adaptiveVideo && r.screen && r.client?.refreshStats &&
    !(r.engine === 'p2p' && r.screen.video?.hasVideoSenders === false));
  const detailsOpen = Boolean($('quality')?.open);
  const qualityOpen = Boolean(detailsOpen || $('roomEngine')?.open || r.netPeek);
  if (document.hidden || (prefs.gameMode && roomInBackground() && !qualityOpen)) {
    r.voiceSamples = null;
    if (adapt) await r.client.refreshStats(0);
    if (room !== r || r.leaving || r.switchingEngine || epoch !== r.engineEpoch) return;
    // Still send a lightweight 45s HTTP keepalive while minimized/in-game so sessions never expire during WS hiccups.
    const now = Date.now();
    if (!r.sending && (!r.lastBgKeepaliveAt || now - r.lastBgKeepaliveAt >= 45000)) {
      r.lastBgKeepaliveAt = now;
      r.sending = true;
      api('sample', {}, r.session).then(res => {
        r.reportFailed = false;
        if (room === r && epoch === r.engineEpoch && r.joined && res?.engine && VALID_ENGINES.includes(res.engine) && r.engine !== res.engine && !r.switchingEngine) {
          applyEngineSwitch(r, res.engine).catch(() => {});
        } else if (room === r && epoch === r.engineEpoch && typeof reconcileGhostPeers === 'function') {
          reconcileGhostPeers(r, res);
        }
      }).catch(err => {
        if (err?.serverCode === 'SESSION_EXPIRED' && room === r) handleSessionExpired(r);
      }).finally(() => { r.sending = false; });
    }
    return;
  }
  const client = r.client;
  if (!client) return;
  const watching = !r.videoParked ? Number(shown) || null : null;
  const unfocusedInGame = typeof document.hasFocus === 'function' && !document.hasFocus();
  const idleReport = !detailsOpen && ((!watching && !r.screen) || unfocusedInGame);
  const idle = !qualityOpen && idleReport;
  if (idle) {
    const now = Date.now();
    // Sample the active voice path locally without increasing HTTP reporting.
    const interval = unfocusedInGame ? 15000 : 6000;
    if (r.lastIdleMeasureAt && (now - r.lastIdleMeasureAt) < interval) {
      if (adapt) await client.refreshStats(watching);
      return;
    }
    r.lastIdleMeasureAt = now;
  }
  // cf/p2p sample on demand; the Agora SDK has no refreshStats, so this is a no-op there.
  const screen = r.screen;
  const selected = shown;
  // The signal popover describes one P2P route. Only the full statistics
  // panel needs to sample every voice peer for room-wide loss and jitter.
  // Occasionally cover the other microphones even while watching one peer.
  const auditAll = r.engine === 'p2p' && client.remoteUsers?.filter(u => !isScreen(u.uid) && u.audioTrack).length > 1 &&
    (!r.lastVoiceAudit || Date.now() - r.lastVoiceAudit >= 12000);
  if (auditAll) r.lastVoiceAudit = Date.now();
  if (client.refreshStats) await client.refreshStats(watching, detailsOpen || Boolean(auditAll));
  if (room !== r || r.leaving || r.switchingEngine || epoch !== r.engineEpoch ||
      client !== r.client || screen !== r.screen || selected !== shown) return;
  const remote = watching ? client.getRemoteVideoStats()[watching] : null;
  const voice = Object.entries(client.getRemoteAudioStats()).filter(([uid]) => !isScreen(uid));
  observeVoicePackets(r, voice);
  const voiceMax = key => {
    const samples = voice.map(([, s]) => s[key]).filter(Number.isFinite);
    return samples.length ? Math.max(...samples) : null;
  };
  const sent = r.screen?.client?.getLocalVideoStats();
  const trackSettings = r.screen?.video?.getMediaStreamTrackSettings?.()
    || r.screen?.video?.getMediaStreamTrack?.()?.getSettings?.() || {};
  const rtc = client.getRTCStats();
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
    edgeRttMs: finite(rtc?.RTT),
    voiceFreezeSeconds: voiceMax('totalFreezeTime'),
    voiceLoss: voiceMax('lossPercent'),
    voiceJitter: voiceMax('jitterMs'),
    sendWidth,
    sendHeight,
    sendFps: finite(sent?.sendFrameRate) ?? finite(trackSettings.frameRate ? Math.round(trackSettings.frameRate) : null),
    sendKbps: kbps(sent?.sendBitrate),
  };
  const peerUid = r.engine === 'p2p' ? rtc?.peerUid : null;
  const route = peerUid ? voice.find(([uid]) => Number(uid) === peerUid)?.[1] : null;
  r.netMedia = {
    at: Date.now(), epoch, peerUid, rtt: data.edgeRttMs,
    loss: peerUid ? finite(route?.lossPercent) : data.voiceLoss,
    jitter: peerUid ? finite(route?.jitterMs) : data.voiceJitter,
    ...(r.engine === 'p2p' ? {
      relayed: Boolean(rtc?.relayed),
      relayForced: Boolean(rtc?.relayForced),
      hasTurn: rtc?.hasTurn !== false,
      iceState: rtc?.iceState || '',
    } : {}),
  };
  metrics(data);
  if (!r.sending && (!idleReport || !r.lastSampleAt || Date.now() - r.lastSampleAt >= 15000)) {
    r.lastSampleAt = Date.now();
    r.sending = true;
    api('sample', data, r.session).then(res => {
      r.reportFailed = false;
      if (room === r && epoch === r.engineEpoch && r.joined && !r.leaving && !r.switchingEngine) {
        if (res?.engine && VALID_ENGINES.includes(res.engine) && r.engine !== res.engine) {
          applyEngineSwitch(r, res.engine).catch(() => {});
        } else if (typeof reconcileGhostPeers === 'function') {
          reconcileGhostPeers(r, res);
        }
      }
    }).catch(err => {
      if (err?.serverCode === 'SESSION_EXPIRED' && room === r) {
        handleSessionExpired(r);
        return;
      }
      if (!r.reportFailed && room === r) noteKey('noteSampleFailed');
      r.reportFailed = true;
    }).finally(() => { r.sending = false; });
  }
}

// Use receiver packet counters, never speech volume. Only nudge a continuously subscribed
// microphone; a paused/deafened listener, recycled SSRC or a sleeping tab resets the baseline.
function observeVoicePackets(r, voice, now = Date.now()) {
  if (r.deafened || r.serverDeafened || r.engine === 'agora' || !r.client || r.leaving || r.switchingEngine) {
    r.voiceSamples = null;
    return;
  }
  const previous = r.voiceSamples;
  const next = r.voiceSamples = new Map();
  for (const [uid, sample] of previous || []) {
    if (now - sample.at <= 22000 && r.client.remoteUsers?.some(u => Number(u.uid) === uid && u.hasAudio && u.audioTrack === sample.track)) next.set(uid, sample);
  }
  for (const [key, stats] of voice) {
    const uid = Number(key);
    const u = r.client.remoteUsers?.find(user => Number(user.uid) === uid);
    if (!u?.hasAudio || !u.audioTrack || !Number.isFinite(stats?.packetsReceived) ||
        !stats.streamId || !stats.measuredAt || now - stats.measuredAt > 5000) continue;
    const prev = previous?.get(uid);
    const same = prev && prev.track === u.audioTrack && prev.id === stats.streamId &&
      stats.measuredAt > prev.at && stats.measuredAt - prev.at <= 22000 && prev.count === stats.packetsReceived;
    const sample = { track: u.audioTrack, id: stats.streamId, count: stats.packetsReceived,
      at: stats.measuredAt, since: same ? prev.since : stats.measuredAt };
    next.set(uid, sample);
    if (now - sample.since < 30000 || (r.lastPacketRepair && now - r.lastPacketRepair < 90000)) continue;
    if (r.chatWs?.readyState !== WebSocket.OPEN || r.client.connectionState === 'RECONNECTING') continue;
    r.lastPacketRepair = now;
    r.client.reannounce?.();
    r.client.recoverConnection?.(true, uid);
  }
}

async function closeRoom() {
  const r = room;
  if (!r?.joined || !r.roomCode) return;
  closeDetailsPopover($('roomInvite'), true);
  await api('close', {}, r.session);
  try { sessionStorage.removeItem('tide-invite'); } catch {}
  if (roomCodeInput) roomCodeInput.value = '';
  await leave(false);
  noteKey('roomClosedNote');
}

async function leave(notifyLeave = true) {
  if (room) {
    room.leaving = true;
    clearTimeout(room.parkTimer);
  }
  clearActiveRoomSnapshot();
  exitImmersiveMedia();
  vibeMod?.onLeaveRoom?.();
  spacesMod?.onLeaveRoom?.();
  spatialMultipliers.clear();
  closeDetailsPopover($('roomInvite'), true);
  hideNetworkPreview();
  if ($('sourceDialog')?.open) $('cancelSourceBtn')?.click();
  closeDetailsPopover($('roomEngine'), true);
  if (desktopApp?.setMicHotkey) desktopApp.setMicHotkey('').catch(() => {});
  await stopMicTest(false);
  const r = room;
  const wasJoined = Boolean(r?.joined);
  room = null; wants = 'none'; shown = null; multiAudioTarget = null; currentStreamList = [];
  clearMultiVideoGrid();
  if ($('micVolPopover')) $('micVolPopover').hidden = true;
  if ($('deafenVolPopover')) $('deafenVolPopover').hidden = true;
  if (wasJoined) sfx.leaveRoom();
  if (r) {
    r.voiceEpoch = (r.voiceEpoch || 0) + 1;
    r.micWanted = false;
    r.switchingEngine = null;
    r.wsQueue = [];
    clearTimeout(r.agoraRetryTimer);
    clearTimeout(r.sfuResetRetry);
    stopRemoteControl(r, '', true);
    clearDesktopStageOverlay(r);
    sendRcReady(r, false);
    clearInterval(r.timer); clearInterval(r.vadTimer); clearTimeout(r.retry); video(null);
    disconnectChat(r);
    clearRoomChat(r);
    r.mic?.close();
    try { window.iosApp?.voiceLeave?.(); } catch {}
    nativeSpeakingHoldUntil.clear();
    const tasks = [stopScreen(r), r.client ? r.client.leave() : Promise.resolve()];
    if (notifyLeave) tasks.push(api('leave', {}, r.session));
    await Promise.allSettled(tasks);
  }
  clearTimeout(remoteHealTimer); remoteHealTimer = null;
  clearTimeout(micRecoverTimer); micRecoverTimer = null;
  memberLastVolumes.clear();
  memberPresenceMap.clear();
  suspendOrCloseMeterCtx();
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
  updateMediaSession(null);
  renderRcUi(null);
  controls();
}

function updateCodecHint() {
  const hint = $('codecHint');
  if (!hint) return;
  hint.hidden = !(room?.screen && room.screen.activeCodec !== prefs.codec);
}

function syncLocalMicPublishState(r) {
  if (!r?.joined) return;
  const shouldBeMuted = !r.mic || Boolean(r.mic.muted) || Boolean(r.serverMuted);
  if (isNativeAgoraVoice(r)) {
    try { window.iosApp?.voiceSyncMute?.(shouldBeMuted); } catch {}
    return;
  }
  if (r.mic && typeof r.mic.setMuted === 'function') {
    try { Promise.resolve(r.mic.setMuted(shouldBeMuted)).catch(() => {}); } catch {}
  }
}

async function applySpeakerDevice(deviceId) {
  if (window.iosApp?.isNativeIos) {
    syncLocalMicPublishState(room);
    return;
  }
  if (!supportsSinkId) return;
  const sink = deviceId || '';
  if (audioCtx && typeof audioCtx.setSinkId === 'function') {
    await audioCtx.setSinkId(sink).catch(() => {});
  }
  if (micTestState?.audioEl && typeof micTestState.audioEl.setSinkId === 'function') {
    await micTestState.audioEl.setSinkId(sink).catch(() => {});
  }
  vibeMod?.onSpeakerChanged?.();
  const r = room;
  const client = r?.client;
  if (r?.joined && client) {
    const target = r.engine === 'agora' ? (deviceId || 'default') : sink;
    for (const u of client.remoteUsers) {
      if (room !== r || r.client !== client || r.leaving) return;
      if (isIgnoredRemoteUid(r, u.uid)) continue;
      if (u.audioTrack?.setPlaybackDevice) {
        await u.audioTrack.setPlaybackDevice(target).catch(() => {});
      }
    }
  }
  syncLocalMicPublishState(room);
}

let nativeAudioDevices = { inputs: [], activeInputId: '', outputName: '' };

function renderPopoverDevices() {
  const micList = $('micDevList');
  const spkList = $('deafenDevList');
  const isNativeIos = Boolean(window.iosApp?.isNativeIos);

  if (micList) {
    micList.replaceChildren();
    if (isNativeIos) {
      const inputs = Array.isArray(nativeAudioDevices.inputs) ? nativeAudioDevices.inputs : [];
      if (!inputs.length) {
        const meta = document.createElement('div');
        meta.className = 'pill-dev-meta';
        meta.textContent = t('settingsDefaultMic');
        micList.appendChild(meta);
      } else {
        for (const dev of inputs) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'pill-dev-item';
          btn.setAttribute('role', 'menuitemradio');
          const active = Boolean(dev.active || (dev.id && dev.id === nativeAudioDevices.activeInputId));
          btn.dataset.active = String(active);
          btn.setAttribute('aria-checked', String(active));
          const lbl = document.createElement('span');
          lbl.className = 'pill-dev-item-label';
          lbl.textContent = dev.label || t('settingsDefaultMic');
          const chk = document.createElement('span');
          chk.className = 'pill-dev-item-check';
          chk.textContent = '✓';
          btn.append(lbl, chk);
          btn.onclick = () => {
            try { window.iosApp?.setAudioInput?.(dev.id || ''); } catch {}
            syncLocalMicPublishState(room);
            if ($('micVolPopover')) $('micVolPopover').hidden = true;
          };
          micList.appendChild(btn);
        }
      }
    } else {
      const micSel = $('micSelect');
      const opts = micSel ? [...micSel.options] : [];
      const cur = micSel ? micSel.value : (prefs.micId || '');
      for (const opt of opts) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pill-dev-item';
        btn.setAttribute('role', 'menuitemradio');
        const active = opt.value === cur;
        btn.dataset.active = String(active);
        btn.setAttribute('aria-checked', String(active));
        const lbl = document.createElement('span');
        lbl.className = 'pill-dev-item-label';
        lbl.textContent = opt.textContent;
        const chk = document.createElement('span');
        chk.className = 'pill-dev-item-check';
        chk.textContent = '✓';
        btn.append(lbl, chk);
        btn.onclick = async () => {
          if (micSel) micSel.value = opt.value;
          await switchMicDevice(opt.value);
          if ($('micVolPopover')) $('micVolPopover').hidden = true;
        };
        micList.appendChild(btn);
      }
      if (opts.length <= 1) {
        const authBtn = document.createElement('button');
        authBtn.type = 'button';
        authBtn.className = 'pill-dev-item is-action';
        authBtn.textContent = t('popDeviceNeedAuth');
        authBtn.onclick = async () => {
          authBtn.disabled = true;
          try { await populateDevices(true); } finally { authBtn.disabled = false; }
        };
        micList.appendChild(authBtn);
      }
    }
  }

  if (spkList) {
    spkList.replaceChildren();
    if (isNativeIos) {
      const routeBtn = document.createElement('button');
      routeBtn.type = 'button';
      routeBtn.className = 'pill-dev-item is-action';
      routeBtn.textContent = t('popIosRoutePicker');
      routeBtn.onclick = () => {
        try { window.iosApp?.openAudioRoutePicker?.(); } catch {}
        if ($('deafenVolPopover')) $('deafenVolPopover').hidden = true;
      };
      spkList.appendChild(routeBtn);
      if (nativeAudioDevices.outputName) {
        const meta = document.createElement('div');
        meta.className = 'pill-dev-meta';
        meta.textContent = t('popIosCurrentOutput', { name: nativeAudioDevices.outputName });
        spkList.appendChild(meta);
      }
    } else if (!supportsSinkId) {
      const meta = document.createElement('div');
      meta.className = 'pill-dev-meta';
      meta.textContent = t('settingsSpeakerUnsupported');
      spkList.appendChild(meta);
    } else {
      const spkSel = $('speakerSelect');
      const opts = spkSel ? [...spkSel.options] : [];
      const cur = spkSel ? spkSel.value : (prefs.speakerId || '');
      for (const opt of opts) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pill-dev-item';
        btn.setAttribute('role', 'menuitemradio');
        const active = opt.value === cur;
        btn.dataset.active = String(active);
        btn.setAttribute('aria-checked', String(active));
        const lbl = document.createElement('span');
        lbl.className = 'pill-dev-item-label';
        lbl.textContent = opt.textContent;
        const chk = document.createElement('span');
        chk.className = 'pill-dev-item-check';
        chk.textContent = '✓';
        btn.append(lbl, chk);
        btn.onclick = async () => {
          if (spkSel) spkSel.value = opt.value;
          await switchSpeakerDevice(opt.value);
          if ($('deafenVolPopover')) $('deafenVolPopover').hidden = true;
        };
        spkList.appendChild(btn);
      }
      if (opts.length <= 1) {
        const authBtn = document.createElement('button');
        authBtn.type = 'button';
        authBtn.className = 'pill-dev-item is-action';
        authBtn.textContent = t('popDeviceNeedAuth');
        authBtn.onclick = async () => {
          authBtn.disabled = true;
          try { await populateDevices(true); } finally { authBtn.disabled = false; }
        };
        spkList.appendChild(authBtn);
      }
    }
  }
}

window.addEventListener('tide:native-audio-devices', e => {
  const d = e?.detail;
  if (!d) return;
  nativeAudioDevices = {
    inputs: Array.isArray(d.inputs) ? d.inputs : [],
    activeInputId: String(d.activeInputId || ''),
    outputName: String(d.outputName || ''),
  };
  renderPopoverDevices();
});

let deviceListEpoch = 0;
async function populateDevices(requestPermission = false) {
  const epoch = ++deviceListEpoch;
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

  if (epoch !== deviceListEpoch) return;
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
  renderPopoverDevices();
}

function syncSettingsControls() {
  const av1Opt = $('codecAv1Opt');
  if (av1Opt) {
    av1Opt.disabled = !supportsAv1;
    av1Opt.dataset.i18n = supportsAv1 ? 'settingsCodecAv1' : 'settingsCodecAv1Unsupported';
  }
  $('optAec').checked = prefs.aec;
  $('optAns').checked = prefs.ans;
  $('optGameMode').checked = prefs.gameMode;
  $('optBackgroundAudio').checked = prefs.backgroundAudio;
  $('optAiDenoise').checked = prefs.aiDenoise && !prefs.gameMode;
  $('optAiDenoise').disabled = prefs.gameMode;
  $('optAiDenoise').title = prefs.gameMode ? t('settingsGameModeHint') : '';
  $('optAgc').checked = prefs.agc;
  $('codecSelect').value = prefs.codec;
  $('optModeSelect').value = prefs.optMode;
  $('optAdaptiveVideo').checked = prefs.adaptiveVideo;
  $('optSfx').checked = prefs.sfx;
  syncMicGainUI();
  syncOutputGainUI();
  if ($('streamGainRange')) $('streamGainRange').value = String(prefs.streamGain || 160);
  if ($('streamGainValue')) $('streamGainValue').textContent = `${prefs.streamGain || 160}%`;
  if ($('micHotkeySelect')) $('micHotkeySelect').value = prefs.micHotkey || '';
  updateCodecHint();
}

function refreshLanguageUI() {
  syncSettingsControls();
  document.title = t('roomPageTitle');
  applyTranslations();
  if (micTestState && $('micTestBtn')) $('micTestBtn').textContent = t('micTestStop');
  renderAvatarPicker();
  if (room?.joined && multiPlaying.size) {
    for (const [id, entry] of multiPlaying.entries()) {
      entry.nameSpan.textContent = id === 'mine' ? t('myScreen') : t('memberScreen', { name: displayName(room, id) });
      entry.tileEl.title = t('multiTileFocusTitle');
      if (entry.audioBtn) entry.audioBtn.title = t('multiTileAudioTitle');
    }
  }
  $('codecSelect').value = prefs.codec;
  $('optModeSelect').value = prefs.optMode;
  populateDevices(false);
  setState(currentState);
  controls();
  roster(room);
  sources(room);
  applyStageTransform();
  metrics(lastMetricsData);
  renderNotice();
  vibeMod?.onLangRefresh?.();
  if (typeof window.__onLangRefresh === 'function') window.__onLangRefresh();
}

bindLanguageSelect($('lang'), refreshLanguageUI);

const settingsPanel = $('settingsPanel');
const SETTINGS_TAB_ORDER = ['audio', 'video', 'prefs'];
let activeSettingsTab = 'audio';
function switchSettingsTab(tab) {
  const prevIdx = SETTINGS_TAB_ORDER.indexOf(activeSettingsTab);
  const nextIdx = SETTINGS_TAB_ORDER.indexOf(tab);
  const dir = prevIdx === -1 || nextIdx === -1 || prevIdx === nextIdx ? 'none' : (nextIdx > prevIdx ? 'right' : 'left');
  activeSettingsTab = tab;
  if (!settingsPanel) return;
  for (const btn of settingsPanel.querySelectorAll('.settings-nav-btn[data-stab]')) {
    btn.setAttribute('aria-selected', String(btn.dataset.stab === tab));
  }
  for (const sec of settingsPanel.querySelectorAll('.settings-section[data-spane]')) {
    const show = sec.dataset.spane === tab;
    if (show) sec.dataset.sdir = dir;
    sec.hidden = !show;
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
  stopMicTest(true).catch(() => {});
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
function syncMicGainUI() {
  const val = Math.max(0, Math.min(200, Number(prefs.micGain ?? 100)));
  if ($('micGainRange')) $('micGainRange').value = String(val);
  if ($('micGainValue')) $('micGainValue').textContent = `${val}%`;
  if ($('micPopRange')) $('micPopRange').value = String(val);
  if ($('micPopVal')) $('micPopVal').textContent = `${val}%`;
}
function syncOutputGainUI() {
  const val = Math.max(0, Math.min(100, Number(prefs.outputGain ?? 100)));
  if ($('deafenPopRange')) $('deafenPopRange').value = String(val);
  if ($('deafenPopVal')) $('deafenPopVal').textContent = `${val}%`;
}
function setMicGainPref(raw) {
  const val = Math.max(0, Math.min(200, Number(raw ?? 100)));
  prefs.micGain = val;
  syncMicGainUI();
  savePrefs();
  applyLiveMicGain();
}
function setOutputGainPref(raw) {
  const val = Math.max(0, Math.min(100, Number(raw ?? 100)));
  prefs.outputGain = val;
  syncOutputGainUI();
  savePrefs();
  applyAudioVolumes(room);
  if (micTestState?.audioEl) {
    micTestState.audioEl.volume = val / 100;
  }
}
$('closeSettings').onclick = () => closeSettingsPanel();
if ($('micGainRange')) {
  $('micGainRange').oninput = () => setMicGainPref($('micGainRange').value);
}
if ($('micPopRange')) {
  $('micPopRange').oninput = () => setMicGainPref($('micPopRange').value);
}
if ($('deafenPopRange')) {
  $('deafenPopRange').oninput = () => setOutputGainPref($('deafenPopRange').value);
}
syncMicGainUI();
syncOutputGainUI();
if ($('resetSettingsBtn')) {
  let resetTimer = null;
  $('resetSettingsBtn').onclick = async () => {
    const prevConstraints = `${prefs.micId}|${prefs.aec}|${prefs.ans}|${shouldUseAiDenoise()}|${prefs.agc}`;
    prefs.micId = '';
    prefs.speakerId = '';
    prefs.aec = true;
    prefs.ans = true;
    prefs.aiDenoise = true;
    prefs.gameMode = false;
    prefs.backgroundAudio = false;
    syncBackgroundVideo();
    prefs.agc = true;
    prefs.codec = supportsH264 ? 'h264' : 'vp8';
    prefs.optMode = 'detail';
    prefs.adaptiveVideo = false;
    prefs.sfx = true;
    prefs.overlay = true;
    prefs.closeAction = 'tray';
    prefs.micGain = 100;
    prefs.outputGain = 100;
    prefs.streamGain = 160;
    prefs.danmaku = true;
    prefs.micHotkey = '';
    prefs.drawColor = '#c084fc';
    savePrefs();
    populateDevices(false);
    syncSettingsControls();
    syncDanmakuButtons();
    if (desktopApp?.setCloseBehavior) desktopApp.setCloseBehavior('tray');
    if (desktopApp?.setMicHotkey && room?.joined) desktopApp.setMicHotkey('').catch(() => {});
    if (room) pushDesktopOverlay(room);
    await changeShareQuality('720p60', true).catch(noteError);
    applyLiveMicGain();
    applyLiveStreamGain();
    applyAudioVolumes(room);
    await applySpeakerDevice('');
    const nextConstraints = `${prefs.micId}|${prefs.aec}|${prefs.ans}|${shouldUseAiDenoise()}|${prefs.agc}`;
    if (room?.mic && prevConstraints !== nextConstraints) {
      rebuildLiveMic().catch(e => noteError(e));
    }
    if (micTestState && prevConstraints !== nextConstraints) {
      const keepPaused = micTestState.pausedRoomMic;
      await stopMicTest(false);
      await startMicTest(keepPaused);
    }
    sfx.toggleOn();
    const btn = $('resetSettingsBtn');
    if (btn) {
      btn.textContent = t('settingsResetDone');
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        btn.textContent = t('settingsResetBtn');
      }, 1800);
    }
  };
}
if ($('streamGainRange')) {
  $('streamGainRange').oninput = () => {
    const val = Math.max(100, Math.min(300, Number($('streamGainRange').value) || 160));
    prefs.streamGain = val;
    if ($('streamGainValue')) $('streamGainValue').textContent = `${val}%`;
    savePrefs();
    applyLiveStreamGain();
  };
}
if ($('micHotkeySelect')) {
  $('micHotkeySelect').onchange = async () => {
    const prev = prefs.micHotkey || '';
    const next = $('micHotkeySelect').value || '';
    if (desktopApp?.setMicHotkey && room?.joined) {
      const ok = await desktopApp.setMicHotkey(next).catch(() => false);
      if (!ok) {
        $('micHotkeySelect').value = prev;
        return;
      }
    }
    prefs.micHotkey = next;
    savePrefs();
  };
}
if (desktopApp?.onMicToggle) {
  desktopApp.onMicToggle(() => {
    if (room?.joined) action(microphone);
  });
}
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
async function switchMicDevice(deviceId) {
  prefs.micId = deviceId || '';
  savePrefs();
  if ($('micSelect')) $('micSelect').value = prefs.micId;
  renderPopoverDevices();
  if (isNativeAgoraVoice(room)) {
    try { window.iosApp?.setAudioInput?.(prefs.micId); } catch {}
    syncLocalMicPublishState(room);
    return;
  }
  if (room?.mic && !room.mic._native) {
    try {
      if (prefs.micId && room.mic.setDevice) await room.mic.setDevice(prefs.micId);
      else await rebuildLiveMic();
      syncLocalMicPublishState(room);
    } catch (e) { noteError(e); }
  }
  if (micTestState) {
    const keepPaused = micTestState.pausedRoomMic;
    await stopMicTest(false);
    await startMicTest(keepPaused);
  }
}

async function switchSpeakerDevice(deviceId) {
  prefs.speakerId = deviceId || '';
  savePrefs();
  if ($('speakerSelect')) $('speakerSelect').value = prefs.speakerId;
  renderPopoverDevices();
  await applySpeakerDevice(prefs.speakerId);
}

$('micSelect').onchange = () => switchMicDevice($('micSelect').value);
$('speakerSelect').onchange = () => switchSpeakerDevice($('speakerSelect').value);
if ($('micDevRefresh')) {
  $('micDevRefresh').onclick = async () => {
    if (window.iosApp?.isNativeIos) {
      try { window.iosApp.requestAudioDevices(); } catch {}
    } else {
      await populateDevices(true);
    }
  };
}
if ($('deafenDevRefresh')) {
  $('deafenDevRefresh').onclick = async () => {
    if (window.iosApp?.isNativeIos) {
      try { window.iosApp.requestAudioDevices(); } catch {}
    } else {
      await populateDevices(true);
    }
  };
}
$('testSound').onclick = async () => {
  await applySpeakerDevice(prefs.speakerId);
  await sfx.testSpeaker(prefs.speakerId);
};

// ---- Discord-style Microphone Test (Loopback + Live Meter + Auto-Mute Room Mic) ----
let micTestState = null;
let micTestEpoch = 0;
let micTestRestoreOnCancel = true;

async function stopMicTest(restoreRoomMic = true) {
  micTestRestoreOnCancel = Boolean(restoreRoomMic);
  micTestEpoch++;
  const st = micTestState;
  micTestState = null;
  if (st) {
    if (st.raf) cancelAnimationFrame(st.raf);
    try { st.audioEl?.pause?.(); } catch {}
    try { if (st.audioEl) st.audioEl.srcObject = null; } catch {}
    try { st.audioEl?.remove?.(); } catch {}
    try { st.aiChain?.destroy?.(); } catch {}
    try { st.src?.disconnect?.(); st.gainNode?.disconnect?.(); st.comp?.disconnect?.(); st.analyser?.disconnect?.(); } catch {}
    try { st.ctx?.close?.().catch(() => {}); } catch {}
    try { st.stream?.getTracks?.().forEach(tr => tr.stop()); } catch {}
    sfx.micOff();
    if (restoreRoomMic && st.pausedRoomMic && room?.joined && room.mic?.setMuted) {
      try { await room.mic.setMuted(false); } catch {}
      controls();
      roster(room);
    }
  }
  const btn = $('micTestBtn');
  if (btn) {
    btn.dataset.testing = 'false';
    btn.textContent = t('micTestStart');
  }
  if ($('mic')) $('mic').dataset.testing = 'false';
  if ($('micTestFill')) $('micTestFill').style.width = '0%';
}

async function startMicTest(preservePausedFlag = false) {
  if (micTestState) return stopMicTest(true);
  const myEpoch = ++micTestEpoch;
  const btn = $('micTestBtn');
  if (btn) btn.disabled = true;
  let pausedRoomMic = Boolean(preservePausedFlag);
  let stream = null;
  let ctx = null;
  let audioEl = null;
  let aiChain = null;
  try {
    if (room?.joined && room.mic?.setMuted && !room.mic.muted) {
      await room.mic.setMuted(true);
      pausedRoomMic = true;
      controls();
      roster(room);
    }
    const useAi = shouldUseAiDenoise();
    const audioConstraints = {
      echoCancellation: prefs.aec,
      noiseSuppression: useAi ? false : prefs.ans,
      autoGainControl: prefs.agc,
    };
    if (prefs.micId) audioConstraints.deviceId = { ideal: prefs.micId };
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    }
    if (myEpoch !== micTestEpoch) throw new Error('__mic_test_cancelled__');
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    ctx = createMicAudioContext(AudioCtx);
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    if (myEpoch !== micTestEpoch) throw new Error('__mic_test_cancelled__');
    const src = ctx.createMediaStreamSource(stream);
    let preGain = src;
    if (useAi) {
      aiChain = await attachAiDenoiseChain(ctx, src);
      if (myEpoch !== micTestEpoch) throw new Error('__mic_test_cancelled__');
      preGain = aiChain.tail;
    }
    const gainNode = ctx.createGain();
    gainNode.gain.value = Math.max(0, Math.min(200, Number(prefs.micGain ?? 100))) / 100;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -1.5;
    comp.knee.value = 6;
    comp.ratio.value = 12;
    comp.attack.value = 0.002;
    comp.release.value = 0.08;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.65;
    const dest = ctx.createMediaStreamDestination();
    preGain.connect(gainNode);
    gainNode.connect(comp);
    comp.connect(analyser);
    analyser.connect(dest);

    audioEl = document.createElement('audio');
    audioEl.autoplay = true;
    audioEl.playsInline = true;
    audioEl.srcObject = dest.stream;
    audioEl.volume = Math.max(0, Math.min(100, Number(prefs.outputGain ?? 100))) / 100;
    if (supportsSinkId && prefs.speakerId && typeof audioEl.setSinkId === 'function') {
      await audioEl.setSinkId(prefs.speakerId).catch(() => {});
    }
    await audioEl.play().catch(() => {});
    if (myEpoch !== micTestEpoch) throw new Error('__mic_test_cancelled__');

    const buf = new Uint8Array(analyser.fftSize);
    const state = { stream, ctx, src, aiChain, gainNode, comp, analyser, audioEl, pausedRoomMic, raf: 0 };
    micTestState = state;
    const tick = () => {
      if (micTestState !== state) return;
      analyser.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) {
        const v = (buf[i] - 128) / 128;
        sum += v * v;
      }
      const rms = Math.sqrt(sum / buf.length);
      const pct = Math.min(100, Math.round(Math.pow(Math.min(1, rms * 3.8), 0.72) * 100));
      if ($('micTestFill')) $('micTestFill').style.width = pct + '%';
      state.raf = requestAnimationFrame(tick);
    };
    state.raf = requestAnimationFrame(tick);
    if (btn) {
      btn.dataset.testing = 'true';
      btn.textContent = t('micTestStop');
    }
    if ($('mic')) $('mic').dataset.testing = 'true';
    sfx.micOn();
  } catch (err) {
    if ($('mic')) $('mic').dataset.testing = 'false';
    try { audioEl?.pause?.(); } catch {}
    try { if (audioEl) audioEl.srcObject = null; } catch {}
    try { audioEl?.remove?.(); } catch {}
    try { aiChain?.destroy?.(); } catch {}
    try { ctx?.close?.().catch(() => {}); } catch {}
    try { stream?.getTracks?.().forEach(tr => tr.stop()); } catch {}
    const shouldRestore = err?.message !== '__mic_test_cancelled__' || micTestRestoreOnCancel;
    if (shouldRestore && pausedRoomMic && room?.joined && room.mic?.setMuted) {
      try { await room.mic.setMuted(false); } catch {}
      controls();
      roster(room);
    }
    if (err?.message !== '__mic_test_cancelled__') noteError(err);
  } finally {
    if (btn) btn.disabled = false;
  }
}
if ($('micTestBtn')) {
  $('micTestBtn').onclick = () => startMicTest();
}
$('optBackgroundAudio').onchange = () => {
  prefs.backgroundAudio = $('optBackgroundAudio').checked;
  savePrefs();
  syncBackgroundVideo();
};
for (const [id, key] of [['optGameMode', 'gameMode'], ['optAec', 'aec'], ['optAns', 'ans'], ['optAiDenoise', 'aiDenoise'], ['optAgc', 'agc']]) {
  if (!$(id)) continue;
  $(id).onchange = async () => {
    const wasAi = shouldUseAiDenoise();
    prefs[key] = $(id).checked;
    savePrefs();
    if (key === 'gameMode') {
      syncIdleCapture(room);
      syncSettingsControls();
      if (wasAi === shouldUseAiDenoise()) return;
    }
    if (room?.mic) {
      try { await rebuildLiveMic(); } catch (e) { noteError(e); }
    }
    if (micTestState) {
      const keepPaused = micTestState.pausedRoomMic;
      await stopMicTest(false);
      await startMicTest(keepPaused);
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
async function updateVideoPolicy(key, value) {
  const old = prefs[key];
  if (old === value) return;
  if (busy) { syncSettingsControls(); return; }
  await action(async () => {
    prefs[key] = value;
    try {
      if (room?.screen && (key !== 'adaptiveVideo' || room.engine !== 'agora')) {
        await changeShareQuality(shareQuality, true);
      }
      savePrefs();
    } catch (err) {
      prefs[key] = old;
      syncSettingsControls();
      throw err;
    }
  });
}
$('optAdaptiveVideo').onchange = () => updateVideoPolicy('adaptiveVideo', $('optAdaptiveVideo').checked);
$('optModeSelect').onchange = () => {
  const val = $('optModeSelect').value;
  if (allowedOptModes.includes(val)) return updateVideoPolicy('optMode', val);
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
let deviceRefreshTimer;
navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  clearTimeout(deviceRefreshTimer);
  deviceRefreshTimer = setTimeout(async () => {
    const r = room;
    await populateDevices(false).catch(() => {});
    if (!r?.joined || room !== r || r.leaving || r.switchingEngine) return;
    if (prefs.speakerId && $('speakerSelect')?.value === prefs.speakerId) {
      await applySpeakerDevice(prefs.speakerId).catch(() => {});
    }
    if (room === r && !r.leaving) triggerForegroundAudioHeal();
  }, 350);
});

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
    closeDetailsPopover($('roomInvite'));
    noteKey('copiedRoomCode', { code: formatRoomCode(code) });
  };
}
if ($('copyLinkBtn')) {
  $('copyLinkBtn').onclick = async () => {
    const code = room?.roomCode;
    if (!code) return;
    const baseOrigin = desktopApp?.webOrigin || location.origin;
    const url = baseOrigin.replace(/\/$/, '') + '/#' + code;
    try { await navigator.clipboard.writeText(url); } catch {}
    closeDetailsPopover($('roomInvite'));
    noteKey('copiedRoomLink');
  };
}
async function toggleRoomLock() {
  const r = room;
  if (!r?.joined || !isRoomHost(r)) return;
  const res = await api('lock', { locked: !r.locked }, r.session);
  r.locked = Boolean(res?.locked);
  controls();
  noteKey(r.locked ? 'roomLockedNote' : 'roomUnlockedNote');
}

async function kickMember(r, uid, name) {
  if (!r?.joined || !isRoomHost(r)) return;
  await api('kick', { uid }, r.session);
  r.knownMembers.delete(uid);
  r.names.delete(uid);
  r.profiles.delete(uid);
  roster(r);
  noteKey('kickedMemberNote', { name });
}

async function moderateMember(r, uid, name, patch) {
  if (!r?.joined || !isRoomHost(r)) return;
  const res = await api('moderate', { uid, ...patch }, r.session);
  const prev = r.profiles.get(uid) || { name: displayName(r, uid), avatar: '', bg: '' };
  r.profiles.set(uid, {
    ...prev,
    serverMuted: Boolean(res?.serverMuted),
    serverDeafened: Boolean(res?.serverDeafened),
  });
  roster(r);
  if (menuTargetUid === uid) {
    updateMemberMenuUI(uid, r.memberVolumes.get(uid) ?? 100);
  }
  if (typeof patch.serverMuted === 'boolean') {
    noteKey(res?.serverMuted ? 'hostServerMutedNote' : 'hostServerUnmutedNote', { name });
  } else if (typeof patch.serverDeafened === 'boolean') {
    noteKey(res?.serverDeafened ? 'hostServerDeafenedNote' : 'hostServerUndeafenedNote', { name });
  }
}

if ($('lockRoomBtn')) {
  $('lockRoomBtn').onclick = () => action(toggleRoomLock);
}
if ($('closeRoomBtn')) {
  $('closeRoomBtn').onclick = () => action(closeRoom);
}
const IS_IOS_DEVICE = /iP(hone|ad|od)/i.test(navigator.userAgent || '') || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
window.addEventListener('pagehide', ev => {
  // iOS Safari/PWA fires pagehide whenever switching apps or locking screen; rely on 65s heartbeat & clientId takeover instead of kicking self out.
  if (IS_IOS_DEVICE || ev?.persisted) return;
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
function getClientId() {
  const key = 'tide-client-id';
  try {
    const existing = localStorage.getItem(key);
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
  } catch {}
  let id = '';
  try {
    if (crypto?.randomUUID) id = crypto.randomUUID().replace(/-/g, '');
  } catch {}
  if (!id || id.length < 16) {
    id = 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 12);
  }
  try { localStorage.setItem(key, id); } catch {}
  return id;
}
function sendImmediateWsPing() {
  if (!room?.joined) return;
  resetNetwork(room);
  room.lastWsProbeAt = 0;
  probeRoom(room, 0);
  room.lastIdleMeasureAt = 0;
  measure(room);
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') sendImmediateWsPing();
});
window.addEventListener('offline', () => {
  if (room?.joined) {
    clearTimeout(room.chatRetry);
    room.chatRetry = null;
    resetNetwork(room);
    renderNetwork(room);
    setState('RECONNECTING');
  }
});
window.addEventListener('online', () => {
  if (room?.joined && room.chatWs && (
    room.chatWs.readyState === WebSocket.CLOSING ||
    (room.chatWs.readyState === WebSocket.OPEN && Date.now() - (room.lastWsActivityAt || 0) > 5000)
  )) {
    expireChatSocket(room, room.chatWs, 'network-change');
  } else {
    sendImmediateWsPing();
  }
  if (room?.joined && (!room.chatWs || room.chatWs.readyState === WebSocket.CLOSED)) {
    clearTimeout(room.chatRetry);
    connectChat(room, true);
  }
  if (room?.joined && room.engine === 'agora' && room.client?.connectionState === 'DISCONNECTED') {
    ensureAgoraConnected(room).catch(() => {});
  } else if (room?.joined && room.engine !== 'agora') {
    room.client?.recoverConnection?.();
  }
});
bindDetailsCloseAnimation($('roomInvite'), '.invite-popover');
bindDetailsCloseAnimation($('roomEngine'), '.engine-popover');
$('reconnectVoice').onclick = () => action(() => reconnectVoice(room));
const hideNetworkPreview = bindNetworkPreview();
document.addEventListener('click', e => {
  const inv = $('roomInvite');
  if (inv?.open && !inv.contains(e.target)) closeDetailsPopover(inv);
  const eng = $('roomEngine');
  if (eng?.open && !eng.contains(e.target)) closeDetailsPopover(eng);
});
// In-room route switch. Host-only; everyone else follows the `engine-changed` broadcast.
if ($('inRoomEngineList')) {
  for (const btn of $('inRoomEngineList').querySelectorAll('.engine-switch-btn[data-engine]')) {
    btn.onclick = () => {
      const next = btn.dataset.engine;
      const r = room;
      if (!VALID_ENGINES.includes(next) || !r?.joined || !isRoomHost(r)) return;
      if (r.engine === next || r.switchingEngine || busy) return;
      if ($('roomEngine')) closeDetailsPopover($('roomEngine'));
      action(async () => {
        const epoch = r.engineEpoch;
        const res = await api('engine', { engine: next }, r.session);
        const target = res?.engine || next;
        if (room === r && epoch === r.engineEpoch && r.engine !== target && !r.switchingEngine) {
          await applyEngineSwitch(r, target);
        }
      });
    };
  }
}
for (const [id, fn] of Object.entries({ share, stopShare: () => stopScreen(room), leave })) {
  if ($(id)) $(id).onclick = () => action(fn);
}
if ($('streamViewersBtn')) {
  $('streamViewersBtn').addEventListener('click', e => {
    e.stopPropagation();
    const pop = $('streamViewersPop');
    const btn = $('streamViewersBtn');
    if (!pop || !btn) return;
    const nextOpen = pop.hidden;
    pop.hidden = !nextOpen;
    btn.setAttribute('aria-expanded', String(nextOpen));
    if (nextOpen && room) updateStreamViewersUI(room);
  });
  document.addEventListener('pointerdown', e => {
    const bar = $('streamViewersBar');
    const pop = $('streamViewersPop');
    if (!pop || pop.hidden) return;
    if (bar && !bar.contains(e.target)) closeStreamViewersPop();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') closeStreamViewersPop();
  });
}
function bindLongPressAction(btn, { onLongPress, onClick, delayMs = 400 }) {
  if (!btn) return;
  let lpTimer = null;
  let suppressClick = false;
  let suppressResetTimer = null;
  let touchActive = false;
  let startX = 0;
  let startY = 0;
  const cancelLp = () => {
    if (lpTimer) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
  };
  const armSuppressClick = () => {
    suppressClick = true;
    clearTimeout(suppressResetTimer);
    suppressResetTimer = setTimeout(() => { suppressClick = false; }, 1200);
  };
  btn.addEventListener('contextmenu', e => {
    e.preventDefault();
    cancelLp();
    if (touchActive || e.pointerType === 'touch') armSuppressClick();
    onLongPress(e);
  });
  btn.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' || btn.disabled) return;
    touchActive = true;
    suppressClick = false;
    clearTimeout(suppressResetTimer);
    startX = e.clientX;
    startY = e.clientY;
    cancelLp();
    lpTimer = setTimeout(() => {
      lpTimer = null;
      armSuppressClick();
      onLongPress(e);
    }, delayMs);
  });
  btn.addEventListener('pointermove', e => {
    if (!touchActive || !lpTimer || e.pointerType !== 'touch') return;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 14) cancelLp();
  });
  const endTouch = e => {
    if (e.pointerType === 'touch') {
      touchActive = false;
      cancelLp();
    }
  };
  btn.addEventListener('pointerup', endTouch);
  btn.addEventListener('pointercancel', endTouch);
  btn.addEventListener('selectstart', e => e.preventDefault());
  btn.onclick = e => {
    if (suppressClick) {
      suppressClick = false;
      clearTimeout(suppressResetTimer);
      e.preventDefault();
      return;
    }
    onClick(e);
  };
}
function bindPillVolPopover(btn, pop, otherPop, onClickFn, menuBtn) {
  if (!btn) return;
  const openPop = () => {
    if (!pop || btn.disabled) return;
    if (otherPop) otherPop.hidden = true;
    syncMicGainUI();
    syncOutputGainUI();
    renderPopoverDevices();
    if (window.iosApp?.isNativeIos) {
      try { window.iosApp.requestAudioDevices(); } catch {}
    } else {
      populateDevices(false).catch(() => {});
    }
    pop.hidden = false;
  };
  bindLongPressAction(btn, {
    onLongPress: openPop,
    onClick: () => {
      if (pop) pop.hidden = true;
      if (otherPop) otherPop.hidden = true;
      onClickFn();
    },
  });
  if (menuBtn) {
    menuBtn.onclick = e => {
      e.stopPropagation();
      if (!pop || btn.disabled) return;
      if (!pop.hidden) pop.hidden = true;
      else openPop();
    };
  }
  if (pop) {
    pop.addEventListener('selectstart', e => e.preventDefault());
    document.addEventListener('pointerdown', e => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== btn && !btn.contains(e.target) && (!menuBtn || (e.target !== menuBtn && !menuBtn.contains(e.target)))) {
        pop.hidden = true;
      }
    });
  }
}
bindPillVolPopover($('mic'), $('micVolPopover'), $('deafenVolPopover'), () => action(microphone), $('micMenuBtn'));
bindPillVolPopover($('deafen'), $('deafenVolPopover'), $('micVolPopover'), () => toggleDeafen(), $('deafenMenuBtn'));
function selectWatchTarget(nextWants) {
  wants = nextWants || 'none';
  const nextOwner = wants === 'none' ? 0 : screenOwnerUid(wants);
  if (room?.rcState?.role === 'viewer' && room.rcState.peerUid !== nextOwner) {
    stopRemoteControl(room, 'ended', true);
  } else if (room?.rcPendingOut && room.rcPendingOut !== nextOwner) {
    sendRoomWs(room, { type: 'rc-revoke', toUid: room.rcPendingOut, reason: 'cancelled' });
    room.rcPendingOut = 0;
  }
  schedule(room);
}
$('source').onchange = () => selectWatchTarget($('source').value);
if ($('stageMultiBtn')) {
  $('stageMultiBtn').onclick = () => {
    if (shown === 'multi') {
      const fallback = (multiAudioTarget && currentStreamList.includes(multiAudioTarget))
        ? multiAudioTarget
        : (currentStreamList[0] || 'none');
      selectWatchTarget(fallback);
    } else {
      selectWatchTarget('multi');
    }
  };
}
if ($('voiceMultiBtn')) {
  $('voiceMultiBtn').onclick = () => selectWatchTarget('multi');
}
if ($('stageStopWatchBtn')) {
  $('stageStopWatchBtn').onclick = () => selectWatchTarget('none');
}
if (shareQualitySelect) {
  shareQualitySelect.onchange = () => {
    const next = shareQualitySelect.value;
    if ($('sourceDialog')?.open) return;
    if (settingsShareQualitySelect) settingsShareQualitySelect.value = next;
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
if ($('memberMenuServerMute')) {
  $('memberMenuServerMute').onclick = () => {
    const r = room;
    const uid = menuTargetUid;
    const nick = menuTargetNick || (r && uid !== null ? displayName(r, uid) : '');
    if (!r?.joined || uid === null || !isRoomHost(r)) return;
    const cur = Boolean(r.profiles?.get(uid)?.serverMuted);
    action(() => moderateMember(r, uid, nick, { serverMuted: !cur }));
  };
}
if ($('memberMenuServerDeafen')) {
  $('memberMenuServerDeafen').onclick = () => {
    const r = room;
    const uid = menuTargetUid;
    const nick = menuTargetNick || (r && uid !== null ? displayName(r, uid) : '');
    if (!r?.joined || uid === null || !isRoomHost(r)) return;
    const cur = Boolean(r.profiles?.get(uid)?.serverDeafened);
    action(() => moderateMember(r, uid, nick, { serverDeafened: !cur }));
  };
}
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
const onScreenVolInput = () => {
  const v = Number($('screenVol').value);
  screenMuted = v === 0;
  if (v > 0) lastScreenVol = v;
  updateScreenMuteUI();
  if (room) applyAudioVolumes(room);
};
$('screenVol').oninput = onScreenVolInput;
$('screenVol').onchange = onScreenVolInput;
$('full').onclick = async () => {
  try {
    const target = $('playerWrap') || $('stage');
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (target?.requestFullscreen) await target.requestFullscreen();
    else $('video').querySelector('video')?.webkitEnterFullscreen?.();
  } catch (e) { noteError(e); }
};
const exitFullBtn = $('stageExitFullBtn');
if (exitFullBtn) {
  let exitFullFadeTimer = 0;
  const wakeExitFull = () => {
    if (!document.fullscreenElement) return;
    exitFullBtn.dataset.awake = 'true';
    clearTimeout(exitFullFadeTimer);
    exitFullFadeTimer = setTimeout(() => {
      if (document.fullscreenElement) exitFullBtn.dataset.awake = 'false';
    }, 2600);
  };
  const syncExitFullVisibility = () => {
    const isFs = Boolean(document.fullscreenElement);
    exitFullBtn.hidden = !isFs;
    clearTimeout(exitFullFadeTimer);
    if (isFs) wakeExitFull();
    else exitFullBtn.dataset.awake = 'false';
  };
  document.addEventListener('fullscreenchange', syncExitFullVisibility);
  const fsHost = $('playerWrap') || $('stage');
  if (fsHost) {
    fsHost.addEventListener('pointermove', wakeExitFull, { passive: true });
    fsHost.addEventListener('touchstart', wakeExitFull, { passive: true });
  }
  exitFullBtn.onclick = async e => {
    e.stopPropagation();
    try { if (document.fullscreenElement) await document.exitFullscreen(); } catch {}
  };
}
function isCtxPaused(ctx) {
  return Boolean(ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted'));
}

function resumeCtxIfNeeded(ctx) {
  if (!isCtxPaused(ctx)) return;
  try { ctx.resume().catch(() => {}); } catch {}
}

let remoteHealTimer = null;
let micRecoverTimer = null;
let micRecoverInFlight = false;
let lastMicRecoverAt = 0;

function recoverRemoteMediaPlayback(r) {
  if (!r || room !== r || !r.joined || !r.client) return;
  const isDeaf = Boolean(r.deafened || r.serverDeafened);
  if (!isDeaf) {
    const activeAudioScreen = shown === 'multi' ? multiAudioTarget : shown;
    for (const user of r.client.remoteUsers) {
      if (!user.audioTrack || ownsScreen(r, user.uid) || isIgnoredRemoteUid(r, user.uid)) continue;
      if (isScreen(user.uid) && String(user.uid) !== activeAudioScreen) continue;
      try {
        if (typeof user.audioTrack.recoverPlayback === 'function') {
          user.audioTrack.recoverPlayback();
        } else {
          user.audioTrack.play();
        }
      } catch {}
    }
  }
  const vidEl = $('video')?.querySelector('video');
  if (vidEl && (vidEl.paused || vidEl.ended)) vidEl.play().catch(() => {});
  const multiGrid = $('multiVideoGrid');
  if (multiGrid && !multiGrid.hidden) {
    for (const mv of multiGrid.querySelectorAll('video')) {
      if (mv.paused || mv.ended) mv.play().catch(() => {});
    }
  }
}

async function recoverLocalMicIfNeeded(r) {
  if (!r || room !== r || !r.joined || r.switchingEngine) return;
  if (r.engine === 'agora') return;
  if (!r.mic || !r.micWanted || Boolean(r.mic.muted) || r.serverMuted || !r.client) return;
  if (micRecoverInFlight || r.rebuildingMic) return;
  const oldMic = r.mic;
  const client = r.client;
  const valid = () => canReplaceMic(r, client, oldMic);
  const now = Date.now();
  if (now - lastMicRecoverAt < 2500) return;

  const gainCtx = r.mic._gainCtx || activeMicGainCtx;
  if (isCtxPaused(gainCtx)) {
    try {
      await Promise.race([
        gainCtx.resume().catch(() => {}),
        new Promise(res => setTimeout(res, 250)),
      ]);
    } catch {}
  }

  if (!valid() || r.rebuildingMic || micRecoverInFlight) return;
  const outTrack = r.mic.getMediaStreamTrack?.();
  const rawTrack = r.mic._rawTrack || outTrack;
  const rawDead = !rawTrack || rawTrack.readyState === 'ended';
  const outDead = !outTrack || outTrack.readyState === 'ended';
  const ctxDead = Boolean(gainCtx && gainCtx.state !== 'running');
  if (!rawDead && !outDead && !ctxDead) return;

  micRecoverInFlight = true;
  lastMicRecoverAt = now;
  let newMic;
  try {
    newMic = await createMicTrackForEngine(r.engine);
    if (!valid()) return;
    if (oldMic.muted) await newMic.setMuted(true);
    if (!valid()) return;
    const swapped = await client.replaceMicTrack?.(newMic);
    if (!valid()) return;
    if (!swapped) {
      try { await client.unpublish(oldMic); } catch {}
      if (!valid()) return;
      await client.publish(newMic);
      if (!valid()) return;
    }
    r.mic = newMic;
    try { oldMic.close(); } catch {}
  } catch {
    // Non-fatal: next foreground/gesture attempt can retry after cooldown.
  } finally {
    if (newMic && r.mic !== newMic) { try { newMic.close(); } catch {} }
    micRecoverInFlight = false;
  }
}

function scheduleLocalMicRecovery(r) {
  if (!r || room !== r || !r.joined || r.engine === 'agora') return;
  if (Boolean(r.mic?.muted) || r.serverMuted || !r.micWanted) return;
  clearTimeout(micRecoverTimer);
  micRecoverTimer = setTimeout(() => {
    if (room === r && !r.leaving) recoverLocalMicIfNeeded(r).catch(() => {});
  }, 450);
}

const resumeRemoteAudio = (fromGesture = false) => {
  Promise.resolve(resumeAudioEngine()).catch(() => {});
  resumeCtxIfNeeded(audioCtx);
  resumeCtxIfNeeded(activeLoopbackCtx);
  resumeCtxIfNeeded(activeMicGainCtx);
  if (!room?.client) return;
  const isDeaf = Boolean(room.deafened || room.serverDeafened);
  if (!isDeaf) {
    const activeAudioScreen = shown === 'multi' ? multiAudioTarget : shown;
    for (const user of room.client.remoteUsers) {
      if (!user.audioTrack || ownsScreen(room, user.uid) || isIgnoredRemoteUid(room, user.uid)) continue;
      if (isScreen(user.uid) && String(user.uid) !== activeAudioScreen) continue;
      try {
        if (user.audioTrack.recoverPlayback) user.audioTrack.recoverPlayback();
        else if (fromGesture || !user.audioTrack.isPlaying) user.audioTrack.play();
      } catch {}
    }
  }
  const vidEl = $('video')?.querySelector('video');
  if (vidEl && vidEl.paused) vidEl.play().catch(() => {});
  const multiGrid = $('multiVideoGrid');
  if (multiGrid && !multiGrid.hidden) {
    for (const mv of multiGrid.querySelectorAll('video')) {
      if (mv.paused) mv.play().catch(() => {});
    }
  }
  const anySuspended = Boolean(
    isCtxPaused(audioCtx) ||
    isCtxPaused(activeLoopbackCtx) ||
    isCtxPaused(activeMicGainCtx)
  );
  if (fromGesture || !anySuspended) $('unmute').hidden = true;
};

function triggerForegroundAudioHeal() {
  const r = room;
  if (!r?.joined || r.leaving || r.switchingEngine) return;
  const now = Date.now();
  if (r.lastAudioHealAt && now - r.lastAudioHealAt < 150) return;
  r.lastAudioHealAt = now;
  resumeRemoteAudio();
  clearTimeout(remoteHealTimer);
  remoteHealTimer = setTimeout(async () => {
    if (room !== r || r.leaving) return;
    await resumeAudioEngine().catch(() => {});
    if (room === r && !r.leaving && !r.switchingEngine) recoverRemoteMediaPlayback(r);
  }, 200);
  scheduleLocalMicRecovery(r);
}

function updateMediaSession(r) {
  try { window.iosApp?.setKeepAwake?.(Boolean(r?.joined)); } catch {}
  // On iOS, do not force mediaSession playbackState='playing' or a silent looping <audio>,
  // otherwise iOS blocks TikTok/Bilibili/WeChat video playback with "audio occupied".
  if (IS_IOS_DEVICE || !('mediaSession' in navigator)) return;
  try {
    if (!r?.joined) {
      navigator.mediaSession.playbackState = 'none';
      return;
    }
    if (typeof MediaMetadata !== 'undefined') {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t('brand'),
        artist: r.roomCode ? '#' + formatRoomCode(r.roomCode) : 'Voice Room',
      });
    }
    navigator.mediaSession.playbackState = 'playing';
    navigator.mediaSession.setActionHandler('play', () => resumeRemoteAudio());
  } catch {}
}

window.addEventListener('tide:ios-audio-resume', () => {
  if (!room?.joined) return;
  triggerForegroundAudioHeal();
  if (room.engine === 'agora' && room.client?.connectionState === 'DISCONNECTED') {
    ensureAgoraConnected(room).catch(() => {});
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !room?.joined) return;
  triggerForegroundAudioHeal();
  if (!room.chatWs || room.chatWs.readyState === WebSocket.CLOSED) {
    clearTimeout(room.chatRetry);
    connectChat(room, true);
  }
  if (room.engine === 'agora' && room.client?.connectionState === 'DISCONNECTED') {
    ensureAgoraConnected(room).catch(() => {});
  } else if (room.engine !== 'agora') {
    room.client?.recoverConnection?.();
  }
});
window.addEventListener('focus', () => {
  if (!room?.joined) return;
  triggerForegroundAudioHeal();
});
window.addEventListener('pageshow', () => {
  if (!room?.joined) return;
  triggerForegroundAudioHeal();
});
window.addEventListener('tide:autoplay-failed', () => { if (room?.joined) $('unmute').hidden = false; });
$('unmute').onclick = () => resumeRemoteAudio(true);
document.addEventListener('pointerdown', () => {
  Promise.resolve(resumeAudioEngine()).catch(() => {});
  resumeCtxIfNeeded(audioCtx);
  resumeCtxIfNeeded(activeLoopbackCtx);
  resumeCtxIfNeeded(activeMicGainCtx);
  if (room?.joined && !$('unmute').hidden) resumeRemoteAudio(true);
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
    if (!container && !m[2]) continue;
    if (container && m.index > last) container.appendChild(document.createTextNode(text.slice(last, m.index)));
    if (m[1]) {
      const a = document.createElement('a');
      a.href = m[1];
      a.textContent = m[1];
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      container.appendChild(a);
    } else if (m[2]) {
      const target = m[2].slice(1).toLowerCase();
      const tag = container && document.createElement('span');
      if (target === 'all' || target === '全体成员' || target === '全體成員' || target === '所有人' || (selfName && target === selfName)) {
        if (!tag) return true;
        tag.dataset.self = 'true';
        mentionedSelf = true;
      }
      if (!tag) continue;
      tag.className = 'chat-mention';
      tag.textContent = m[2];
      container.appendChild(tag);
    } else if (m[4] && resolveStickerSrc(m[4])) {
      const stImg = document.createElement('img');
      stImg.className = 'chat-sticker-inline';
      stImg.src = resolveStickerSrc(m[4]);
      stImg.alt = m[4];
      container.appendChild(stImg);
    } else {
      container.appendChild(document.createTextNode(m[0]));
    }
    last = m.index + m[0].length;
  }
  if (container && last < text.length) container.appendChild(document.createTextNode(text.slice(last)));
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
    { name: t('mentionAll'), isAll: true, av: null },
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
  for (const u of (r.client?.remoteUsers || [])) {
    if (!isScreen(u.uid) && !isIgnoredRemoteUid(r, u.uid)) addMember(u.uid);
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

let pendingReply = null;
const AGY_STICKER_NAME_MAP = new Map([
  ['01', '元氣招手'], ['02', '閉眼大笑'], ['03', '咧嘴露齒'], ['04', '禮貌微笑'],
  ['05', '滿地打滾'], ['06', '汗顏苦笑'], ['07', '天使純良'], ['08', '單眼眨眼'],
  ['09', '調皮吐舌'], ['10', '流口水'], ['11', '雙眼愛心'], ['12', '飛吻比心'],
  ['13', '幸福被寵'], ['14', '從容裝酷'], ['15', '歪嘴壞笑'], ['16', '面癱無語'],
  ['17', '大翻白眼'], ['18', '斜嘴角糾結'], ['19', '驚恐倒吸涼氣'], ['20', '痛苦抓狂'],
  ['21', '垂頭喪氣'], ['22', '紅臉暴怒'], ['23', '傲嬌噴氣'], ['24', '嘴巴貼亂碼'],
  ['25', '崩潰大哭'], ['26', '軟萌委屈'], ['27', '含淚微笑'], ['28', '休眠待機'],
  ['29', '大打哈欠'], ['30', '震驚呆滯'], ['31', '目瞪口呆'], ['32', '腦洞大開'],
  ['33', '深度思考'], ['34', '單邊挑眉'], ['35', '單片眼鏡'], ['36', '蚊香眼'],
  ['37', '虛線隱身'], ['38', '融化一灘'], ['39', '長嘆一口氣'], ['40', '雙眼放星'],
  ['41', '雙頰爆紅'], ['42', '齜牙咧嘴'], ['43', '大小眼發癲'], ['44', '捂嘴噗嗤'],
  ['45', '食指抵唇'], ['46', '噁心反胃'], ['47', '見錢眼開'], ['48', '歡慶派對'],
  ['49', '微醺恍惚'], ['50', '熱到融化'], ['51', '冷到結冰'], ['52', '舉手敬禮'],
  ['53', '指縫偷看'], ['54', '左右狂晃'], ['55', '張臂求抱'], ['56', '上下顛倒'],
  ['57', '負傷病號'], ['58', '搖頭搖手'], ['59', '上下點頭'], ['60', '皮諾曹長鼻'],
  ['61', '大鬍子假面'], ['62', '極客學霸'], ['63', '雙子宇航'], ['64', '極光孿星'],
]);

function formatReplySnippet(msg) {
  const raw = String(msg?.text || '').trim();
  if (raw) {
    const clean = raw.replace(/\[sticker:([a-z0-9_-]+)\]/gi, (_, id) => {
      const label = AGY_STICKER_NAME_MAP.get(String(id).toLowerCase());
      return label ? `[${label}]` : t('chatReplySticker');
    });
    return clean.replace(/\s+/g, ' ').slice(0, 140);
  }
  if (msg?.file?.name) return `${t('chatReplyFile')} ${msg.file.name}`;
  return '';
}

function clearPendingReply() {
  pendingReply = null;
  if ($('chatReplyBar')) $('chatReplyBar').hidden = true;
  if ($('chatReplyAuthor')) $('chatReplyAuthor').textContent = '';
  if ($('chatReplyText')) $('chatReplyText').textContent = '';
}

function setPendingReply(msg, senderName) {
  if (!msg) return;
  const text = formatReplySnippet(msg);
  pendingReply = {
    id: String(msg.id || '').slice(0, 64),
    nickname: String(senderName || msg.nickname || '').slice(0, 32),
    text,
    ...(msg.file?.name ? { fileName: String(msg.file.name).slice(0, 64) } : {}),
  };
  if ($('chatReplyAuthor')) $('chatReplyAuthor').textContent = `${t('chatReplyBtn')} @${pendingReply.nickname}`;
  if ($('chatReplyText')) $('chatReplyText').textContent = text;
  if ($('chatReplyBar')) $('chatReplyBar').hidden = false;
  $('chatInput')?.focus();
}

if ($('chatReplyCancel')) {
  $('chatReplyCancel').onclick = () => clearPendingReply();
}

function resetChatUI() {
  closeMentionMenu();
  clearPendingReply();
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

// Keep room history in memory (bounded to 1,000 entries), giving only a sliding window live DOM and
// image decoders. No chat content or attachment tokens are persisted to disk.
const CHAT_WINDOW = 120;
const CHAT_STEP = 60;
const CHAT_MAX_MESSAGES = 1000;

function newChatHistory() {
  return {
    messages: [],
    index: new Map(),
    start: 0,
    end: 0,
    frame: 0,
    follow: true,
    pendingRepaint: false,
    pendingAnchorId: null,
    pendingAnchorTop: 0,
  };
}

function chatVisible(r) {
  return r && room === r && r.joined && !r.leaving && drawerOpen && drawerTab === 'chat' && !document.hidden;
}

function flushPendingChatRepaint(r) {
  const log = r?.chat;
  const feed = $('chatFeed');
  if (!log || !log.pendingRepaint || !feed || !chatVisible(r)) return false;
  const anchorId = log.pendingAnchorId;
  const anchorTop = log.pendingAnchorTop;
  log.pendingRepaint = false;
  log.pendingAnchorId = null;
  log.pendingAnchorTop = 0;
  if (log.follow) {
    paintChatWindow(r, log.messages.length - CHAT_WINDOW, true);
    feed.scrollTop = feed.scrollHeight;
    return true;
  }
  const anchorIdx = anchorId != null ? log.index.get(anchorId) : null;
  const targetStart = anchorIdx != null
    ? Math.max(0, anchorIdx - Math.floor(CHAT_WINDOW / 4))
    : 0;
  paintChatWindow(r, targetStart, true);
  if (anchorIdx != null) {
    const el = feed.children[anchorIdx - log.start];
    if (el) feed.scrollTop += el.getBoundingClientRect().top - anchorTop;
  } else {
    feed.scrollTop = 0;
  }
  return true;
}

function queueChatPaint(r) {
  const log = r?.chat;
  if (!log || log.frame || !chatVisible(r)) return;
  if (!log.pendingRepaint && (!log.follow || log.end === log.messages.length)) return;
  log.frame = requestAnimationFrame(() => {
    log.frame = 0;
    if (!chatVisible(r)) return;
    if (log.pendingRepaint) {
      flushPendingChatRepaint(r);
      return;
    }
    if (!log.follow) return;
    paintChatWindow(r, log.messages.length - CHAT_WINDOW);
    const feed = $('chatFeed');
    feed.scrollTop = feed.scrollHeight;
  });
}

function paintChatWindow(r, first, force = false) {
  const feed = $('chatFeed');
  const log = r.chat;
  const start = Math.max(0, Math.min(first, log.messages.length - CHAT_WINDOW));
  const end = Math.min(log.messages.length, start + CHAT_WINDOW);
  if (!force && start === log.start && end === log.end) return;
  const prev = [...feed.children];
  const nodes = [];
  for (let i = start; i < end; i++) {
    const msg = log.messages[i];
    const row = !force && i >= log.start && i < log.end && prev[i - log.start]?.dataset?.msgId === msg.id
      ? prev[i - log.start] : buildChatRow(r, msg);
    if (force || i === start || i === log.start || i < log.start || i >= log.end) {
      const before = nodes.at(-1);
      row.classList.toggle('is-grouped', Boolean(before &&
        before.dataset.uid === row.dataset.uid && before.dataset.day === row.dataset.day &&
        Number(row.dataset.at) - Number(before.dataset.at) <= 90000));
    }
    nodes.push(row);
  }
  syncChildNodes(feed, nodes);
  log.start = start;
  log.end = end;
}

function trimChatHistory(r) {
  const log = r?.chat;
  if (!log || log.messages.length <= CHAT_MAX_MESSAGES) return;
  const drop = log.messages.length - CHAT_MAX_MESSAGES;
  const feed = $('chatFeed');
  let anchorId = log.pendingAnchorId || null;
  let anchorTop = log.pendingAnchorTop || 0;
  if (!anchorId && feed && !log.follow && feed.children.length) {
    if (chatVisible(r)) {
      const feedTop = feed.getBoundingClientRect().top;
      for (const el of feed.children) {
        const rect = el.getBoundingClientRect();
        if (rect.bottom > feedTop) {
          anchorId = el.dataset?.msgId || null;
          anchorTop = rect.top;
          break;
        }
      }
    }
    if (!anchorId && feed.firstElementChild?.dataset?.msgId) {
      anchorId = feed.firstElementChild.dataset.msgId;
      anchorTop = chatVisible(r) ? feed.firstElementChild.getBoundingClientRect().top : 0;
    }
  }
  log.messages.splice(0, drop);
  log.index.clear();
  for (let i = 0; i < log.messages.length; i++) {
    log.index.set(log.messages[i].id, i);
  }
  const windowClipped = log.end > 0 && log.start < drop;
  if (windowClipped) {
    log.start = 0;
    log.end = 0;
    log.pendingRepaint = true;
    log.pendingAnchorId = anchorId;
    log.pendingAnchorTop = anchorTop;
    if (feed && chatVisible(r)) {
      flushPendingChatRepaint(r);
    }
  } else if (log.end > 0) {
    log.start = Math.max(0, log.start - drop);
    log.end = Math.max(log.start, log.end - drop);
  }
}

function onChatScroll() {
  const r = room;
  const log = r?.chat;
  if (!chatVisible(r) || !log?.end) return;
  const feed = $('chatFeed');
  if (!feed.clientHeight) return;
  const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight;
  const earlier = feed.scrollTop <= 48 && log.start > 0;
  const later = bottom <= 48 && log.end < log.messages.length;
  if (earlier || later) {
    // Anchor a row that remains in both windows even with mixed image heights.
    const anchor = earlier ? feed.firstElementChild : feed.lastElementChild;
    const top = anchor.getBoundingClientRect().top;
    paintChatWindow(r, log.start + (earlier ? -CHAT_STEP : CHAT_STEP));
    feed.scrollTop += anchor.getBoundingClientRect().top - top;
  }
  log.follow = !earlier && !later && bottom <= 48 && log.end === log.messages.length;
}

function jumpToChatMessage(r, id) {
  if (!chatVisible(r)) return;
  const log = r.chat;
  if (log.pendingRepaint) flushPendingChatRepaint(r);
  const i = log.index.get(id);
  if (i == null) return;
  log.follow = false;
  // Do not animate through a recycled boundary. A scroll event from the
  // previous page could otherwise evict the quote before it is highlighted.
  const reframe = i < log.start + 12 || i >= log.end - 12;
  if (reframe) paintChatWindow(r, i - CHAT_STEP);
  const el = $('chatFeed').children[i - log.start];
  if (!el) return;
  el.scrollIntoView({ behavior: reframe || prefersReducedMotion() ? 'instant' : 'smooth', block: 'center' });
  el.classList.remove('chat-msg-flash');
  void el.offsetWidth;
  el.classList.add('chat-msg-flash');
  setTimeout(() => el.classList.remove('chat-msg-flash'), 1200);
}

$('chatFeed')?.addEventListener('scroll', onChatScroll, { passive: true });
$('chatFeed')?.addEventListener('load', e => {
  if (e.target.classList?.contains('chat-image') && room?.chat?.follow && chatVisible(room)) {
    const feed = $('chatFeed');
    feed.scrollTop = feed.scrollHeight;
  }
}, true);
document.addEventListener('visibilitychange', () => queueChatPaint(room));

function clearRoomChat(r) {
  if (r.chat?.frame) cancelAnimationFrame(r.chat.frame);
  r.chat = newChatHistory();
  for (const ctrl of r.chatUploads || []) ctrl.abort();
  r.chatUploads?.clear();
}

function renderChatMessage(r, msg, playPing = false) {
  if (!msg?.id || !r || room !== r || r.leaving || r.chat.index.has(msg.id)) return;
  const log = r.chat;
  log.index.set(msg.id, log.messages.length);
  log.messages.push(msg);
  trimChatHistory(r);
  const self = Number(msg.uid) === Number(r.uid);
  if (playPing && msg.text) {
    const dmPayload = { name: msg.nickname || displayName(r, msg.uid), text: msg.text };
    if (prefs.danmaku && rendering) spawnStageDanmaku(dmPayload);
    if (r.screen?.published && r.screen?.rcMeta?.allowDanmaku !== false && desktopApp?.pushStageOverlayDanmaku) {
      pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDanmaku(dmPayload));
    }
  }
  if (playPing && !self) {
    if (msg.text?.includes('@') && appendRichChatText(null, msg.text, r)) sfx.mentionPing();
    else sfx.chatMsg();
  }
  if (self && playPing) log.follow = true;
  queueChatPaint(r);
}

function buildChatRow(r, msg) {

  const item = document.createElement('div');
  item.className = 'chat-msg';
  item.dataset.msgId = msg.id;
  item.dataset.uid = String(msg.uid);
  const msgTs = Number(msg.createdAt) || Date.now();
  const msgDate = new Date(msgTs);
  const msgDay = `${msgDate.getFullYear()}-${msgDate.getMonth() + 1}-${msgDate.getDate()}`;
  item.dataset.at = String(msgTs);
  item.dataset.day = msgDay;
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
  const replyTrigger = document.createElement('button');
  replyTrigger.type = 'button';
  replyTrigger.className = 'button quiet icon-button chat-reply-trigger';
  replyTrigger.title = t('chatReplyBtn');
  replyTrigger.setAttribute('aria-label', t('chatReplyBtn'));
  replyTrigger.appendChild(createSvgIcon('i-reply'));
  replyTrigger.onclick = e => {
    e.stopPropagation();
    setPendingReply(msg, senderName);
  };
  meta.append(author, time);
  const ops = document.createElement('div');
  ops.className = 'chat-msg-ops';
  ops.appendChild(replyTrigger);
  if (msg.text) {
    const copyTrigger = document.createElement('button');
    copyTrigger.type = 'button';
    copyTrigger.className = 'button quiet icon-button';
    copyTrigger.title = t('chatCopyBtn');
    copyTrigger.setAttribute('aria-label', t('chatCopyBtn'));
    copyTrigger.appendChild(createSvgIcon('i-copy'));
    copyTrigger.onclick = e => {
      e.stopPropagation();
      navigator.clipboard?.writeText(msg.text).catch(() => {});
    };
    ops.appendChild(copyTrigger);
  }
  item.appendChild(ops);
  bodyCol.appendChild(meta);

  if (msg.reply && (msg.reply.nickname || msg.reply.text || msg.reply.fileName)) {
    const quoteBtn = document.createElement('button');
    quoteBtn.type = 'button';
    quoteBtn.className = 'chat-quote-box';
    const qAuthor = document.createElement('span');
    qAuthor.className = 'chat-quote-author';
    qAuthor.textContent = msg.reply.nickname || '';
    const qText = document.createElement('span');
    qText.className = 'chat-quote-text';
    qText.textContent = msg.reply.text || (msg.reply.fileName ? `${t('chatReplyFile')} ${msg.reply.fileName}` : '');
    quoteBtn.append(qAuthor, qText);
    quoteBtn.onclick = e => {
      e.stopPropagation();
      jumpToChatMessage(r, msg.reply.id);
    };
    bodyCol.appendChild(quoteBtn);
  }

  // Right-click (desktop) or long-press (touch) anywhere on message to quote-reply.
  item.addEventListener('contextmenu', e => {
    if (e.target.closest('a') || window.getSelection?.()?.toString()) return;
    e.preventDefault();
    setPendingReply(msg, senderName);
  });
  let lpTimer = null;
  let lpStart = null;
  item.addEventListener('pointerdown', e => {
    if (e.pointerType !== 'touch' || e.target.closest('a, button')) return;
    lpStart = { x: e.clientX, y: e.clientY };
    clearTimeout(lpTimer);
    lpTimer = setTimeout(() => {
      lpTimer = null;
      if (item.isConnected && room === r && !r.leaving) setPendingReply(msg, senderName);
    }, 420);
  });
  item.addEventListener('pointermove', e => {
    if (!lpTimer || !lpStart) return;
    if (Math.hypot(e.clientX - lpStart.x, e.clientY - lpStart.y) > 8) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
  });
  const cancelLp = () => {
    if (lpTimer) { clearTimeout(lpTimer); lpTimer = null; }
    lpStart = null;
  };
  item.addEventListener('pointerup', cancelLp);
  item.addEventListener('pointercancel', cancelLp);

  let mentionedSelf = false;
  if (msg.text) {
    const soloMatch = msg.text.trim().match(/^\[sticker:([a-z0-9_-]+)\]$/i);
    const soloSrc = soloMatch ? resolveStickerSrc(soloMatch[1]) : '';
    if (soloSrc) {
      const stImg = document.createElement('img');
      stImg.className = 'chat-sticker-solo';
      stImg.src = soloSrc;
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
      img.decoding = 'async';
      img.loading = 'lazy';
      img.src = fileUrl;
      img.alt = msg.file.name || 'image';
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

  return item;
}

function disconnectChat(r) {
  clearTimeout(r.chatRetry);
  clearTimeout(r.chatOpenTimer);
  clearInterval(r.chatPing);
  r.chatRetry = null;
  r.chatPing = null;
  r.wsQueue = [];
  if (r.chatWs) {
    const ws = r.chatWs;
    r.chatWs = null;
    try { ws.close(); } catch {}
  }
}

function connectChat(r, isReconnect = false) {
  if (room !== r || r.leaving) return;
  clearTimeout(r.chatOpenTimer);
  clearTimeout(r.chatRetry);
  r.chatRetry = null;
  if (r.chatWs) {
    const oldWs = r.chatWs;
    r.chatWs = null;
    clearInterval(r.chatPing);
    try { oldWs.close(4000, 'reconnect'); } catch {}
  }
  if (!isReconnect) resetChatUI();
  if (navigator.onLine === false) return;
  if (r.chatWebSocket === false) {
    // The standalone Node server explicitly advertises HTTP-only chat.
    api('chat/history', {}, r.session).then(res => {
      if (room === r && !r.leaving && Array.isArray(res.messages)) {
        for (const item of res.messages) renderChatMessage(r, item, false);
      }
    }).catch(() => {});
    return;
  }
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  const wsUrl = proto + location.host + '/api/chat/ws?token=' + encodeURIComponent(r.session);
  try {
    const ws = new WebSocket(wsUrl);
    r.chatWs = ws;
    r.chatOpenTimer = setTimeout(() => {
      if (ws === r.chatWs && ws.readyState === WebSocket.CONNECTING) {
        expireChatSocket(r, ws, 'open-timeout');
      }
    }, 12000);
    ws.onopen = () => {
      if (room !== r || r.chatWs !== ws) {
        try { ws.close(4000, 'stale'); } catch {}
        return;
      }
      clearTimeout(r.chatOpenTimer);
      r.chatOpenTimer = null;
      r.lastWsActivityAt = Date.now();
      r.lastWsProbeAt = 0;
      resetNetwork(r);
      probeRoom(r, 0);
      renderNetwork(r);
      r.wsConsecClose = 0;
      r.chatRetryDelay = 2500;
      r.lastReportedWatch = -1;
      // cf/p2p may have signalled before the socket finished opening.
      flushRoomWs(r);
      if (r.joined && !r.switchingEngine) r.client?.reannounce?.();
      reportWatching(r);
      if (presencePrefOn && (selfPresence.game || selfPresence.afk)) {
        memberPresenceMap.set(r.uid, selfPresence);
        try { ws.send(JSON.stringify({ type: 'presence-update', ...selfPresence })); } catch {}
      }
      if (r.joined && r.screen?.published) {
        const canRc = Boolean(desktopApp?.isElectron && desktopApp?.rcSetActive && r.screen?.rcMeta?.kind === 'screen' && !r.selfAcBlocked);
        sendRcReady(r, canRc, Boolean(r.selfAcBlocked), r.screen?.rcMeta?.allowDraw === false);
      }
      clearInterval(r.chatPing);
      r.chatPing = setInterval(() => {
        if (room !== r || r.chatWs !== ws || ws.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        const idleMs = now - (r.lastWsActivityAt || 0);
        // Background timer throttling can delay setInterval to ~60s; always probe once before closing for ping-timeout.
        if (navigator.onLine === false) return;
        if (now - r.lastProbeSent > 65000) r.lastWsProbeAt = 0;
        if (idleMs > 70000 && r.lastWsProbeAt > 0 && now - r.lastWsProbeAt > 12000) {
          expireChatSocket(r, ws, 'ping-timeout');
          return;
        }
        probeRoom(r, 1800);
        renderNetwork(r);
      }, 20000);
    };
    ws.onmessage = ev => {
      if (room !== r || r.chatWs !== ws) return;
      r.lastWsActivityAt = Date.now();
      r.lastWsProbeAt = 0;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'pong') {
        if (acceptProbe(r, msg)) renderNetwork(r);
        return;
      }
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
        updateStreamViewersUI(r, { playDiffSfx: true });
        pushDesktopOverlay(r);
      } else if (msg.type === 'rtc-peers' || msg.type === 'rtc-signal' || msg.type === 'sfu-reset') {
        // Ignore stale P2P/SFU signals when on or switching to Agora; during P2P/SFU switch, r.client is null until the new client is mounted.
        if (r.engine !== 'agora' && r.switchingEngine !== 'agora') {
          r.client?.handleWsMessage?.(msg);
        }
      } else if (msg.type === 'engine-changed' && typeof msg.engine === 'string') {
        if (VALID_ENGINES.includes(msg.engine)) {
          if (!r.joined) {
            r.pendingEngine = msg.engine !== r.engine ? msg.engine : null;
          } else {
            applyEngineSwitch(r, msg.engine).catch(() => {});
          }
        }
      } else if (msg.type === 'room-locked') {
        r.locked = Boolean(msg.locked);
        controls();
        noteKey(r.locked ? 'roomLockedNote' : 'roomUnlockedNote');
      } else if (msg.type === 'host-changed') {
        r.hostMember = Number(msg.hostMember) || 1;
        updateRoomEngineUI(r);
        updateRoomInviteBadge(r);
        vibeMod?.syncAmbientUI?.();
        roster(r);
      } else if (msg.type === 'member-moderated') {
        const uid = Number(msg.uid);
        if (Number.isFinite(uid) && uid > 0) {
          r.moderationEpoch = (r.moderationEpoch || 0) + 1;
          const prev = r.profiles.get(uid) || { name: displayName(r, uid), avatar: '', bg: '' };
          r.profiles.set(uid, {
            ...prev,
            serverMuted: Boolean(msg.serverMuted),
            serverDeafened: Boolean(msg.serverDeafened),
          });
          if (uid === Number(r.uid)) {
            applySelfModerationState(r, Boolean(msg.serverMuted), Boolean(msg.serverDeafened), true);
          } else {
            roster(r);
            if (menuTargetUid === uid) {
              updateMemberMenuUI(uid, r.memberVolumes.get(uid) ?? 100);
            }
          }
        }
      } else if (msg.type === 'kicked') {
        leave(false).then(() => noteKey('kickedNote')).catch(() => {});
      } else if (msg.type === 'room-closed') {
        leave(false).then(() => noteKey('roomClosedNote')).catch(() => {});
      } else if (msg.type === 'stage-draw') {
        handleIncomingStageDraw(r, msg);
      } else if (msg.type === 'presence-update') {
        const uid = Number(msg.fromUid);
        if (Number.isFinite(uid) && uid > 0) {
          if (msg.game || msg.afk) memberPresenceMap.set(uid, { game: String(msg.game || ''), afk: Boolean(msg.afk) });
          else memberPresenceMap.delete(uid);
          roster(r);
        }
      } else if (vibeMod?.handleWsMessage?.(msg) || spacesMod?.handleWsMessage?.(msg)) {
        // handled by vibe / spaces module
      } else if (
        msg.type === 'rc-hosts' ||
        msg.type === 'rc-request' ||
        msg.type === 'rc-response' ||
        msg.type === 'rc-revoke' ||
        msg.type === 'rc-peer-left' ||
        msg.type === 'rc-input'
      ) {
        handleRcWsMessage(r, msg);
      }
    };
    ws.onclose = ev => handleChatClose(r, ws, ev);
    ws.onerror = () => {};
  } catch {
    handleChatClose(r, null);
  }
}

function chatSocketStalled(r) {
  if (navigator.onLine === false || r.chatWs?.readyState !== WebSocket.OPEN) return false;
  // Require a recent unanswered retry too. A single delayed tick after sleep
  // must give an existing socket time to respond before we replace it.
  const now = Date.now();
  const age = now - r.lastProbeSent;
  return r.lastWsProbeAt > 0 && now - r.lastWsProbeAt >= 18000 &&
    r.lastProbeSent > r.lastWsProbeAt && age >= 4000 && age <= 10000;
}

function expireChatSocket(r, ws, reason) {
  if (!ws || ws !== r.chatWs) return;
  try { ws.close(4000, reason); } catch {}
  // A half-open TCP connection can leave the browser stuck in CLOSING.
  // Detach now. A late close event will fail the identity check.
  handleChatClose(r, ws, { code: 4000, reason });
}

function handleChatClose(r, ws, ev) {
  if (r.chatWs !== ws) return;
  clearTimeout(r.chatOpenTimer);
  clearInterval(r.chatPing);
  r.chatPing = r.chatOpenTimer = null;
  r.chatWs = null;
  if (room !== r || r.leaving) return;
  resetNetwork(r);
  renderNetwork(r);
  if (typeof vibeMod !== 'undefined') vibeMod?.onWsDisconnected?.();
  if (Array.isArray(r.wsQueue) && r.wsQueue.length) {
    r.wsQueue = r.wsQueue.filter(m => !['rtc-signal', 'stage-draw', 'rc-input'].includes(m?.type));
  }
  if (!r.joined && r.engine === 'agora') return;
  // Release any active RC session immediately on WS drop so host rc-helper never sticks held keys/buttons.
  if (r.rcState || r.rcPendingIn || r.rcPendingOut) {
    stopRemoteControl(r, 'ended', false);
  }
  if (ev?.code === 4009 || ev?.reason === 'replaced') {
    clearTimeout(r.chatRetry);
    leave(false).then(() => noteKey('replacedSessionNote')).catch(() => {});
    return;
  }
  if (ev?.code === 4001 || ev?.code === 4003 || ev?.reason === 'room-closed') {
    if (ev.code === 4001 && ev.reason === 'session-expired') {
      handleSessionExpired(r);
      return;
    }
    const key = ev.code === 4003 ? 'kickedNote' : 'roomClosedNote';
    leave(false).then(() => noteKey(key)).catch(() => {});
    return;
  }
  if (navigator.onLine === false) return; // online resumes immediately
  r.wsConsecClose = (r.wsConsecClose || 0) + 1;
  // Handshake failures hide HTTP status. Probe occasionally, never in parallel.
  if (r.joined && r.wsConsecClose % 3 === 2 && !r.wsChecking) {
    r.wsChecking = true;
    api('members', {}, r.session).catch(err => {
      if (err?.serverCode === 'SESSION_EXPIRED' && room === r && !r.leaving && !r.chatWs) handleSessionExpired(r);
    }).finally(() => { r.wsChecking = false; });
  }
  const baseDelay = r.chatRetryDelay || 2500;
  r.chatRetryDelay = Math.min(10000, Math.round(baseDelay * 1.6));
  const jittered = Math.round(baseDelay * (0.75 + Math.random() * 0.5));
  clearTimeout(r.chatRetry);
  r.chatRetry = setTimeout(() => connectChat(r, true), jittered);
}

async function sendChatText() {
  const r = room;
  const input = $('chatInput');
  if (!r?.joined || !input) return;
  const text = input.value.trim();
  if (!text) return;
  const reply = pendingReply ? { ...pendingReply } : null;
  input.value = '';
  clearPendingReply();
  if (r.chatWs?.readyState === WebSocket.OPEN) {
    r.chatWs.send(JSON.stringify({ type: 'send', text, ...(reply ? { reply } : {}) }));
  } else {
    try {
      const res = await api('chat/send', { text, ...(reply ? { reply } : {}) }, r.session);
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
  const ac = new AbortController();
  r.chatUploads.add(ac);
  if (status) {
    status.textContent = t('chatUploading', { name: file.name || 'image.png' });
    status.hidden = false;
  }
  const timer = setTimeout(() => ac.abort(), 60000);
  try {
    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + r.session,
        'Content-Type': file.type || 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name || 'image.png'),
      },
      body: file,
      signal: ac?.signal,
    });
    const rawText = await res.text();
    let data = {};
    try { data = rawText ? JSON.parse(rawText) : {}; } catch {}
    if (!res.ok) {
      const err = new Error(data.error || t('errRoomRequest'));
      err.serverCode = data.code;
      throw err;
    }
    if (data.message) renderChatMessage(r, data.message, false);
  } catch (e) {
    if (room === r && !r.leaving) noteError(e?.name === 'AbortError' ? new Error(t('errRoomRequest')) : e);
  } finally {
    clearTimeout(timer);
    r.chatUploads.delete(ac);
    if (room === r && status && !r.chatUploads.size) { status.hidden = true; status.textContent = ''; }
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
    if (drawerOpen && drawerTab === 'chat' && !(isIosBrowser || IS_IOS_DEVICE)) $('chatInput')?.focus();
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
      window.removeEventListener('blur', onUp);
      resizer.removeEventListener('lostpointercapture', onUp);
      const finalW = parseInt(drawer.style.width, 10);
      if (finalW >= 280) {
        try { localStorage.setItem(drawerWidthKey, String(finalW)); } catch {}
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    resizer.addEventListener('lostpointercapture', onUp);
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
  img?.removeAttribute('src');
  $('chatLightboxDownload')?.removeAttribute('href');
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
    if (isRcControlling()) return;
    zoomStageAt(stageZoom > 1 ? 1 : 2);
  };
}
if ($('stage')) {
  const st = $('stage');
  st.addEventListener('wheel', e => {
    if (!st.hasAttribute('data-playing') || !rendering || shown === 'multi') return;
    if (isRcControlling()) {
      e.preventDefault();
      const pt = getRcPoint(e);
      if (pt) {
        const mult = e.deltaMode === 1 ? 40 : (e.deltaMode === 2 ? 360 : 1);
        sendRcInput({
          kind: 'wheel',
          x: pt.x,
          y: pt.y,
          dx: Math.round(e.deltaX * mult),
          dy: Math.round(-e.deltaY * mult),
        });
      }
      return;
    }
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.18 : 1 / 1.18;
    const next = stageZoom * factor;
    zoomStageAt(next < 1.05 ? 1 : next, e.clientX, e.clientY);
  }, { passive: false });

  st.addEventListener('dblclick', () => {
    if (IS_IOS_DEVICE || isRcControlling()) return;
    if (stageZoom > 1) zoomStageAt(1);
  });

  st.addEventListener('pointerdown', e => {
    if (isRcControlling() || stageDrawActive || !rendering || shown === 'multi') return;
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
      window.removeEventListener('blur', onUp);
      st.removeEventListener('lostpointercapture', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('blur', onUp);
    st.addEventListener('lostpointercapture', onUp);
  });
}
if ($('stageShotBtn')) {
  $('stageShotBtn').onclick = () => captureStageShot().catch(e => noteError(e));
}
if ($('stagePipBtn')) {
  $('stagePipBtn').onclick = async () => {
    const v = $('video')?.querySelector('video');
    if (!v) return;
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
      } else if (typeof v.requestPictureInPicture === 'function') {
        await v.requestPictureInPicture();
      } else if (typeof v.webkitSetPresentationMode === 'function') {
        const next = v.webkitPresentationMode === 'picture-in-picture' ? 'inline' : 'picture-in-picture';
        v.webkitSetPresentationMode(next);
      }
    } catch (e) { noteError(e); }
  };
}

const AGY_STICKERS = [
  ['01', '元氣招手'], ['02', '閉眼大笑'], ['03', '咧嘴露齒'], ['04', '禮貌微笑'],
  ['05', '滿地打滾'], ['06', '汗顏苦笑'], ['07', '天使純良'], ['08', '單眼眨眼'],
  ['09', '調皮吐舌'], ['10', '流口水'], ['11', '雙眼愛心'], ['12', '飛吻比心'],
  ['13', '幸福被寵'], ['14', '從容裝酷'], ['15', '歪嘴壞笑'], ['16', '面癱無語'],
  ['17', '大翻白眼'], ['18', '斜嘴角糾結'], ['19', '驚恐倒吸涼氣'], ['20', '痛苦抓狂'],
  ['21', '垂頭喪氣'], ['22', '紅臉暴怒'], ['23', '傲嬌噴氣'], ['24', '嘴巴貼亂碼'],
  ['25', '崩潰大哭'], ['26', '軟萌委屈'], ['27', '含淚微笑'], ['28', '休眠待機'],
  ['29', '大打哈欠'], ['30', '震驚呆滯'], ['31', '目瞪口呆'], ['32', '腦洞大開'],
  ['33', '深度思考'], ['34', '單邊挑眉'], ['35', '單片眼鏡'], ['36', '蚊香眼'],
  ['37', '虛線隱身'], ['38', '融化一灘'], ['39', '長嘆一口氣'], ['40', '雙眼放星'],
  ['41', '雙頰爆紅'], ['42', '齜牙咧嘴'], ['43', '大小眼發癲'], ['44', '捂嘴噗嗤'],
  ['45', '食指抵唇'], ['46', '噁心反胃'], ['47', '見錢眼開'], ['48', '歡慶派對'],
  ['49', '微醺恍惚'], ['50', '熱到融化'], ['51', '冷到結冰'], ['52', '舉手敬禮'],
  ['53', '指縫偷看'], ['54', '左右狂晃'], ['55', '張臂求抱'], ['56', '上下顛倒'],
  ['57', '負傷病號'], ['58', '搖頭搖手'], ['59', '上下點頭'], ['60', '皮諾曹長鼻'],
  ['61', '大鬍子假面'], ['62', '極客學霸'], ['63', '雙子宇航'], ['64', '極光孿星'],
];
const AGY_STICKER_SET = new Set(AGY_STICKERS.map(([id]) => id));
const LEGACY_STICKER_SET = new Set(['hi', 'love', 'lol', 'cry', 'angry', 'gg', 'shock', 'sleep', 'cheer', 'peek', 'dizzy', 'star']);
function resolveStickerSrc(rawId, thumb = false) {
  const id = String(rawId || '').toLowerCase();
  if (AGY_STICKER_SET.has(id)) return thumb ? `/stickers/thumb/${id}.webp` : `/stickers/${id}.png`;
  if (LEGACY_STICKER_SET.has(id)) return `/stickers/${id}.svg`;
  return '';
}
const vibeMod = initVibeModule({
  skipBackgroundEffects: () => prefs.gameMode && roomInBackground(),
  getRoom: () => room,
  sendWs: (payload) => {
    try {
      if (room?.chatWs?.readyState === WebSocket.OPEN) {
        room.chatWs.send(JSON.stringify(payload));
        return true;
      }
    } catch {}
    return false;
  },
  isHost: () => Boolean(room?.joined && isRoomHost(room)),
  apiFn: api,
  getAudioContext: () => getAudioContext(),
  getMasterGain: () => Math.max(0, Math.min(100, Number(prefs.outputGain ?? 100))) / 100,
  getSpeakerId: () => prefs.speakerId || '',
  injectMicPcm16,
  canInjectMic: canInjectMicAudio,
  stopInjectedMicAudio,
  updateInjectedMicGain,
  hasActiveMicInject,
  t,
  getStickerList: () => AGY_STICKERS.map(([id, label]) => ({ id, label, src: resolveStickerSrc(id, true) })),
  noteText: (txt) => {
    const el = $('note');
    if (el && txt) el.textContent = txt;
  },
});

const spacesMod = initSpacesModule({
  getRoom: () => room,
  sendWs: (payload) => {
    try {
      if (room?.chatWs?.readyState === WebSocket.OPEN) {
        room.chatWs.send(JSON.stringify(payload));
      }
    } catch {}
  },
  isHost: () => Boolean(room?.joined && isRoomHost(room)),
  getMembers: () => {
    const r = room;
    if (!r?.joined) return [];
    const uids = new Set([r.uid, ...r.knownMembers]);
    for (const u of r.client?.remoteUsers || []) {
      const uid = Number(u.uid);
      if (Number.isFinite(uid) && !isScreen(uid) && !isIgnoredRemoteUid(r, uid)) uids.add(uid);
    }
    return [...uids].map(uid => {
      const name = displayName(r, uid);
      const prof = r.profiles?.get(uid);
      const av = resolveAvatar(prof?.avatar, prof?.bg, name);
      const self = uid === r.uid;
      const remoteObj = self ? null : (r.client?.remoteUsers || []).find(u => Number(u.uid) === uid);
      const muted = self
        ? (!r.mic || Boolean(r.mic.muted) || Boolean(r.serverMuted))
        : (!remoteObj?.hasAudio || Boolean(prof?.serverMuted));
      return { uid, self, name, avatarSrc: av.circleSrc || '', muted };
    });
  },
  uploadChatFile: (file) => uploadChatFile(file),
  applySpatialGain: (uid, pan, atten) => {
    if (uid === null) {
      spatialMultipliers.clear();
    } else {
      const n = Number(atten);
      spatialMultipliers.set(Number(uid), Math.max(0, Math.min(1, Number.isFinite(n) ? n : 1)));
    }
    if (room?.joined) applyAudioVolumes(room);
  },
  noteText: (txt) => {
    const el = $('note');
    if (el && txt) el.textContent = txt;
  },
});

// #1: iOS Taptic edge haptic when any range slider hits min or max
document.addEventListener('input', e => {
  const el = e.target;
  if (el?.tagName === 'INPUT' && el.type === 'range' && window.iosApp?.haptic) {
    const v = Number(el.value);
    const min = Number(el.min || 0);
    const max = Number(el.max || 100);
    if (v === min || v === max) window.iosApp.haptic('selection');
  }
}, { passive: true });

// #3: Desktop Zero-Click Presence (Game Whitelist + 5-min AFK Moon)
const memberPresenceMap = new Map();
let selfPresence = { game: '', afk: false };
let presencePrefOn = true;
try { presencePrefOn = localStorage.getItem('startalk_presence') !== '0'; } catch {}
if ($('optPresence')) {
  $('optPresence').checked = presencePrefOn;
  $('optPresence').onchange = () => {
    presencePrefOn = Boolean($('optPresence').checked);
    try { localStorage.setItem('startalk_presence', presencePrefOn ? '1' : '0'); } catch {}
    desktopApp?.setPresenceEnabled?.(presencePrefOn);
    if (!presencePrefOn && room?.joined) {
      selfPresence = { game: '', afk: false };
      memberPresenceMap.delete(room.uid);
      try { room.chatWs?.readyState === WebSocket.OPEN && room.chatWs.send(JSON.stringify({ type: 'presence-update', game: '', afk: false })); } catch {}
      roster(room);
    }
  };
}
if (desktopApp?.isElectron) {
  desktopApp.setPresenceEnabled?.(presencePrefOn);
  desktopApp.onPresence?.((data) => {
    if (!presencePrefOn) return;
    selfPresence = { game: String(data?.game || ''), afk: Boolean(data?.afk) };
    if (room?.joined) {
      if (selfPresence.game || selfPresence.afk) memberPresenceMap.set(room.uid, selfPresence);
      else memberPresenceMap.delete(room.uid);
      try { room.chatWs?.readyState === WebSocket.OPEN && room.chatWs.send(JSON.stringify({ type: 'presence-update', ...selfPresence })); } catch {}
      roster(room);
    }
  });
}

// #9: StarTalk Handoff (PC <-> iPhone 30s silent transfer)
let handoffExpireTimer = null;
async function checkPendingHandoff() {
  const banner = $('handoffBanner');
  if (!banner || room?.joined) { if (banner) banner.hidden = true; return; }
  const nick = trimmedNickname();
  if (!nick) { banner.hidden = true; return; }
  try {
    const res = await api('handoff/check', { nickname: nick });
    if (res?.active && res.roomCode && !room?.joined) {
      banner.dataset.code = res.roomCode;
      banner.textContent = `📱 偵測到你在 #${formatRoomCode(res.roomCode)} 通話中 · 一鍵無縫接管`;
      banner.hidden = false;
      clearTimeout(handoffExpireTimer);
      const ttlMs = Math.max(2000, (Number(res.expiresIn) || 30) * 1000);
      handoffExpireTimer = setTimeout(() => { banner.hidden = true; }, ttlMs);
    } else {
      banner.hidden = true;
    }
  } catch { banner.hidden = true; }
}
if ($('handoffBanner')) {
  $('handoffBanner').onclick = () => {
    const code = $('handoffBanner').dataset.code;
    if (!code) return;
    $('handoffBanner').hidden = true;
    clearTimeout(handoffExpireTimer);
    legacyInvite = '';
    setEntryMode('join');
    if (roomCodeInput) roomCodeInput.value = formatRoomCode(code);
    action(join);
  };
}
if (nicknameInput) {
  let handoffNickDebounce = null;
  nicknameInput.addEventListener('input', () => {
    clearTimeout(handoffNickDebounce);
    handoffNickDebounce = setTimeout(() => { if (!room?.joined) checkPendingHandoff(); }, 500);
  });
}
setTimeout(checkPendingHandoff, 600);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !room?.joined) checkPendingHandoff(); });
if ($('topHandoffBtn')) {
  $('topHandoffBtn').onclick = async () => {
    const r = room;
    if (!r?.joined) return;
    try {
      const res = await api('handoff/create', {}, r.session);
      if (res?.ok) {
        const el = $('note');
        if (el) el.textContent = `已開啟 30 秒無縫接力（#${formatRoomCode(res.roomCode)}），打開另一台設備點「一鍵接管」即可瞬移`;
        if ($('topSpacesPopover')) $('topSpacesPopover').hidden = true;
        $('topSpacesBtn')?.setAttribute('aria-expanded', 'false');
        window.iosApp?.haptic?.('light');
      }
    } catch {}
  };
}

if ($('chatEmojiPopover') && $('chatEmojiBtn') && $('chatInput')) {
  const pop = $('chatEmojiPopover');
  const btn = $('chatEmojiBtn');
  const input = $('chatInput');
  const head = document.createElement('div');
  head.className = 'chat-emoji-head';
  const headLbl = document.createElement('span');
  headLbl.className = 'chat-emoji-title';
  headLbl.textContent = '貼圖';
  const throwToggle = document.createElement('button');
  throwToggle.type = 'button';
  throwToggle.id = 'chatThrowToggle';
  throwToggle.className = 'chat-throw-toggle';
  throwToggle.setAttribute('aria-pressed', 'false');
  throwToggle.textContent = '物理砸上螢幕';
  throwToggle.onclick = () => {
    const next = !vibeMod.isThrowMode();
    vibeMod.setThrowMode(next);
    throwToggle.setAttribute('aria-pressed', String(next));
    window.iosApp?.haptic?.('selection');
  };
  head.append(headLbl, throwToggle);

  const grid = document.createElement('div');
  grid.className = 'chat-emoji-grid';
  grid.replaceChildren(...AGY_STICKERS.map(([id, label]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chat-sticker-btn';
    b.title = label;
    const img = document.createElement('img');
    img.src = resolveStickerSrc(id, true);
    img.alt = label;
    img.loading = 'lazy';
    b.appendChild(img);
    b.onclick = () => {
      if (vibeMod?.isThrowMode?.()) {
        vibeMod.throwSticker({ id, label, src: resolveStickerSrc(id, true) });
        pop.hidden = true;
        btn.setAttribute('aria-expanded', 'false');
        return;
      }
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
  pop.replaceChildren(head, grid);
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

// ---- Remote Screen Control (Windows Desktop Host <-> Any Viewer) ----
const RC_CODE_TO_VK = {
  Backspace: 0x08, Tab: 0x09, Enter: 0x0D, NumpadEnter: 0x0D,
  ShiftLeft: 0xA0, ShiftRight: 0xA1, ControlLeft: 0xA2, ControlRight: 0xA3,
  AltLeft: 0xA4, AltRight: 0xA5, Pause: 0x13, CapsLock: 0x14, Escape: 0x1B,
  Space: 0x20, PageUp: 0x21, PageDown: 0x22, End: 0x23, Home: 0x24,
  ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28,
  PrintScreen: 0x2C, Insert: 0x2D, Delete: 0x2E,
  MetaLeft: 0x5B, MetaRight: 0x5C, ContextMenu: 0x5D,
  Numpad0: 0x60, Numpad1: 0x61, Numpad2: 0x62, Numpad3: 0x63, Numpad4: 0x64,
  Numpad5: 0x65, Numpad6: 0x66, Numpad7: 0x67, Numpad8: 0x68, Numpad9: 0x69,
  NumpadMultiply: 0x6A, NumpadAdd: 0x6B, NumpadSubtract: 0x6D, NumpadDecimal: 0x6E, NumpadDivide: 0x6F,
  F1: 0x70, F2: 0x71, F3: 0x72, F4: 0x73, F5: 0x74, F6: 0x75,
  F7: 0x76, F8: 0x77, F9: 0x78, F10: 0x79, F11: 0x7A, F12: 0x7B,
  NumLock: 0x90, ScrollLock: 0x91,
  Semicolon: 0xBA, Equal: 0xBB, Comma: 0xBC, Minus: 0xBD, Period: 0xBE,
  Slash: 0xBF, Backquote: 0xC0, BracketLeft: 0xDB, Backslash: 0xDC, BracketRight: 0xDD, Quote: 0xDE,
};
for (let i = 0; i < 26; i++) RC_CODE_TO_VK['Key' + String.fromCharCode(65 + i)] = 65 + i;
for (let i = 0; i <= 9; i++) RC_CODE_TO_VK['Digit' + i] = 48 + i;

function screenOwnerUid(screenId) {
  if (!screenId || screenId === 'mine') return 0;
  const n = Number(screenId);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return isScreen(n) ? n - 1 : n;
}

function isRcControlling() {
  return Boolean(room?.joined && room.rcState?.role === 'viewer' && screenOwnerUid(shown) === room.rcState.peerUid);
}

function sendRcReady(r, ready, acProtected = false, drawDisabled = false) {
  if (!r?.joined) return;
  const payload = {
    type: 'rc-ready',
    ready: Boolean(ready),
    acProtected: Boolean(acProtected),
    drawDisabled: Boolean(drawDisabled),
  };
  if (r.chatWs?.readyState === WebSocket.OPEN) {
    try { r.chatWs.send(JSON.stringify(payload)); } catch {}
  } else if (ready || acProtected || drawDisabled) {
    sendRoomWs(r, payload);
  }
}

function sendRcInput(event) {
  const r = room;
  if (!r?.joined || r.rcState?.role !== 'viewer') return;
  if (r.chatWs?.readyState !== WebSocket.OPEN) return;
  try {
    r.chatWs.send(JSON.stringify({
      type: 'rc-input',
      toUid: r.rcState.peerUid,
      event,
    }));
  } catch {}
}

function renderRcUi(r = room) {
  const btn = $('stageRcBtn');
  const label = $('stageRcLabel');
  const reqBanner = $('rcRequestBanner');
  const reqText = $('rcRequestText');
  const activeBanner = $('rcActiveBanner');
  const activeText = $('rcActiveText');
  const imeInput = $('rcImeInput');
  const stageEl = $('stage');

  const ownerUid = screenOwnerUid(shown);
  const canRequest = Boolean(r?.joined && ownerUid > 0 && r.rcHosts?.has(ownerUid));
  const hostAcProtected = Boolean(r?.joined && ownerUid > 0 && r.acHosts?.has(ownerUid));
  const hostDrawDisabled = Boolean(r?.joined && ownerUid > 0 && r.drawOffHosts?.has(ownerUid));
  const viewerActive = Boolean(r?.joined && r.rcState?.role === 'viewer' && r.rcState.peerUid === ownerUid);

  if ($('stageAcPill')) {
    $('stageAcPill').hidden = !hostAcProtected;
  }
  if ($('stageDrawBtn')) {
    const drawAllowed = Boolean(rendering && !hostDrawDisabled);
    $('stageDrawBtn').disabled = !drawAllowed;
    if (!drawAllowed) {
      if (stageDrawActive) setStageDrawMode(false);
      if ($('drawColorPopover')) $('drawColorPopover').hidden = true;
    }
  }

  if (btn && label) {
    btn.hidden = !(canRequest || viewerActive);
    if (viewerActive) {
      label.textContent = t('rcStopBtn');
      btn.title = t('rcStopBtn');
      btn.dataset.active = 'true';
      btn.disabled = false;
    } else if (r?.rcPendingOut && r.rcPendingOut === ownerUid) {
      label.textContent = t('rcRequesting');
      btn.title = t('rcRequesting');
      btn.dataset.active = 'true';
      btn.disabled = false;
    } else {
      label.textContent = t('rcRequestBtn');
      btn.title = t('rcRequestBtn');
      btn.dataset.active = 'false';
      btn.disabled = !canRequest;
    }
  }

  if ($('stageZoomBtn')) {
    $('stageZoomBtn').disabled = !rendering || isRcControlling();
  }

  if (reqBanner && reqText) {
    const pending = r?.joined ? r.rcPendingIn : null;
    reqBanner.hidden = !pending;
    if (pending) reqText.textContent = t('rcPromptTitle', { name: pending.fromName });
  }

  if (activeBanner && activeText) {
    const st = r?.joined ? r.rcState : null;
    activeBanner.hidden = !st;
    if (st) {
      activeBanner.dataset.role = st.role;
      activeText.textContent = t(
        st.role === 'host' ? 'rcControlledBanner' : 'rcControllingBanner',
        { name: st.peerName }
      );
      if ($('rcKbdGroup')) $('rcKbdGroup').hidden = st.role !== 'host';
      if (imeInput) imeInput.hidden = st.role !== 'viewer';
      if ($('rcKeysToggleBtn')) $('rcKeysToggleBtn').hidden = st.role !== 'viewer';
      if (st.role !== 'viewer' && $('rcKeysBar')) {
        $('rcKeysBar').hidden = true;
        $('rcKeysToggleBtn')?.setAttribute('aria-expanded', 'false');
      }
    } else {
      if ($('rcKbdGroup')) $('rcKbdGroup').hidden = true;
      if (imeInput) {
        imeInput.hidden = true;
        imeInput.value = '';
      }
      if ($('rcKeysToggleBtn')) {
        $('rcKeysToggleBtn').hidden = true;
        $('rcKeysToggleBtn').setAttribute('aria-expanded', 'false');
      }
      if ($('rcKeysBar')) $('rcKeysBar').hidden = true;
    }
  }

  if (stageEl) {
    if (isRcControlling()) stageEl.dataset.rc = 'controlling';
    else delete stageEl.dataset.rc;
  }
}

let globalRcAllowOwnerSeq = 0;

function cancelPendingRcAllow(r, { expectedUid = 0, sendActiveFalse = true } = {}) {
  if (!r || !r.rcAllowing) return 0;
  if (expectedUid && r.rcAllowingUid !== expectedUid) return 0;
  const uid = r.rcAllowingUid;
  const hadGlobalOwnership = r.rcAllowingGlobalSeq === globalRcAllowOwnerSeq && r.rcState?.role !== 'host';
  r.rcAllowing = false;
  r.rcAllowingUid = 0;
  r.rcAllowingSeq = 0;
  r.rcAllowingGlobalSeq = 0;
  r.rcAllowingScreen = null;
  if (sendActiveFalse && hadGlobalOwnership && desktopApp?.rcSetActive) {
    // Synchronously invalidate main-process rcSetGen so a late legacy/new allow reply cannot leave helper/hotkey alive.
    desktopApp.rcSetActive({ active: false }).catch(() => {});
  }
  return uid;
}

function stopRemoteControl(r, reason = '', notifyPeer = true) {
  if (!r) return;
  const prev = r.rcState;
  const pendingIn = r.rcPendingIn;
  const pendingOut = r.rcPendingOut;
  const allowingUid = cancelPendingRcAllow(r, { sendActiveFalse: !(prev && prev.role === 'host') });
  r.rcState = null;
  r.rcPendingOut = 0;
  r.rcPendingIn = null;
  heldRemoteKeys.clear();
  if (r.rcPendingTimer) { clearTimeout(r.rcPendingTimer); r.rcPendingTimer = null; }
  if (allowingUid && notifyPeer && r.chatWs?.readyState === WebSocket.OPEN) {
    try {
      r.chatWs.send(JSON.stringify({
        type: 'rc-response',
        toUid: allowingUid,
        accepted: false,
        reason: reason || 'denied',
      }));
    } catch {}
  }
  if (pendingIn && notifyPeer && r.chatWs?.readyState === WebSocket.OPEN) {
    try {
      r.chatWs.send(JSON.stringify({
        type: 'rc-response',
        toUid: pendingIn.fromUid,
        accepted: false,
        reason: reason || 'denied',
      }));
    } catch {}
  }
  if (pendingOut && notifyPeer && r.chatWs?.readyState === WebSocket.OPEN) {
    try {
      r.chatWs.send(JSON.stringify({
        type: 'rc-revoke',
        toUid: pendingOut,
        reason: 'cancelled',
      }));
    } catch {}
  }
  if (prev) {
    if (prev.role === 'host' && desktopApp?.rcSetActive) {
      desktopApp.rcSetActive({ active: false }).catch(() => {});
    }
    if (notifyPeer && r.chatWs?.readyState === WebSocket.OPEN) {
      if (prev.role === 'viewer') {
        try {
          r.chatWs.send(JSON.stringify({
            type: 'rc-input',
            toUid: prev.peerUid,
            event: { kind: 'releaseAll' },
          }));
        } catch {}
      }
      try {
        r.chatWs.send(JSON.stringify({
          type: 'rc-revoke',
          toUid: prev.peerUid,
          reason: reason || 'ended',
        }));
      } catch {}
    }
    if (reason === 'anticheat') noteKey('rcAnticheatNote');
    else if (reason) noteKey('rcRevokedNote');
  }
  renderRcUi(r);
}

function handleRcWsMessage(r, msg) {
  if (!r.rcHosts) r.rcHosts = new Set();
  if (!r.acHosts) r.acHosts = new Set();
  if (!r.drawOffHosts) r.drawOffHosts = new Set();
  if (msg.type === 'rc-hosts') {
    r.rcHosts = new Set((Array.isArray(msg.hosts) ? msg.hosts : []).map(Number).filter(n => n > 0));
    r.acHosts = new Set((Array.isArray(msg.acHosts) ? msg.acHosts : []).map(Number).filter(n => n > 0));
    r.drawOffHosts = new Set((Array.isArray(msg.drawOffHosts) ? msg.drawOffHosts : []).map(Number).filter(n => n > 0));
    if (r.rcState?.role === 'viewer' && !r.rcHosts.has(r.rcState.peerUid)) {
      stopRemoteControl(r, 'ended', false);
      return;
    }
    if (r.rcPendingOut && !r.rcHosts.has(r.rcPendingOut)) {
      r.rcPendingOut = 0;
    }
    renderRcUi(r);
    return;
  }
  if (msg.type === 'rc-request') {
    const fromUid = Number(msg.fromUid);
    if (!Number.isFinite(fromUid) || fromUid <= 0) return;
    if (r.selfAcBlocked) {
      sendRoomWs(r, { type: 'rc-response', toUid: fromUid, accepted: false, reason: 'anticheat' });
      return;
    }
    const hostEligible = Boolean(desktopApp?.isElectron && desktopApp?.rcSetActive && r.screen?.published && r.screen?.rcMeta?.kind === 'screen');
    if (!hostEligible) {
      sendRoomWs(r, { type: 'rc-response', toUid: fromUid, accepted: false, reason: 'unavailable' });
      return;
    }
    if (r.rcState?.role === 'host' || r.rcPendingIn || r.rcAllowing) {
      sendRoomWs(r, { type: 'rc-response', toUid: fromUid, accepted: false, reason: 'busy' });
      return;
    }
    const fromName = String(msg.fromName || displayName(r, fromUid));
    r.rcPendingIn = { fromUid, fromName };
    sfx.rcRequest();
    desktopApp?.notifyRcRequest?.(fromName);
    renderRcUi(r);
    return;
  }
  if (msg.type === 'rc-response') {
    const fromUid = Number(msg.fromUid);
    if (!r.rcPendingOut || r.rcPendingOut !== fromUid) return;
    r.rcPendingOut = 0;
    if (r.rcPendingTimer) { clearTimeout(r.rcPendingTimer); r.rcPendingTimer = null; }
    if (msg.accepted) {
      r.rcState = {
        role: 'viewer',
        peerUid: fromUid,
        peerName: String(msg.fromName || displayName(r, fromUid)),
      };
      if (stageZoom > 1) zoomStageAt(1);
      setStageDrawMode(false);
      renderRcUi(r);
    } else {
      const reason = String(msg.reason || 'denied');
      noteKey(reason === 'anticheat' ? 'rcAnticheatNote' : reason === 'busy' ? 'rcBusyNote' : 'rcDeniedNote');
      renderRcUi(r);
    }
    return;
  }
  if (msg.type === 'rc-revoke') {
    const fromUid = Number(msg.fromUid);
    cancelPendingRcAllow(r, { expectedUid: fromUid, sendActiveFalse: true });
    if (r.rcState?.peerUid === fromUid) {
      stopRemoteControl(r, String(msg.reason || 'ended'), false);
    } else if (r.rcPendingIn?.fromUid === fromUid) {
      r.rcPendingIn = null;
      renderRcUi(r);
    }
    return;
  }
  if (msg.type === 'rc-peer-left') {
    const leftUid = Number(msg.uid);
    r.rcHosts.delete(leftUid);
    r.acHosts.delete(leftUid);
    r.drawOffHosts.delete(leftUid);
    cancelPendingRcAllow(r, { expectedUid: leftUid, sendActiveFalse: true });
    if (r.rcState?.peerUid === leftUid) {
      stopRemoteControl(r, 'ended', false);
      return;
    }
    if (r.rcPendingIn?.fromUid === leftUid) r.rcPendingIn = null;
    if (r.rcPendingOut === leftUid) r.rcPendingOut = 0;
    renderRcUi(r);
    return;
  }
  if (msg.type === 'rc-input') {
    if (r.rcState?.role === 'host' && Number(msg.fromUid) === r.rcState.peerUid && msg.event && desktopApp?.rcSendInput) {
      desktopApp.rcSendInput(msg.event);
    }
  }
}

function getRcPoint(e, clamp = false) {
  const v = $('video')?.querySelector('video');
  if (!v || !v.videoWidth || !v.videoHeight) return null;
  const rect = v.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const videoRatio = v.videoWidth / v.videoHeight;
  const boxRatio = rect.width / rect.height;
  let renderW = rect.width;
  let renderH = rect.height;
  let offsetX = 0;
  let offsetY = 0;
  if (stageFit === 'cover') {
    if (videoRatio > boxRatio) {
      renderH = rect.height;
      renderW = rect.height * videoRatio;
      offsetX = (rect.width - renderW) / 2;
    } else {
      renderW = rect.width;
      renderH = rect.width / videoRatio;
      offsetY = (rect.height - renderH) / 2;
    }
  } else {
    if (videoRatio > boxRatio) {
      renderW = rect.width;
      renderH = rect.width / videoRatio;
      offsetY = (rect.height - renderH) / 2;
    } else {
      renderH = rect.height;
      renderW = rect.height * videoRatio;
      offsetX = (rect.width - renderW) / 2;
    }
  }
  let nx = (e.clientX - (rect.left + offsetX)) / renderW;
  let ny = (e.clientY - (rect.top + offsetY)) / renderH;
  if (!clamp && (nx < 0 || nx > 1 || ny < 0 || ny > 1)) return null;
  nx = Math.max(0, Math.min(1, nx));
  ny = Math.max(0, Math.min(1, ny));
  return { x: Number(nx.toFixed(4)), y: Number(ny.toFixed(4)) };
}

function spawnRcRipple(clientX, clientY) {
  const st = $('stage');
  if (!st) return;
  const rect = st.getBoundingClientRect();
  const dot = document.createElement('span');
  dot.className = 'rc-ripple';
  dot.style.left = (clientX - rect.left) + 'px';
  dot.style.top = (clientY - rect.top) + 'px';
  st.appendChild(dot);
  setTimeout(() => dot.remove(), 380);
}

if (desktopApp?.onRcRevoked) {
  desktopApp.onRcRevoked(reason => {
    if (room) stopRemoteControl(room, reason || 'hotkey', true);
  });
}
if (desktopApp?.onAntiCheatStatus) {
  desktopApp.onAntiCheatStatus(blocked => {
    const r = room;
    if (!r?.joined) return;
    r.selfAcBlocked = Boolean(blocked);
    if (blocked) {
      if (r.rcPendingIn) {
        const pending = r.rcPendingIn;
        r.rcPendingIn = null;
        sendRoomWs(r, { type: 'rc-response', toUid: pending.fromUid, accepted: false, reason: 'anticheat' });
      }
      const denyUid = cancelPendingRcAllow(r, { sendActiveFalse: true });
      if (denyUid) {
        sendRoomWs(r, { type: 'rc-response', toUid: denyUid, accepted: false, reason: 'anticheat' });
        noteKey('rcAnticheatNote');
      }
      renderRcUi(r);
    }
    if (r.screen?.published) {
      const isFullScreen = r.screen?.rcMeta?.kind === 'screen';
      const drawOff = r.screen?.rcMeta?.allowDraw === false;
      sendRcReady(r, Boolean(isFullScreen && desktopApp?.rcSetActive && !blocked), Boolean(blocked), drawOff);
      if (blocked) clearDesktopStageOverlay(r);
    }
  });
}
if (desktopApp?.onStageOverlayInvalidated) {
  desktopApp.onStageOverlayInvalidated(requestId => {
    handleDesktopStageOverlayInvalidated(requestId);
  });
}

if ($('stageRcBtn')) {
  $('stageRcBtn').onclick = () => {
    const r = room;
    if (!r?.joined) return;
    if (r.rcState?.role === 'viewer') {
      stopRemoteControl(r, 'ended', true);
      return;
    }
    const ownerUid = screenOwnerUid(shown);
    if (r.rcPendingOut && r.rcPendingOut === ownerUid) {
      sendRoomWs(r, { type: 'rc-revoke', toUid: ownerUid, reason: 'cancelled' });
      r.rcPendingOut = 0;
      if (r.rcPendingTimer) { clearTimeout(r.rcPendingTimer); r.rcPendingTimer = null; }
      renderRcUi(r);
      return;
    }
    if (!ownerUid || !r.rcHosts?.has(ownerUid)) return;
    if (r.rcPendingOut && r.rcPendingOut !== ownerUid) {
      sendRoomWs(r, { type: 'rc-revoke', toUid: r.rcPendingOut, reason: 'cancelled' });
    }
    r.rcPendingOut = ownerUid;
    sendRoomWs(r, { type: 'rc-request', toUid: ownerUid });
    if (r.rcPendingTimer) clearTimeout(r.rcPendingTimer);
    r.rcPendingTimer = setTimeout(() => {
      if (room === r && r.rcPendingOut === ownerUid) {
        sendRoomWs(r, { type: 'rc-revoke', toUid: ownerUid, reason: 'timeout' });
        r.rcPendingOut = 0;
        r.rcPendingTimer = null;
        renderRcUi(r);
      }
    }, 30000);
    renderRcUi(r);
  };
}

if ($('rcAllowBtn')) {
  $('rcAllowBtn').onclick = async () => {
    const r = room;
    const pending = r?.rcPendingIn;
    if (!r?.joined || !pending || r.rcAllowing || !desktopApp?.rcSetActive) return;
    const screenRef = r.screen;
    const allowSeq = (r.rcAllowSeq || 0) + 1;
    const globalSeq = ++globalRcAllowOwnerSeq;
    r.rcAllowSeq = allowSeq;
    r.rcPendingIn = null;
    r.rcAllowing = true;
    r.rcAllowingUid = pending.fromUid;
    r.rcAllowingSeq = allowSeq;
    r.rcAllowingGlobalSeq = globalSeq;
    r.rcAllowingScreen = screenRef;
    renderRcUi(r);
    const res = await desktopApp.rcSetActive({
      active: true,
      sourceId: screenRef?.rcMeta?.sourceId || '',
      displayId: screenRef?.rcMeta?.displayId || '',
    }).catch(() => ({ ok: false, reason: 'error' }));
    const stillMine = Boolean(
      r.rcAllowing &&
      r.rcAllowingSeq === allowSeq &&
      r.rcAllowingGlobalSeq === globalSeq &&
      r.rcAllowingUid === pending.fromUid &&
      r.rcAllowingScreen === screenRef
    );
    if (!stillMine) {
      // Stale reply from a superseded/cancelled request: NEVER touch newer B's rcAllowing or blindly kill B.
      if (res?.ok) {
        if (res.sessionId != null) {
          desktopApp.rcSetActive({ active: false, sessionId: res.sessionId }).catch(() => {});
        } else if (globalSeq === globalRcAllowOwnerSeq && !room?.rcAllowing && room?.rcState?.role !== 'host') {
          // Legacy exe without sessionId: stop only when cross-room global owner verifies NO newer B exists.
          desktopApp.rcSetActive({ active: false }).catch(() => {});
        }
      }
      return;
    }
    r.rcAllowing = false;
    r.rcAllowingUid = 0;
    r.rcAllowingSeq = 0;
    r.rcAllowingGlobalSeq = 0;
    r.rcAllowingScreen = null;
    if (room !== r || !r.joined || !r.screen?.published || r.screen !== screenRef) {
      if (res?.ok) {
        if (res.sessionId != null) {
          desktopApp.rcSetActive({ active: false, sessionId: res.sessionId }).catch(() => {});
        } else if (globalSeq === globalRcAllowOwnerSeq && !room?.rcAllowing && room?.rcState?.role !== 'host') {
          desktopApp.rcSetActive({ active: false }).catch(() => {});
        }
      }
      renderRcUi(r);
      return;
    }
    if (!res?.ok) {
      const reason = res?.reason === 'anticheat' ? 'anticheat' : 'denied';
      sendRoomWs(r, { type: 'rc-response', toUid: pending.fromUid, accepted: false, reason });
      if (reason === 'anticheat') noteKey('rcAnticheatNote');
      renderRcUi(r);
      return;
    }
    r.rcState = { role: 'host', peerUid: pending.fromUid, peerName: pending.fromName, sessionId: res.sessionId ?? null };
    sendRoomWs(r, { type: 'rc-response', toUid: pending.fromUid, accepted: true });
    if (res.shortcutRegistered === false) noteKey('rcHotkeyFailedNote');
    renderRcUi(r);
  };
}

if ($('rcDenyBtn')) {
  $('rcDenyBtn').onclick = () => {
    const r = room;
    const pending = r?.rcPendingIn;
    if (!r?.joined || !pending) return;
    r.rcPendingIn = null;
    sendRoomWs(r, { type: 'rc-response', toUid: pending.fromUid, accepted: false, reason: 'denied' });
    renderRcUi(r);
  };
}

if ($('rcStopBtn')) {
  $('rcStopBtn').onclick = () => {
    if (room) stopRemoteControl(room, 'ended', true);
  };
}

if ($('stage')) {
  const st = $('stage');
  let lastMoveSent = 0;
  let touchTimer = null;
  let touchLongPressed = false;
  let touchStartX = 0;
  let touchStartY = 0;
  let touchPt = null;
  let touchDragging = false;
  const activeTouches = new Map();
  let lastTwoFingerY = null;
  const heldMouseBtns = new Set();

  const clearTouchTimer = () => {
    if (touchTimer) { clearTimeout(touchTimer); touchTimer = null; }
  };

  const releaseAllMouseBtns = e => {
    if (!heldMouseBtns.size) return;
    const pt = (e && getRcPoint(e, true)) || { x: 0.5, y: 0.5 };
    for (const btn of heldMouseBtns) {
      sendRcInput({ kind: 'up', x: pt.x, y: pt.y, btn });
    }
    heldMouseBtns.clear();
  };

  st.addEventListener('contextmenu', e => {
    if (isRcControlling() || stageDrawActive) e.preventDefault();
  });
  st.addEventListener('selectstart', e => {
    if (isRcControlling() || stageDrawActive) e.preventDefault();
  });

  st.addEventListener('pointermove', e => {
    if (!isRcControlling()) return;
    if (e.pointerType === 'touch') {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouches.size >= 2) {
        clearTouchTimer();
        const pts = [...activeTouches.values()];
        const avgY = (pts[0].y + pts[1].y) / 2;
        if (lastTwoFingerY !== null) {
          const dy = Math.round((avgY - lastTwoFingerY) * 3);
          if (Math.abs(dy) >= 6) {
            const pt = getRcPoint(e, true);
            if (pt) sendRcInput({ kind: 'wheel', x: pt.x, y: pt.y, dx: 0, dy });
            lastTwoFingerY = avgY;
          }
        } else {
          lastTwoFingerY = avgY;
        }
        return;
      }
      if (touchTimer && Math.hypot(e.clientX - touchStartX, e.clientY - touchStartY) > 12) {
        clearTouchTimer();
        if (!touchLongPressed && !touchDragging && touchPt) {
          touchDragging = true;
          sendRcInput({ kind: 'down', x: touchPt.x, y: touchPt.y, btn: 0 });
          heldMouseBtns.add(0);
        }
      }
    }
    const now = performance.now();
    if (now - lastMoveSent < 33) return;
    const pt = getRcPoint(e, heldMouseBtns.size > 0);
    if (!pt) return;
    lastMoveSent = now;
    sendRcInput({ kind: 'move', x: pt.x, y: pt.y });
  });

  st.addEventListener('pointerdown', e => {
    if (!isRcControlling()) return;
    if (document.activeElement === $('rcImeInput')) $('rcImeInput').blur();
    const pt = getRcPoint(e);
    if (!pt) return;
    e.preventDefault();
    try { st.setPointerCapture(e.pointerId); } catch {}
    if (e.pointerType === 'touch') {
      activeTouches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (activeTouches.size >= 2) {
        clearTouchTimer();
        if (touchDragging) {
          touchDragging = false;
          releaseAllMouseBtns(e);
        }
        const pts = [...activeTouches.values()];
        lastTwoFingerY = (pts[0].y + pts[1].y) / 2;
        return;
      }
      touchLongPressed = false;
      touchDragging = false;
      touchStartX = e.clientX;
      touchStartY = e.clientY;
      touchPt = pt;
      sendRcInput({ kind: 'move', x: pt.x, y: pt.y });
      clearTouchTimer();
      touchTimer = setTimeout(() => {
        touchTimer = null;
        if (!isRcControlling() || !touchPt) return;
        touchLongPressed = true;
        sendRcInput({ kind: 'down', x: touchPt.x, y: touchPt.y, btn: 2 });
        sendRcInput({ kind: 'up', x: touchPt.x, y: touchPt.y, btn: 2 });
        spawnRcRipple(touchStartX, touchStartY);
      }, 450);
      return;
    }
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    const btn = e.button === 1 ? 1 : (e.button === 2 ? 2 : 0);
    heldMouseBtns.add(btn);
    sendRcInput({ kind: 'down', x: pt.x, y: pt.y, btn });
    spawnRcRipple(e.clientX, e.clientY);
  });

  st.addEventListener('pointerup', e => {
    try { if (st.hasPointerCapture?.(e.pointerId)) st.releasePointerCapture(e.pointerId); } catch {}
    if (e.pointerType === 'touch') {
      activeTouches.delete(e.pointerId);
      if (activeTouches.size < 2) lastTwoFingerY = null;
    }
    if (!isRcControlling()) {
      clearTouchTimer();
      heldMouseBtns.clear();
      return;
    }
    if (e.pointerType === 'touch') {
      const hadTimer = Boolean(touchTimer);
      clearTouchTimer();
      if (touchDragging) {
        touchDragging = false;
        releaseAllMouseBtns(e);
      } else if (hadTimer && !touchLongPressed) {
        const pt = getRcPoint(e, true) || touchPt;
        if (pt) {
          sendRcInput({ kind: 'down', x: pt.x, y: pt.y, btn: 0 });
          sendRcInput({ kind: 'up', x: pt.x, y: pt.y, btn: 0 });
          spawnRcRipple(e.clientX, e.clientY);
        }
      }
      touchPt = null;
      return;
    }
    if (e.button !== 0 && e.button !== 1 && e.button !== 2) return;
    const btn = e.button === 1 ? 1 : (e.button === 2 ? 2 : 0);
    if (!heldMouseBtns.delete(btn)) return;
    const pt = getRcPoint(e, true) || { x: 0.5, y: 0.5 };
    sendRcInput({ kind: 'up', x: pt.x, y: pt.y, btn });
  });

  const cancelPointer = e => {
    activeTouches.delete(e.pointerId);
    if (activeTouches.size < 2) lastTwoFingerY = null;
    clearTouchTimer();
    touchDragging = false;
    releaseAllMouseBtns(e);
  };
  st.addEventListener('pointercancel', cancelPointer);
  st.addEventListener('lostpointercapture', cancelPointer);
  window.addEventListener('blur', () => {
    activeTouches.clear();
    lastTwoFingerY = null;
    clearTouchTimer();
    touchDragging = false;
    heldMouseBtns.clear();
  });
}

function isRcKeyBlockedByUi() {
  const el = document.activeElement;
  if (el) {
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return true;
  }
  if ($('settingsPanel') && !$('settingsPanel').hidden) return true;
  if ($('chatLightbox') && !$('chatLightbox').hidden) return true;
  if ($('sourceDialog')?.open) return true;
  return false;
}

const heldRemoteKeys = new Set();

document.addEventListener('keydown', e => {
  if (!isRcControlling() || isRcKeyBlockedByUi()) return;
  if (e.isComposing || e.keyCode === 229) return;
  if ((e.ctrlKey && e.altKey && e.code === 'Delete') || (e.metaKey && e.code === 'KeyL')) {
    e.preventDefault();
    return;
  }
  const vk = RC_CODE_TO_VK[e.code];
  if (!vk) return;
  e.preventDefault();
  heldRemoteKeys.add(vk);
  sendRcInput({ kind: 'keydown', vk });
});

document.addEventListener('keyup', e => {
  const vk = RC_CODE_TO_VK[e.code];
  if (!vk) return;
  const wasHeld = heldRemoteKeys.delete(vk);
  if (!isRcControlling()) return;
  const blocked = isRcKeyBlockedByUi() || e.isComposing || e.keyCode === 229;
  if (blocked) {
    // Always forward keyup for keys already sent via keydown so focus/IME steal never sticks keys on host.
    if (wasHeld) sendRcInput({ kind: 'keyup', vk });
    return;
  }
  e.preventDefault();
  sendRcInput({ kind: 'keyup', vk });
});

window.addEventListener('blur', () => {
  heldRemoteKeys.clear();
  if (isRcControlling()) sendRcInput({ kind: 'releaseAll' });
});

if ($('rcImeInput')) {
  const ime = $('rcImeInput');
  ime.addEventListener('focus', () => {
    if (heldRemoteKeys.size > 0 && isRcControlling()) {
      heldRemoteKeys.clear();
      sendRcInput({ kind: 'releaseAll' });
    }
  });
  let composing = false;
  let lastCompText = '';
  let lastCompTs = 0;
  ime.addEventListener('compositionstart', () => { composing = true; });
  ime.addEventListener('blur', () => { composing = false; });
  ime.addEventListener('compositionend', e => {
    composing = false;
    const txt = String(e.data || ime.value || '');
    ime.value = '';
    if (txt && isRcControlling()) {
      lastCompText = txt;
      lastCompTs = Date.now();
      sendRcInput({ kind: 'text', text: [...txt].slice(0, 64).join('') });
    }
  });
  ime.addEventListener('keydown', e => {
    if (composing || e.isComposing || !isRcControlling()) return;
    if (!ime.value) {
      const forwardMap = { Enter: 0x0D, Backspace: 0x08, Tab: 0x09, Escape: 0x1B, Delete: 0x2E, ArrowLeft: 0x25, ArrowUp: 0x26, ArrowRight: 0x27, ArrowDown: 0x28 };
      const vk = forwardMap[e.key];
      if (vk) {
        e.preventDefault();
        sendRcInput({ kind: 'keydown', vk });
        sendRcInput({ kind: 'keyup', vk });
      }
    }
  });
  ime.addEventListener('paste', e => {
    if (!isRcControlling()) return;
    e.preventDefault();
    const txt = e.clipboardData?.getData('text') || '';
    ime.value = '';
    if (txt) sendRcInput({ kind: 'text', text: [...txt].slice(0, 64).join('') });
  });
  ime.addEventListener('input', () => {
    if (composing || !isRcControlling()) return;
    const txt = ime.value;
    ime.value = '';
    if (!txt) return;
    if (txt === lastCompText && Date.now() - lastCompTs < 80) return;
    sendRcInput({ kind: 'text', text: [...txt].slice(0, 64).join('') });
  });
}

if (!window.isSecureContext) noteKey('noteNeedHttps');

// ---- Collapsible Remote Control Shortcut Keys Bar ----
if ($('rcKeysToggleBtn') && $('rcKeysBar')) {
  $('rcKeysToggleBtn').onclick = () => {
    const open = $('rcKeysBar').hidden;
    $('rcKeysBar').hidden = !open;
    $('rcKeysToggleBtn').setAttribute('aria-expanded', String(open));
  };
  const RC_SHORTCUT_MAP = {
    esc: [0x1B],
    win: [0x5B],
    alttab: [0xA4, 0x09],
    copy: [0xA2, 0x43],
    paste: [0xA2, 0x56],
    undo: [0xA2, 0x5A],
    del: [0x2E],
  };
  for (const btn of $('rcKeysBar').querySelectorAll('.rc-key-pill[data-rckey]')) {
    btn.onmousedown = e => e.preventDefault();
    btn.onclick = () => {
      btn.blur();
      if (!isRcControlling()) return;
      const seq = RC_SHORTCUT_MAP[btn.dataset.rckey];
      if (!seq) return;
      for (const vk of seq) sendRcInput({ kind: 'keydown', vk });
      setTimeout(() => {
        for (let i = seq.length - 1; i >= 0; i--) sendRcInput({ kind: 'keyup', vk: seq[i] });
      }, 45);
    };
  }
}

// ---- Laser Pen Screen Annotation (3.5s Auto-Fade, Zero Clutter) ----
let stageDrawActive = false;
let activeDrawStroke = null;
const stageDrawStrokes = [];
let stageDrawRaf = 0;
let stageDrawShrinkTimer = null;

function shrinkStageDrawCanvas() {
  if (stageDrawShrinkTimer) {
    clearTimeout(stageDrawShrinkTimer);
    stageDrawShrinkTimer = null;
  }
  const canvas = $('stageDrawCanvas');
  if (canvas && (canvas.width !== 1 || canvas.height !== 1)) {
    canvas.width = 1;
    canvas.height = 1;
  }
}

function clearStageDrawings() {
  activeDrawStroke = null;
  stageDrawStrokes.length = 0;
  if (stageDrawRaf) {
    cancelAnimationFrame(stageDrawRaf);
    stageDrawRaf = 0;
  }
  if (cachedStageDrawVideo) {
    try { cachedStageDrawVideo.removeEventListener('resize', invalidateStageDrawBox); } catch {}
    cachedStageDrawVideo = null;
  }
  cachedStageDrawBox = null;
  shrinkStageDrawCanvas();
}

function currentStreamTargetUid() {
  if (!room?.joined || !shown) return 0;
  return shown === 'mine' ? room.uid : screenOwnerUid(shown);
}

function setStageDrawMode(on) {
  stageDrawActive = Boolean(on && rendering && !isRcControlling());
  if (!stageDrawActive) activeDrawStroke = null;
  if ($('stageDrawBtn')) $('stageDrawBtn').setAttribute('aria-pressed', String(stageDrawActive));
  if ($('stage')) {
    if (stageDrawActive) $('stage').dataset.draw = 'true';
    else delete $('stage').dataset.draw;
  }
}

let cachedStageDrawBox = null;
let cachedStageDrawVideo = null;
let stageDrawRo = null;
function invalidateStageDrawBox() {
  cachedStageDrawBox = null;
}
function ensureStageDrawResizeObserver() {
  if (stageDrawRo || typeof ResizeObserver !== 'function') return;
  const canvas = $('stageDrawCanvas');
  const vWrap = $('video');
  if (!canvas && !vWrap) return;
  stageDrawRo = new ResizeObserver(invalidateStageDrawBox);
  if (canvas) stageDrawRo.observe(canvas);
  if (vWrap) stageDrawRo.observe(vWrap);
}

function getStageVideoDrawBox() {
  const canvas = $('stageDrawCanvas');
  const v = $('video')?.querySelector('video');
  if (!canvas || !v || !v.videoWidth || !v.videoHeight) {
    if (cachedStageDrawVideo && cachedStageDrawVideo !== v) {
      try { cachedStageDrawVideo.removeEventListener('resize', invalidateStageDrawBox); } catch {}
      cachedStageDrawVideo = null;
    }
    cachedStageDrawBox = null;
    return null;
  }
  if (cachedStageDrawVideo !== v) {
    if (cachedStageDrawVideo) {
      try { cachedStageDrawVideo.removeEventListener('resize', invalidateStageDrawBox); } catch {}
    }
    cachedStageDrawVideo = v;
    cachedStageDrawBox = null;
    ensureStageDrawResizeObserver();
    v.addEventListener('resize', invalidateStageDrawBox);
  }
  if (cachedStageDrawBox) return cachedStageDrawBox;
  const cRect = canvas.getBoundingClientRect();
  const vRect = v.getBoundingClientRect();
  if (cRect.width <= 0 || cRect.height <= 0 || vRect.width <= 0 || vRect.height <= 0) return null;
  const videoRatio = v.videoWidth / v.videoHeight;
  const boxRatio = vRect.width / vRect.height;
  let renderW = vRect.width, renderH = vRect.height, offX = 0, offY = 0;
  if (stageFit === 'cover') {
    if (videoRatio > boxRatio) { renderW = vRect.height * videoRatio; offX = (vRect.width - renderW) / 2; }
    else { renderH = vRect.width / videoRatio; offY = (vRect.height - renderH) / 2; }
  } else {
    if (videoRatio > boxRatio) { renderH = vRect.width / videoRatio; offY = (vRect.height - renderH) / 2; }
    else { renderW = vRect.height * videoRatio; offX = (vRect.width - renderW) / 2; }
  }
  cachedStageDrawBox = {
    cw: cRect.width,
    ch: cRect.height,
    left: (vRect.left - cRect.left) + offX,
    top: (vRect.top - cRect.top) + offY,
    w: renderW,
    h: renderH,
  };
  return cachedStageDrawBox;
}

function scheduleStageDrawLoop() {
  if (stageDrawRaf) return;
  const tick = () => {
    stageDrawRaf = 0;
    const canvas = $('stageDrawCanvas');
    if (!canvas) return;
    const now = performance.now();
    for (let i = stageDrawStrokes.length - 1; i >= 0; i--) {
      if (stageDrawStrokes[i] === activeDrawStroke) {
        stageDrawStrokes[i].ts = now;
        continue;
      }
      if (now - stageDrawStrokes[i].ts > 3500) stageDrawStrokes.splice(i, 1);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const box = getStageVideoDrawBox();
    if (!box || !stageDrawStrokes.length) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (!stageDrawShrinkTimer && (canvas.width > 1 || canvas.height > 1)) {
        stageDrawShrinkTimer = setTimeout(() => {
          stageDrawShrinkTimer = null;
          if (!stageDrawStrokes.length) shrinkStageDrawCanvas();
        }, 2500);
      }
      return;
    }
    if (stageDrawShrinkTimer) {
      clearTimeout(stageDrawShrinkTimer);
      stageDrawShrinkTimer = null;
    }
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const needW = Math.round(box.cw * dpr);
    const needH = Math.round(box.ch * dpr);
    if (canvas.width !== needW || canvas.height !== needH) {
      canvas.width = needW;
      canvas.height = needH;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, box.cw, box.ch);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const s of stageDrawStrokes) {
      const age = now - s.ts;
      const alpha = age < 2300 ? 0.95 : Math.max(0, 0.95 * (1 - (age - 2300) / 1200));
      if (alpha <= 0 || s.points.length < 2) continue;
      ctx.save();
      ctx.strokeStyle = s.color || '#c084fc';
      ctx.beginPath();
      ctx.moveTo(box.left + s.points[0][0] * box.w, box.top + s.points[0][1] * box.h);
      for (let i = 1; i < s.points.length; i++) {
        ctx.lineTo(box.left + s.points[i][0] * box.w, box.top + s.points[i][1] * box.h);
      }
      // Cheap glow: a wide translucent under-stroke instead of canvas shadowBlur (shadowBlur re-blurs every frame and is very slow)
      ctx.globalAlpha = alpha * 0.28;
      ctx.lineWidth = 9;
      ctx.stroke();
      ctx.globalAlpha = alpha;
      ctx.lineWidth = 3.5;
      ctx.stroke();
      if (s.fromName) {
        const tip = s.points[s.points.length - 1];
        const tx = box.left + tip[0] * box.w + 8;
        const ty = box.top + tip[1] * box.h - 8;
        ctx.shadowBlur = 0;
        ctx.font = '600 11px "Segoe UI","Microsoft YaHei UI",sans-serif';
        if (s._nameWidthKey !== s.fromName) {
          s._nameWidthKey = s.fromName;
          s._nameWidth = ctx.measureText(s.fromName).width;
        }
        const tw = s._nameWidth;
        ctx.fillStyle = 'rgba(13, 15, 29, 0.72)';
        ctx.beginPath();
        ctx.roundRect(tx - 5, ty - 11, tw + 10, 16, 8);
        ctx.fill();
        ctx.fillStyle = s.color || '#e9d5ff';
        ctx.fillText(s.fromName, tx, ty);
      }
      ctx.restore();
    }
    if (stageDrawStrokes.length) stageDrawRaf = requestAnimationFrame(tick);
  };
  stageDrawRaf = requestAnimationFrame(tick);
}

function capStrokesForUser(uid) {
  if (!uid) return;
  const owned = stageDrawStrokes.filter(s => s.fromUid === uid);
  while (owned.length >= 4) {
    const oldest = owned.shift();
    const idx = stageDrawStrokes.indexOf(oldest);
    if (idx !== -1) stageDrawStrokes.splice(idx, 1);
  }
}

function handleIncomingStageDraw(r, msg) {
  if (!Array.isArray(msg.points) || !msg.points.length) return;
  if (r?.screen?.published && r.screen?.rcMeta?.allowDraw !== false && Number(msg.targetUid) === r.uid && desktopApp?.pushStageOverlayDraw) {
    const drawPayload = {
      strokeId: msg.strokeId || '',
      fromUid: Number(msg.fromUid) || 0,
      fromName: String(msg.fromName || ''),
      color: msg.color || '#38bdf8',
      points: msg.points,
    };
    pushDesktopStageOverlayLazy(r, () => desktopApp.pushStageOverlayDraw(drawPayload));
  }
  if (!rendering) return;
  const curTarget = currentStreamTargetUid();
  if (!curTarget || Number(msg.targetUid) !== curTarget) return;
  const now = performance.now();
  const sid = msg.strokeId || '';
  const existing = sid ? stageDrawStrokes.find(s => s.strokeId === sid) : null;
  if (existing) {
    for (const p of msg.points) {
      const prev = existing.points[existing.points.length - 1];
      if (prev && prev[0] === p[0] && prev[1] === p[1]) continue;
      if (existing.points.length < 160) existing.points.push(p);
    }
    existing.ts = now;
  } else {
    const uid = Number(msg.fromUid) || 0;
    capStrokesForUser(uid);
    stageDrawStrokes.push({
      strokeId: sid,
      fromUid: uid,
      fromName: String(msg.fromName || '').slice(0, 20),
      color: msg.color || '#38bdf8',
      points: msg.points.slice(),
      ts: now,
    });
    if (stageDrawStrokes.length > 30) stageDrawStrokes.shift();
  }
  scheduleStageDrawLoop();
}

function applyDrawColorUI() {
  const col = prefs.drawColor || '#c084fc';
  if ($('stageDrawBtn')) $('stageDrawBtn').style.setProperty('--draw-color', col);
  if ($('drawColorPopover')) {
    for (const sw of $('drawColorPopover').querySelectorAll('.draw-color-swatch')) {
      sw.setAttribute('aria-checked', String(sw.dataset.color === col));
    }
  }
}
applyDrawColorUI();

if ($('stageDrawBtn')) {
  const dBtn = $('stageDrawBtn');
  const pop = $('drawColorPopover');

  const openColorPop = () => {
    if (!pop || dBtn.disabled) return;
    applyDrawColorUI();
    pop.style.transform = 'translateX(-50%)';
    pop.hidden = false;
    const rect = pop.getBoundingClientRect();
    if (rect.left < 8) {
      pop.style.transform = `translateX(calc(-50% + ${Math.ceil(8 - rect.left)}px))`;
    } else if (rect.right > window.innerWidth - 8) {
      pop.style.transform = `translateX(calc(-50% - ${Math.ceil(rect.right - (window.innerWidth - 8))}px))`;
    }
  };
  const closeColorPop = () => {
    if (pop) pop.hidden = true;
  };

  bindLongPressAction(dBtn, {
    onLongPress: openColorPop,
    onClick: () => {
      closeColorPop();
      setStageDrawMode(!stageDrawActive);
    },
  });

  if (pop) {
    pop.addEventListener('contextmenu', e => e.preventDefault());
    pop.addEventListener('selectstart', e => e.preventDefault());
    for (const sw of pop.querySelectorAll('.draw-color-swatch')) {
      sw.addEventListener('pointerdown', e => e.stopPropagation());
      sw.onclick = e => {
        e.stopPropagation();
        if (sw.dataset.color) {
          prefs.drawColor = sw.dataset.color;
          savePrefs();
          applyDrawColorUI();
        }
        closeColorPop();
        if (!stageDrawActive && rendering) setStageDrawMode(true);
      };
    }
    document.addEventListener('pointerdown', e => {
      if (!pop.hidden && !pop.contains(e.target) && e.target !== dBtn && !dBtn.contains(e.target)) {
        closeColorPop();
      }
    });
  }
}

if ($('stage')) {
  const st = $('stage');
  let pendingDrawPts = [];
  let lastDrawFlush = 0;
  let activeDrawPointerId = null;

  const flushDrawSegment = (stroke, force = false) => {
    if (!stroke || pendingDrawPts.length < 2) return;
    const now = performance.now();
    if (!force && now - lastDrawFlush < 35) return;
    if (!room?.joined || room.chatWs?.readyState !== WebSocket.OPEN) return;
    const targetUid = currentStreamTargetUid();
    if (targetUid <= 0) return;
    lastDrawFlush = now;
    do {
      if (pendingDrawPts.length < 2) break;
      const pts = pendingDrawPts.slice(0, 64);
      pendingDrawPts.splice(0, pts.length - 1);
      try {
        room.chatWs.send(JSON.stringify({
          type: 'stage-draw',
          targetUid,
          strokeId: stroke.strokeId,
          color: stroke.color,
          points: pts,
        }));
      } catch {}
    } while (force && pendingDrawPts.length >= 2);
  };

  const endDrawStroke = e => {
    if (!activeDrawStroke) return;
    if (e && activeDrawPointerId !== null && e.pointerId !== undefined && e.pointerId !== activeDrawPointerId) return;
    if (e?.pointerId !== undefined) {
      try { if (st.hasPointerCapture?.(e.pointerId)) st.releasePointerCapture(e.pointerId); } catch {}
    }
    const finished = activeDrawStroke;
    activeDrawStroke = null;
    activeDrawPointerId = null;
    if (finished.points.length < 2) {
      pendingDrawPts = [];
      const idx = stageDrawStrokes.indexOf(finished);
      if (idx !== -1) stageDrawStrokes.splice(idx, 1);
      return;
    }
    flushDrawSegment(finished, true);
  };

  st.addEventListener('pointerdown', e => {
    if (!stageDrawActive || isRcControlling() || e.button !== 0 || activeDrawStroke) return;
    const pt = getRcPoint(e, true);
    if (!pt) return;
    e.preventDefault();
    activeDrawPointerId = e.pointerId;
    try { st.setPointerCapture(e.pointerId); } catch {}
    const myUid = room?.uid || 0;
    capStrokesForUser(myUid);
    const sid = `${myUid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const color = prefs.drawColor || '#c084fc';
    activeDrawStroke = {
      strokeId: sid,
      fromUid: myUid,
      fromName: room?.nickname || '',
      color,
      points: [[pt.x, pt.y]],
      ts: performance.now(),
    };
    pendingDrawPts = [[pt.x, pt.y]];
    lastDrawFlush = performance.now();
    stageDrawStrokes.push(activeDrawStroke);
    scheduleStageDrawLoop();
  });
  st.addEventListener('pointermove', e => {
    if (!activeDrawStroke || !stageDrawActive) return;
    if (activeDrawPointerId !== null && e.pointerId !== activeDrawPointerId) return;
    const pt = getRcPoint(e, true);
    if (!pt) return;
    const last = activeDrawStroke.points[activeDrawStroke.points.length - 1];
    if (Math.hypot(pt.x - last[0], pt.y - last[1]) < 0.006) return;
    if (activeDrawStroke.points.length < 160) {
      const p = [pt.x, pt.y];
      activeDrawStroke.points.push(p);
      activeDrawStroke.ts = performance.now();
      pendingDrawPts.push(p);
      flushDrawSegment(activeDrawStroke, false);
      scheduleStageDrawLoop();
      if (activeDrawStroke.points.length >= 160) endDrawStroke(e);
    }
  });
  st.addEventListener('pointerup', endDrawStroke);
  st.addEventListener('pointercancel', endDrawStroke);
  window.addEventListener('blur', () => endDrawStroke(null));
}

// ---- Live Danmaku Overlay (Top 30% Subtle Lanes, Toggleable) ----
let danmakuLaneIdx = 0;
function spawnStageDanmaku(payload) {
  // Skip in-player DOM danmaku while tab is backgrounded to avoid bunched pileups (desktop overlay unaffected).
  if (document.hidden) return;
  const layer = $('stageDanmakuLayer');
  const isObj = payload && typeof payload === 'object';
  const rawText = isObj ? payload.text : payload;
  const senderName = isObj ? String(payload.name || '').trim().slice(0, 20) : '';
  if (!layer || !rawText) return;
  while (layer.children.length >= 24) {
    layer.firstElementChild?.remove();
  }
  const item = document.createElement('div');
  item.className = 'danmaku-item';
  const lane = danmakuLaneIdx++ % 3;
  item.style.top = (6 + lane * 34) + 'px';
  const dist = Math.max(320, (layer.clientWidth || 720) + 40);
  const durSec = Math.max(5.2, Math.min(8.5, dist / 150));
  item.style.setProperty('--dm-dist', dist + 'px');
  item.style.animationDuration = durSec.toFixed(2) + 's';
  if (senderName) {
    const n = document.createElement('span');
    n.className = 'danmaku-name';
    n.textContent = senderName + '：';
    item.appendChild(n);
  }
  const parts = String(rawText).slice(0, 80).split(/(\[sticker:[a-z0-9_-]+\])/gi);
  for (const part of parts) {
    const m = part.match(/^\[sticker:([a-z0-9_-]+)\]$/i);
    const stSrc = m ? resolveStickerSrc(m[1]) : '';
    if (stSrc) {
      const img = document.createElement('img');
      img.src = stSrc;
      img.alt = m[1].toLowerCase();
      img.onerror = () => img.remove();
      item.appendChild(img);
    } else if (part) {
      item.appendChild(document.createTextNode(part));
    }
  }
  layer.appendChild(item);
  const cleanup = () => item.remove();
  item.addEventListener('animationend', cleanup, { once: true });
  setTimeout(cleanup, Math.round(durSec * 1000) + 400);
}
if ($('stageDanmakuBtn')) {
  syncDanmakuButtons();
  $('stageDanmakuBtn').onclick = () => {
    prefs.danmaku = !prefs.danmaku;
    savePrefs();
    syncDanmakuButtons();
    if (!prefs.danmaku && $('stageDanmakuLayer')) $('stageDanmakuLayer').replaceChildren();
  };
}

// ---- Desktop Client Version Check, Auto-Updater & Version Badges ----
const APP_VERSION = '2.3.2';
const LATEST_DESKTOP_VERSION = '2.3.1';
const ACTIVE_ROOM_SNAP_KEY = 'startalk_active_room';
let lastActiveRoomSnapAt = 0;
function saveActiveRoomSnapshot(r, force = false) {
  if (room !== r || !r?.joined || r.leaving || !r.roomCode) return;
  const now = Date.now();
  if (!force && now - lastActiveRoomSnapAt < 8000) return;
  lastActiveRoomSnapAt = now;
  try {
    localStorage.setItem(ACTIVE_ROOM_SNAP_KEY, JSON.stringify({
      code: String(r.roomCode),
      mic: Boolean(r.micWanted && !r.serverMuted),
      deaf: Boolean(r.deafened),
      ts: now,
    }));
  } catch { clearActiveRoomSnapshot(); }
}
function clearActiveRoomSnapshot() {
  lastActiveRoomSnapAt = 0;
  try { localStorage.removeItem(ACTIVE_ROOM_SNAP_KEY); } catch {}
}
const WEB_APP_VERSION = APP_VERSION;
if ($('brandVersion')) $('brandVersion').textContent = `v${APP_VERSION}`;
(function renderVersionBadges() {
  const isDesk = Boolean(desktopApp?.isElectron);
  const deskVer = desktopApp?.appVersion || '';
  const outdated = isDesk && deskVer !== LATEST_DESKTOP_VERSION;
  const topEl = $('brandVersion');
  const setEl = $('appVersionBadge');
  if (topEl) {
    topEl.textContent = outdated ? `v${WEB_APP_VERSION} · App ${deskVer ? 'v' + deskVer : t('legacyVer')}` : `v${WEB_APP_VERSION}`;
    topEl.toggleAttribute('data-outdated', outdated);
  }
  if (setEl) {
    setEl.textContent = isDesk
      ? `Web v${WEB_APP_VERSION} · Desktop ${deskVer ? 'v' + deskVer : t('legacyVer')}`
      : `Web v${WEB_APP_VERSION}`;
    setEl.toggleAttribute('data-outdated', outdated);
  }
  if (outdated && !desktopApp?.onUpdateStatus) {
    noteKey('desktopUpdateNote', { ver: LATEST_DESKTOP_VERSION });
  }
  const updateBtn = $('desktopUpdateBtn');
  if (isDesk && updateBtn && typeof desktopApp.onUpdateStatus === 'function') {
    const applyUpdateUi = st => {
      if (!st) return;
      if (st.status === 'downloading') {
        updateBtn.hidden = false;
        updateBtn.disabled = true;
        updateBtn.dataset.ready = 'false';
        updateBtn.textContent = t('updateDownloading', { pct: st.percent ?? 0 });
        updateBtn.title = '';
      } else if (st.status === 'downloaded') {
        updateBtn.hidden = false;
        updateBtn.disabled = false;
        updateBtn.dataset.ready = 'true';
        updateBtn.textContent = t('updateReadyBtn', { ver: st.version || LATEST_DESKTOP_VERSION });
        updateBtn.title = t('updateReadyTitle');
      } else {
        updateBtn.hidden = true;
      }
    };
    desktopApp.onUpdateStatus(applyUpdateUi);
    desktopApp.getUpdateStatus?.().then(applyUpdateUi).catch(() => {});
    updateBtn.onclick = () => {
      if (updateBtn.dataset.ready !== 'true') return;
      updateBtn.disabled = true;
      desktopApp.installUpdate?.();
    };
  }
})();

refreshLanguageUI();

(function initIosBgVoiceTipModal() {
  const modal = $('iosBgTipModal');
  const btn = $('iosBgTipBtn');
  if (!modal || !btn) return;
  const KEY = 'startalk_ios_bg_tip_seen';
  let seen = false;
  try { seen = localStorage.getItem(KEY) === '1'; } catch {}
  if (!window.iosApp?.isNativeIos || seen) return;
  modal.hidden = false;
  const dismiss = () => {
    modal.hidden = true;
    try { localStorage.setItem(KEY, '1'); } catch {}
  };
  btn.addEventListener('click', dismiss);
  modal.addEventListener('click', e => {
    if (e.target === modal) dismiss();
  });
})();

/* StarTalk-AAB (#018) Helpers: persistent left-push tool panel, mobile bottom sheet, More menu, OSD */
function setStageToolsOpen(open) {
  const panel = $('stageTools');
  const btn = $('stageToolsToggleBtn');
  const backdrop = $('stageToolsBackdrop');
  if (!panel) return;
  const next = Boolean(open);
  panel.dataset.open = String(next);
  if (next) {
    panel.removeAttribute('inert');
  } else {
    panel.setAttribute('inert', '');
    if (panel.contains(document.activeElement)) btn?.focus?.();
  }
  if (backdrop) backdrop.dataset.open = String(next);
  if (btn) {
    btn.setAttribute('aria-expanded', String(next));
    btn.setAttribute('aria-pressed', String(next));
  }
}

(function initAabBindings() {
  // 1. Topbar More popover (<= 1100px & <= 740px)
  const moreBtn = $('topMoreBtn');
  const morePop = $('topMorePopover');
  const closeMore = () => {
    if (morePop) morePop.hidden = true;
    moreBtn?.setAttribute('aria-expanded', 'false');
  };
  if (moreBtn && morePop) {
    moreBtn.onclick = e => {
      e.stopPropagation();
      const willOpen = morePop.hidden;
      if ($('topSpacesPopover')) { $('topSpacesPopover').hidden = true; $('topSpacesBtn')?.setAttribute('aria-expanded', 'false'); }
      if ($('topVibePopover')) { $('topVibePopover').hidden = true; $('topVibeBtn')?.setAttribute('aria-expanded', 'false'); }
      if ($('moreVibeDot') && $('vibeActiveDot')) $('moreVibeDot').hidden = $('vibeActiveDot').hidden;
      morePop.hidden = !willOpen;
      moreBtn.setAttribute('aria-expanded', String(willOpen));
    };
    morePop.addEventListener('click', e => {
      const btn = e.target.closest('[data-more-act]');
      if (!btn) return;
      e.stopPropagation();
      const act = btn.dataset.moreAct;
      closeMore();
      if (act === 'spaces') $('topSpacesBtn')?.click();
      else if (act === 'vibe') $('topVibeBtn')?.click();
      else if (act === 'engine') { const eng = $('roomEngine'); if (eng) eng.open = !eng.open; }
      else if (act === 'theme') $('themeToggle')?.click();
      else if (act === 'settings') $('openSettings')?.click();
    });
    document.addEventListener('click', e => {
      if (!morePop.hidden && !morePop.contains(e.target) && !moreBtn.contains(e.target)) closeMore();
    });
  }

  // 2. Persistent Stage Tools panel (never closes on mouseleave, idle, or source switch)
  if ($('stageToolsToggleBtn')) {
    $('stageToolsToggleBtn').onclick = () => {
      const isOpen = $('stageTools')?.dataset.open === 'true';
      setStageToolsOpen(!isOpen);
    };
  }
  if ($('stageToolsCloseBtn')) {
    $('stageToolsCloseBtn').onclick = () => setStageToolsOpen(false);
  }
  if ($('stageToolsBackdrop')) {
    $('stageToolsBackdrop').onclick = () => setStageToolsOpen(false);
  }

  // 3. Stage OSD proxy controls + 2.6s auto-fade
  const playerWrap = $('playerWrap');
  const osdZoom = $('osdZoomBtn');
  const osdDm = $('osdDanmakuBtn');
  const osdPip = $('osdPipBtn');
  const osdFull = $('osdFullBtn');
  if (osdZoom) osdZoom.onclick = () => {
    $('stageZoomBtn')?.click();
    const lbl = $('stageZoomLabel')?.textContent;
    if (lbl) osdZoom.textContent = lbl.replace('x', '×');
  };
  if (osdDm) osdDm.onclick = () => {
    $('stageDanmakuBtn')?.click();
    osdDm.setAttribute('aria-pressed', $('stageDanmakuBtn')?.getAttribute('aria-pressed') || 'false');
  };
  if (osdPip) osdPip.onclick = () => $('stagePipBtn')?.click();
  if (osdFull) osdFull.onclick = () => $('full')?.click();

  if (playerWrap) {
    let osdTimer = null;
    const showOsd = () => {
      playerWrap.classList.add('osd-show');
      clearTimeout(osdTimer);
      osdTimer = setTimeout(() => {
        if (playerWrap.contains(document.activeElement) && document.activeElement.matches('input[type="range"]')) return;
        playerWrap.classList.remove('osd-show');
      }, 2600);
    };
    playerWrap.addEventListener('pointermove', e => { if (e.pointerType === 'mouse') showOsd(); });
    playerWrap.addEventListener('pointerleave', () => {
      if (!document.fullscreenElement) playerWrap.classList.remove('osd-show');
    });
    playerWrap.addEventListener('click', e => {
      if (e.target.closest('.aab-osd, .rc-banner, .rc-keys-bar, .stage-exit-full-btn')) return;
      if (matchMedia('(pointer: coarse)').matches && playerWrap.classList.contains('osd-show')) {
        playerWrap.classList.remove('osd-show');
      } else {
        showOsd();
      }
    });
    document.addEventListener('keydown', e => {
      if (e.target?.matches?.('input, textarea, select') || e.ctrlKey || e.altKey || e.metaKey || e.repeat) return;
      if (typeof isRcControlling === 'function' && isRcControlling()) return;
      if (e.key === 'f' || e.key === 'F') {
        if (document.body.dataset.hasStream === 'true') $('full')?.click();
      }
    });
  }

  // 4. Keep compact labels synced on resize
  window.addEventListener('resize', () => {
    if (room?.joined) {
      updateRoomEngineUI(room);
      const count = $('memberCount');
      if (count?.dataset.rawCount) {
        const n = Number(count.dataset.rawCount);
        count.textContent = window.innerWidth <= 740 ? String(n) : t('memberCount', { n });
      }
    }
  });

  // 5. Tap chat message to toggle ops on touch devices
  document.addEventListener('click', e => {
    const msg = e.target.closest('.chat-msg');
    document.querySelectorAll('.chat-msg.is-picked').forEach(el => { if (el !== msg) el.classList.remove('is-picked'); });
    if (msg && !e.target.closest('.chat-msg-ops, button, a')) msg.classList.toggle('is-picked');
  });
})();


{
 const paint=()=>{
  const d=roomCodeInput.value.replace(/\D/g,'').slice(0,6);
  $('cells').replaceChildren(...Array.from({length:6},(_,i)=>{const el=document.createElement('i');el.textContent=d[i]||'';el.classList.toggle('next',i===Math.min(d.length,5));return el}))
 };
 roomCodeInput.addEventListener('input',paint);new MutationObserver(paint).observe($('entryA'),{attributes:true,attributeFilter:['hidden']});paint();
 roomCodeInput.addEventListener('focus',()=>roomCodeInput.select());
 const picker=$('avatarPicker');
 $('portrait').onclick=()=>{picker.hidden=!picker.hidden};
 document.addEventListener('click',e=>{if(!e.target.closest('#portrait,#avatarPicker')||e.target.closest('.avatar-opt'))picker.hidden=true});
 document.addEventListener('keydown',e=>{if(e.key==='Escape')picker.hidden=true});
 const sync=()=>{
  for(const [id,off,ic] of [['preMic',startMuted,'mic'],['preSpk',startDeaf,'headphones']]){
   const b=$(id);b.parentNode.classList.toggle('off',off);b.setAttribute('aria-pressed',String(!off));b.querySelector('use').setAttribute('href','#i-'+ic+(off?'-off':''))
  }
 };
 $('preMic').onclick=()=>{startMuted=!startMuted;sync()};
 $('preSpk').onclick=()=>{startDeaf=!startDeaf;sync()};sync();
 $('cloudBack').onclick=()=>{$('cloudKeysWrap').hidden=true;noteKey(null)};
 $('cloudSave').onclick=()=>{
  if(!['cloudAppId','cloudAppCert'].every(id=>/^[0-9a-f]{32}$/i.test($(id).value.trim()))){$('keyNote').hidden=false;$('keyNote').textContent='App ID / Certificate · 32 hex';return}
  action(join);
 };
 const syncFields=()=>{
  $('keyNote').hidden=$('lobbyNote').hidden=!$('lobbyNote').textContent;
  $('keyNote').textContent=$('lobbyNote').textContent;
  $('cloudSave').disabled=$('join').disabled;
  $('routeInfo').textContent=$('createEnginePicker').querySelector('[aria-checked=true]')?.title||'';
  $('hostA').hidden=$('pinFieldWrap').hidden;
 };
 for(const k of ['pinFieldWrap','join','lobbyNote','createEnginePicker'])new MutationObserver(syncFields).observe($(k),{attributes:k!=='lobbyNote',childList:true,subtree:true,...(k==='lobbyNote'?{}:{attributeFilter:['hidden','disabled','aria-checked']})});
 syncFields();
}


// Keep the controls aligned with the fitted video, including during drawer transitions.
{
 const byId=id=>document.getElementById(id);
 const bar=byId('stageTopbar'), body=byId('stageBody'), tools=byId('stageTools');
 const area=document.createElement('div');
 area.id='streamArea';
 bar.before(area);
 area.append(bar,body);
 const host=byId('video'),grid=byId('multiVideoGrid'),stage=byId('stage');
 function fitStream(){
   const video=host.querySelector('video');
   const ratio=grid.hidden && stage.dataset.fit!=='cover' && video?.videoHeight
     ? video.videoWidth/video.videoHeight : 16/9;
   area.style.setProperty('--stream-ratio',String(Math.max(1.55,Math.min(2.6,ratio))));
 }
 host.addEventListener('resize',fitStream,true);
 host.addEventListener('loadedmetadata',fitStream,true);
 const observer=new MutationObserver(fitStream);
 observer.observe(host,{childList:true,subtree:true});
 observer.observe(grid,{attributes:true,attributeFilter:['hidden']});
 observer.observe(stage,{attributes:true,attributeFilter:['data-fit']});
 new ResizeObserver(()=>{
   const style=getComputedStyle(tools);
   const space=style.position==='absolute'||style.position==='fixed'?0:tools.getBoundingClientRect().width+(parseFloat(style.marginRight)||0);
   area.style.setProperty('--tools-space',space+'px');
 }).observe(tools);
 fitStream();
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) ||
      event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return;
  if (event.target.closest?.('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return;
  event.preventDefault();
});

// One-shot crash-recovery auto-rejoin (triggered only when desktop main.cjs reloads with ?rejoin=1)
(function checkCrashAutoRejoin() {
  try {
    const sp = new URLSearchParams(location.search);
    if (sp.get('rejoin') !== '1') return;
    sp.delete('rejoin');
    const qs = sp.toString();
    history.replaceState(null, '', location.pathname + (qs ? '?' + qs : '') + location.hash);
    const raw = localStorage.getItem(ACTIVE_ROOM_SNAP_KEY);
    clearActiveRoomSnapshot();
    if (!raw || room) return;
    const snap = JSON.parse(raw);
    const code = normalizeDigits(snap?.code || '');
    const age = Date.now() - Number(snap?.ts || 0);
    if (!isSixDigit(code) || age < 0 || age > 120000) return;
    if (!trimmedNickname()) return;
    legacyInvite = '';
    setEntryMode('join');
    if (roomCodeInput) {
      roomCodeInput.value = formatRoomCode(code);
      roomCodeInput.dispatchEvent(new Event('input'));
    }
    startMuted = !snap.mic;
    startDeaf = Boolean(snap.deaf);
    controls();
    setTimeout(() => {
      if (!room && !busy && canSubmitEntry()) {
        lastNotice = { text: '應用已從異常中自動恢復，正在重連房間…' };
        renderNotice();
        action(join);
      }
    }, 350);
  } catch {}
})();
