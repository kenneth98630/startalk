// Unified WebRTC engine for StarTalk: supports both 'cf' (Cloudflare Calls SFU) and 'p2p' (Mesh + Cloudflare TURN)
// Exposes an Agora-compatible client & track interface so room.js features work identically across all 3 engines.

const IS_IOS = typeof navigator !== 'undefined' && (
  /iP(hone|ad|od)/i.test(navigator.userAgent || '') ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
);

let sharedMeterCtx = null;
const activeRemoteAudioTracks = new Set();

function getMeterAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedMeterCtx || sharedMeterCtx.state === 'closed') {
    try {
      const ctx = new Ctx({ latencyHint: 'interactive' });
      sharedMeterCtx = ctx;
      ctx.onstatechange = () => {
        if (sharedMeterCtx === ctx && (ctx.state === 'suspended' || ctx.state === 'interrupted')) {
          ctx.resume().catch(() => {});
        }
      };
    } catch { return null; }
  }
  if (sharedMeterCtx.state === 'suspended' || sharedMeterCtx.state === 'interrupted') {
    sharedMeterCtx.resume().catch(() => {});
  }
  return sharedMeterCtx;
}

function rebuildSharedMeterCtx() {
  const oldCtx = sharedMeterCtx;
  sharedMeterCtx = null;
  if (oldCtx && oldCtx.state !== 'closed') {
    try { oldCtx.onstatechange = null; } catch {}
    try { oldCtx.close().catch(() => {}); } catch {}
  }
  const fresh = getMeterAudioCtx();
  if (!fresh) return null;
  for (const t of activeRemoteAudioTracks) {
    try { t._meter?.dispose(); t._meter = null; } catch {}
    try { t._rebuildIosPipeline?.(); } catch {}
  }
  return fresh;
}

export function suspendOrCloseMeterCtx() {
  if (activeRemoteAudioTracks.size > 0) return;
  const ctx = sharedMeterCtx;
  if (!ctx) return;
  sharedMeterCtx = null;
  try { ctx.onstatechange = null; } catch {}
  if (ctx.state !== 'closed') {
    try { ctx.close().catch(() => {}); } catch {}
  }
}

export async function resumeAudioEngine() {
  const ctx = sharedMeterCtx;
  if (!ctx) return;
  if (ctx.state === 'closed') {
    rebuildSharedMeterCtx();
    return;
  }
  if (ctx.state === 'suspended' || ctx.state === 'interrupted') {
    try {
      await Promise.race([
        ctx.resume(),
        new Promise(res => setTimeout(res, 300)),
      ]);
    } catch {}
    if (sharedMeterCtx === ctx && ctx.state !== 'running') {
      rebuildSharedMeterCtx();
    }
  }
}

function createLevelMeter(mediaTrack) {
  const ctx = getMeterAudioCtx();
  if (!ctx || !mediaTrack) return { read: () => 0, dispose: () => {} };
  try {
    const stream = new MediaStream([mediaTrack]);
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.35;
    src.connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    return {
      read() {
        if (mediaTrack.readyState === 'ended' || !mediaTrack.enabled || mediaTrack.muted) return 0;
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (let i = 0; i < buf.length; i++) {
          const v = (buf[i] - 128) / 128;
          sum += v * v;
        }
        return Math.min(1, Math.sqrt(sum / buf.length) * 2.6);
      },
      dispose() {
        try { src.disconnect(); } catch {}
        try { analyser.disconnect(); } catch {}
      },
    };
  } catch {
    return { read: () => 0, dispose: () => {} };
  }
}

class WebRtcAudioTrack {
  constructor(mediaTrack, isLocal = false) {
    this._track = mediaTrack;
    this._isLocal = isLocal;
    this.trackMediaType = 'audio';
    this.isPlaying = false;
    this._volume = 100;
    this._sinkId = '';
    this._audioEl = null;
    this._iosCtx = null;
    this._iosSrc = null;
    this._iosGain = null;
    this._unmuteBound = false;
    this._meter = isLocal ? createLevelMeter(mediaTrack) : null;
  }
  _rebuildIosPipeline() {
    if (!IS_IOS || this._isLocal || !this.isPlaying || !this._track || this._track.readyState === 'ended') return;
    if (this._iosSrc) { try { this._iosSrc.disconnect(); } catch {} this._iosSrc = null; }
    if (this._iosGain) { try { this._iosGain.disconnect(); } catch {} this._iosGain = null; }
    this._iosCtx = null;
    if (this._meter) { try { this._meter.dispose(); } catch {} this._meter = null; }
    const ctx = getMeterAudioCtx();
    if (!ctx) return;
    try {
      this._track.enabled = this._volume > 0;
      const stream = new MediaStream([this._track]);
      const src = ctx.createMediaStreamSource(stream);
      const gain = ctx.createGain();
      gain.gain.value = this._volume / 100;
      src.connect(gain);
      gain.connect(ctx.destination);
      this._iosCtx = ctx;
      this._iosSrc = src;
      this._iosGain = gain;
      if (ctx.state !== 'running') ctx.resume().catch(() => {});
    } catch {}
  }
  recoverPlayback() {
    if (this._isLocal || !this._track || this._track.readyState === 'ended') return;
    if (IS_IOS) {
      try { this._track.enabled = this._volume > 0; } catch {}
      this.isPlaying = true;
      const ctx = getMeterAudioCtx();
      if (!this._iosGain || !ctx || this._iosCtx !== ctx || ctx.state !== 'running') {
        this._rebuildIosPipeline();
      } else {
        try { this._iosGain.gain.value = this._volume / 100; } catch {}
      }
      return;
    }
    const el = this._audioEl;
    if (!el) {
      this.play();
      return;
    }
    const curTrack = el.srcObject?.getAudioTracks?.()?.[0];
    if (el.paused || el.ended || curTrack !== this._track || !this.isPlaying) {
      try {
        if (curTrack !== this._track) el.srcObject = new MediaStream([this._track]);
        el.volume = Math.min(1, this._volume / 100);
        el.muted = this._volume <= 0;
      } catch {}
      el.play().then(() => {
        if (this._audioEl === el) this.isPlaying = true;
      }).catch(err => {
        if (err?.name === 'NotAllowedError') {
          window.dispatchEvent(new CustomEvent('tide:autoplay-failed'));
        }
      });
    }
  }
  getMediaStreamTrack() { return this._track; }
  get muted() { return this._track ? !this._track.enabled : true; }
  async setMuted(muted) {
    if (this._track) this._track.enabled = !muted;
  }
  getVolumeLevel() {
    if (this.muted) return 0;
    if (!this._meter && this._isLocal === false && this.isPlaying) {
      const ctx = getMeterAudioCtx();
      if (ctx && ctx.state === 'running') this._meter = createLevelMeter(this._track);
    }
    return this._meter ? this._meter.read() : 0;
  }
  setVolume(vol) {
    this._volume = Math.max(0, Math.min(200, Number(vol) || 0));
    if (IS_IOS && !this._isLocal && this._track) {
      try { this._track.enabled = this._volume > 0; } catch {}
    }
    if (IS_IOS && this._iosGain) {
      const ctx = getMeterAudioCtx();
      const linear = this._volume / 100;
      try {
        if (ctx && ctx.state === 'running') {
          this._iosGain.gain.cancelScheduledValues(ctx.currentTime);
          this._iosGain.gain.setTargetAtTime(linear, ctx.currentTime, 0.015);
        } else {
          this._iosGain.gain.value = linear;
        }
      } catch {
        this._iosGain.gain.value = linear;
      }
      return;
    }
    if (this._audioEl) {
      this._audioEl.volume = Math.min(1, this._volume / 100);
      this._audioEl.muted = this._volume <= 0;
    }
  }
  async setPlaybackDevice(deviceId) {
    this._sinkId = deviceId || '';
    if (this._audioEl && typeof this._audioEl.setSinkId === 'function') {
      await this._audioEl.setSinkId(this._sinkId);
    }
  }
  play() {
    if (this._isLocal) return;
    activeRemoteAudioTracks.add(this);
    if (IS_IOS) {
      if (this._track) {
        try { this._track.enabled = this._volume > 0; } catch {}
      }
      // On iOS WebKit, attaching a remote WebRTC track to an <audio> element routes it straight to the OS speaker at 100% bypassing GainNode.
      // Play EXCLUSIVELY through Web Audio GainNode on iOS so 0%-100% volume & mute both work cleanly!
      const ctx = getMeterAudioCtx();
      if ((!this._iosGain || this._iosCtx !== ctx) && ctx) {
        if (this._iosSrc) { try { this._iosSrc.disconnect(); } catch {} this._iosSrc = null; }
        if (this._iosGain) { try { this._iosGain.disconnect(); } catch {} this._iosGain = null; }
        try {
          const stream = new MediaStream([this._track]);
          const src = ctx.createMediaStreamSource(stream);
          const gain = ctx.createGain();
          gain.gain.value = this._volume / 100;
          src.connect(gain);
          gain.connect(ctx.destination);
          this._iosCtx = ctx;
          this._iosSrc = src;
          this._iosGain = gain;
        } catch {}
      }
      if (this._iosGain) {
        if (ctx && ctx.state !== 'running') {
          ctx.resume().catch(() => {
            window.dispatchEvent(new CustomEvent('tide:autoplay-failed'));
          });
        }
        this.isPlaying = true;
        return;
      }
    }
    if (!this._audioEl) {
      const stream = new MediaStream([this._track]);
      const el = document.createElement('audio');
      el.autoplay = true;
      el.playsInline = true;
      el.srcObject = stream;
      el.volume = Math.min(1, this._volume / 100);
      el.muted = this._volume <= 0;
      document.body.appendChild(el);
      this._audioEl = el;
      if (!IS_IOS && this._sinkId && typeof el.setSinkId === 'function') {
        el.setSinkId(this._sinkId).catch(() => {});
      }
      if (!this._onUnmute && this._track) {
        this._onUnmute = () => {
          const cur = this._audioEl;
          if (!cur) return;
          cur.play().then(() => {
            if (this._audioEl === cur) this.isPlaying = true;
          }).catch(err => {
            if (this._audioEl === cur) this.isPlaying = false;
            if (err?.name === 'NotAllowedError') {
              window.dispatchEvent(new CustomEvent('tide:autoplay-failed'));
            }
          });
        };
        this._track.addEventListener('unmute', this._onUnmute);
      }
    }
    const cur = this._audioEl;
    if (!cur) return;
    cur.play().then(() => {
      if (this._audioEl === cur) this.isPlaying = true;
    }).catch(err => {
      if (this._audioEl === cur) this.isPlaying = false;
      if (err?.name === 'NotAllowedError') {
        window.dispatchEvent(new CustomEvent('tide:autoplay-failed'));
      }
    });
  }
  stop() {
    this.isPlaying = false;
    activeRemoteAudioTracks.delete(this);
    this._meter?.dispose();
    this._meter = null;
    this._iosCtx = null;
    if (this._iosSrc) {
      try { this._iosSrc.disconnect(); } catch {}
      this._iosSrc = null;
    }
    if (this._iosGain) {
      try { this._iosGain.disconnect(); } catch {}
      this._iosGain = null;
    }
    if (this._audioEl) {
      try { this._audioEl.pause(); this._audioEl.srcObject = null; this._audioEl.remove(); } catch {}
      this._audioEl = null;
    }
  }
  close() {
    this.stop();
    if (this._onUnmute && this._track) {
      try { this._track.removeEventListener('unmute', this._onUnmute); } catch {}
      this._onUnmute = null;
    }
    if (this._isLocal) {
      try { this._track.stop(); } catch {}
    }
  }
}

