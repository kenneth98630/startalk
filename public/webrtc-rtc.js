// Unified WebRTC engine for StarTalk: supports both 'cf' (Cloudflare Calls SFU) and 'p2p' (Mesh + Cloudflare TURN)
// Exposes an Agora-compatible client & track interface so room.js features work identically across all 3 engines.

let sharedMeterCtx = null;
function getMeterAudioCtx() {
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedMeterCtx || sharedMeterCtx.state === 'closed') {
    try { sharedMeterCtx = new Ctx(); } catch { return null; }
  }
  if (sharedMeterCtx.state === 'suspended') sharedMeterCtx.resume().catch(() => {});
  return sharedMeterCtx;
}

export function resumeAudioEngine() {
  if (sharedMeterCtx && sharedMeterCtx.state === 'suspended') {
    sharedMeterCtx.resume().catch(() => {});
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
        if (mediaTrack.readyState === 'ended' || !mediaTrack.enabled) return 0;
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
    this._unmuteBound = false;
    this._meter = isLocal ? createLevelMeter(mediaTrack) : null;
  }
  getMediaStreamTrack() { return this._track; }
  getVolumeLevel() {
    if (!this._meter && this._isLocal === false && this.isPlaying) {
      const ctx = getMeterAudioCtx();
      if (ctx && ctx.state === 'running') this._meter = createLevelMeter(this._track);
    }
    return this._meter ? this._meter.read() : 0;
  }
  setVolume(vol) {
    this._volume = Math.max(0, Math.min(100, Number(vol) || 0));
    if (this._audioEl) {
      this._audioEl.volume = this._volume / 100;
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
    if (!this._audioEl) {
      const el = document.createElement('audio');
      el.autoplay = true;
      el.playsInline = true;
      el.srcObject = new MediaStream([this._track]);
      el.volume = this._volume / 100;
      el.muted = this._volume <= 0;
      document.body.appendChild(el);
      this._audioEl = el;
      if (this._sinkId && typeof el.setSinkId === 'function') {
        el.setSinkId(this._sinkId).catch(() => {});
      }
      if (!this._unmuteBound && this._track) {
        this._unmuteBound = true;
        this._track.addEventListener('unmute', () => {
          if (this._audioEl) this._audioEl.play().then(() => { this.isPlaying = true; }).catch(() => {});
        });
      }
    }
    this._audioEl.play().then(() => {
      this.isPlaying = true;
    }).catch(err => {
      this.isPlaying = false;
      if (err?.name === 'NotAllowedError') {
        window.dispatchEvent(new CustomEvent('tide:autoplay-failed'));
      }
    });
  }
  stop() {
    this.isPlaying = false;
    if (this._audioEl) {
      try { this._audioEl.pause(); this._audioEl.srcObject = null; this._audioEl.remove(); } catch {}
      this._audioEl = null;
    }
  }
  close() {
    this.stop();
    this._meter?.dispose();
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
    mediaTrack.addEventListener('ended', () => {
      for (const cb of this._endedCbs) { try { cb(); } catch {} }
    });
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
    v.play().catch(() => {});
    this._videoEl = v;
    if (this._track && !this._unmuteBound) {
      this._unmuteBound = true;
      this._track.addEventListener('unmute', () => {
        this._videoEl?.play?.().catch(() => {});
      });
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
    stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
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
    width: { ideal: w },
    height: { ideal: h },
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
        audio: wantAudio ? audioCfg : false,
        systemAudio: wantAudio ? 'include' : 'exclude',
      });
    }
  } catch (err) {
    if (!wantAudio || err?.name === 'NotAllowedError' || err?.name === 'AbortError') throw err;
    audioFailReason = err?.message || err?.name || 'audio-error';
    console.warn('[StarTalk] display audio capture failed, falling back to video-only:', audioFailReason);
    stream = await navigator.mediaDevices.getDisplayMedia({ video: isElectron ? true : videoCfg, audio: false });
  }
  const vTrack = stream.getVideoTracks()[0];
  if (isElectron && vTrack?.applyConstraints) {
    await vTrack.applyConstraints(videoCfg).catch(() => {});
  }
  if (vTrack && 'contentHint' in vTrack) {
    vTrack.contentHint = opts.optimizationMode === 'motion' ? 'motion' : 'detail';
  }
  const video = new WebRtcVideoTrack(vTrack, true, enc);
  const aTrack = stream.getAudioTracks()[0];
  if (aTrack) {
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

async function applySenderBitrate(sender, encCfg) {
  if (!sender || !encCfg?.bitrateMax || typeof sender.getParameters !== 'function') return;
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = encCfg.bitrateMax * 1000;
    const fps = encCfg.frameRate?.ideal || encCfg.frameRate;
    if (fps) params.encodings[0].maxFramerate = fps;
    await sender.setParameters(params);
  } catch {}
}

