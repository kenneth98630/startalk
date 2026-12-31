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
  if (!ctx || !mediaTrack) return { ctx: null, read: () => 0, dispose: () => {} };
  try {
    const stream = new MediaStream([mediaTrack]);
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.35;
    src.connect(analyser);
    const buf = new Uint8Array(analyser.fftSize);
    return {
      ctx,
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
    return { ctx: null, read: () => 0, dispose: () => {} };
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
    // Raw input, loopback and screen tracks do not need a second analyser.
    // Allocate only when the speaking detector actually reads this track.
    this._meter = null;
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
  releaseLevelMeter() {
    this._meter?.dispose();
    this._meter = null;
  }
  getVolumeLevel() {
    if (this.muted) return 0;
    if (this._meter && (!sharedMeterCtx || this._meter.ctx !== sharedMeterCtx || sharedMeterCtx.state === 'closed')) {
      try { this._meter.dispose(); } catch {}
      this._meter = null;
    }
    if (!this._meter && (this._isLocal || this.isPlaying)) {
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
    if (this._audioEl && typeof this._audioEl.setSinkId === 'function' && this._audioEl.sinkId !== this._sinkId) {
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
    this.releaseLevelMeter();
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

function screenContentHint(mode, frameRate) {
  const fps = frameRate?.ideal ?? frameRate?.max ?? frameRate;
  return mode === 'motion' || fps >= 45 ? 'motion' : 'detail';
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
    this._pressure = new WeakMap();
    this._reconfiguring = false;
    this._idleSince = null;
    this._idleUnsupported = false;
    this._captureRestore = null;
    this._captureChange = null;
    this._closed = false;
    this._onEnded = () => {
      for (const cb of this._endedCbs) { try { cb(); } catch {} }
    };
    mediaTrack.addEventListener('ended', this._onEnded);
  }
  get hasVideoSenders() { return this._senders.size > 0; }
  _bindSender(sender) {
    if (!sender) return;
    this._senders.add(sender);
    // The first real subscriber wakes capture immediately, including during
    // negotiation. Watcher badges can lag and do not describe multi-view.
    this.setIdleCapture(false);
  }

  // Only the P2P game-mode caller can request idle capture. Use its existing
  // room timer for the grace period, never disable or replace the live track.
  setIdleCapture(allowed, now = Date.now()) {
    const track = this._track;
    if (!this._isLocal || this._closed || track?.readyState === 'ended' ||
        !track?.applyConstraints || !track.getConstraints) return;
    if (!allowed || this.hasVideoSenders) this._idleSince = null;
    else this._idleSince ??= now;
    if (this._captureChange || this._reconfiguring) return this._captureChange;
    const idle = this._idleSince !== null && now - this._idleSince >= 5000;
    if (idle === Boolean(this._captureRestore) || (idle && this._idleUnsupported)) return;
    this._captureChange = this._applyCaptureRate(idle).finally(() => {
      this._captureChange = null;
      // A viewer or focus event may have arrived during applyConstraints.
      if (idle && this._captureRestore && this._idleSince === null) return this.setIdleCapture(false);
    });
    return this._captureChange;
  }

  async _applyCaptureRate(idle) {
    const track = this._track;
    try {
      if (idle) {
        const live = track.getConstraints();
        const wanted = this._encoderConfig?.frameRate;
        if (!live.frameRate && !wanted) return;
        const restore = live.frameRate ? live : { ...live, frameRate: wanted };
        await track.applyConstraints({ ...live, frameRate: { ideal: 5, max: 5 } });
        this._captureRestore = restore;
      } else {
        await track.applyConstraints(this._captureRestore);
        this._captureRestore = null;
      }
    } catch {
      // Ignore unsupported caps for the rest of this share. If restoring a
      // previous constraint fails, try the active preset and retry on a tick.
      this._idleUnsupported = true;
      if (idle || this._closed || track.readyState === 'ended') return;
      const cfg = this._encoderConfig;
      if (!cfg?.frameRate) return;
      try {
        await track.applyConstraints({ width: cfg.width, height: cfg.height, frameRate: cfg.frameRate });
        this._captureRestore = null;
      } catch {}
    }
  }
  _unbindSender(sender) {
    if (sender) {
      this._senders.delete(sender);
      this._pressure.delete(sender);
    }
  }
  async adaptSender(sender, sample) {
    const cfg = this._encoderConfig;
    if (!cfg?.adaptive || this._reconfiguring || !this._senders.has(sender)) return;
    let state = this._pressure.get(sender);
    if (!state) {
      state = { step: 0, bad: 0, good: 0 };
      this._pressure.set(sender, state);
    }
    if (state.pending) return;
    const next = nextSendStep(state, sample);
    if (next === state.step) return;
    state.pending = applySenderBitrate(sender, cfg, next);
    try {
      await state.pending;
      state.step = next;
    } catch {
      // A pending negotiation can invalidate RTP parameters. Retry on fresh samples.
    } finally {
      state.pending = null;
    }
  }
  getMediaStreamTrack() { return this._track; }
  on(ev, cb) {
    if (ev === 'track-ended' && typeof cb === 'function') this._endedCbs.push(cb);
  }
  async setEncoderConfiguration(cfg) {
    if (!this._track || !cfg || this._track.readyState === 'ended' || this._reconfiguring) {
      throw new Error('screen unavailable or busy');
    }
    const prev = this._encoderConfig;
    let previousConstraints;
    this._reconfiguring = true;
    const w = cfg.width?.ideal || cfg.width;
    const h = cfg.height?.ideal || cfg.height;
    const fps = cfg.frameRate?.ideal || cfg.frameRate;
    try {
      if (this._captureChange) await this._captureChange;
      previousConstraints = this._track.getConstraints?.();
      await Promise.allSettled([...this._senders].map(s => this._pressure.get(s)?.pending));
      if (w && h && this._track.applyConstraints) {
        await this._track.applyConstraints({
          width: { ideal: w, max: w }, height: { ideal: h, max: h },
          frameRate: fps ? { ideal: fps, max: fps } : undefined,
        });
      }
      const senders = [...this._senders];
      const results = await Promise.allSettled(senders.map(sender => applySenderBitrate(sender, cfg)));
      const failed = results.find((r, i) => r.status === 'rejected' && this._senders.has(senders[i]));
      if (failed) throw failed.reason;
      this._encoderConfig = cfg;
      this._captureRestore = null;
      this._idleSince = null;
      this._pressure = new WeakMap();
      for (const sender of this._senders) {
        if (!senders.includes(sender)) applySenderBitrate(sender, cfg).catch(() => {});
      }
    } catch (err) {
      if (previousConstraints) {
        try { await this._track.applyConstraints(previousConstraints); } catch {}
      }
      if (prev) await Promise.allSettled([...this._senders].map(sender =>
        applySenderBitrate(sender, prev, this._pressure.get(sender)?.step || 0)));
      throw err;
    } finally {
      this._reconfiguring = false;
      if (this._captureRestore && this._idleSince === null) this.setIdleCapture(false);
    }
  }
  async setOptimizationMode(mode) {
    try {
      if ('contentHint' in this._track) {
        this._track.contentHint = screenContentHint(mode, this._encoderConfig?.frameRate);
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
    this._closed = true;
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
    if (!wantAudio || err?.name === 'NotAllowedError' || (err?.name === 'AbortError' && !/audio source/i.test(err.message))) throw err;
    audioFailReason = err?.message || err?.name || 'audio-error';
    console.warn('[StarTalk] display audio capture failed, falling back to video-only:', audioFailReason);
    if (isElectron) {
      // Electron consumes the selection on the first attempt. Re-arm only that source.
      if (opts.prepareVideoOnly && !await opts.prepareVideoOnly()) throw err;
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    } else {
      throw err;
    }
  }
  try {
    return await wrapCapturedStream();
  } catch (err) {
    for (const tr of stream.getTracks()) { try { tr.stop(); } catch {} }
    throw err;
  }

  async function wrapCapturedStream() {
    const vTrack = stream.getVideoTracks()[0];
    if (!vTrack || vTrack.readyState === 'ended') throw new Error('Screen capture ended');
    if (!wantAudio) for (const tr of stream.getAudioTracks()) tr.stop();
    if (isElectron && vTrack?.applyConstraints) {
      await vTrack.applyConstraints(videoCfg).catch(() => {});
    }
    if (vTrack && 'contentHint' in vTrack) {
      // 60 FPS presets are gaming/high-motion shares; 'detail' forces Chromium's heavy static-text encoder mode and hurts FPS.
      vTrack.contentHint = screenContentHint(opts.optimizationMode, fps);
    }
    const video = new WebRtcVideoTrack(vTrack, true, enc);
    const aTrack = wantAudio && stream.getAudioTracks()[0];
    if (aTrack) {
      if (!isElectron && aTrack.applyConstraints) {
        await aTrack.applyConstraints(audioCfg).catch(() => {});
      }
      return [video, new WebRtcAudioTrack(aTrack, true)];
    }
    if (wantAudio) video._audioFailReason = audioFailReason || 'no-audio-track';
    return video;
  }
}

const DEFAULT_STUN_SERVERS = [
  { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.qq.com:3478'] },
];

function iceListHasTurn(list) {
  if (!Array.isArray(list)) return false;
  return list.some(s => {
    if (!s || !s.username || !s.credential) return false;
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    return urls.some(u => typeof u === 'string' && /^turns?:/i.test(u));
  });
}

function parseCandidateType(cand) {
  const s = typeof cand === 'string' ? cand : String(cand?.candidate || '');
  const m = s.match(/\btyp\s+(host|srflx|prflx|relay)\b/i);
  return m ? m[1].toLowerCase() : '';
}

async function fetchIceServersMeta(apiFn, sessionToken) {
  try {
    const res = await apiFn('rtc/ice', {}, sessionToken);
    const raw = res?.iceServers;
    const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? [raw] : []);
    if (list.length) {
      return {
        servers: list,
        turnStatus: String(res?.turnStatus || (iceListHasTurn(list) ? 'ok' : 'none')),
      };
    }
  } catch {}
  return { servers: DEFAULT_STUN_SERVERS, turnStatus: 'fetch_err' };
}

async function fetchIceServers(apiFn, sessionToken) {
  return (await fetchIceServersMeta(apiFn, sessionToken)).servers;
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

// Per outgoing connection. Two poor reports reduce video, six clean ones
// restore a single step. Silence, missing data and RTT alone are not congestion.
function nextSendStep(state, sample) {
  if (!sample?.active) {
    state.bad = state.good = 0;
    return state.step;
  }
  const poor = sample.loss >= 0.05 || sample.reason === 'bandwidth' || sample.reason === 'cpu';
  const clean = (sample.loss == null || sample.loss < 0.015) &&
    (sample.reason === 'none' || (!sample.reason && Number.isFinite(sample.loss)));
  state.bad = poor ? state.bad + 1 : 0;
  state.good = clean ? state.good + 1 : 0;
  if (state.bad < 2 && state.good < 6) return state.step;
  state.bad = state.good = 0;
  return Math.max(0, Math.min(2, state.step + (poor ? 1 : -1)));
}

async function applySenderBitrate(sender, cfg, step = 0) {
  if (!sender || !cfg?.bitrateMax) return;
  const params = sender.getParameters();
  if (!params.encodings?.length) throw new Error('sender encodings not ready');
  const enc = params.encodings[0];
  const fps = cfg.frameRate?.ideal || cfg.frameRate;
  enc.maxBitrate = Math.round(cfg.bitrateMax * 1000 * [1, 0.60, 0.32][step]);
  if (fps) enc.maxFramerate = Math.min(fps, [Infinity, 30, 20][step]);
  const height = cfg.height?.ideal || cfg.height;
  if (step || enc.scaleResolutionDownBy > 1) {
    enc.scaleResolutionDownBy = step && height ? Math.max(1, height / (step === 1 ? 720 : 480)) : 1;
  }
  params.degradationPreference = cfg.mode === 'detail' && !step ? 'maintain-resolution'
    : cfg.mode === 'motion' || step ? 'maintain-framerate' : 'balanced';
  await sender.setParameters(params);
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
  let lastFeedbackTime;
  let lastVideoPackets = 0;
  let previousAudio = new Map();
  return async function samplePc(pc, rxVideoTrackId, txVideoTrackId, voiceIds = new Map()) {
    if (!pc || pc.connectionState === 'closed') return null;
    try {
      const report = await pc.getStats();
      const now = Date.now();
      const dt = prevTs ? Math.max(0.5, (now - prevTs) / 1000) : 2;
      let rttMs = null;
      let selectedPair = null;
      let activePair = null;
      const audio = {};
      const nextAudio = new Map();
      const packets = s => ({ lost: Math.max(0, s.packetsLost || 0), received: s.packetsReceived || 0 });
      let rx = null;
      let tx = null;
      const mediaSources = new Map();
      const localCands = new Map();
      const remoteCands = new Map();
      report.forEach(s => {
        if (s.type === 'transport' && s.selectedCandidatePairId) selectedPair = s.selectedCandidatePairId;
        if (s.type === 'media-source' && s.kind === 'video') {
          mediaSources.set(s.id, s.trackIdentifier || '');
        }
        if (s.type === 'local-candidate') localCands.set(s.id, s);
        if (s.type === 'remote-candidate') remoteCands.set(s.id, s);
      });
      report.forEach(s => {
        if (s.type === 'inbound-rtp' && s.kind === 'audio' && voiceIds.has(s.trackIdentifier)) {
          const uid = voiceIds.get(s.trackIdentifier);
          const cur = packets(s);
          const prev = previousAudio.get(s.id);
          nextAudio.set(s.id, cur);
          const lost = prev ? Math.max(0, cur.lost - prev.lost) : 0;
          const total = prev ? cur.received - prev.received + lost : 0;
          audio[uid] = {
            packetsReceived: cur.received, streamId: s.id, measuredAt: Date.now(),
            jitterMs: cur.received > 0 && Number.isFinite(s.jitter) ? Math.round(s.jitter * 1000) : null,
            lossPercent: total > 0 ? lost * 100 / total : null,
            // WebRTC concealment is not the same metric as Agora freeze time.
            concealedSamples: s.concealedSamples,
          };
        }
        if (s.type === 'candidate-pair' && s.state === 'succeeded' &&
            (selectedPair ? s.id === selectedPair : s.nominated || rttMs === null) &&
            Number.isFinite(s.currentRoundTripTime)) {
          rttMs = Math.round(s.currentRoundTripTime * 1000);
          activePair = s;
        }
        if (s.type === 'inbound-rtp' && s.kind === 'video') {
          if (rxVideoTrackId && s.trackIdentifier === rxVideoTrackId) rx = s;
        }
        if (s.type === 'outbound-rtp' && s.kind === 'video') {
          const srcTrackId = s.mediaSourceId ? mediaSources.get(s.mediaSourceId) : '';
          if (txVideoTrackId && (srcTrackId === txVideoTrackId || (!srcTrackId && (!tx || s.bytesSent > tx.bytesSent)))) tx = s;
        }
      });
      previousAudio = nextAudio;
      const relayed = Boolean(activePair && (
        localCands.get(activePair.localCandidateId)?.candidateType === 'relay' ||
        remoteCands.get(activePair.remoteCandidateId)?.candidateType === 'relay'
      ));
      const out = { rttMs, relayed, remote: {}, local: {}, audio };
      if (rx) {
        const curRxId = rx.id || rx.trackIdentifier || rxVideoTrackId || '';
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
        const feedback = tx.remoteId && report.get(tx.remoteId);
        const fresh = feedback && (feedback.reportsReceived ?? feedback.timestamp) !== lastFeedbackTime;
        out.pressure = {
          active: sameTx && tx.bytesSent > prevTxBytes && tx.packetsSent !== lastVideoPackets,
          reason: tx.qualityLimitationReason,
          loss: fresh && Number.isFinite(feedback.fractionLost) ? feedback.fractionLost : null,
        };
        lastFeedbackTime = feedback?.reportsReceived ?? feedback?.timestamp;
        lastVideoPackets = tx.packetsSent;
        prevTxBytes = tx.bytesSent || 0;
        prevTxId = curTxId;
        out.local = {
          sendResolutionWidth: tx.frameWidth || undefined,
          sendResolutionHeight: tx.frameHeight || undefined,
          sendFrameRate: Number.isFinite(tx.framesPerSecond) ? Math.round(tx.framesPerSecond) : undefined,
          sendBitrate: bps > 0 ? bps : undefined,
        };
      }
      if (!rx) prevRxId = null;
      if (!tx) prevTxId = null;
      prevTs = now;
      return out;
    } catch {
      return null;
    }
  };
}

function voiceTrackIds(users) {
  const ids = new Map();
  for (const [uid, user] of users) {
    if (Number(uid) % 2 !== 0) continue;
    const id = user.audioTrack?.getMediaStreamTrack?.()?.id;
    if (id) ids.set(id, Number(uid));
  }
  return ids;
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
  const ownedScreenWraps = new Set();
  const peerMeta = new Map();
  const remoteMap = new Map();
  const pulled = new Map();
  // Offers are serialized. Only one remote pull can be negotiating or waiting.
  let pendingPull = null;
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

  function sameSource(a, b) {
    return a?.sessionId === b?.sessionId && a?.trackName === b?.trackName;
  }

  async function closeRemoteMid(mid) {
    if (mid == null || closed || !pc) return;
    try { await cfCall('tracksClose', { tracks: [{ mid }], force: true }); } catch {}
  }

  function waitForReceiver(pull) {
    // ontrack can fire during setRemoteDescription or not fire at all on a recycled mid.
    const tr = pc.getTransceivers().find(t => t.mid === pull.mid);
    const track = tr?.receiver?.track || pull.track;
    if (track && track.readyState !== 'ended') return Promise.resolve(track);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('media track timeout')), 8000);
      pull.finish = track => {
        clearTimeout(timer);
        resolve(track);
      };
    });
  }

  function dropPulled(key) {
    if (pendingPull?.key === key) {
      pendingPull.cancelled = true;
      pendingPull.finish?.(null);
    }
    const sub = pulled.get(key);
    if (!sub) return;
    pulled.delete(key);
    sub.wrapper?.close();
    serial(() => closeRemoteMid(sub.mid));
  }

  function syncRemoteUsersFromPeers(peersList) {
    if (isScreenClient || closed) return;
    const nextVoiceUids = new Set();
    const nextScreenUids = new Set();

    for (const p of peersList) {
      const uid = Number(p.uid);
      if (!Number.isFinite(uid) || uid === myUid) continue;
      nextVoiceUids.add(uid);
      const prev = peerMeta.get(uid)?.tracks;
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
      vu.hasAudio = nowHasAudio;
      if (isNewVoice) em.emit('user-joined', vu);
      if (nowHasAudio && hadAudio && !sameSource(prev?.mic, p.tracks?.mic)) {
        dropPulled(`${uid}:audio`);
        vu.audioTrack = null;
        em.emit('user-published', vu, 'audio');
      } else if (!hadAudio && nowHasAudio) {
        em.emit('user-published', vu, 'audio');
      } else if (hadAudio && !nowHasAudio) {
        dropPulled(`${uid}:audio`);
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
        su.hasVideo = nowHasSV;
        su.hasAudio = nowHasSA;
        if (isNewScreen) em.emit('user-joined', su);
        if (nowHasSV && hadSV && !sameSource(prev?.screenVideo, p.tracks?.screenVideo)) {
          dropPulled(`${suid}:video`);
          su.videoTrack = null;
          em.emit('user-published', su, 'video');
        } else if (!hadSV && nowHasSV) {
          em.emit('user-published', su, 'video');
        } else if (hadSV && !nowHasSV) {
          dropPulled(`${suid}:video`);
          su.videoTrack = null;
          em.emit('user-unpublished', su, 'video');
        }
        if (nowHasSA && hadSA && !sameSource(prev?.screenAudio, p.tracks?.screenAudio)) {
          dropPulled(`${suid}:audio`);
          su.audioTrack = null;
          em.emit('user-published', su, 'audio');
        } else if (!hadSA && nowHasSA) {
          em.emit('user-published', su, 'audio');
        } else if (hadSA && !nowHasSA) {
          dropPulled(`${suid}:audio`);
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
        u.audioTrack = u.videoTrack = null;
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
        if (!msg.staleSessionId || msg.staleSessionId === sfuSessionId) em.emit('sfu-session-reset');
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
      let restartInFlight = null;
      const runIceRestart = (forceRefreshIce = false, repairLive = false) => {
        if (restartInFlight) return restartInFlight;
        const skipRestart = () => !pc || closed || (!repairLive && pc.connectionState === 'connected');
        if (skipRestart() || !sfuSessionId) return;
        restartInFlight = serial(async () => {
          if (skipRestart()) return;
          try {
            if (forceRefreshIce || (Date.now() - iceServersFetchedAt > 30 * 60 * 1000)) {
              const freshIce = await fetchIceServers(apiFn, sessionToken);
              if (!closed && pc && freshIce?.length &&
                  (iceListHasTurn(freshIce) || !iceListHasTurn(iceServers) || Date.now() - iceServersFetchedAt >= 23 * 3600000)) {
                iceServers = freshIce;
                iceServersFetchedAt = Date.now();
                try { pc.setConfiguration({ iceServers, bundlePolicy: 'max-bundle' }); } catch {}
              }
            }
            if (skipRestart()) return;
            if (typeof pc.restartIce === 'function') pc.restartIce();
            const iceOffer = await pc.createOffer({ iceRestart: true });
            await pc.setLocalDescription(iceOffer);
            const r = await cfCall('renegotiate', {
              sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
            });
            if (r?.sessionDescription) {
              await pc.setRemoteDescription(new RTCSessionDescription(r.sessionDescription));
              if (pc?.connectionState === 'connected') iceRestartAttempts = 0;
              else scheduleIceRetry();
            } else {
              await rollbackPc();
              throw new Error('renegotiate missing answer');
            }
          } catch {
            await rollbackPc();
            scheduleIceRetry();
          }
        }).catch(() => {}).finally(() => { restartInFlight = null; });
        return restartInFlight;
      };
      function scheduleIceRetry() {
        if (closed || !pc || pc.connectionState === 'connected' || iceRestartTimer) return;
        if (iceRestartAttempts >= 3) { setConn('DISCONNECTED'); return; }
        const delay = 2000 * 2 ** iceRestartAttempts++;
        iceRestartTimer = setTimeout(() => {
          iceRestartTimer = null;
          runIceRestart(true);
        }, delay);
      }
      client._runIceRestart = runIceRestart;
      if (closed) return myUid;
      pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
      pc.ontrack = ev => {
        const mid = ev.transceiver?.mid;
        if (!mid) return;
        if (closed) return;
        const pull = pendingPull;
        if (pull && !pull.cancelled && pull.mid === mid) {
          pull.track = ev.track;
          pull.finish?.(ev.track);
        }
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
      // An elapsed connection wait is not evidence of an established transport.
      if (pc.connectionState === 'connected') setConn('CONNECTED');
      else { setConn('RECONNECTING'); scheduleIceRetry(); }
      sendWs({ type: 'rtc-join', cfSessionId: sfuSessionId, tracks: {} });
      return myUid;
    },
    recoverConnection(repairLive = false) {
      if (closed || isScreenClient || !pc) return;
      if (repairLive || pc.connectionState !== 'connected') {
        return client._runIceRestart?.(true, repairLive);
      }
    },
    async _publishSlots(arr, forScreen = false) {
      return serial(async () => {
        if (!pc || closed) return;
        const added = [];
        let removedOld = false;
        let localOfferApplied = false;
        try {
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
            added.push({ wrap, tr, slot, trackName });
            if (kind === 'video') applyPreferredVideoCodec(pc, tr.sender, getPreferredCodec?.() || 'h264');
          }
          if (!added.length) return;
          const offer = await pc.createOffer();
          const sdp = forScreen ? preferStereoOpus(offer.sdp) : offer.sdp;
          await pc.setLocalDescription({ type: offer.type, sdp });
          localOfferApplied = true;
          const res = await cfCall('tracksNew', {
            sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
            tracks: added.map(a => ({ location: 'local', mid: a.tr.mid, trackName: a.trackName })),
          });
          if (res.sessionDescription) {
            const ansSdp = forScreen ? preferStereoOpus(res.sessionDescription.sdp) : res.sessionDescription.sdp;
            await pc.setRemoteDescription(new RTCSessionDescription({ type: res.sessionDescription.type, sdp: ansSdp }));
          } else {
            throw new Error('sfu missing answer');
          }
        } catch (err) {
          if (localOfferApplied) await rollbackPc();
          for (const a of added) {
            try { a.tr.stop(); } catch {}
          }
          if (removedOld) broadcastMyTracks();
          throw err;
        }
        for (const a of added) {
          if (a.wrap.trackMediaType === 'video') {
            a.wrap._bindSender?.(a.tr.sender);
            if (a.wrap._encoderConfig) applySenderBitrate(a.tr.sender, a.wrap._encoderConfig).catch(() => {});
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
          localPub[c.slot]?.wrap?._unbindSender?.(c.tr.sender);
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
          localPub[c.slot]?.wrap?._unbindSender?.(c.tr.sender);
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
        for (const w of arr) if (w) ownedScreenWraps.add(w);
        return client._mainClient._publishSlots(arr, true);
      }
      return client._publishSlots(arr, false);
    },
    async unpublish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      if (isScreenClient && client._mainClient) {
        for (const w of arr) if (w) ownedScreenWraps.delete(w);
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
        const slot = uid % 2 === 0 ? 'mic' : (kind === 'video' ? 'screenVideo' : 'screenAudio');
        const source = () => peerMeta.get(base)?.tracks?.[slot];
        const trackInfo = source();
        if (remoteMap.get(uid) !== user || !trackInfo?.trackName || !trackInfo.sessionId) return;
        const prop = kind === 'video' ? 'videoTrack' : 'audioTrack';
        const existing = pulled.get(key);
        if (existing && sameSource(existing, trackInfo) && user[prop]) return;
        const pull = { key, cancelled: false, mid: null };
        const current = () => !closed && pc && !pull.cancelled &&
          remoteMap.get(uid) === user && sameSource(trackInfo, source());
        pendingPull = pull;
        try {
          if (existing) {
            pulled.delete(key);
            existing.wrapper?.close();
            user[prop] = null;
            await closeRemoteMid(existing.mid);
            if (!current()) return;
          }
          const res = await cfCall('tracksNew', {
            tracks: [{ location: 'remote', sessionId: trackInfo.sessionId, trackName: trackInfo.trackName }],
          });
          if (closed || !pc) return;
          const tRes = res.tracks?.[0];
          if (tRes?.errorCode || tRes?.errorDescription) {
            throw new Error(tRes.errorDescription || tRes.errorCode);
          }
          const mid = tRes?.mid;
          if (mid == null || mid === '') throw new Error('sfu missing mid');
          pull.mid = mid;
          // Complete the outstanding SDP exchange even if this source disappeared.
          // The next subscription shares this connection and needs a stable signaling state.
          if (res.requiresImmediateRenegotiation && res.sessionDescription) {
            await pc.setRemoteDescription(new RTCSessionDescription(res.sessionDescription));
            if (closed || !pc) return;
            const ans = await pc.createAnswer();
            if (closed || !pc) return;
            const ansSdp = (uid % 2 === 1 && kind === 'audio') ? preferStereoOpus(ans.sdp) : ans.sdp;
            await pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
            if (closed || !pc) return;
            await cfCall('renegotiate', { sessionDescription: { type: 'answer', sdp: pc.localDescription.sdp } });
          }
          if (!current()) return;
          const mTrack = await waitForReceiver(pull);
          if (!current() || !mTrack) return;
          const wrapper = kind === 'video' ? new WebRtcVideoTrack(mTrack, false) : new WebRtcAudioTrack(mTrack, false);
          pulled.set(key, { mid, wrapper, trackName: trackInfo.trackName, sessionId: trackInfo.sessionId });
          user[prop] = wrapper;
          pull.mid = null; // Ownership transferred to pulled.
        } catch (err) {
          await rollbackPc();
          if (current()) throw err;
        } finally {
          pendingPull = null;
          if (pull.mid != null) await closeRemoteMid(pull.mid);
        }
      });
    },
    async unsubscribe(user, kind) {
      return serial(async () => {
        if (closed || remoteMap.get(Number(user.uid)) !== user) return;
        const key = user.uid + ':' + kind;
        const sub = pulled.get(key);
        if (!sub) return;
        pulled.delete(key);
        sub.wrapper?.close();
        if (kind === 'video') user.videoTrack = null;
        else user.audioTrack = null;
        await closeRemoteMid(sub.mid);
      });
    },
    async leave() {
      closed = true;
      client._clearRecoveryTimers?.();
      if (isScreenClient && client._mainClient) {
        if (ownedScreenWraps.size > 0) {
          const wraps = [...ownedScreenWraps];
          ownedScreenWraps.clear();
          await client._mainClient._unpublishWraps(wraps);
        }
        setConn('DISCONNECTED');
        return;
      }
      pendingPull?.finish?.(null);
      pendingPull = null;
      for (const sub of pulled.values()) sub.wrapper?.close();
      pulled.clear();
      peerMeta.clear();
      for (const u of remoteMap.values()) {
        u.audioTrack = null;
        u.videoTrack = null;
      }
      remoteMap.clear();
      const video = localPub.screenVideo;
      if (video?.tr?.sender) video.wrap?._unbindSender?.(video.tr.sender);
      for (const key of Object.keys(localPub)) delete localPub[key];
      client._keepTrack?._cleanup?.();
      client._keepTrack = null;
      try { pc?.close(); } catch {}
      pc = null;
      setConn('DISCONNECTED');
    },
    async refreshStats(watchingUid) {
      if (isScreenClient && client._mainClient) return;
      const rxUser = watchingUid ? remoteMap.get(Number(watchingUid)) : null;
      const rxId = rxUser?.videoTrack?.getMediaStreamTrack()?.id || '';
      const txId = localPub.screenVideo?.wrap?.getMediaStreamTrack()?.id || '';
      const source = localPub.screenVideo;
      const res = await sampler(pc, rxId, txId, voiceTrackIds(remoteMap));
      if (closed || !pc) return;
      cachedStats = res ? { ...res, rxUid: Number(watchingUid) || 0 } : { remote: {}, local: {} };
      if (res?.pressure && source && source === localPub.screenVideo) {
        await source.wrap.adaptSender?.(source.tr.sender, res.pressure);
      }
    },
    getRemoteVideoStats() {
      return cachedStats.rxUid ? { [cachedStats.rxUid]: cachedStats.remote } : {};
    },
    getRemoteAudioStats() { return cachedStats.audio || {}; },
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
  let turnStatus = '';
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

  function transportConnected(pc) {
    const st = pc.connectionState, ice = pc.iceConnectionState;
    const down = s => s === 'failed' || s === 'disconnected' || s === 'closed';
    if (down(st) || down(ice)) return false;
    return st ? st === 'connected' : ice === 'connected' || ice === 'completed';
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
      const connected = transportConnected(entry.pc);
      if (st === 'failed' || st === 'disconnected' || ist === 'failed' || ist === 'disconnected' ||
          (!connected && entry.iceRetryCount > 0)) {
        anyFailedOrDisc = true;
        break;
      }
    }
    setConn(anyFailedOrDisc ? 'RECONNECTING' : 'CONNECTED');
  }

  let iceRefresh;
  async function refreshIceServersIfStale(force = false) {
    if (iceRefresh) return iceRefresh;
    iceRefresh = refreshIceServers(force);
    try { await iceRefresh; } finally { iceRefresh = null; }
  }

  async function refreshIceServers(force) {
    const hasTurn = iceListHasTurn(iceServers);
    if (!force && hasTurn && iceServersFetchedAt && (Date.now() - iceServersFetchedAt < 30 * 60 * 1000)) return;
    try {
      const meta = await fetchIceServersMeta(apiFn, sessionToken);
      const fresh = meta.servers;
      if (!closed && fresh?.length) {
        // A transient TURN endpoint failure must not strand relay-only PCs on STUN.
        if (!iceListHasTurn(fresh) && hasTurn && Date.now() - iceServersFetchedAt < 23 * 3600000) return;
        iceServers = fresh;
        turnStatus = meta.turnStatus;
        iceServersFetchedAt = iceListHasTurn(fresh) ? Date.now() : 0;
        for (const entry of pcs.values()) {
          const policy = iceListHasTurn(fresh) ? entry.transportPolicy || 'all' : 'all';
          try {
            entry.pc.setConfiguration({ iceServers, iceTransportPolicy: policy });
            entry.transportPolicy = policy;
          } catch {}
        }
      }
    } catch {}
  }

  const localPub = {};
  let pubGenSeq = 0;
  const ownedScreenWraps = new Map();
  const boundEndedTracks = new WeakSet();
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
    clearTimeout(entry.connectTimer);
    clearTimeout(entry.offerTimer);
    entry.iceTimer = null;
    entry.connectTimer = null;
    entry.offerTimer = null;
  }

  function unbindEntryVideoSenders(entry) {
    if (!entry) return;
    const svSender = entry.senders?.get('screenVideo');
    if (svSender && localPub.screenVideo?.wrap) {
      localPub.screenVideo.wrap._unbindSender?.(svSender);
    }
  }

  // Serialized, poison-proof per-peer signaling & slot mutation queue.
  // Intra-queue helpers (attachSlotSenderInQueue / detachSlotSenderInQueue) are called directly without re-entering runEntryTask.
  function runEntryTask(entry, fn) {
    if (!entry) return Promise.resolve();
    const next = entry.sigQueue.then(fn, fn);
    entry.sigQueue = next.catch(() => {});
    return next;
  }

  function flushPendingBitrates(remoteUid, entry) {
    if (!entry?.pendingBitrateSlots?.size || closed || pcs.get(remoteUid) !== entry) return;
    if (entry.pc?.signalingState !== 'stable') return;
    for (const slot of [...entry.pendingBitrateSlots]) {
      entry.pendingBitrateSlots.delete(slot);
      const sender = entry.senders.get(slot);
      const pub = localPub[slot];
      if (!sender || !pub?.wrap) continue;
      if (slot === 'screenVideo' && pub.wrap._encoderConfig) {
        const curStep = pub.wrap._pressure?.get?.(sender)?.step || 0;
        applySenderBitrate(sender, pub.wrap._encoderConfig, curStep).catch(() => {});
      }
    }
  }

  async function performNegotiationInQueue(remoteUid, entry) {
    if (closed || pcs.get(remoteUid) !== entry) return;
    if (entry.makingOffer || entry.pc.signalingState !== 'stable') {
      entry.needsNegotiation = true;
      return;
    }
    try {
      entry.makingOffer = true;
      entry.needsNegotiation = false;
      const doRestart = Boolean(entry.needsIceRestart);
      entry.needsIceRestart = false;
      const offer = await entry.pc.createOffer(doRestart ? { iceRestart: true } : undefined);
      if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'stable') {
        entry.needsNegotiation = true;
        if (doRestart) entry.needsIceRestart = true;
        return;
      }
      const offerSdp = offer.sdp ? preferStereoOpus(offer.sdp) : offer.sdp;
      await entry.pc.setLocalDescription({ type: offer.type, sdp: offerSdp });
      if (closed || pcs.get(remoteUid) !== entry) return;
      // Arm offer-answer timeout so a dropped WS SDP never wedges signalingState in 'have-local-offer'.
      clearTimeout(entry.offerTimer);
      entry.offerTimer = setTimeout(() => {
        entry.offerTimer = null;
        if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'have-local-offer') return;
        runEntryTask(entry, async () => {
          if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'have-local-offer') return;
          try { await entry.pc.setLocalDescription({ type: 'rollback' }); } catch {}
          requestNegotiation(remoteUid, entry, { iceRestart: true });
        });
      }, 8000);
      sendWs({
        type: 'rtc-signal',
        toUid: remoteUid,
        signal: { type: 'sdp', description: entry.pc.localDescription, mids: collectMids(entry) },
      });
      entry.armConnectWatchdog?.();
    } catch {
      if (entry.pc.signalingState !== 'stable') {
        try { await entry.pc.setLocalDescription({ type: 'rollback' }); } catch {}
      }
    } finally {
      entry.makingOffer = false;
      if (!closed && pcs.get(remoteUid) === entry && entry.needsNegotiation && entry.pc.signalingState === 'stable') {
        requestNegotiation(remoteUid, entry);
      }
    }
  }

  function requestNegotiation(remoteUid, entry, opts = null) {
    if (closed || !entry || pcs.get(remoteUid) !== entry) return;
    if (opts?.iceRestart) entry.needsIceRestart = true;
    entry.needsNegotiation = true;
    if (entry.makingOffer || entry.negotiationScheduled) return;
    entry.negotiationScheduled = true;
    Promise.resolve().then(() => {
      entry.negotiationScheduled = false;
      if (closed || pcs.get(remoteUid) !== entry || !entry.needsNegotiation) return;
      runEntryTask(entry, () => performNegotiationInQueue(remoteUid, entry));
    });
  }

  function slotExpectedKind(slot) {
    return slot === 'screenVideo' ? 'video' : 'audio';
  }

  function slotSubKind(slot) {
    return slot === 'screenVideo' ? 'video' : (slot === 'screenAudio' ? 'audio' : '');
  }

  function isSlotWantedForPeer(remoteUid, entry, slot, expectedPub) {
    if (closed || pcs.get(remoteUid) !== entry || !entry.pc || entry.pc.signalingState === 'closed') return false;
    if (!expectedPub || localPub[slot] !== expectedPub) return false;
    const subKind = slotSubKind(slot);
    if (subKind && !peerScreenSubs.get(remoteUid)?.has(subKind)) return false;
    const mt = expectedPub.wrap?.getMediaStreamTrack?.();
    if (!mt || mt.readyState === 'ended') return false;
    return true;
  }

  function isValidCachedSlotTransceiver(entry, slot, tr, expectedKind) {
    if (!tr || tr.stopped || tr.stopping || tr.direction === 'stopped' || !tr.sender) return false;
    const all = entry.pc.getTransceivers?.();
    if (Array.isArray(all) && !all.includes(tr)) return false;
    const rxKind = tr.receiver?.track?.kind || tr.sender?.track?.kind || '';
    if (rxKind && rxKind !== expectedKind) return false;
    for (const [otherSlot, otherSender] of entry.senders.entries()) {
      if (otherSlot !== slot && otherSender === tr.sender) return false;
    }
    for (const [otherSlot, otherTr] of entry.slotTransceivers.entries()) {
      if (otherSlot !== slot && otherTr === tr) return false;
    }
    return true;
  }

  // Claims ownership of a transceiver returned by pc.addTrack for `slot`.
  // Under W3C addTrack, an un-negotiated removed transceiver from another inactive slot may be reassigned;
  // transfer slotTransceivers ownership cleanly and NEVER bind one sender to two active slots.
  function claimSlotTransceiver(entry, slot, tr) {
    if (!entry || !tr || !tr.sender) return false;
    for (const [otherSlot, otherSender] of entry.senders.entries()) {
      if (otherSlot !== slot && otherSender === tr.sender) return false;
    }
    for (const [otherSlot, otherTr] of [...entry.slotTransceivers.entries()]) {
      if (otherSlot !== slot && otherTr === tr) {
        entry.slotTransceivers.delete(otherSlot);
      }
    }
    entry.slotTransceivers.set(slot, tr);
    return true;
  }

  function restoreTransceiverSendDirection(tr) {
    const cur = tr.direction;
    const next = (cur === 'sendrecv' || cur === 'recvonly') ? 'sendrecv' : 'sendonly';
    const changed = cur !== next;
    if (changed) tr.direction = next;
    const neg = tr.currentDirection;
    return changed || (neg !== 'sendonly' && neg !== 'sendrecv');
  }

  async function attachSlotSenderInQueue(remoteUid, entry, slot, expectedPub, prevWrap = null) {
    if (!isSlotWantedForPeer(remoteUid, entry, slot, expectedPub)) return false;
    const expectedKind = slotExpectedKind(slot);
    const mt = expectedPub.wrap.getMediaStreamTrack();
    const prevSender = entry.senders.get(slot) || null;
    if (prevSender && slot === 'screenVideo' && prevWrap && prevWrap !== expectedPub.wrap) {
      prevWrap._unbindSender?.(prevSender);
    }

    let tr = entry.slotTransceivers.get(slot) || null;
    let sender = null;
    let needsNego = false;

    if (isValidCachedSlotTransceiver(entry, slot, tr, expectedKind)) {
      try {
        const candSender = tr.sender;
        if (candSender.track !== mt) {
          await candSender.replaceTrack(mt);
        }
        if (!isSlotWantedForPeer(remoteUid, entry, slot, expectedPub)) {
          const curActive = entry.senders.get(slot);
          if ((!curActive || (curActive === candSender && localPub[slot] !== expectedPub)) && candSender.track === mt) {
            try { await candSender.replaceTrack(null); } catch {}
          }
          return false;
        }
        const dirNeedsNego = restoreTransceiverSendDirection(tr);
        sender = candSender;
        needsNego = dirNeedsNego || prevSender !== candSender;
      } catch {
        // Bounded 1-time fallback if cached transceiver became unusable.
        if (entry.slotTransceivers.get(slot) === tr) entry.slotTransceivers.delete(slot);
        if (prevSender && prevSender === tr?.sender) entry.senders.delete(slot);
        tr = null;
        sender = null;
      }
    }

    if (!sender) {
      if (!isSlotWantedForPeer(remoteUid, entry, slot, expectedPub)) return false;
      if (prevSender) {
        if (slot === 'screenVideo') (prevWrap || expectedPub.wrap)?._unbindSender?.(prevSender);
        try { entry.pc.removeTrack(prevSender); } catch {}
        entry.senders.delete(slot);
      }
      sender = entry.pc.addTrack(mt, new MediaStream([mt]));
      const createdTr = (entry.pc.getTransceivers?.() || []).find(t => t.sender === sender) || null;
      if (createdTr) claimSlotTransceiver(entry, slot, createdTr);
      needsNego = true;
    }

    if (prevSender && prevSender !== sender) {
      if (slot === 'screenVideo') (prevWrap || expectedPub.wrap)?._unbindSender?.(prevSender);
      try { entry.pc.removeTrack(prevSender); } catch {}
    }

    entry.senders.set(slot, sender);
    if (expectedKind === 'video') {
      applyPreferredVideoCodec(entry.pc, sender, expectedPub.codec || getPreferredCodec?.() || 'h264');
      expectedPub.wrap._bindSender?.(sender);
      if (expectedPub.wrap._encoderConfig) {
        const curStep = expectedPub.wrap._pressure?.get?.(sender)?.step || 0;
        applySenderBitrate(sender, expectedPub.wrap._encoderConfig, curStep).catch(() => {
          if (pcs.get(remoteUid) === entry && entry.senders.get(slot) === sender) {
            entry.pendingBitrateSlots.add(slot);
          }
        });
      }
    }
    if (needsNego) requestNegotiation(remoteUid, entry);
    return true;
  }

  function detachSlotSenderInQueue(remoteUid, entry, slot, oldWrap = null) {
    if (!entry || pcs.get(remoteUid) !== entry) return false;
    entry.pendingBitrateSlots.delete(slot);
    const oldSender = entry.senders.get(slot);
    if (!oldSender) return false;
    if (slot === 'screenVideo') {
      (oldWrap || localPub[slot]?.wrap)?._unbindSender?.(oldSender);
    }
    entry.senders.delete(slot);
    if (entry.pc && entry.pc.signalingState !== 'closed') {
      try { entry.pc.removeTrack(oldSender); } catch {}
      if (!closed) requestNegotiation(remoteUid, entry);
    }
    return true;
  }

  function ensurePeerConn(remoteUid, initialPolicy = 'all') {
    if (pcs.has(remoteUid)) return pcs.get(remoteUid);
    const useRelay = initialPolicy === 'relay' && iceListHasTurn(iceServers);
    const pc = new RTCPeerConnection(useRelay ? { iceServers, iceTransportPolicy: 'relay' } : { iceServers });
    const entry = {
      pc,
      makingOffer: false,
      needsNegotiation: false,
      needsIceRestart: false,
      negotiationScheduled: false,
      inQueue: false,
      transportPolicy: useRelay ? 'relay' : 'all',
      localCandTypes: new Set(),
      remoteCandTypes: new Set(),
      iceRetryCount: 0,
      iceTimer: null,
      connectTimer: null,
      offerTimer: null,
      senders: new Map(),
      slotTransceivers: new Map(),
      pendingBitrateSlots: new Set(),
      remoteMids: {},
      slotTracks: new Map(),
      retiredTrackIds: new Set(),
      pendingIce: [],
      sigQueue: Promise.resolve(),
    };
    pcs.set(remoteUid, entry);

    pc.onicecandidate = ev => {
      if (ev.candidate && !closed && pcs.get(remoteUid) === entry) {
        const typ = parseCandidateType(ev.candidate);
        if (typ) entry.localCandTypes.add(typ);
        sendWs({ type: 'rtc-signal', toUid: remoteUid, signal: { type: 'ice', candidate: ev.candidate } });
      }
    };

    pc.onnegotiationneeded = () => {
      // Ignore Chromium's delayed negotiationneeded callback firing mid-createOffer for changes already included in the offer.
      if (entry.makingOffer) return;
      requestNegotiation(remoteUid, entry);
    };

    const isEntryConnected = () => transportConnected(pc);

    // Watchdog for ICE/DTLS stalling in 'checking'/'connecting' (common under strict home CGNAT/UDP filtering).
    const armConnectWatchdog = () => {
      if (closed || pcs.get(remoteUid) !== entry || isEntryConnected()) return;
      if (entry.connectTimer || entry.iceTimer || entry.iceRetryCount >= 5) return;
      const waitMs = entry.iceRetryCount === 0 ? 6500 : 8000;
      entry.connectTimer = setTimeout(() => {
        entry.connectTimer = null;
        if (closed || pcs.get(remoteUid) !== entry || isEntryConnected()) return;
        entry.triggerIceRestart(false);
      }, waitMs);
    };
    entry.armConnectWatchdog = armConnectWatchdog;

    const triggerIceRestart = async (forceRefresh = false, repairLive = false) => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      if (isEntryConnected() && !repairLive) {
        entry.iceRetryCount = 0;
        updateAggregateConnState();
        return;
      }
      if (!forceRefresh && entry.iceRetryCount >= 5) return;
      if (!isEntryConnected()) entry.iceRetryCount += 1;
      updateAggregateConnState();
      await refreshIceServersIfStale(forceRefresh || !iceListHasTurn(iceServers) || entry.iceRetryCount >= 2);
      if (closed || pcs.get(remoteUid) !== entry || (!repairLive && isEntryConnected())) return;
      // Escalate to TURN relay-only on retry 2+ so symmetric NAT / blocked UDP / VPN virtual NICs fall back to TURN TCP/443.
      if (entry.iceRetryCount >= 2 && entry.iceRetryCount < 4 && entry.transportPolicy !== 'relay' && iceListHasTurn(iceServers)) {
        try {
          pc.setConfiguration({ iceServers, iceTransportPolicy: 'relay' });
          entry.transportPolicy = 'relay';
        } catch { /* keep the last confirmed policy */ }
      } else if (entry.iceRetryCount >= 4 && entry.transportPolicy === 'relay') {
        // Last retries allow direct candidates again after a network change.
        try {
          pc.setConfiguration({ iceServers, iceTransportPolicy: 'all' });
          entry.transportPolicy = 'all';
        } catch {}
      }
      requestNegotiation(remoteUid, entry, { iceRestart: true });
      armConnectWatchdog();
    };
    entry.triggerIceRestart = (force, repairLive = false) => {
      if (entry.restarting) return entry.restarting;
      if (force && entry.iceRetryCount >= 5) entry.iceRetryCount = 0;
      clearTimeout(entry.iceTimer);
      clearTimeout(entry.connectTimer);
      entry.iceTimer = null;
      entry.connectTimer = null;
      entry.restarting = triggerIceRestart(force, repairLive).finally(() => { entry.restarting = null; });
      return entry.restarting;
    };
    const handleConnDropState = () => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      const st = pc.connectionState;
      const ist = pc.iceConnectionState;
      if (isEntryConnected()) {
        clearTimeout(entry.iceTimer);
        clearTimeout(entry.connectTimer);
        entry.iceTimer = null;
        entry.connectTimer = null;
        entry.iceRetryCount = 0;
        updateAggregateConnState();
        return;
      }
      updateAggregateConnState();
      if (st === 'failed' || ist === 'failed') {
        clearTimeout(entry.connectTimer);
        entry.connectTimer = null;
        if (!entry.iceTimer) {
          const delay = entry.iceRetryCount === 0 ? 150 : Math.min(8000, 1500 * Math.pow(2, entry.iceRetryCount - 1));
          entry.iceTimer = setTimeout(() => {
            entry.iceTimer = null;
            entry.triggerIceRestart(false);
          }, delay);
        }
      } else if (st === 'disconnected' || ist === 'disconnected') {
        clearTimeout(entry.connectTimer);
        entry.connectTimer = null;
        if (!entry.iceTimer) {
          entry.iceTimer = setTimeout(() => {
            entry.iceTimer = null;
            entry.triggerIceRestart(false);
          }, 4000);
        }
      } else if (st === 'connecting' || ist === 'checking') {
        armConnectWatchdog();
      }
    };
    pc.onconnectionstatechange = handleConnDropState;
    pc.oniceconnectionstatechange = handleConnDropState;

    pc.ontrack = ev => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      const mTrack = ev.track;
      if (!mTrack) return;
      const mid = ev.transceiver?.mid;
      const slot = mid ? entry.remoteMids[mid] : null;
      const allowSlot = slot === 'mic'
        ? Boolean(peerMeta.get(remoteUid)?.tracks?.mic)
        : slot === 'screenVideo'
          ? Boolean(peerMeta.get(remoteUid)?.tracks?.screenVideo && wantedSubs.get(remoteUid)?.has('video'))
          : slot === 'screenAudio'
            ? Boolean(peerMeta.get(remoteUid)?.tracks?.screenAudio && wantedSubs.get(remoteUid)?.has('audio'))
            : true;
      if (allowSlot) entry.retiredTrackIds.delete(mTrack.id);
      if (slot && allowSlot) entry.slotTracks.set(slot, mTrack);
      if (!incomingTracks.has(remoteUid)) incomingTracks.set(remoteUid, new Map());
      incomingTracks.get(remoteUid).set(mTrack.id, mTrack);
      if (!boundEndedTracks.has(mTrack) && typeof mTrack.addEventListener === 'function') {
        boundEndedTracks.add(mTrack);
        mTrack.addEventListener('ended', () => {
          for (const [k, v] of entry.slotTracks.entries()) {
            if (v === mTrack) entry.slotTracks.delete(k);
          }
          const tracks = incomingTracks.get(remoteUid);
          if (tracks?.get(mTrack.id) === mTrack) tracks.delete(mTrack.id);
        });
      }
      attachIncomingToUsers(remoteUid);
    };

    for (const [slot, info] of Object.entries(localPub)) {
      if (!info?.wrap) continue;
      if (slot === 'screenVideo' && !peerScreenSubs.get(remoteUid)?.has('video')) continue;
      if (slot === 'screenAudio' && !peerScreenSubs.get(remoteUid)?.has('audio')) continue;
      runEntryTask(entry, () => attachSlotSenderInQueue(remoteUid, entry, slot, info));
    }
    return entry;
  }

  // Recovers the live RTCRtpReceiver.track on a reused transceiver where replaceTrack
  // keeps receiver.track.id unchanged and may not re-fire pc.ontrack.
  function recoverLiveReceivers(remoteUid, targetEntry = pcs.get(remoteUid)) {
    if (closed || !targetEntry || pcs.get(remoteUid) !== targetEntry) return;
    const tPc = targetEntry.pc;
    if (!tPc || tPc.signalingState === 'closed') return;
    const pm = peerMeta.get(remoteUid);
    if (!pm) return;
    const wanted = wantedSubs.get(remoteUid);
    const transceivers = tPc.getTransceivers?.() || [];
    for (const tr of transceivers) {
      if (!tr || tr.stopped || !tr.mid) continue;
      const slot = targetEntry.remoteMids[tr.mid];
      if (!slot) continue;
      const negDir = tr.currentDirection !== undefined && tr.currentDirection !== null ? tr.currentDirection : tr.direction;
      if (negDir !== 'recvonly' && negDir !== 'sendrecv') continue;
      const expectedKind = slotExpectedKind(slot);
      const rxTrack = tr.receiver?.track;
      if (!rxTrack || rxTrack.readyState === 'ended') continue;
      if (rxTrack.kind && rxTrack.kind !== expectedKind) continue;
      if (slot === 'mic') {
        if (!pm.tracks?.mic) continue;
      } else if (slot === 'screenVideo') {
        if (!pm.tracks?.screenVideo || !wanted?.has('video')) continue;
      } else if (slot === 'screenAudio') {
        if (!pm.tracks?.screenAudio || !wanted?.has('audio')) continue;
      } else {
        continue;
      }
      targetEntry.retiredTrackIds.delete(rxTrack.id);
      targetEntry.slotTracks.set(slot, rxTrack);
      if (!incomingTracks.has(remoteUid)) incomingTracks.set(remoteUid, new Map());
      incomingTracks.get(remoteUid).set(rxTrack.id, rxTrack);
    }
  }

  function attachIncomingToUsers(remoteUid) {
    if (closed) return;
    const pm = peerMeta.get(remoteUid);
    const tmap = incomingTracks.get(remoteUid);
    const entry = pcs.get(remoteUid);
    if (!pm || (!tmap && !entry?.slotTracks?.size)) return;
    const hasNegotiatedMids = Boolean(entry?.remoteMids && Object.keys(entry.remoteMids).length > 0);

    const pickTrack = (slot, trackId, fallbackKind, excludeTrack = null) => {
      const bySlot = entry?.slotTracks?.get(slot);
      if (bySlot && bySlot !== excludeTrack && bySlot.readyState !== 'ended' && !entry?.retiredTrackIds?.has(bySlot.id)) return bySlot;
      if (trackId && tmap?.get(trackId) && tmap.get(trackId) !== excludeTrack && !entry?.retiredTrackIds?.has(trackId)) return tmap.get(trackId);
      // Never guess across two audio slots by kind when negotiated mid->slot mapping exists.
      const allowKindFallback = fallbackKind && tmap && (fallbackKind === 'video' || !hasNegotiatedMids);
      if (allowKindFallback) {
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
    // A delayed ontrack can arrive after parking or changing the selected share.
    // Keep the receiver available for a later resume, but never mount it unsolicited.
    const wanted = wantedSubs.get(remoteUid);
    const svTrack = wanted?.has('video') && pm.tracks?.screenVideo ? pickTrack('screenVideo', pm.tracks.screenVideo.trackId, 'video') : null;
    const saTrack = wanted?.has('audio') && pm.tracks?.screenAudio ? pickTrack('screenAudio', pm.tracks.screenAudio.trackId, !pm.tracks?.mic ? 'audio' : '', micTrack) : null;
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
    runEntryTask(entry, async () => {
      if (closed || pcs.get(fromUid) !== entry) return;
      const pc = entry.pc;
      const polite = myUid < fromUid;

      try {
        const refreshReceivingSlots = targetEntry => {
          recoverLiveReceivers(fromUid, targetEntry);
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
                await attachSlotSenderInQueue(fromUid, entry, slot, pub);
              } else if (pc.connectionState !== 'connected') {
                requestNegotiation(fromUid, entry);
              }
            }
          } else {
            set.delete(kind);
            detachSlotSenderInQueue(fromUid, entry, slot);
          }
          return;
        }
        if (signal.type === 'sdp' && signal.description) {
          const desc = signal.description;
          if (desc.type === 'answer') {
            // Stale answer when no local offer is awaiting an answer: ignore without touching timer, mids, or rollback.
            if (pc.signalingState !== 'have-local-offer') return;
            const prevRemoteMids = { ...entry.remoteMids };
            if (signal.mids && typeof signal.mids === 'object') {
              entry.remoteMids = { ...signal.mids };
            }
            try {
              const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
              await pc.setRemoteDescription(modDesc);
            } catch {
              entry.remoteMids = prevRemoteMids;
              return;
            }
            if (closed || pcs.get(fromUid) !== entry) return;
            clearTimeout(entry.offerTimer);
            entry.offerTimer = null;
            while (entry.pendingIce.length) {
              const cand = entry.pendingIce.shift();
              await pc.addIceCandidate(cand).catch(() => {});
              if (closed || pcs.get(fromUid) !== entry) return;
            }
            flushPendingBitrates(fromUid, entry);
            refreshReceivingSlots(entry);
            if (entry.needsNegotiation && pc.signalingState === 'stable') {
              requestNegotiation(fromUid, entry);
            }
            return;
          }

          if (desc.type !== 'offer') return;
          const offerCollision = entry.makingOffer || pc.signalingState !== 'stable';
          if (!polite && offerCollision) return;
          if (polite && offerCollision && pc.signalingState !== 'stable') {
            await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
            if (closed || pcs.get(fromUid) !== entry) return;
            clearTimeout(entry.offerTimer);
            entry.offerTimer = null;
            if (Object.keys(localPub).length > 0) entry.needsNegotiation = true;
          }
          const prevRemoteMids = { ...entry.remoteMids };
          if (signal.mids && typeof signal.mids === 'object') {
            entry.remoteMids = { ...signal.mids };
          }
          try {
            const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
            await pc.setRemoteDescription(modDesc);
          } catch (sdpErr) {
            entry.remoteMids = prevRemoteMids;
            // Peer recreated its RTCPeerConnection after a WS reconnect; recreate ours cleanly and retry.
            if (pcs.get(fromUid) === entry) {
              clearEntryTimers(entry);
              unbindEntryVideoSenders(entry);
              try { entry.pc.close(); } catch {}
              pcs.delete(fromUid);
              peerSamplers.delete(fromUid);
              incomingTracks.delete(fromUid);
              const fresh = ensurePeerConn(fromUid);
              const carryIce = entry.pendingIce.splice(0);
              runEntryTask(fresh, async () => {
                if (closed || pcs.get(fromUid) !== fresh) return;
                try {
                  if (signal.mids && typeof signal.mids === 'object') fresh.remoteMids = { ...signal.mids };
                  const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
                  await fresh.pc.setRemoteDescription(modDesc);
                  if (closed || pcs.get(fromUid) !== fresh) return;
                  while (carryIce.length) {
                    const cand = carryIce.shift();
                    await fresh.pc.addIceCandidate(cand).catch(() => {});
                    if (closed || pcs.get(fromUid) !== fresh) return;
                  }
                  const ans = await fresh.pc.createAnswer();
                  if (closed || pcs.get(fromUid) !== fresh) return;
                  const ansSdp = preferStereoOpus(ans.sdp);
                  await fresh.pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
                  if (closed || pcs.get(fromUid) !== fresh) return;
                  sendWs({
                    type: 'rtc-signal',
                    toUid: fromUid,
                    signal: { type: 'sdp', description: fresh.pc.localDescription, mids: collectMids(fresh) },
                  });
                  flushPendingBitrates(fromUid, fresh);
                  refreshReceivingSlots(fresh);
                  const mySubs = wantedSubs.get(fromUid);
                  if (mySubs?.size) {
                    for (const kind of mySubs) {
                      sendWs({ type: 'rtc-signal', toUid: fromUid, signal: { type: 'sub', kind } });
                    }
                  }
                  if (fresh.senders.size > 0 || fresh.needsNegotiation) requestNegotiation(fromUid, fresh);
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
          if (closed || pcs.get(fromUid) !== entry) return;
          while (entry.pendingIce.length) {
            const cand = entry.pendingIce.shift();
            await pc.addIceCandidate(cand).catch(() => {});
            if (closed || pcs.get(fromUid) !== entry) return;
          }
          try {
            const ans = await pc.createAnswer();
            if (closed || pcs.get(fromUid) !== entry) return;
            const ansSdp = preferStereoOpus(ans.sdp);
            await pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
            if (closed || pcs.get(fromUid) !== entry) return;
            sendWs({
              type: 'rtc-signal',
              toUid: fromUid,
              signal: { type: 'sdp', description: pc.localDescription, mids: collectMids(entry) },
            });
            entry.armConnectWatchdog?.();
          } catch {
            if (pc.signalingState !== 'stable') {
              try { await pc.setLocalDescription({ type: 'rollback' }); } catch {}
            }
            return;
          }
          flushPendingBitrates(fromUid, entry);
          refreshReceivingSlots(entry);
          if (entry.needsNegotiation && pc.signalingState === 'stable') {
            requestNegotiation(fromUid, entry);
          }
        } else if (signal.type === 'ice' && signal.candidate) {
          const typ = parseCandidateType(signal.candidate);
          if (typ) entry.remoteCandTypes.add(typ);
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
      const wanted = wantedSubs.get(uid);
      if (wanted) {
        if (!nowHasSV) wanted.delete('video');
        if (!nowHasSA) wanted.delete('audio');
        if (!wanted.size) wantedSubs.delete(uid);
      }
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
      recoverLiveReceivers(uid, entry);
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
          if (!transportConnected(entry.pc)) {
            requestNegotiation(remoteUid, entry, { iceRestart: true });
          } else if (entry.pc?.signalingState === 'have-local-offer') {
            runEntryTask(entry, async () => {
              if (closed || pcs.get(remoteUid) !== entry || entry.pc.signalingState !== 'have-local-offer') return;
              try { await entry.pc.setLocalDescription({ type: 'rollback' }); } catch {}
              requestNegotiation(remoteUid, entry, { iceRestart: true });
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
      if (isScreenClient) {
        ready = true;
        setConn('CONNECTED');
        return myUid;
      }
      setConn('CONNECTING');
      const iceMeta = await fetchIceServersMeta(apiFn, sessionToken);
      iceServers = iceMeta.servers;
      turnStatus = iceMeta.turnStatus;
      iceServersFetchedAt = iceListHasTurn(iceServers) ? Date.now() : 0;
      if (closed) return myUid;
      ready = true;
      setConn('CONNECTED');
      while (earlyMsgs.length && !closed) {
        dispatchWsMsg(earlyMsgs.shift());
      }
      sendWs({ type: 'rtc-join', cfSessionId: '', tracks: {} });
      return myUid;
    },
    recoverConnection(repairLive = false, peerUid = 0) {
      if (closed || isScreenClient || !ready) return;
      const pending = [];
      for (const [uid, entry] of pcs) {
        if (peerUid && peerUid !== uid) continue;
        if (repairLive || !transportConnected(entry.pc)) pending.push(entry.triggerIceRestart(true, repairLive));
      }
      return Promise.allSettled(pending);
    },
    async _publishSlot(slot, wrap, codecOverride = '') {
      if (closed || !wrap) return;
      const mTrack = wrap.getMediaStreamTrack();
      if (!mTrack || mTrack.readyState === 'ended') return;
      const oldPub = localPub[slot] || null;
      const prevWrap = oldPub?.wrap || null;
      const codec = slot === 'screenVideo' ? (codecOverride || getPreferredCodec?.() || 'h264') : '';
      const pubRecord = { wrap, trackId: mTrack.id, codec, gen: ++pubGenSeq };
      localPub[slot] = pubRecord;
      const tasks = [];
      for (const [remoteUid, entry] of pcs.entries()) {
        if (slot === 'screenVideo' && !peerScreenSubs.get(remoteUid)?.has('video')) {
          if (entry.senders.has(slot)) {
            tasks.push(runEntryTask(entry, () => detachSlotSenderInQueue(remoteUid, entry, slot, prevWrap)));
          }
          continue;
        }
        if (slot === 'screenAudio' && !peerScreenSubs.get(remoteUid)?.has('audio')) {
          if (entry.senders.has(slot)) {
            tasks.push(runEntryTask(entry, () => detachSlotSenderInQueue(remoteUid, entry, slot, prevWrap)));
          }
          continue;
        }
        tasks.push(runEntryTask(entry, () => attachSlotSenderInQueue(remoteUid, entry, slot, pubRecord, prevWrap)));
      }
      broadcastMyTracks();
      if (tasks.length) await Promise.allSettled(tasks);
    },
    async _unpublishSlot(slot, expectedWrap) {
      const oldPub = localPub[slot];
      if (!oldPub) return;
      if (expectedWrap && oldPub.wrap !== expectedWrap) return;
      delete localPub[slot];
      if (slot === 'screenVideo' || slot === 'screenAudio') {
        const subKind = slot === 'screenVideo' ? 'video' : 'audio';
        for (const set of peerScreenSubs.values()) set.delete(subKind);
      }
      const tasks = [];
      for (const [remoteUid, entry] of pcs.entries()) {
        if (entry.senders.has(slot) || entry.pendingBitrateSlots.has(slot)) {
          tasks.push(runEntryTask(entry, () => detachSlotSenderInQueue(remoteUid, entry, slot, oldPub.wrap)));
        }
      }
      broadcastMyTracks();
      if (tasks.length) await Promise.allSettled(tasks);
    },
    async publish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      const host = isScreenClient && client._mainClient ? client._mainClient : client;
      const codecSnap = isScreenClient ? (getPreferredCodec?.() || 'h264') : '';
      for (const wrap of arr) {
        if (!wrap || closed) continue;
        const slot = isScreenClient ? (wrap.trackMediaType === 'video' ? 'screenVideo' : 'screenAudio') : 'mic';
        if (isScreenClient) ownedScreenWraps.set(slot, wrap);
        await host._publishSlot(slot, wrap, codecSnap);
      }
    },
    async unpublish(tracksInput) {
      const arr = Array.isArray(tracksInput) ? tracksInput : [tracksInput];
      const host = isScreenClient && client._mainClient ? client._mainClient : client;
      for (const wrap of arr) {
        if (!wrap) continue;
        const slot = isScreenClient ? (wrap.trackMediaType === 'video' ? 'screenVideo' : 'screenAudio') : 'mic';
        if (isScreenClient && ownedScreenWraps.get(slot) === wrap) ownedScreenWraps.delete(slot);
        await host._unpublishSlot(slot, wrap);
      }
    },
    async replaceMicTrack(newWrap) {
      if (isScreenClient || closed || !newWrap) return false;
      const mTrack = newWrap.getMediaStreamTrack?.();
      if (!mTrack || mTrack.readyState === 'ended') return false;
      const previous = localPub.mic;
      const prevTrackId = previous?.trackId || '';
      let needsRepublish = false;
      let replacedAny = false;
      let addedNewSender = false;
      const peerEntries = [...pcs.entries()];
      for (const [remoteUid, entry] of peerEntries) {
        if (!entry.pc || entry.pc.signalingState === 'closed') continue;
        const ok = await runEntryTask(entry, async () => {
          if (closed || pcs.get(remoteUid) !== entry || localPub.mic !== previous) return false;
          const activeSender = entry.senders.get('mic');
          if (activeSender) {
            try {
              await activeSender.replaceTrack(mTrack);
              return 'replaced';
            } catch {
              return false;
            }
          }
          // Missing active mic sender on this peer: reuse cached 'mic' slotTransceiver if available before falling back to addTrack.
          const cachedTr = entry.slotTransceivers.get('mic');
          if (isValidCachedSlotTransceiver(entry, 'mic', cachedTr, 'audio')) {
            try {
              await cachedTr.sender.replaceTrack(mTrack);
              if (closed || pcs.get(remoteUid) !== entry || localPub.mic !== previous) {
                if (!entry.senders.has('mic') && cachedTr.sender.track === mTrack) {
                  try { await cachedTr.sender.replaceTrack(null); } catch {}
                }
                return false;
              }
              const dirNeedsNego = restoreTransceiverSendDirection(cachedTr);
              entry.senders.set('mic', cachedTr.sender);
              if (dirNeedsNego) requestNegotiation(remoteUid, entry);
              return 'renegotiated';
            } catch {
              entry.slotTransceivers.delete('mic');
            }
          }
          try {
            const added = entry.pc.addTrack(mTrack, new MediaStream([mTrack]));
            const createdTr = (entry.pc.getTransceivers?.() || []).find(t => t.sender === added) || null;
            if (createdTr) claimSlotTransceiver(entry, 'mic', createdTr);
            entry.senders.set('mic', added);
            requestNegotiation(remoteUid, entry);
            return 'renegotiated';
          } catch {
            return false;
          }
        });
        if (!ok) {
          needsRepublish = true;
        } else {
          replacedAny = true;
          if (ok === 'renegotiated') addedNewSender = true;
        }
        if (closed || localPub.mic !== previous) return false;
      }
      // Verify every currently live peer entry (including peers joined or PCs recreated during await)
      // actually holds mTrack; otherwise return false while localPub.mic === previous so caller republishes cleanly.
      if (!needsRepublish) {
        for (const [_uid, entry] of pcs.entries()) {
          if (!entry?.pc || entry.pc.signalingState === 'closed') continue;
          const activeSender = entry.senders.get('mic');
          if (!activeSender || activeSender.track !== mTrack) {
            needsRepublish = true;
            break;
          }
        }
      }
      if (needsRepublish || closed || localPub.mic !== previous) return false;
      const effectiveTrackId = (!addedNewSender && prevTrackId && pcs.size > 0) ? prevTrackId : mTrack.id;
      localPub.mic = { wrap: newWrap, trackId: effectiveTrackId, codec: '', gen: ++pubGenSeq };
      if (replacedAny || pcs.size === 0) {
        if (addedNewSender || !prevTrackId) broadcastMyTracks();
        return true;
      }
      return false;
    },
    hasScreenSubscription(uid, kind) {
      return Boolean(wantedSubs.get(Number(uid) - 1)?.has(kind));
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
        recoverLiveReceivers(base, entry);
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
        if (ownedScreenWraps.size > 0) {
          const entries = [...ownedScreenWraps.entries()];
          ownedScreenWraps.clear();
          for (const [slot, wrap] of entries) {
            await client._mainClient._unpublishSlot(slot, wrap);
          }
        }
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
      wantedSubs.clear();
      peerMeta.clear();
      for (const k of Object.keys(localPub)) delete localPub[k];
      earlyMsgs.length = 0;
      peerSamplers.clear();
      incomingTracks.clear();
      setConn('DISCONNECTED');
    },
    async refreshStats(watchingUid, includeVoicePeers = false) {
      if (closed || isScreenClient) return;
      const wUid = Number(watchingUid) || 0;
      const base = wUid ? wUid - (wUid % 2) : 0;
      let targetPeer = base && pcs.has(base) ? base : null;
      if (!targetPeer) {
        for (const [uid, subs] of peerScreenSubs.entries()) {
          if (subs?.has('video') && pcs.has(uid)) { targetPeer = uid; break; }
        }
      }
      if (!targetPeer) targetPeer = pcs.keys().next().value;
      cachedStats = { remote: {}, local: {}, audio: {} };
      if (!targetPeer) return;
      const targets = new Set([targetPeer]);
      if (includeVoicePeers) {
        for (const [uid, user] of remoteMap) {
          if (uid % 2 === 0 && user.audioTrack && pcs.has(uid)) targets.add(uid);
        }
      }
      const wrap = localPub.screenVideo?.wrap;
      if (wrap?._encoderConfig?.adaptive) {
        for (const [uid, entry] of pcs) if (entry.senders.has('screenVideo')) targets.add(uid);
      }
      const voices = voiceTrackIds(remoteMap);
      const rxId = remoteMap.get(wUid)?.videoTrack?.getMediaStreamTrack()?.id || '';
      const txId = wrap?.getMediaStreamTrack()?.id || '';
      await Promise.all([...targets].map(async uid => {
        const entry = pcs.get(uid);
        if (!entry) return;
        if (!peerSamplers.has(uid)) peerSamplers.set(uid, makeStatsSampler());
        const sender = entry.senders.get('screenVideo');
        const result = await peerSamplers.get(uid)(entry.pc, uid === base ? rxId : '', sender ? txId : '', voices);
        if (!result || closed || pcs.get(uid) !== entry) return;
        if (uid === targetPeer) {
          const iceState = entry.pc?.iceConnectionState || entry.pc?.connectionState || '';
          Object.assign(cachedStats, {
            peerUid: uid,
            rttMs: result.rttMs,
            relayed: Boolean(result.relayed),
            relayForced: entry.transportPolicy === 'relay',
            iceState,
            remote: result.remote,
            local: result.local,
            rxUid: uid === base ? wUid : 0,
          });
        }
        Object.assign(cachedStats.audio, result.audio);
        if (sender && result.pressure && wrap === localPub.screenVideo?.wrap) {
          await wrap?.adaptSender(sender, result.pressure);
        }
      }));
    },
    getRemoteVideoStats() {
      return cachedStats.rxUid ? { [cachedStats.rxUid]: cachedStats.remote } : {};
    },
    getRemoteAudioStats() { return cachedStats.audio || {}; },
    getLocalVideoStats() {
      if (isScreenClient && client._mainClient) return client._mainClient.getLocalVideoStats();
      return cachedStats.local;
    },
    getRTCStats() {
      const peerUid = cachedStats.peerUid || pcs.keys().next().value || null;
      const entry = peerUid ? pcs.get(peerUid) : null;
      return {
        RTT: cachedStats.rttMs,
        peerUid,
        relayed: Boolean(cachedStats.relayed),
        relayForced: Boolean(entry ? entry.transportPolicy === 'relay' : cachedStats.relayForced),
        hasTurn: iceListHasTurn(iceServers),
        turnStatus,
        iceState: entry?.pc?.iceConnectionState || cachedStats.iceState || '',
        connState: entry?.pc?.connectionState || '',
        localCands: entry ? [...entry.localCandTypes].join('/') : '',
        remoteCands: entry ? [...entry.remoteCandTypes].join('/') : '',
        retries: entry?.iceRetryCount || 0,
      };
    },
  };
  return client;
}