class WebRtcVideoTrack {
  constructor(mediaTrack, isLocal = false, encoderConfig = null) {
    this._track = mediaTrack;
    this._isLocal = isLocal;
    this.trackMediaType = 'video';
    this._encoderConfig = encoderConfig || null;
    this._videoEl = null;
    this._endedCbs = [];
    this._senders = new Set();
    this._onEnded = () => {
      for (const cb of this._endedCbs) { try { cb(); } catch {} }
    };
    mediaTrack.addEventListener('ended', this._onEnded);
  }
  _bindSender(sender) { if (sender) this._senders.add(sender); }
  _unbindSender(sender) { if (sender) this._senders.delete(sender); }
  getMediaStreamTrack() { return this._track; }
  on(ev, cb) {
    if (ev === 'track-ended' && typeof cb === 'function') this._endedCbs.push(cb);
  }
  async setEncoderConfiguration(cfg) {
    this._encoderConfig = cfg;
    if (this._track && cfg) {
      const w = cfg.width?.ideal || cfg.width;
      const h = cfg.height?.ideal || cfg.height;
      const fps = cfg.frameRate?.ideal || cfg.frameRate;
      if (w && h) {
        try {
          await this._track.applyConstraints({
            width: { ideal: w },
            height: { ideal: h },
            frameRate: fps ? { ideal: fps, max: fps } : undefined,
          });
        } catch {}
      }
      for (const sender of this._senders) {
        applySenderBitrate(sender, cfg);
      }
    }
  }
  async setOptimizationMode(mode) {
    try {
      if ('contentHint' in this._track) {
        this._track.contentHint = mode === 'motion' ? 'motion' : 'detail';
      }
    } catch {}
  }
  play(container) {
    if (!container) return;
    this.stop();
    const v = document.createElement('video');
    v.autoplay = true;
    v.playsInline = true;
    v.muted = true;
    v.srcObject = new MediaStream([this._track]);
    v.style.width = '100%';
    v.style.height = '100%';
    v.style.objectFit = 'contain';
    v.style.display = 'block';
    container.replaceChildren(v);
    this._videoEl = v;
    const tryPlay = () => {
      if (this._videoEl !== v) return;
      v.play().catch(err => {
        if (err?.name === 'NotAllowedError') {
          window.dispatchEvent(new CustomEvent('tide:autoplay-failed'));
        } else if (err?.name === 'AbortError' && this._videoEl === v) {
          setTimeout(() => { if (this._videoEl === v && v.paused) v.play().catch(() => {}); }, 120);
        }
      });
    };
    tryPlay();
    v.addEventListener('loadedmetadata', () => { if (this._videoEl === v && v.paused) tryPlay(); });
    if (this._track && !this._onUnmute) {
      this._onUnmute = () => {
        if (this._videoEl && this._videoEl.paused) this._videoEl.play().catch(() => {});
      };
      this._track.addEventListener('unmute', this._onUnmute);
    }
  }
  stop() {
    if (this._videoEl) {
      try { this._videoEl.pause(); this._videoEl.srcObject = null; this._videoEl.remove(); } catch {}
      this._videoEl = null;
    }
  }
  close() {
    this.stop();
    if (this._onEnded && this._track) {
      try { this._track.removeEventListener('ended', this._onEnded); } catch {}
      this._onEnded = null;
    }
    if (this._onUnmute && this._track) {
      try { this._track.removeEventListener('unmute', this._onUnmute); } catch {}
      this._onUnmute = null;
    }
    this._endedCbs.length = 0;
    this._senders.clear();
    if (this._isLocal) {
      try { this._track.stop(); } catch {}
    }
  }
}

export function wrapLocalAudioTrack(mediaStreamTrack) {
  return new WebRtcAudioTrack(mediaStreamTrack, true);
}

export async function createLocalMicTrack(cfg = {}) {
  const audio = {
    echoCancellation: cfg.AEC !== false,
    noiseSuppression: cfg.ANS !== false,
    autoGainControl: cfg.AGC !== false,
  };
  if (cfg.microphoneId) audio.deviceId = { ideal: cfg.microphoneId };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
  } catch (err) {
    if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') throw err;
    await new Promise(r => setTimeout(r, 150));
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    } catch (err2) {
      if (err2?.name === 'NotAllowedError' || err2?.name === 'PermissionDeniedError') throw err2;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
          video: false,
        });
      } catch (err3) {
        let recovered = null;
        try {
          const devs = await navigator.mediaDevices.enumerateDevices();
          const others = devs.filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications' && d.deviceId !== cfg.microphoneId);
          for (const d of others) {
            try {
              recovered = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: d.deviceId } }, video: false });
              break;
            } catch {}
          }
        } catch {}
        if (!recovered) throw err3;
        stream = recovered;
      }
    }
  }
  const track = stream.getAudioTracks()[0];
  return new WebRtcAudioTrack(track, true);
}

export async function createLocalScreenTracks(opts = {}, audioMode = 'auto') {
  const enc = opts.encoderConfig || { width: 1280, height: 720, frameRate: 30 };
  const w = enc.width?.ideal || enc.width || 1280;
  const h = enc.height?.ideal || enc.height || 720;
  const fps = enc.frameRate?.ideal || enc.frameRate || 30;
  const wantAudio = audioMode !== 'disable' && opts.audio !== false;
  const videoCfg = {
    width: { ideal: w, max: w },
    height: { ideal: h, max: h },
    frameRate: { ideal: fps, max: fps },
  };
  const audioCfg = {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
  };
  const isElectron = /Electron/i.test(navigator.userAgent || '');
  let stream;
  let audioFailReason = '';
  try {
    if (isElectron) {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: wantAudio ? true : false });
    } else {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: videoCfg,
        audio: wantAudio ? true : false,
        systemAudio: wantAudio ? 'include' : 'exclude',
      });
    }
  } catch (err) {
    if (err && typeof err === 'object') err._isScreenShare = true;
    if (!wantAudio || err?.name === 'NotAllowedError' || err?.name === 'AbortError') throw err;
    audioFailReason = err?.message || err?.name || 'audio-error';
    console.warn('[StarTalk] display audio capture failed, falling back to video-only:', audioFailReason);
    if (isElectron) {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    } else {
      throw err;
    }
  }
  const vTrack = stream.getVideoTracks()[0];
  if (isElectron && vTrack?.applyConstraints) {
    await vTrack.applyConstraints(videoCfg).catch(() => {});
  }
  if (vTrack && 'contentHint' in vTrack) {
    // 60 FPS presets are gaming/high-motion shares; 'detail' forces Chromium's heavy static-text encoder mode and hurts FPS.
    vTrack.contentHint = (opts.optimizationMode === 'motion' || fps >= 45) ? 'motion' : 'detail';
  }
  const video = new WebRtcVideoTrack(vTrack, true, enc);
  const aTrack = stream.getAudioTracks()[0];
  if (aTrack) {
    if (!isElectron && aTrack.applyConstraints) {
      await aTrack.applyConstraints(audioCfg).catch(() => {});
    }
    return [video, new WebRtcAudioTrack(aTrack, true)];
  }
  if (wantAudio) video._audioFailReason = audioFailReason || 'no-audio-track';
  return video;
}

async function fetchIceServers(apiFn, sessionToken) {
  try {
    const res = await apiFn('rtc/ice', {}, sessionToken);
    const raw = res?.iceServers;
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
    if (list.length) return list;
  } catch {}
  return [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
}

function applyPreferredVideoCodec(pc, sender, codecName = 'h264') {
  if (!pc || !sender || typeof RTCRtpSender === 'undefined' || typeof RTCRtpSender.getCapabilities !== 'function') return;
  try {
    const tr = pc.getTransceivers?.().find(t => t.sender === sender);
    if (!tr || typeof tr.setCodecPreferences !== 'function') return;
    const caps = RTCRtpSender.getCapabilities('video')?.codecs;
    if (!Array.isArray(caps) || !caps.length) return;
    const targetMime = codecName === 'vp8' ? 'video/vp8'
      : codecName === 'vp9' ? 'video/vp9'
      : codecName === 'av1' ? 'video/av1'
      : 'video/h264';
    const preferred = [];
    const fallback = [];
    const helpers = [];
    for (const c of caps) {
      const mime = (c.mimeType || '').toLowerCase();
      if (mime === targetMime) preferred.push(c);
      else if (mime === 'video/rtx' || mime === 'video/red' || mime === 'video/ulpfec') helpers.push(c);
      else fallback.push(c);
    }
    if (!preferred.length) return;
    if (targetMime === 'video/h264') {
      preferred.sort((a, b) => {
        const rank = x => /profile-level-id=42e0/i.test(x.sdpFmtpLine || '') ? 0 : (/profile-level-id=6400/i.test(x.sdpFmtpLine || '') ? 1 : 2);
        return rank(a) - rank(b);
      });
    }
    tr.setCodecPreferences([...preferred, ...helpers, ...fallback]);
  } catch {}
}

async function applySenderBitrate(sender, encCfg) {
  if (!sender || !encCfg?.bitrateMax || typeof sender.getParameters !== 'function') return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = encCfg.bitrateMax * 1000;
    const fps = encCfg.frameRate?.ideal || encCfg.frameRate;
    if (fps) params.encodings[0].maxFramerate = fps;
    if (fps >= 45) params.degradationPreference = 'maintain-framerate';
    await sender.setParameters(params);
  } catch {}
}

function preferStereoOpus(sdp) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const opusMatch = sdp.match(/a=rtpmap:(\d+)\s+opus\/48000/i);
  if (!opusMatch) return sdp;
  const pt = opusMatch[1];
  const fmtpRe = new RegExp(`(a=fmtp:${pt}\\s+)([^\\r\\n]+)`, 'gi');
  if (!fmtpRe.test(sdp)) return sdp;
  return sdp.replace(new RegExp(`(a=fmtp:${pt}\\s+)([^\\r\\n]+)`, 'gi'), (_m, prefix, params) => {
    let out = params;
    if (!/stereo=/i.test(out)) out += ';stereo=1';
    if (!/sprop-stereo=/i.test(out)) out += ';sprop-stereo=1';
    if (!/maxaveragebitrate=/i.test(out)) out += ';maxaveragebitrate=128000';
    return prefix + out;
  });
}