function preferStereoOpus(sdp) {
  if (!sdp || typeof sdp !== 'string') return sdp;
  const opusMatch = sdp.match(/a=rtpmap:(\d+)\s+opus\/48000/i);
  if (!opusMatch) return sdp;
  const pt = opusMatch[1];
  const fmtpRe = new RegExp(`(a=fmtp:${pt}\\s+)([^\\r\\n]+)`, 'i');
  if (!fmtpRe.test(sdp)) return sdp;
  return sdp.replace(fmtpRe, (_m, prefix, params) => {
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
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (Ctx) {
      const ctx = new Ctx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      gain.gain.value = 0;
      const dst = ctx.createMediaStreamDestination();
      osc.connect(gain);
      gain.connect(dst);
      osc.start();
      if (ctx.state === 'suspended') ctx.resume().catch(() => {});
      const track = dst.stream.getAudioTracks()[0];
      if (track) {
        track._cleanup = () => { try { osc.stop(); track.stop(); ctx.close(); } catch {} };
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
export function createCloudflareSfuClient({ apiFn, sessionToken, sendWs, isScreenClient = false }) {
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
      vu.hasAudio = nowHasAudio;
      if (isNewVoice) em.emit('user-joined', vu);
      if (nowHasAudio && hadAudio && pulled.get(`${uid}:audio`)?.trackName && pulled.get(`${uid}:audio`).trackName !== micName) {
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
        su.hasVideo = nowHasSV;
        su.hasAudio = nowHasSA;
        if (isNewScreen) em.emit('user-joined', su);
        if (nowHasSV && hadSV && pulled.get(`${suid}:video`)?.trackName && pulled.get(`${suid}:video`).trackName !== svName) {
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
        if (nowHasSA && hadSA && pulled.get(`${suid}:audio`)?.trackName && pulled.get(`${suid}:audio`).trackName !== saName) {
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
      pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
      pc.ontrack = ev => {
        const mid = ev.transceiver?.mid;
        if (!mid) return;
        const waiter = midWaiters.get(mid);
        if (waiter) waiter(ev.track);
        else midTracks.set(mid, ev.track);
      };
      pc.onconnectionstatechange = () => {
        if (closed) return;
        const st = pc.connectionState;
        if (st === 'connected') setConn('CONNECTED');
        else if (st === 'disconnected' || st === 'failed') {
          setConn('RECONNECTING');
          if (st === 'failed' && typeof pc.restartIce === 'function') {
            serial(async () => {
              if (!pc || closed || pc.connectionState === 'connected') return;
              try {
                pc.restartIce();
                const iceOffer = await pc.createOffer({ iceRestart: true });
                await pc.setLocalDescription(iceOffer);
                const r = await cfCall('renegotiate', {
                  sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
                });
                if (r?.sessionDescription) {
                  await pc.setRemoteDescription(new RTCSessionDescription(r.sessionDescription));
                }
              } catch {}
            }).catch(() => {});
          }
        }
      };
      // Create SFU session and immediately establish ICE/DTLS via a 0-gain keepalive track
      // so even mic-muted viewers have an active connected PeerConnection for pulling tracks.
      const sess = await cfCall('new', null);
      if (closed) { try { pc?.close(); } catch {} pc = null; return myUid; }
      sfuSessionId = sess.sessionId;
      const keepTrack = createSilentKeepaliveTrack();
      client._keepTrack = keepTrack;
      const initTr = pc.addTransceiver(keepTrack, { direction: 'sendonly' });
      const offer = await pc.createOffer();
      if (closed) { keepTrack._cleanup?.(); try { pc?.close(); } catch {} pc = null; return myUid; }
      await pc.setLocalDescription(offer);
      const initRes = await cfCall('tracksNew', {
        sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
        tracks: [{ location: 'local', mid: initTr.mid, trackName: `init-${myUid}-${Math.random().toString(36).slice(2, 7)}` }],
      });
      if (closed) { keepTrack._cleanup?.(); try { pc?.close(); } catch {} pc = null; return myUid; }
      if (initRes?.sessionDescription) {
        await pc.setRemoteDescription(new RTCSessionDescription(initRes.sessionDescription));
      }
      await waitForPcConnected(pc, 5000);
      if (closed) { keepTrack._cleanup?.(); try { pc?.close(); } catch {} pc = null; return myUid; }
      setConn('CONNECTED');
      sendWs({ type: 'rtc-join', cfSessionId: sfuSessionId, tracks: {} });
      return myUid;
    },
    async _publishSlots(arr, forScreen = false) {
      return serial(async () => {
        if (!pc || closed) return;
        const added = [];
        for (const wrap of arr) {
          if (!wrap) continue;
          const mTrack = wrap.getMediaStreamTrack();
          const kind = wrap.trackMediaType;
          const slot = forScreen ? (kind === 'video' ? 'screenVideo' : 'screenAudio') : 'mic';
          if (localPub[slot]?.tr?.mid) {
            try { localPub[slot].tr.stop(); } catch {}
            try { await cfCall('tracksClose', { tracks: [{ mid: localPub[slot].tr.mid }], force: true }); } catch {}
            delete localPub[slot];
          }
          const trackName = `${slot}-${myUid}-${Math.random().toString(36).slice(2, 8)}`;
          const tr = pc.addTransceiver(mTrack, { direction: 'sendonly' });
          added.push({ wrap, tr, slot, trackName });
        }
        if (!added.length) return;
        const offer = await pc.createOffer();
        const sdp = forScreen ? preferStereoOpus(offer.sdp) : offer.sdp;
        await pc.setLocalDescription({ type: offer.type, sdp });
        const res = await cfCall('tracksNew', {
          sessionDescription: { type: 'offer', sdp: pc.localDescription.sdp },
          tracks: added.map(a => ({ location: 'local', mid: a.tr.mid, trackName: a.trackName })),
        });
        if (res.sessionDescription) {
          const ansSdp = forScreen ? preferStereoOpus(res.sessionDescription.sdp) : res.sessionDescription.sdp;
          await pc.setRemoteDescription(new RTCSessionDescription({ type: res.sessionDescription.type, sdp: ansSdp }));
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
        const mid = res.tracks?.[0]?.mid;
        if (!mid) return;
        midTracks.delete(mid);
        const trackPromise = waitForMidTrack(mid);
        trackPromise.catch(() => {});
        try {
          if (res.requiresImmediateRenegotiation && res.sessionDescription) {
            await pc.setRemoteDescription(new RTCSessionDescription(res.sessionDescription));
            const ans = await pc.createAnswer();
            await pc.setLocalDescription(ans);
            await cfCall('renegotiate', { sessionDescription: { type: 'answer', sdp: pc.localDescription.sdp } });
          }
        } catch (err) {
          midWaiters.delete(mid);
          throw err;
        }
        const mTrack = await trackPromise;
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
      if (isScreenClient && client._mainClient) {
        await client._mainClient._closeScreenSlots();
        setConn('DISCONNECTED');
        return;
      }
      for (const sub of pulled.values()) sub.wrapper?.close();
      pulled.clear();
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
export function createP2pClient({ apiFn, sessionToken, sendWs, isScreenClient = false }) {
  const em = new SimpleEmitter();
  let myUid = 0;
  let iceServers = [];
  let closed = false;
  let connectionState = 'DISCONNECTED';

  const localPub = {};
  const pcs = new Map();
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

  function negotiatePeer(remoteUid, entry) {
    if (closed) return;
    entry.sigQueue = entry.sigQueue.then(async () => {
      if (closed) return;
      if (entry.makingOffer || entry.pc.signalingState !== 'stable') {
        entry.needsNegotiation = true;
        return;
      }
      try {
        entry.makingOffer = true;
        entry.needsNegotiation = false;
        const offer = await entry.pc.createOffer();
        if (closed || entry.pc.signalingState !== 'stable') {
          entry.needsNegotiation = true;
          return;
        }
        await entry.pc.setLocalDescription(offer);
        sendWs({
          type: 'rtc-signal',
          toUid: remoteUid,
          signal: { type: 'sdp', description: entry.pc.localDescription, mids: collectMids(entry) },
        });
      } catch {} finally {
        entry.makingOffer = false;
        if (!closed && entry.needsNegotiation && entry.pc.signalingState === 'stable') {
          negotiatePeer(remoteUid, entry);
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

    pc.onconnectionstatechange = () => {
      if (closed || pcs.get(remoteUid) !== entry) return;
      if (pc.connectionState === 'failed' && typeof pc.restartIce === 'function') {
        try { pc.restartIce(); } catch {}
        negotiatePeer(remoteUid, entry);
      }
    };

    pc.ontrack = ev => {
      const mTrack = ev.track;
      const mid = ev.transceiver?.mid;
      const slot = mid ? entry.remoteMids[mid] : null;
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
      if (info?.wrap) {
        const mt = info.wrap.getMediaStreamTrack();
        const sender = pc.addTrack(mt, new MediaStream([mt]));
        entry.senders.set(slot, sender);
        if (info.wrap.trackMediaType === 'video') {
          info.wrap._bindSender?.(sender);
          if (info.wrap._encoderConfig) applySenderBitrate(sender, info.wrap._encoderConfig);
        }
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

    const pickTrack = (slot, trackId, fallbackKind) => {
      const bySlot = entry?.slotTracks?.get(slot);
      if (bySlot && bySlot.readyState !== 'ended' && !entry?.retiredTrackIds?.has(bySlot.id)) return bySlot;
      if (trackId && tmap?.get(trackId) && !entry?.retiredTrackIds?.has(trackId)) return tmap.get(trackId);
      if (fallbackKind && tmap) {
        const candidates = [...tmap.values()].reverse();
        for (const tr of candidates) {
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
    const saTrack = pm.tracks?.screenAudio ? pickTrack('screenAudio', pm.tracks.screenAudio.trackId, !pm.tracks?.mic ? 'audio' : '') : null;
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
    const entry = ensurePeerConn(fromUid);
    entry.sigQueue = entry.sigQueue.then(async () => {
      if (closed) return;
      const pc = entry.pc;
      const polite = myUid < fromUid;

      try {
        if (signal.mids && typeof signal.mids === 'object') {
          Object.assign(entry.remoteMids, signal.mids);
        }
        if (signal.type === 'sdp' && signal.description) {
          const desc = signal.description;
          const offerCollision = desc.type === 'offer' && (entry.makingOffer || pc.signalingState !== 'stable');
          if (!polite && offerCollision) return;
          if (polite && offerCollision && pc.signalingState !== 'stable') {
            await pc.setLocalDescription({ type: 'rollback' }).catch(() => {});
          }
          try {
            const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
            await pc.setRemoteDescription(modDesc);
          } catch (sdpErr) {
            // Peer recreated its RTCPeerConnection after a WS reconnect; recreate ours cleanly and retry.
            if (desc.type === 'offer' && pcs.get(fromUid) === entry) {
              try { entry.pc.close(); } catch {}
              pcs.delete(fromUid);
              peerSamplers.delete(fromUid);
              const fresh = ensurePeerConn(fromUid);
              if (signal.mids && typeof signal.mids === 'object') Object.assign(fresh.remoteMids, signal.mids);
              const modDesc = desc.sdp ? { type: desc.type, sdp: preferStereoOpus(desc.sdp) } : desc;
              await fresh.pc.setRemoteDescription(modDesc);
              const ans = await fresh.pc.createAnswer();
              const ansSdp = preferStereoOpus(ans.sdp);
              await fresh.pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
              sendWs({
                type: 'rtc-signal',
                toUid: fromUid,
                signal: { type: 'sdp', description: fresh.pc.localDescription, mids: collectMids(fresh) },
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
            const ans = await pc.createAnswer();
            const ansSdp = preferStereoOpus(ans.sdp);
            await pc.setLocalDescription({ type: ans.type, sdp: ansSdp });
            sendWs({
              type: 'rtc-signal',
              toUid: fromUid,
              signal: { type: 'sdp', description: pc.localDescription, mids: collectMids(entry) },
            });
          }
          if (entry.needsNegotiation && pc.signalingState === 'stable') {
            negotiatePeer(fromUid, entry);
          }
        } else if (signal.type === 'ice' && signal.candidate) {
          if (!pc.remoteDescription) {
            entry.pendingIce.push(signal.candidate);
          } else {
            await pc.addIceCandidate(signal.candidate).catch(() => {});
          }
        }
      } catch {}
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
      if (vu.hasAudio && !p.tracks?.mic?.trackId) {
        const oldMicId = vu.audioTrack?.getMediaStreamTrack?.()?.id;
        if (oldMicId) {
          entry.retiredTrackIds.add(oldMicId);
          incomingTracks.get(uid)?.delete(oldMicId);
        }
        vu.hasAudio = false;
        vu.audioTrack?.close();
        vu.audioTrack = null;
        entry.slotTracks.delete('mic');
        em.emit('user-unpublished', vu, 'audio');
      }

      const suid = uid + 1;
      const nowHasSV = Boolean(p.tracks?.screenVideo?.trackId);
      const nowHasSA = Boolean(p.tracks?.screenAudio?.trackId);
      if (nowHasSV || nowHasSA) nextScreenUids.add(suid);
      const su = remoteMap.get(suid);
      if (su) {
        if (su.hasVideo && !nowHasSV) {
          const oldId = su.videoTrack?.getMediaStreamTrack?.()?.id;
          if (oldId) {
            entry.retiredTrackIds.add(oldId);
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
            entry.retiredTrackIds.add(oldId);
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

    for (const [uid, u] of [...remoteMap.entries()]) {
      const keep = (uid % 2 === 0) ? nextVoiceUids.has(uid) : nextScreenUids.has(uid);
      if (!keep) {
        if (uid % 2 === 1) {
          const base = uid - 1;
          const entry = pcs.get(base);
          const vId = u.videoTrack?.getMediaStreamTrack?.()?.id;
          const aId = u.audioTrack?.getMediaStreamTrack?.()?.id;
          if (vId) { entry?.retiredTrackIds?.add(vId); incomingTracks.get(base)?.delete(vId); }
          if (aId) { entry?.retiredTrackIds?.add(aId); incomingTracks.get(base)?.delete(aId); }
          entry?.slotTracks?.delete('screenVideo');
          entry?.slotTracks?.delete('screenAudio');
        }
        u.audioTrack?.close();
        u.videoTrack?.close();
        remoteMap.delete(uid);
        if (uid % 2 === 0) {
          peerMeta.delete(uid);
          incomingTracks.delete(uid);
          peerSamplers.delete(uid);
          const entry = pcs.get(uid);
          if (entry) { try { entry.pc.close(); } catch {} pcs.delete(uid); }
        }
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
      if (!isScreenClient && !closed && myUid) broadcastMyTracks();
    },
    handleWsMessage(msg) {
      if (msg?.type === 'rtc-peers' && Array.isArray(msg.peers)) {
        syncRemoteUsersFromPeers(msg.peers);
      } else if (msg?.type === 'rtc-signal' && msg.fromUid && msg.signal) {
        handleSignal(Number(msg.fromUid), msg.signal);
      }
    },
    async join(_appId, _channel, _token, uid) {
      myUid = Number(uid);
      setConn('CONNECTING');
      iceServers = await fetchIceServers(apiFn, sessionToken);
      setConn('CONNECTED');
      if (!isScreenClient) {
        sendWs({ type: 'rtc-join', cfSessionId: '', tracks: {} });
      }
      return myUid;
    },
    _publishSlot(slot, wrap) {
      const mTrack = wrap.getMediaStreamTrack();
      localPub[slot] = { wrap, trackId: mTrack.id };
      for (const entry of pcs.values()) {
        const old = entry.senders.get(slot);
        if (old) { try { entry.pc.removeTrack(old); } catch {} }
        const sender = entry.pc.addTrack(mTrack, new MediaStream([mTrack]));
        entry.senders.set(slot, sender);
        if (wrap.trackMediaType === 'video') {
          wrap._bindSender?.(sender);
          if (wrap._encoderConfig) applySenderBitrate(sender, wrap._encoderConfig);
        }
      }
      broadcastMyTracks();
    },
    _unpublishSlot(slot) {
      delete localPub[slot];
      for (const entry of pcs.values()) {
        const old = entry.senders.get(slot);
        if (old) {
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
    async subscribe(user, _kind) {
      const base = Number(user.uid) - (Number(user.uid) % 2);
      attachIncomingToUsers(base);
    },
    async unsubscribe(user, kind) {
      if (kind === 'video') user.videoTrack?.stop();
      else user.audioTrack?.stop();
    },
    async leave() {
      closed = true;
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
        try { entry.pc.close(); } catch {}
      }
      pcs.clear();
      peerSamplers.clear();
      incomingTracks.clear();
      setConn('DISCONNECTED');
    },
    refreshStats(watchingUid) {
      const wUid = Number(watchingUid) || 0;
      const base = wUid ? wUid - (wUid % 2) : 0;
      const targetPeer = base && pcs.has(base) ? base : pcs.keys().next().value;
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