function makeStatsSampler() {
  let prevTs = 0;
  let prevRxBytes = 0;
  let prevTxBytes = 0;
  let prevRxId = '';
  let prevTxId = '';
  return async function samplePc(pc, rxVideoTrackId, txVideoTrackId) {
    if (!pc || pc.connectionState === 'closed') return null;
    try {
      const report = await pc.getStats();
      const now = Date.now();
      const dt = prevTs ? Math.max(0.5, (now - prevTs) / 1000) : 2;
      let rttMs = null;
      let rx = null;
      let tx = null;
      const mediaSources = new Map();
      report.forEach(s => {
        if (s.type === 'media-source' && s.kind === 'video') {
          mediaSources.set(s.id, s.trackIdentifier || '');
        }
      });
      report.forEach(s => {
        if (s.type === 'candidate-pair' && s.state === 'succeeded' && Number.isFinite(s.currentRoundTripTime)) {
          rttMs = Math.round(s.currentRoundTripTime * 1000);
        }
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          if (!rxVideoTrackId || s.trackIdentifier === rxVideoTrackId) rx = s;
        }
        if (s.type === 'outbound-rtp' && s.kind === 'video') {
          const srcTrackId = s.mediaSourceId ? mediaSources.get(s.mediaSourceId) : '';
          if (!txVideoTrackId || srcTrackId === txVideoTrackId || (!tx && s.bytesSent > 0)) tx = s;
        }
      });
      const out = { rttMs, remote: {}, local: {} };
      if (rx) {
        const curRxId = rx.trackIdentifier || rxVideoTrackId || '';
        const sameRx = prevTs > 0 && curRxId === prevRxId && rx.bytesReceived >= prevRxBytes;
        const bps = sameRx ? ((rx.bytesReceived - prevRxBytes) * 8) / dt : 0;
        prevRxBytes = rx.bytesReceived || 0;
        prevRxId = curRxId;
        out.remote = {
          receiveResolutionWidth: rx.frameWidth || undefined,
          receiveResolutionHeight: rx.frameHeight || undefined,
          receiveFrameRate: Number.isFinite(rx.framesPerSecond) ? Math.round(rx.framesPerSecond) : undefined,
          receiveBitrate: bps > 0 ? bps : undefined,
          totalFreezeTime: Number.isFinite(rx.totalFreezesDuration) ? rx.totalFreezesDuration : undefined,
          receivePacketsLost: Math.max(0, rx.packetsLost || 0),
          receivePackets: rx.packetsReceived || 0,
        };
      }
      if (tx) {
        const curTxId = tx.id || txVideoTrackId || '';
        const sameTx = prevTs > 0 && curTxId === prevTxId && tx.bytesSent >= prevTxBytes;
        const bps = sameTx ? ((tx.bytesSent - prevTxBytes) * 8) / dt : 0;
        prevTxBytes = tx.bytesSent || 0;
        prevTxId = curTxId;
        out.local = {
          sendResolutionWidth: tx.frameWidth || undefined,
          sendResolutionHeight: tx.frameHeight || undefined,
          sendFrameRate: Number.isFinite(tx.framesPerSecond) ? Math.round(tx.framesPerSecond) : undefined,
          sendBitrate: bps > 0 ? bps : undefined,
        };
      }
      prevTs = now;
      return out;
    } catch {
      return null;
    }
  };
}

class SimpleEmitter {
  constructor() { this._ev = new Map(); }
  on(name, cb) {
    if (!this._ev.has(name)) this._ev.set(name, new Set());
    this._ev.get(name).add(cb);
  }
  emit(name, ...args) {
    const set = this._ev.get(name);
    if (!set) return;
    for (const cb of set) { try { cb(...args); } catch {} }
  }
}

function createSilentKeepaliveTrack() {
  try {
    const ctx = getMeterAudioCtx();
    if (ctx) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const dst = ctx.createMediaStreamDestination();
      osc.connect(gain);
      gain.connect(dst);
      osc.start();
      const track = dst.stream.getAudioTracks()[0];
      if (track) {
        track._cleanup = () => {
          try { osc.stop(); } catch {}
          try { osc.disconnect(); gain.disconnect(); dst.disconnect?.(); } catch {}
          try { track.stop(); } catch {}
        };
        return track;
      }
    }
  } catch {}
  const canvas = document.createElement('canvas');
  canvas.width = 2; canvas.height = 2;
  const stream = canvas.captureStream(1);
  const track = stream.getVideoTracks()[0];
  track._cleanup = () => { try { track.stop(); } catch {} };
  return track;
}

function waitForPcConnected(targetPc, timeoutMs = 5000) {
  if (!targetPc || targetPc.connectionState === 'connected' || targetPc.iceConnectionState === 'connected' || targetPc.iceConnectionState === 'completed') {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      targetPc.removeEventListener('connectionstatechange', check);
      targetPc.removeEventListener('iceconnectionstatechange', check);
      resolve();
    };
    const check = () => {
      if (targetPc.connectionState === 'connected' || targetPc.iceConnectionState === 'connected' || targetPc.iceConnectionState === 'completed') done();
    };
    const timer = setTimeout(done, timeoutMs);
    targetPc.addEventListener('connectionstatechange', check);
    targetPc.addEventListener('iceconnectionstatechange', check);
  });
}

// ============================================================================
// Engine 1: Cloudflare Calls SFU Client ('cf')
// ============================================================================
export function createCloudflareSfuClient({ apiFn, sessionToken, sendWs, isScreenClient = false, getPreferredCodec = null }) {
  const em = new SimpleEmitter();
  let myUid = 0;
  let pc = null;
  let sfuSessionId = '';
  let iceServers = [];
  let closed = false;
  let queue = Promise.resolve();
  let connectionState = 'DISCONNECTED';

  const localPub = {};
  const peerMeta = new Map();
  const remoteMap = new Map();
  const pulled = new Map();
  const midWaiters = new Map();
  const midTracks = new Map();
  const sampler = makeStatsSampler();
  let cachedStats = { rttMs: null, remote: {}, local: {}, rxUid: 0 };

  function setConn(next) {
    if (connectionState === next) return;
    connectionState = next;
    em.emit('connection-state-change', next);
  }

  function serial(fn) {
    queue = queue.then(fn, fn);
    return queue;
  }

  async function rollbackPc() {
    if (pc && !closed && pc.signalingState !== 'stable') {
      try { await pc.setLocalDescription({ type: 'rollback' }); } catch {}
    }
  }

  async function cfCall(action, payload) {
    const res = await apiFn('rtc/cf', { action, sessionId: sfuSessionId, payload }, sessionToken);
    if (res?.errorCode || res?.errorDescription) {
      throw new Error(res.errorDescription || res.errorCode);
    }
    return res;
  }

  function broadcastMyTracks() {
    if (isScreenClient) return;
    const tracks = {};
    if (localPub.mic) tracks.mic = { trackName: localPub.mic.trackName, sessionId: sfuSessionId };
    if (localPub.screenVideo) tracks.screenVideo = { trackName: localPub.screenVideo.trackName, sessionId: localPub.screenVideo.sessionId || sfuSessionId };
    if (localPub.screenAudio) tracks.screenAudio = { trackName: localPub.screenAudio.trackName, sessionId: localPub.screenAudio.sessionId || sfuSessionId };
    sendWs({ type: 'rtc-tracks', cfSessionId: sfuSessionId, tracks });
  }

  function waitForMidTrack(mid, timeoutMs = 8000) {
    if (midTracks.has(mid)) {
      const t = midTracks.get(mid);
      midTracks.delete(mid);
      if (t && t.readyState !== 'ended') return Promise.resolve(t);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        midWaiters.delete(mid);
        reject(new Error('media track timeout'));
      }, timeoutMs);
      midWaiters.set(mid, track => {
        clearTimeout(timer);
        midWaiters.delete(mid);
        resolve(track);
      });
    });
  }

  function dropPulled(key) {
    const sub = pulled.get(key);
    if (!sub) return;
    pulled.delete(key);
    if (sub.mid) midTracks.delete(sub.mid);
    sub.wrapper?.close();
    if (pc && !closed && sub.mid) {
      serial(async () => {
        try { await cfCall('tracksClose', { tracks: [{ mid: sub.mid }], force: true }); } catch {}
      });
    }
  }

  function syncRemoteUsersFromPeers(peersList) {
    if (isScreenClient || closed) return;
    const nextVoiceUids = new Set();
    const nextScreenUids = new Set();

    for (const p of peersList) {
      const uid = Number(p.uid);
      if (!Number.isFinite(uid) || uid === myUid) continue;
      nextVoiceUids.add(uid);
      peerMeta.set(uid, p);

      let vu = remoteMap.get(uid);
      const isNewVoice = !vu;
      if (!vu) {
        vu = { uid, hasAudio: false, hasVideo: false, audioTrack: null, videoTrack: null };
        remoteMap.set(uid, vu);
      }
      const hadAudio = vu.hasAudio;
      const micName = p.tracks?.mic?.trackName || '';
      const nowHasAudio = Boolean(micName);
      const prevMicName = vu._lastMicName || '';
      vu.hasAudio = nowHasAudio;
      vu._lastMicName = micName;
      if (isNewVoice) em.emit('user-joined', vu);
      if (nowHasAudio && hadAudio && ((pulled.get(`${uid}:audio`)?.trackName && pulled.get(`${uid}:audio`).trackName !== micName) || (prevMicName && prevMicName !== micName && !pulled.has(`${uid}:audio`)))) {
        dropPulled(`${uid}:audio`);
        vu.audioTrack?.close();
        vu.audioTrack = null;
        em.emit('user-published', vu, 'audio');
      } else if (!hadAudio && nowHasAudio) {
        em.emit('user-published', vu, 'audio');
      } else if (hadAudio && !nowHasAudio) {
        dropPulled(`${uid}:audio`);
        vu.audioTrack?.close();
        vu.audioTrack = null;
        em.emit('user-unpublished', vu, 'audio');
      }

      const suid = uid + 1;
      const svName = p.tracks?.screenVideo?.trackName || '';
      const saName = p.tracks?.screenAudio?.trackName || '';
      const nowHasSV = Boolean(svName);
      const nowHasSA = Boolean(saName);
      if (nowHasSV || nowHasSA) {
        nextScreenUids.add(suid);
        let su = remoteMap.get(suid);
        const isNewScreen = !su;
        if (!su) {
          su = { uid: suid, hasAudio: false, hasVideo: false, audioTrack: null, videoTrack: null };
          remoteMap.set(suid, su);
        }
        const hadSV = su.hasVideo;
        const hadSA = su.hasAudio;
        const prevSvName = su._lastSvName || '';
        const prevSaName = su._lastSaName || '';
        su.hasVideo = nowHasSV;
        su.hasAudio = nowHasSA;
        su._lastSvName = svName;
        su._lastSaName = saName;
        if (isNewScreen) em.emit('user-joined', su);
        if (nowHasSV && hadSV && ((pulled.get(`${suid}:video`)?.trackName && pulled.get(`${suid}:video`).trackName !== svName) || (prevSvName && prevSvName !== svName && !pulled.has(`${suid}:video`)))) {
          dropPulled(`${suid}:video`);
          su.videoTrack?.close();
          su.videoTrack = null;
          em.emit('user-published', su, 'video');
        } else if (!hadSV && nowHasSV) {
          em.emit('user-published', su, 'video');
        } else if (hadSV && !nowHasSV) {
          dropPulled(`${suid}:video`);
          su.videoTrack?.close();
          su.videoTrack = null;
          em.emit('user-unpublished', su, 'video');
        }
        if (nowHasSA && hadSA && ((pulled.get(`${suid}:audio`)?.trackName && pulled.get(`${suid}:audio`).trackName !== saName) || (prevSaName && prevSaName !== saName && !pulled.has(`${suid}:audio`)))) {
          dropPulled(`${suid}:audio`);
          su.audioTrack?.close();
          su.audioTrack = null;
          em.emit('user-published', su, 'audio');
        } else if (!hadSA && nowHasSA) {
          em.emit('user-published', su, 'audio');
        } else if (hadSA && !nowHasSA) {
          dropPulled(`${suid}:audio`);
          su.audioTrack?.close();
          su.audioTrack = null;
          em.emit('user-unpublished', su, 'audio');
        }
      }
    }

    for (const [uid, u] of [...remoteMap.entries()]) {
      const keep = (uid % 2 === 0) ? nextVoiceUids.has(uid) : nextScreenUids.has(uid);
      if (!keep) {
        dropPulled(`${uid}:audio`);
        dropPulled(`${uid}:video`);
        u.audioTrack?.close();
        u.videoTrack?.close();
        remoteMap.delete(uid);
        if (uid % 2 === 0) peerMeta.delete(uid);
        em.emit('user-left', u);
      }
    }
  }

  const client = {
    get connectionState() { return connectionState; },
    get remoteUsers() { return [...remoteMap.values()]; },
    on: (ev, cb) => em.on(ev, cb),
    enableAudioVolumeIndicator() {},
    reannounce() {
      if (!isScreenClient && !closed && myUid && sfuSessionId) broadcastMyTracks();
    },
    handleWsMessage(msg) {
      if (msg?.type === 'rtc-peers' && Array.isArray(msg.peers)) {
        syncRemoteUsersFromPeers(msg.peers);
      } else if (msg?.type === 'sfu-reset' && !isScreenClient && !closed) {
        // Server evicted our SFU session (e.g. mobile background heartbeat timeout); emit reset for client rebuild.
        em.emit('sfu-session-reset');
      }
    },
    async join(_appId, _channel, _token, uid) {
      myUid = Number(uid);
      if (isScreenClient) {
        setConn('CONNECTED');
        return myUid;
      }
      setConn('CONNECTING');
      iceServers = await fetchIceServers(apiFn, sessionToken);
      let iceServersFetchedAt = Date.now();
      let disconnectTimer = null;
      let iceRestartTimer = null;
      let iceRestartAttempts = 0;
      const clearRecoveryTimers = () => {
        if (disconnectTimer) { clearTimeout(disconnectTimer); disconnectTimer = null; }
        if (iceRestartTimer) { clearTimeout(iceRestartTimer); iceRestartTimer = null; }
      };
      client._clearRecoveryTimers = clearRecoveryTimers;
      const runIceRestart = (forceRefreshIce = false) => {
        if (!pc || closed || pc.connectionState === 'connected') return;
        serial(async () => {
          if (!pc || closed || pc.connectionState === 'connected') return;
          try {
            if (forceRefreshIce || (Date.now() - iceServersFetchedAt > 30 * 60 * 1000)) {
              const freshIce = await fetchIceServers(apiFn, sessionToken);
              if (!closed && pc && freshIce?.length) {
                iceServers = freshIce;
                iceServersFetchedAt = Date.now();
                try { pc.setConfiguration({ iceServers, bundlePolicy: 'max-bundle' }); } catch {}
              }
            }
            if (!pc || closed || pc.connectionState === 'connected') return;
            if (typeof pc.restartIce === 'function') pc.restartIce();
            const iceOffer = await pc.createOffer({ iceRestart: true });
            await pc.setLocalDescription(iceOffer);
            const r = await cfCall('renegotiate', {
              sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
            });
            if (r?.sessionDescription) {
              await pc.setRemoteDescription(new RTCSessionDescription(r.sessionDescription));
              iceRestartAttempts = 0;
            } else {
              await rollbackPc();
              throw new Error('renegotiate missing answer');
            }
          } catch {
            await rollbackPc();
            if (!closed && pc && pc.connectionState !== 'connected' && iceRestartAttempts < 3) {
              const delay = 2000 * Math.pow(2, iceRestartAttempts);
              iceRestartAttempts += 1;
              clearTimeout(iceRestartTimer);
              iceRestartTimer = setTimeout(() => {
                iceRestartTimer = null;
                runIceRestart(true);
              }, delay);
            }
          }
        }).catch(() => {});
      };
      client._runIceRestart = runIceRestart;
      if (closed) return myUid;
      pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
      pc.ontrack = ev => {
        const mid = ev.transceiver?.mid;
        if (!mid) return;
        const waiter = midWaiters.get(mid);
        if (waiter) waiter(ev.track);
        else midTracks.set(mid, ev.track);
      };
      pc.onconnectionstatechange = () => {
        if (closed || !pc) return;
        const st = pc.connectionState;
        if (st === 'connected') {
          clearRecoveryTimers();
          iceRestartAttempts = 0;
          setConn('CONNECTED');
        } else if (st === 'disconnected') {
          setConn('RECONNECTING');
          if (!disconnectTimer) {
            disconnectTimer = setTimeout(() => {
              disconnectTimer = null;
              if (!closed && pc && pc.connectionState !== 'connected') {
                runIceRestart(false);
              }
            }, 4000);
          }
        } else if (st === 'failed') {
          clearRecoveryTimers();
          setConn('RECONNECTING');
          runIceRestart(false);
        }
      };
      // Create SFU session and immediately establish ICE/DTLS via a 0-gain keepalive track
      // so even mic-muted viewers have an active connected PeerConnection for pulling tracks.
      let sess;
      try {
        sess = await cfCall('new', null);
      } catch (err) {
        clearRecoveryTimers();
        try { pc?.close(); } catch {}
        pc = null;
        setConn('DISCONNECTED');
        throw err;
      }
      if (closed) { clearRecoveryTimers(); try { pc?.close(); } catch {} pc = null; return myUid; }
      sfuSessionId = sess.sessionId;
      const keepTrack = createSilentKeepaliveTrack();
      client._keepTrack = keepTrack;
      try {
        const initTr = pc.addTransceiver(keepTrack, { direction: 'sendonly' });
        const offer = await pc.createOffer();
        if (closed) { clearRecoveryTimers(); keepTrack._cleanup?.(); client._keepTrack = null; try { pc?.close(); } catch {} pc = null; return myUid; }
        await pc.setLocalDescription(offer);
        const initRes = await cfCall('tracksNew', {
          sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
          tracks: [{ location: 'local', mid: initTr.mid, trackName: `init-${myUid}-${Math.random().toString(36).slice(2, 7)}` }],
        });
        if (closed) { clearRecoveryTimers(); keepTrack._cleanup?.(); client._keepTrack = null; try { pc?.close(); } catch {} pc = null; return myUid; }
        if (initRes?.sessionDescription) {
          await pc.setRemoteDescription(new RTCSessionDescription(initRes.sessionDescription));
        }
        await waitForPcConnected(pc, 5000);
        if (closed) { clearRecoveryTimers(); keepTrack._cleanup?.(); client._keepTrack = null; try { pc?.close(); } catch {} pc = null; return myUid; }
      } catch (err) {
        clearRecoveryTimers();
        keepTrack._cleanup?.();
        client._keepTrack = null;
        try { pc?.close(); } catch {}
        pc = null;
        setConn('DISCONNECTED');
        throw err;
      }
      setConn('CONNECTED');
      sendWs({ type: 'rtc-join', cfSessionId: sfuSessionId, tracks: {} });
      return myUid;
    },
    recoverConnection() {
      if (closed || isScreenClient || !pc) return;
      if (pc.connectionState !== 'connected') {
        client._runIceRestart?.(true);
      }
    },
    async _publishSlots(arr, forScreen = false) {
      return serial(async () => {
        if (!pc || closed) return;
        const added = [];
        let removedOld = false;
        for (const wrap of arr) {
          if (!wrap) continue;
          const mTrack = wrap.getMediaStreamTrack();
          const kind = wrap.trackMediaType;
          const slot = forScreen ? (kind === 'video' ? 'screenVideo' : 'screenAudio') : 'mic';
          if (localPub[slot]?.tr?.mid) {
            if (localPub[slot].wrap?.trackMediaType === 'video') {
              localPub[slot].wrap._unbindSender?.(localPub[slot].tr.sender);
            }
            try { localPub[slot].tr.stop(); } catch {}
            try { await cfCall('tracksClose', { tracks: [{ mid: localPub[slot].tr.mid }], force: true }); } catch {}
            delete localPub[slot];
            removedOld = true;
          }
          const trackName = `${slot}-${myUid}-${Math.random().toString(36).slice(2, 8)}`;
          const tr = pc.addTransceiver(mTrack, { direction: 'sendonly' });
          if (kind === 'video') applyPreferredVideoCodec(pc, tr.sender, getPreferredCodec?.() || 'h264');
          added.push({ wrap, tr, slot, trackName });
        }
        if (!added.length) return;
        const offer = await pc.createOffer();
        const sdp = forScreen ? preferStereoOpus(offer.sdp) : offer.sdp;
        try {
          await pc.setLocalDescription({ type: offer.type, sdp });
          const res = await cfCall('tracksNew', {
            sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
            tracks: added.map(a => ({ location: 'local', mid: a.tr.mid, trackName: a.trackName })),
          });
          if (res.sessionDescription) {
            const ansSdp = forScreen ? preferStereoOpus(res.sessionDescription.sdp) : res.sessionDescription.sdp;
            await pc.setRemoteDescription(new RTCSessionDescription({ type: res.sessionDescription.type, sdp: ansSdp }));
          } else {
            await rollbackPc();
            throw new Error('sfu missing answer');
          }
        } catch (err) {
          await rollbackPc();
          for (const a of added) {
            try { a.tr.stop(); } catch {}
          }
          if (removedOld) broadcastMyTracks();
          throw err;
        }
        for (const a of added) {
          if (a.wrap.trackMediaType === 'video') {
            a.wrap._bindSender?.(a.tr.sender);
            if (a.wrap._encoderConfig) applySenderBitrate(a.tr.sender, a.wrap._encoderConfig);
          } else if (a.slot === 'screenAudio') {
            try {
              const p = a.tr.sender.getParameters();
              if (!p.encodings || !p.encodings.length) p.encodings = [{}];
              p.encodings[0].maxBitrate = 128000;
              a.tr.sender.setParameters(p).catch(() => {});
            } catch {}
          }
          localPub[a.slot] = { wrap: a.wrap, tr: a.tr, mid: a.tr.mid, trackName: a.trackName, sessionId: sfuSessionId };
        }
        await waitForPcConnected(pc, 3500);
        broadcastMyTracks();
      });
    },
    async _unpublishWraps(arr) {
      return serial(async () => {
        if (!pc || closed) return;
        const toClose = [];
        for (const wrap of arr) {
          for (const [slot, info] of Object.entries(localPub)) {
            if (info?.wrap === wrap && info.tr?.mid) {
              toClose.push({ mid: info.tr.mid, slot, tr: info.tr });
            }
          }
        }
        if (!toClose.length) return;
        for (const c of toClose) {
          try { c.tr.stop(); } catch {}
          delete localPub[c.slot];
        }
        try {
          await cfCall('tracksClose', { tracks: toClose.map(c => ({ mid: c.mid })), force: true });
        } catch {}
        broadcastMyTracks();
      });
    },
    async _closeScreenSlots() {
      return serial(async () => {
        if (!pc || closed) return;
        const toClose = [];
        for (const slot of ['screenVideo', 'screenAudio']) {
          const info = localPub[slot];
          if (info?.tr?.mid) {
            toClose.push({ mid: info.tr.mid, slot, tr: info.tr });
          }
        }
        if (!toClose.length) return;
        for (const c of toClose) {
          try { c.tr.stop(); } catch {}
          delete localPub[c.slot];
        }
        try {
          await cfCall('tracksClose', { tracks: toClose.map(c => ({ mid: c.mid })), force: true });
        } catch {}
        broadcastMyTracks();
      });
    },
    async publish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      if (isScreenClient && client._mainClient) {
        return client._mainClient._publishSlots(arr, true);
      }
      return client._publishSlots(arr, false);
    },
    async unpublish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      if (isScreenClient && client._mainClient) {
        return client._mainClient._unpublishWraps(arr);
      }
      return client._unpublishWraps(arr);
    },
    async replaceMicTrack(newWrap) {
      if (isScreenClient || !pc || closed || !newWrap) return false;
      return serial(async () => {
        if (!pc || closed) return false;
        const info = localPub.mic;
        const sender = info?.tr?.sender;
        const mTrack = newWrap.getMediaStreamTrack?.();
        if (!sender || !mTrack) return false;
        try {
          await sender.replaceTrack(mTrack);
          info.wrap = newWrap;
          return true;
        } catch {
          return false;
        }
      });
    },
    async subscribe(user, kind) {
      return serial(async () => {
        if (!pc || closed) return;
        const uid = Number(user.uid);
        const key = `${uid}:${kind}`;
        const base = uid - (uid % 2);
        const pm = peerMeta.get(base);
        const trackInfo = (uid % 2 === 1)
          ? (kind === 'video' ? pm?.tracks?.screenVideo : pm?.tracks?.screenAudio)
          : pm?.tracks?.mic;
        if (!trackInfo?.trackName || !trackInfo?.sessionId) return;

        const existing = pulled.get(key);
        if (existing) {
          const curTrack = kind === 'video' ? user.videoTrack : user.audioTrack;
          if (existing.trackName === trackInfo.trackName && curTrack) return;
          pulled.delete(key);
          existing.wrapper?.close();
          try { await cfCall('tracksClose', { tracks: [{ mid: existing.mid }], force: true }); } catch {}
        }

        const res = await cfCall('tracksNew', {
          tracks: [{ location: 'remote', sessionId: trackInfo.sessionId, trackName: trackInfo.trackName }],
        });
        const tRes = res.tracks?.[0];
        if (tRes?.errorCode || tRes?.errorDescription) {
          throw new Error(tRes.errorDescription || tRes.errorCode);
        }
        const mid = tRes?.mid;
        if (!mid) throw new Error('sfu missing mid');
        midTracks.delete(mid);
        const trackPromise = waitForMidTrack(mid);
        trackPromise.catch(() => {});
        try {
          if (res.requiresImmediateRenegotiation && res.sessionDescription) {
            await pc.setRemoteDescription(new RTCSessionDescription(res.sessionDescription));
            const ans = await pc.createAnswer();
            const ansSdp = (uid % 2 === 1 && kind === 'audio') ? preferStereoOpus(ans.sdp) : ans.sdp;
            await pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
            await cfCall('renegotiate', { sessionDescription: { type: 'answer', sdp: pc.localDescription.sdp } });
          }
        } catch (err) {
          midWaiters.delete(mid);
          await rollbackPc();
          try { await cfCall('tracksClose', { tracks: [{ mid }], force: true }); } catch {}
          throw err;
        }
        // If CF SFU recycled an already-recvonly mid, pc.ontrack will not re-fire; resolve directly from transceiver.
        if (midWaiters.has(mid) && pc) {
          const tr = pc.getTransceivers().find(t => t.mid === mid);
          const rxTrack = tr?.receiver?.track;
          if (rxTrack && rxTrack.readyState !== 'ended') {
            const waiter = midWaiters.get(mid);
            midWaiters.delete(mid);
            waiter(rxTrack);
          }
        }
        let mTrack;
        try {
          mTrack = await trackPromise;
        } catch (err) {
          try { await cfCall('tracksClose', { tracks: [{ mid }], force: true }); } catch {}
          throw err;
        }
        // Re-check that user & trackName are still current after async SFU round-trips.
        const latestPm = peerMeta.get(base);
        const latestInfo = (uid % 2 === 1)
          ? (kind === 'video' ? latestPm?.tracks?.screenVideo : latestPm?.tracks?.screenAudio)
          : latestPm?.tracks?.mic;
        if (closed || remoteMap.get(uid) !== user || latestInfo?.trackName !== trackInfo.trackName) {
          try { await cfCall('tracksClose', { tracks: [{ mid }], force: true }); } catch {}
          return;
        }
        const wrapper = kind === 'video' ? new WebRtcVideoTrack(mTrack, false) : new WebRtcAudioTrack(mTrack, false);
        pulled.set(key, { mid, wrapper, trackName: trackInfo.trackName });
        if (kind === 'video') user.videoTrack = wrapper;
        else user.audioTrack = wrapper;
      });
    },
    async unsubscribe(user, kind) {
      return serial(async () => {
        const key = `${user.uid}:${kind}`;
        const sub = pulled.get(key);
        if (!sub) return;
        pulled.delete(key);
        sub.wrapper?.close();
        if (kind === 'video') user.videoTrack = null;
        else user.audioTrack = null;
        try {
          await cfCall('tracksClose', { tracks: [{ mid: sub.mid }], force: true });
        } catch {}
      });
    },
    async leave() {
      closed = true;
      client._clearRecoveryTimers?.();
      if (isScreenClient && client._mainClient) {
        await client._mainClient._closeScreenSlots();
        setConn('DISCONNECTED');
        return;
      }
      for (const sub of pulled.values()) sub.wrapper?.close();
      pulled.clear();
      midWaiters.clear();
      midTracks.clear();
      for (const u of remoteMap.values()) {
        u.audioTrack?.close();
        u.videoTrack?.close();
      }
      remoteMap.clear();
      client._keepTrack?._cleanup?.();
      client._keepTrack = null;
      try { pc?.close(); } catch {}
      pc = null;
      setConn('DISCONNECTED');
    },
    refreshStats(watchingUid) {
      if (isScreenClient && client._mainClient) return;
      const rxUser = watchingUid ? remoteMap.get(Number(watchingUid)) : null;
      const rxId = rxUser?.videoTrack?.getMediaStreamTrack()?.id || '';
      const txId = localPub.screenVideo?.wrap?.getMediaStreamTrack()?.id || '';
      sampler(pc, rxId, txId).then(res => {
        if (res) cachedStats = { ...res, rxUid: Number(watchingUid) || 0 };
      });
    },
    getRemoteVideoStats() {
      return cachedStats.rxUid ? { [cachedStats.rxUid]: cachedStats.remote } : {};
    },
    getRemoteAudioStats() { return {}; },
    getLocalVideoStats() {
      if (isScreenClient && client._mainClient) return client._mainClient.getLocalVideoStats();
      return cachedStats.local;
    },
    getRTCStats() { return { RTT: cachedStats.rttMs }; },
  };
  return client;
}

// ============================================================================
// Engine 2: WebRTC P2P Mesh + Cloudflare TURN Client ('p2p')
// ============================================================================
export function createP2pClient({ apiFn, sessionToken, sendWs, isScreenClient = false, getPreferredCodec = null }) {
  const em = new SimpleEmitter();
  let myUid = 0;
  let iceServers = [];
  let iceServersFetchedAt = 0;
  let closed = false;
  let connectionState = 'DISCONNECTED';

  function addRetiredTrackId(entry, id) {
    if (!entry || !id) return;
    entry.retiredTrackIds.add(id);
    if (entry.retiredTrackIds.size > 64) {
      const oldest = entry.retiredTrackIds.values().next().value;
      if (oldest) entry.retiredTrackIds.delete(oldest);
    }
  }

  function updateAggregateConnState() {
    if (closed || isScreenClient || !ready) return;
    if (pcs.size === 0) {
      setConn('CONNECTED');
      return;
    }
    let anyFailedOrDisc = false;
    for (const entry of pcs.values()) {
      const st = entry.pc?.connectionState;
      const ist = entry.pc?.iceConnectionState;
      if (st === 'failed' || st === 'disconnected' || ist === 'failed' || ist === 'disconnected') {
        anyFailedOrDisc = true;
        break;
      }
    }
    setConn(anyFailedOrDisc ? 'RECONNECTING' : 'CONNECTED');
  }

  async function refreshIceServersIfStale(force = false) {
    if (!force && iceServersFetchedAt && (Date.now() - iceServersFetchedAt < 30 * 60 * 1000)) return;
    try {
      const fresh = await fetchIceServers(apiFn, sessionToken);
      if (!closed && fresh?.length) {
        iceServers = fresh;
        iceServersFetchedAt = Date.now();
        for (const entry of pcs.values()) {
          try { entry.pc.setConfiguration({ iceServers }); } catch {}
        }
      }
    } catch {}
  }

  const localPub = {};
  const pcs = new Map();
  const peerScreenSubs = new Map(); // remoteUid -> Set<'video'|'audio'> for opt-in P2P screen streaming
  const wantedSubs = new Map(); // remoteBaseUid -> Set<'video'|'audio'> for our active screen subscriptions
  const remoteMap = new Map();
  const peerMeta = new Map();
  const incomingTracks = new Map();
  const peerSamplers = new Map();
  let cachedStats = { rttMs: null, remote: {}, local: {}, rxUid: 0 };

  function setConn(next) {
    if (connectionState === next) return;
    connectionState = next;
    em.emit('connection-state-change', next);
  }

  function broadcastMyTracks() {
    if (isScreenClient) return;
    const tracks = {};
    if (localPub.mic) tracks.mic = { trackId: localPub.mic.trackId };
    if (localPub.screenVideo) tracks.screenVideo = { trackId: localPub.screenVideo.trackId };
    if (localPub.screenAudio) tracks.screenAudio = { trackId: localPub.screenAudio.trackId };
    sendWs({ type: 'rtc-tracks', cfSessionId: '', tracks });
  }

  function collectMids(entry) {
    const mids = {};
    const transceivers = entry.pc.getTransceivers?.() || [];
    for (const [slot, sender] of entry.senders.entries()) {
      const tr = transceivers.find(t => t.sender === sender);
      if (tr?.mid) mids[tr.mid] = slot;
    }
    return mids;
  }

  function clearEntryTimers(entry) {
    if (!entry) return;
    clearTimeout(entry.iceTimer);
    clearTimeout(entry.offerTimer);
    entry.iceTimer = null;
    entry.offerTimer = null;
  }

  function unbindEntryVideoSenders(entry) {
    if (!entry) return;
    const svSender = entry.senders?.get('screenVideo');
    if (svSender && localPub.screenVideo?.wrap) {
      localPub.screenVideo.wrap._unbindSender?.(svSender);
    }
  }

  function negotiatePeer(remoteUid, entry, opts = null) {
    if (closed) return;
    const iceRestart = Boolean(opts?.iceRestart);
    entry.sigQueue = entry.sigQueue.then(async () => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      if (entry.makingOffer || entry.pc.signalingState !== 'stable') {
        entry.needsNegotiation = true;
        if (iceRestart) entry.needsIceRestart = true;
        return;
      }
      try {
        entry.makingOffer = true;
        entry.needsNegotiation = false;
        const doRestart = iceRestart || Boolean(entry.needsIceRestart);
        entry.needsIceRestart = false;
        const offer = await entry.pc.createOffer(doRestart ? { iceRestart: true } : undefined);
        if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'stable') {
          entry.needsNegotiation = true;
          if (doRestart) entry.needsIceRestart = true;
          return;
        }
        const offerSdp = offer.sdp ? preferStereoOpus(offer.sdp) : offer.sdp;
        await entry.pc.setLocalDescription({ type: offer.type, sdp: offerSdp });
        // Arm offer-answer timeout so a dropped WS SDP never wedges signalingState in 'have-local-offer'.
        clearTimeout(entry.offerTimer);
        entry.offerTimer = setTimeout(() => {
          entry.offerTimer = null;
          if (closed || pcs.get(remoteUid) !== entry) return;
          if (entry.pc.signalingState === 'have-local-offer') {
            entry.sigQueue = entry.sigQueue.then(async () => {
              if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'have-local-offer') return;
              try { await entry.pc.setLocalDescription({ type: 'rollback' }); } catch {}
              negotiatePeer(remoteUid, entry, { iceRestart: true });
            });
          }
        }, 8000);
        sendWs({
          type: 'rtc-signal',
          toUid: remoteUid,
          signal: { type: 'sdp', description: entry.pc.localDescription, mids: collectMids(entry) },
        });
      } catch {
        if (entry.pc.signalingState !== 'stable') {
          try { await entry.pc.setLocalDescription({ type: 'rollback' }); } catch {}
        }
      } finally {
        entry.makingOffer = false;
        if (!closed && pcs.get(remoteUid) === entry && entry.needsNegotiation && entry.pc.signalingState === 'stable') {
          const againRestart = Boolean(entry.needsIceRestart);
          entry.needsIceRestart = false;
          negotiatePeer(remoteUid, entry, againRestart ? { iceRestart: true } : null);
        }
      }
    });
  }

  function ensurePeerConn(remoteUid) {
    if (pcs.has(remoteUid)) return pcs.get(remoteUid);
    const pc = new RTCPeerConnection({ iceServers });
    const entry = {
      pc,
      makingOffer: false,
      needsNegotiation: false,
      needsIceRestart: false,
      iceRetryCount: 0,
      iceTimer: null,
      offerTimer: null,
      senders: new Map(),
      remoteMids: {},
      slotTracks: new Map(),
      retiredTrackIds: new Set(),
      pendingIce: [],
      sigQueue: Promise.resolve(),
    };
    pcs.set(remoteUid, entry);

    pc.onicecandidate = ev => {
      if (ev.candidate && !closed) {
        sendWs({ type: 'rtc-signal', toUid: remoteUid, signal: { type: 'ice', candidate: ev.candidate } });
      }
    };

    pc.onnegotiationneeded = () => {
      negotiatePeer(remoteUid, entry);
    };

    const triggerIceRestart = async (forceRefresh = false) => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      if (pc.connectionState === 'connected' || pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        entry.iceRetryCount = 0;
        return;
      }
      if (!forceRefresh && entry.iceRetryCount >= 4) return;
      entry.iceRetryCount += 1;
      await refreshIceServersIfStale(forceRefresh || entry.iceRetryCount >= 2);
      if (closed || pcs.get(remoteUid) !== entry) return;
      if (typeof pc.restartIce === 'function') {
        try { pc.restartIce(); } catch {}
      }
      negotiatePeer(remoteUid, entry, { iceRestart: true });
    };
    entry.triggerIceRestart = triggerIceRestart;
    const handleConnDropState = () => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      updateAggregateConnState();
      const st = pc.connectionState;
      const ist = pc.iceConnectionState;
      if (st === 'connected' || ist === 'connected' || ist === 'completed') {
        clearTimeout(entry.iceTimer);
        entry.iceTimer = null;
        entry.iceRetryCount = 0;
        return;
      }
      if (st === 'failed' || ist === 'failed') {
        if (!entry.iceTimer) {
          const delay = entry.iceRetryCount === 0 ? 150 : Math.min(8000, 1500 * Math.pow(2, entry.iceRetryCount - 1));
          entry.iceTimer = setTimeout(() => {
            entry.iceTimer = null;
            triggerIceRestart(false);
          }, delay);
        }
      } else if (st === 'disconnected' || ist === 'disconnected') {
        if (!entry.iceTimer) {
          entry.iceTimer = setTimeout(() => {
            entry.iceTimer = null;
            triggerIceRestart(false);
          }, 4000);
        }
      }
    };
    pc.onconnectionstatechange = handleConnDropState;
    pc.oniceconnectionstatechange = handleConnDropState;

    pc.ontrack = ev => {
      const mTrack = ev.track;
      const mid = ev.transceiver?.mid;
      const slot = mid ? entry.remoteMids[mid] : null;
      entry.retiredTrackIds.delete(mTrack.id);
      if (slot) entry.slotTracks.set(slot, mTrack);
      if (!incomingTracks.has(remoteUid)) incomingTracks.set(remoteUid, new Map());
      incomingTracks.get(remoteUid).set(mTrack.id, mTrack);
      mTrack.addEventListener('ended', () => {
        if (slot && entry.slotTracks.get(slot) === mTrack) entry.slotTracks.delete(slot);
        incomingTracks.get(remoteUid)?.delete(mTrack.id);
      });
      attachIncomingToUsers(remoteUid);
    };

    for (const [slot, info] of Object.entries(localPub)) {
      if (!info?.wrap) continue;
      // Mic is always sent to every peer; screen video/audio are sent on-demand only to subscribed peers.
      if (slot === 'screenVideo' && !peerScreenSubs.get(remoteUid)?.has('video')) continue;
      if (slot === 'screenAudio' && !peerScreenSubs.get(remoteUid)?.has('audio')) continue;
      const mt = info.wrap.getMediaStreamTrack();
      const sender = pc.addTrack(mt, new MediaStream([mt]));
      entry.senders.set(slot, sender);
      if (info.wrap.trackMediaType === 'video') {
        applyPreferredVideoCodec(pc, sender, getPreferredCodec?.() || 'h264');
        info.wrap._bindSender?.(sender);
        if (info.wrap._encoderConfig) applySenderBitrate(sender, info.wrap._encoderConfig);
      }
    }
    return entry;
  }

  function attachIncomingToUsers(remoteUid) {
    if (closed) return;
    const pm = peerMeta.get(remoteUid);
    const tmap = incomingTracks.get(remoteUid);
    const entry = pcs.get(remoteUid);
    if (!pm || (!tmap && !entry?.slotTracks?.size)) return;

    const pickTrack = (slot, trackId, fallbackKind, excludeTrack = null) => {
      const bySlot = entry?.slotTracks?.get(slot);
      if (bySlot && bySlot !== excludeTrack && bySlot.readyState !== 'ended' && !entry?.retiredTrackIds?.has(bySlot.id)) return bySlot;
      if (trackId && tmap?.get(trackId) && tmap.get(trackId) !== excludeTrack && !entry?.retiredTrackIds?.has(trackId)) return tmap.get(trackId);
      if (fallbackKind && tmap) {
        const otherAudioSlot = slot === 'mic' ? entry?.slotTracks?.get('screenAudio') : (slot === 'screenAudio' ? entry?.slotTracks?.get('mic') : null);
        const candidates = [...tmap.values()].reverse();
        for (const tr of candidates) {
          if (tr === excludeTrack || tr === otherAudioSlot) continue;
          if (tr.kind === fallbackKind && tr.readyState !== 'ended' && !entry?.retiredTrackIds?.has(tr.id)) return tr;
        }
      }
      return null;
    };

    const vu = remoteMap.get(remoteUid);
    const micTrack = pm.tracks?.mic ? pickTrack('mic', pm.tracks.mic.trackId, !pm.tracks?.screenAudio ? 'audio' : '') : null;
    if (vu && micTrack && vu.audioTrack?.getMediaStreamTrack?.() !== micTrack) {
      vu.audioTrack?.close();
      vu.audioTrack = new WebRtcAudioTrack(micTrack, false);
      vu.hasAudio = true;
      em.emit('user-published', vu, 'audio');
    }

    const suid = remoteUid + 1;
    const svTrack = pm.tracks?.screenVideo ? pickTrack('screenVideo', pm.tracks.screenVideo.trackId, 'video') : null;
    const saTrack = pm.tracks?.screenAudio ? pickTrack('screenAudio', pm.tracks.screenAudio.trackId, !pm.tracks?.mic ? 'audio' : '', micTrack) : null;
    let su = remoteMap.get(suid);
    if (svTrack || saTrack) {
      if (!su) {
        su = { uid: suid, hasAudio: false, hasVideo: false, audioTrack: null, videoTrack: null };
        remoteMap.set(suid, su);
        em.emit('user-joined', su);
      }
      if (svTrack && su.videoTrack?.getMediaStreamTrack?.() !== svTrack) {
        su.videoTrack?.close();
        su.videoTrack = new WebRtcVideoTrack(svTrack, false);
        su.hasVideo = true;
        em.emit('user-published', su, 'video');
      }
      if (saTrack && su.audioTrack?.getMediaStreamTrack?.() !== saTrack) {
        su.audioTrack?.close();
        su.audioTrack = new WebRtcAudioTrack(saTrack, false);
        su.hasAudio = true;
        em.emit('user-published', su, 'audio');
      }
    }
  }

  function handleSignal(fromUid, signal) {
    if (closed || isScreenClient || fromUid === myUid) return;
    // Ignore late in-flight signals from departed peers so we never recreate a zombie RTCPeerConnection.
    if (!peerMeta.has(fromUid) && !remoteMap.has(fromUid)) return;
    const entry = ensurePeerConn(fromUid);
    entry.sigQueue = entry.sigQueue.then(async () => {
      if (closed || pcs.get(fromUid) !== entry) return;
      const pc = entry.pc;
      const polite = myUid < fromUid;

      try {
        const refreshReceivingSlots = (targetEntry) => {
          const tPc = targetEntry?.pc;
          if (!tPc || closed) return;
          for (const tr of tPc.getTransceivers()) {
            const dir = tr.currentDirection || tr.direction;
            if (dir !== 'recvonly' && dir !== 'sendrecv') continue;
            const slot = tr.mid ? targetEntry.remoteMids[tr.mid] : null;
            const rxTrack = tr.receiver?.track;
            if (slot && rxTrack && rxTrack.readyState !== 'ended') {
              // Respect retiredTrackIds for unsubscribed screen tracks so partial SDP does not resurrect them.
              if ((slot === 'screenVideo' || slot === 'screenAudio') && targetEntry.retiredTrackIds.has(rxTrack.id)) {
                continue;
              }
              if (slot === 'mic') targetEntry.retiredTrackIds.delete(rxTrack.id);
              targetEntry.slotTracks.set(slot, rxTrack);
              if (!incomingTracks.has(fromUid)) incomingTracks.set(fromUid, new Map());
              incomingTracks.get(fromUid).set(rxTrack.id, rxTrack);
            }
          }
          attachIncomingToUsers(fromUid);
        };
        if (signal.type === 'sub' || signal.type === 'unsub') {
          const kind = signal.kind === 'audio' ? 'audio' : 'video';
          const slot = kind === 'video' ? 'screenVideo' : 'screenAudio';
          let set = peerScreenSubs.get(fromUid);
          if (!set) { set = new Set(); peerScreenSubs.set(fromUid, set); }
          if (signal.type === 'sub') {
            set.add(kind);
            const pub = localPub[slot];
            if (pub?.wrap) {
              if (!entry.senders.has(slot)) {
                const mt = pub.wrap.getMediaStreamTrack();
                const sender = pc.addTrack(mt, new MediaStream([mt]));
                entry.senders.set(slot, sender);
                if (pub.wrap.trackMediaType === 'video') {
                  applyPreferredVideoCodec(pc, sender, getPreferredCodec?.() || 'h264');
                  pub.wrap._bindSender?.(sender);
                  if (pub.wrap._encoderConfig) applySenderBitrate(sender, pub.wrap._encoderConfig);
                }
              } else if (pub.wrap.trackMediaType === 'video' && pub.wrap._encoderConfig) {
                applySenderBitrate(entry.senders.get(slot), pub.wrap._encoderConfig);
              }
              negotiatePeer(fromUid, entry);
            }
          } else {
            set.delete(kind);
            const old = entry.senders.get(slot);
            if (old) {
              if (slot === 'screenVideo') localPub.screenVideo?.wrap?._unbindSender?.(old);
              try { pc.removeTrack(old); } catch {}
              entry.senders.delete(slot);
              negotiatePeer(fromUid, entry);
            }
          }
          return;
        }
        if (signal.type === 'sdp' && signal.description) {
          const desc = signal.description;
          const offerCollision = desc.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
          if (!polite && offerCollision) return;
          if (desc.type === 'answer') {
            clearTimeout(entry.offerTimer);
            entry.offerTimer = null;
          }
          if (signal.mids && typeof signal.mids === 'object') {
            // Replace active mid->slot map cleanly so reused mids never collide with stale slots.
            entry.remoteMids = { ...signal.mids };
          }
          if (polite && offerCollision && pc.signalingState !== 'stable') {
            await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
            clearTimeout(entry.offerTimer);
            entry.offerTimer = null;
            if (Object.keys(localPub).length > 0) entry.needsNegotiation = true;
          }
          try {
            const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
            await pc.setRemoteDescription(modDesc);
          } catch (sdpErr) {
            // Peer recreated its RTCPeerConnection after a WS reconnect; recreate ours cleanly and retry.
            if (desc.type === 'offer' && pcs.get(fromUid) === entry) {
              clearEntryTimers(entry);
              unbindEntryVideoSenders(entry);
              try { entry.pc.close(); } catch {}
              pcs.delete(fromUid);
              peerSamplers.delete(fromUid);
              incomingTracks.delete(fromUid);
              const fresh = ensurePeerConn(fromUid);
              const carryIce = entry.pendingIce.splice(0);
              fresh.sigQueue = fresh.sigQueue.then(async () => {
                if (closed || pcs.get(fromUid) !== fresh) return;
                try {
                  if (signal.mids && typeof signal.mids === 'object') fresh.remoteMids = { ...signal.mids };
                  const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
                  await fresh.pc.setRemoteDescription(modDesc);
                  while (carryIce.length) {
                    const cand = carryIce.shift();
                    await fresh.pc.addIceCandidate(cand).catch(() => {});
                  }
                  const ans = await fresh.pc.createAnswer();
                  const ansSdp = preferStereoOpus(ans.sdp);
                  await fresh.pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
                  sendWs({
                    type: 'rtc-signal',
                    toUid: fromUid,
                    signal: { type: 'sdp', description: fresh.pc.localDescription, mids: collectMids(fresh) },
                  });
                  refreshReceivingSlots(fresh);
                  // Re-request any active screen subscriptions from this peer after recreating PC.
                  const mySubs = wantedSubs.get(fromUid);
                  if (mySubs?.size) {
                    for (const kind of mySubs) {
                      sendWs({ type: 'rtc-signal', toUid: fromUid, signal: { type: 'sub', kind } });
                    }
                  }
                  if (fresh.senders.size > 0) negotiatePeer(fromUid, fresh);
                } catch {
                  if (fresh.pc.signalingState !== 'stable') {
                    try { await fresh.pc.setLocalDescription({ type: 'rollback' }); } catch {}
                  }
                }
              });
              return;
            }
            throw sdpErr;
          }
          while (entry.pendingIce.length) {
            const cand = entry.pendingIce.shift();
            await pc.addIceCandidate(cand).catch(() => {});
          }
          if (desc.type === 'offer') {
            try {
              const ans = await pc.createAnswer();
              const ansSdp = preferStereoOpus(ans.sdp);
              await pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
              sendWs({
                type: 'rtc-signal',
                toUid: fromUid,
                signal: { type: 'sdp', description: pc.localDescription, mids: collectMids(entry) },
              });
            } catch {
              if (pc.signalingState !== 'stable') {
                try { await pc.setLocalDescription({ type: 'rollback' }); } catch {}
              }
              return;
            }
          }
          refreshReceivingSlots(entry);
          if (entry.needsNegotiation && pc.signalingState === 'stable') {
            negotiatePeer(fromUid, entry);
          }
        } else if (signal.type === 'ice' && signal.candidate) {
          if (signal.mids && typeof signal.mids === 'object') {
            Object.assign(entry.remoteMids, signal.mids);
          }
          if (!pc.remoteDescription) {
            entry.pendingIce.push(signal.candidate);
          } else {
            await pc.addIceCandidate(signal.candidate).catch(() => {});
          }
        }
      } catch {
        if (pc.signalingState === 'have-remote-offer' || pc.signalingState === 'have-local-offer') {
          try { await pc.setLocalDescription({ type: 'rollback' }); } catch {}
        }
      }
    });
  }

  function syncRemoteUsersFromPeers(peersList) {
    if (isScreenClient || closed) return;
    const nextVoiceUids = new Set();
    const nextScreenUids = new Set();

    for (const p of peersList) {
      const uid = Number(p.uid);
      if (!Number.isFinite(uid) || uid === myUid) continue;
      nextVoiceUids.add(uid);
      peerMeta.set(uid, p);
      const entry = ensurePeerConn(uid);

      let vu = remoteMap.get(uid);
      if (!vu) {
        vu = { uid, hasAudio: false, hasVideo: false, audioTrack: null, videoTrack: null };
        remoteMap.set(uid, vu);
        em.emit('user-joined', vu);
      }
      const micId = p.tracks?.mic?.trackId || '';
      const micReplaced = Boolean(vu._lastMicId && micId && vu._lastMicId !== micId);
      if (micId) {
        // Un-retire mic track ID if peer re-announced the same live mic after a transient WS drop.
        entry.retiredTrackIds.delete(micId);
      }
      if ((vu.hasAudio && !micId) || micReplaced) {
        const oldMicId = vu.audioTrack?.getMediaStreamTrack?.()?.id || vu._lastMicId;
        if (oldMicId && oldMicId !== micId) {
          addRetiredTrackId(entry, oldMicId);
          incomingTracks.get(uid)?.delete(oldMicId);
        }
        vu.hasAudio = false;
        vu.audioTrack?.close();
        vu.audioTrack = null;
        entry.slotTracks.delete('mic');
        if (!micId) em.emit('user-unpublished', vu, 'audio');
      }
      vu._lastMicId = micId;

      const suid = uid + 1;
      const svId = p.tracks?.screenVideo?.trackId || '';
      const saId = p.tracks?.screenAudio?.trackId || '';
      const nowHasSV = Boolean(svId);
      const nowHasSA = Boolean(saId);
      if (nowHasSV || nowHasSA) nextScreenUids.add(suid);
      let su = remoteMap.get(suid);
      if (nowHasSV || nowHasSA) {
        if (!su) {
          su = { uid: suid, hasAudio: false, hasVideo: false, audioTrack: null, videoTrack: null };
          remoteMap.set(suid, su);
          em.emit('user-joined', su);
        }
        const svReplaced = nowHasSV && su.hasVideo && su._lastSvId && su._lastSvId !== svId;
        const saReplaced = nowHasSA && su.hasAudio && su._lastSaId && su._lastSaId !== saId;
        su._lastSvId = svId;
        su._lastSaId = saId;
        if (svReplaced) {
          const oldId = su.videoTrack?.getMediaStreamTrack?.()?.id;
          if (oldId) { addRetiredTrackId(entry, oldId); incomingTracks.get(uid)?.delete(oldId); }
          su.videoTrack?.close();
          su.videoTrack = null;
          entry.slotTracks.delete('screenVideo');
          em.emit('user-published', su, 'video');
        } else if (nowHasSV && !su.hasVideo) {
          su.hasVideo = true;
          em.emit('user-published', su, 'video');
        }
        if (saReplaced) {
          const oldId = su.audioTrack?.getMediaStreamTrack?.()?.id;
          if (oldId) { addRetiredTrackId(entry, oldId); incomingTracks.get(uid)?.delete(oldId); }
          su.audioTrack?.close();
          su.audioTrack = null;
          entry.slotTracks.delete('screenAudio');
          em.emit('user-published', su, 'audio');
        } else if (nowHasSA && !su.hasAudio) {
          su.hasAudio = true;
          em.emit('user-published', su, 'audio');
        }
      }
      if (su) {
        if (su.hasVideo && !nowHasSV) {
          const oldId = su.videoTrack?.getMediaStreamTrack?.()?.id;
          if (oldId) {
            addRetiredTrackId(entry, oldId);
            incomingTracks.get(uid)?.delete(oldId);
          }
          su.hasVideo = false;
          su.videoTrack?.close();
          su.videoTrack = null;
          entry.slotTracks.delete('screenVideo');
          em.emit('user-unpublished', su, 'video');
        }
        if (su.hasAudio && !nowHasSA) {
          const oldId = su.audioTrack?.getMediaStreamTrack?.()?.id;
          if (oldId) {
            addRetiredTrackId(entry, oldId);
            incomingTracks.get(uid)?.delete(oldId);
          }
          su.hasAudio = false;
          su.audioTrack?.close();
          su.audioTrack = null;
          entry.slotTracks.delete('screenAudio');
          em.emit('user-unpublished', su, 'audio');
        }
      }
      attachIncomingToUsers(uid);
    }

    let removedPc = false;
    for (const [uid, u] of [...remoteMap.entries()]) {
      const keep = (uid % 2 === 0) ? nextVoiceUids.has(uid) : nextScreenUids.has(uid);
      if (!keep) {
        if (uid % 2 === 1) {
          const base = uid - 1;
          const entry = pcs.get(base);
          const vId = u.videoTrack?.getMediaStreamTrack?.()?.id;
          const aId = u.audioTrack?.getMediaStreamTrack?.()?.id;
          if (vId) { addRetiredTrackId(entry, vId); incomingTracks.get(base)?.delete(vId); }
          if (aId) { addRetiredTrackId(entry, aId); incomingTracks.get(base)?.delete(aId); }
          entry?.slotTracks?.delete('screenVideo');
          entry?.slotTracks?.delete('screenAudio');
        }
        u.audioTrack?.close();
        u.videoTrack?.close();
        remoteMap.delete(uid);
        if (uid % 2 === 0) {
          peerMeta.delete(uid);
          peerScreenSubs.delete(uid);
          wantedSubs.delete(uid);
          incomingTracks.delete(uid);
          peerSamplers.delete(uid);
          const entry = pcs.get(uid);
          if (entry) {
            clearEntryTimers(entry);
            unbindEntryVideoSenders(entry);
            try { entry.pc.close(); } catch {}
            pcs.delete(uid);
            removedPc = true;
          }
        }
        em.emit('user-left', u);
      }
    }
    if (removedPc) updateAggregateConnState();
  }

  let ready = false;
  const earlyMsgs = [];

  const dispatchWsMsg = msg => {
    if (msg?.type === 'rtc-peers' && Array.isArray(msg.peers)) {
      syncRemoteUsersFromPeers(msg.peers);
    } else if (msg?.type === 'rtc-signal' && msg.fromUid && msg.signal) {
      handleSignal(Number(msg.fromUid), msg.signal);
    }
  };

  const client = {
    get connectionState() { return connectionState; },
    get remoteUsers() { return [...remoteMap.values()]; },
    on: (ev, cb) => em.on(ev, cb),
    enableAudioVolumeIndicator() {},
    reannounce() {
      if (!isScreenClient && !closed && ready && myUid) {
        broadcastMyTracks();
        // After a WS reconnect, peers may have torn down our old PC while we kept ours.
        // Force ICE/SDP renegotiation on non-connected PCs and re-send active screen subscriptions.
        for (const [remoteUid, entry] of pcs.entries()) {
          const st = entry.pc?.connectionState;
          const ist = entry.pc?.iceConnectionState;
          if (st !== 'connected' && ist !== 'connected' && ist !== 'completed') {
            negotiatePeer(remoteUid, entry, { iceRestart: true });
          } else if (entry.pc?.signalingState === 'have-local-offer') {
            entry.sigQueue = entry.sigQueue.then(async () => {
              if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'have-local-offer') return;
              try { await entry.pc.setLocalDescription({ type: 'rollback' }); } catch {}
              negotiatePeer(remoteUid, entry, { iceRestart: true });
            });
          }
        }
        for (const [baseUid, kinds] of wantedSubs.entries()) {
          if (!kinds?.size) continue;
          for (const kind of kinds) {
            sendWs({ type: 'rtc-signal', toUid: baseUid, signal: { type: 'sub', kind } });
          }
        }
      }
    },
    handleWsMessage(msg) {
      if (closed) return;
      if (!ready) {
        if (earlyMsgs.length < 64) earlyMsgs.push(msg);
        return;
      }
      dispatchWsMsg(msg);
    },
    async join(_appId, _channel, _token, uid) {
      myUid = Number(uid);
      setConn('CONNECTING');
      iceServers = await fetchIceServers(apiFn, sessionToken);
      iceServersFetchedAt = Date.now();
      if (closed) return myUid;
      ready = true;
      setConn('CONNECTED');
      while (earlyMsgs.length && !closed) {
        dispatchWsMsg(earlyMsgs.shift());
      }
      if (!isScreenClient) {
        sendWs({ type: 'rtc-join', cfSessionId: '', tracks: {} });
      }
      return myUid;
    },
    recoverConnection() {
      if (closed || isScreenClient || !ready) return;
      for (const entry of pcs.values()) {
        const st = entry.pc?.connectionState;
        const ist = entry.pc?.iceConnectionState;
        if (st !== 'connected' && ist !== 'connected' && ist !== 'completed') {
          entry.triggerIceRestart?.(true);
        }
      }
    },
    _publishSlot(slot, wrap) {
      const mTrack = wrap.getMediaStreamTrack();
      localPub[slot] = { wrap, trackId: mTrack.id };
      for (const [remoteUid, entry] of pcs.entries()) {
        if (slot === 'screenVideo' && !peerScreenSubs.get(remoteUid)?.has('video')) continue;
        if (slot === 'screenAudio' && !peerScreenSubs.get(remoteUid)?.has('audio')) continue;
        const old = entry.senders.get(slot);
        if (old) { try { entry.pc.removeTrack(old); } catch {} }
        const sender = entry.pc.addTrack(mTrack, new MediaStream([mTrack]));
        entry.senders.set(slot, sender);
        if (wrap.trackMediaType === 'video') {
          applyPreferredVideoCodec(entry.pc, sender, getPreferredCodec?.() || 'h264');
          wrap._bindSender?.(sender);
          if (wrap._encoderConfig) applySenderBitrate(sender, wrap._encoderConfig);
        }
      }
      broadcastMyTracks();
    },
    _unpublishSlot(slot) {
      const oldPub = localPub[slot];
      delete localPub[slot];
      if (slot === 'screenVideo' || slot === 'screenAudio') {
        const subKind = slot === 'screenVideo' ? 'video' : 'audio';
        for (const set of peerScreenSubs.values()) set.delete(subKind);
      }
      for (const entry of pcs.values()) {
        const old = entry.senders.get(slot);
        if (old) {
          if (slot === 'screenVideo') oldPub?.wrap?._unbindSender?.(old);
          try { entry.pc.removeTrack(old); } catch {}
          entry.senders.delete(slot);
        }
      }
      broadcastMyTracks();
    },
    async publish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      const host = isScreenClient && client._mainClient ? client._mainClient : client;
      for (const wrap of arr) {
        if (!wrap) continue;
        const slot = isScreenClient ? (wrap.trackMediaType === 'video' ? 'screenVideo' : 'screenAudio') : 'mic';
        host._publishSlot(slot, wrap);
      }
    },
    async unpublish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      const host = isScreenClient && client._mainClient ? client._mainClient : client;
      for (const wrap of arr) {
        if (!wrap) continue;
        const slot = isScreenClient ? (wrap.trackMediaType === 'video' ? 'screenVideo' : 'screenAudio') : 'mic';
        host._unpublishSlot(slot);
      }
    },
    async replaceMicTrack(newWrap) {
      if (isScreenClient || closed || !newWrap) return false;
      const mTrack = newWrap.getMediaStreamTrack?.();
      if (!mTrack) return false;
      const prevTrackId = localPub.mic?.trackId || '';
      let replacedAny = false;
      let addedNewSender = false;
      for (const [remoteUid, entry] of pcs.entries()) {
        if (!entry.pc || entry.pc.signalingState === 'closed') continue;
        const sender = entry.senders.get('mic');
        if (sender) {
          try {
            await sender.replaceTrack(mTrack);
            replacedAny = true;
          } catch {}
        } else {
          try {
            const added = entry.pc.addTrack(mTrack, new MediaStream([mTrack]));
            entry.senders.set('mic', added);
            negotiatePeer(remoteUid, entry);
            addedNewSender = true;
            replacedAny = true;
          } catch {}
        }
      }
      // In-place sender.replaceTrack does NOT change remote receiver.track.id, so keep prevTrackId when all peers replaced in-place.
      const effectiveTrackId = (!addedNewSender && prevTrackId && pcs.size > 0) ? prevTrackId : mTrack.id;
      localPub.mic = { wrap: newWrap, trackId: effectiveTrackId };
      if (replacedAny || pcs.size === 0) {
        if (addedNewSender || !prevTrackId) broadcastMyTracks();
        return true;
      }
      return false;
    },
    async subscribe(user, kind) {
      const uid = Number(user.uid);
      const base = uid - (uid % 2);
      if (uid % 2 === 1 && (kind === 'video' || kind === 'audio')) {
        let wset = wantedSubs.get(base);
        if (!wset) { wset = new Set(); wantedSubs.set(base, wset); }
        wset.add(kind);
        const entry = pcs.get(base);
        const pm = peerMeta.get(base);
        const targetId = kind === 'video' ? pm?.tracks?.screenVideo?.trackId : pm?.tracks?.screenAudio?.trackId;
        if (entry && targetId) entry.retiredTrackIds.delete(targetId);
        sendWs({ type: 'rtc-signal', toUid: base, signal: { type: 'sub', kind } });
      }
      attachIncomingToUsers(base);
    },
    async unsubscribe(user, kind) {
      const uid = Number(user.uid);
      const base = uid - (uid % 2);
      const oldTrackId = (kind === 'video' ? user.videoTrack : user.audioTrack)?.getMediaStreamTrack?.()?.id || '';
      if (kind === 'video') {
        user.videoTrack?.close();
        user.videoTrack = null;
      } else {
        user.audioTrack?.close();
        user.audioTrack = null;
      }
      if (uid % 2 === 1 && (kind === 'video' || kind === 'audio')) {
        const wset = wantedSubs.get(base);
        if (wset) {
          wset.delete(kind);
          if (!wset.size) wantedSubs.delete(base);
        }
        const slot = kind === 'video' ? 'screenVideo' : 'screenAudio';
        const entry = pcs.get(base);
        entry?.slotTracks?.delete(slot);
        if (oldTrackId) {
          addRetiredTrackId(entry, oldTrackId);
          incomingTracks.get(base)?.delete(oldTrackId);
        }
        sendWs({ type: 'rtc-signal', toUid: base, signal: { type: 'unsub', kind } });
      }
    },
    async leave() {
      closed = true;
      client._clearRecoveryTimers?.();
      if (isScreenClient && client._mainClient) {
        client._mainClient._unpublishSlot('screenVideo');
        client._mainClient._unpublishSlot('screenAudio');
        setConn('DISCONNECTED');
        return;
      }
      for (const u of remoteMap.values()) {
        u.audioTrack?.close();
        u.videoTrack?.close();
      }
      remoteMap.clear();
      for (const entry of pcs.values()) {
        clearEntryTimers(entry);
        unbindEntryVideoSenders(entry);
        try { entry.pc.close(); } catch {}
      }
      pcs.clear();
      peerScreenSubs.clear();
      peerMeta.clear();
      for (const k of Object.keys(localPub)) delete localPub[k];
      earlyMsgs.length = 0;
      peerSamplers.clear();
      incomingTracks.clear();
      setConn('DISCONNECTED');
    },
    refreshStats(watchingUid) {
      const wUid = Number(watchingUid) || 0;
      const base = wUid ? wUid - (wUid % 2) : 0;
      let targetPeer = base && pcs.has(base) ? base : null;
      if (!targetPeer) {
        for (const [uid, subs] of peerScreenSubs.entries()) {
          if (subs?.has('video') && pcs.has(uid)) { targetPeer = uid; break; }
        }
      }
      if (!targetPeer) targetPeer = pcs.keys().next().value;
      if (!targetPeer) return;
      const pc = pcs.get(targetPeer)?.pc;
      if (!peerSamplers.has(targetPeer)) peerSamplers.set(targetPeer, makeStatsSampler());
      const rxUser = wUid ? remoteMap.get(wUid) : null;
      const rxId = rxUser?.videoTrack?.getMediaStreamTrack()?.id || '';
      const txId = localPub.screenVideo?.wrap?.getMediaStreamTrack()?.id || '';
      peerSamplers.get(targetPeer)(pc, rxId, txId).then(res => {
        if (res) cachedStats = { ...res, rxUid: wUid };
      });
    },
    getRemoteVideoStats() {
      return cachedStats.rxUid ? { [cachedStats.rxUid]: cachedStats.remote } : {};
    },
    getRemoteAudioStats() { return {}; },
    getLocalVideoStats() {
      if (isScreenClient && client._mainClient) return client._mainClient.getLocalVideoStats();
      return cachedStats.local;
    },
    getRTCStats() { return { RTT: cachedStats.rttMs }; },
  };
  return client;
}
