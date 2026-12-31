// StarTalk Music Bot Module — Room-Synced YouTube & Bilibili Queue Player
// Zero Idle Cost: lazy-initializes <audio> / YouTube IFrame API only when music plays, tears down cleanly on clear/leave.

const MUSIC_VOL_KEY = 'startalk_music_vol';
const MUSIC_MUTE_KEY = 'startalk_music_muted';
const MUSIC_DUCK_KEY = 'startalk_music_duck';

let ytApiPromise = null;
function loadYouTubeIframeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  if (!ytApiPromise) {
    const p = new Promise((resolve, reject) => {
      let settled = false;
      const prev = window.onYouTubeIframeAPIReady;
      const tag = document.createElement('script');
      const cleanup = isError => {
        clearTimeout(timer);
        tag.onerror = null;
        if (window.onYouTubeIframeAPIReady === onReady) {
          window.onYouTubeIframeAPIReady = prev;
        }
        if (isError) {
          try { tag.remove(); } catch {}
          if (ytApiPromise === p) ytApiPromise = null;
        }
      };
      const settleOk = () => {
        if (settled) return;
        settled = true;
        cleanup(false);
        resolve(window.YT);
      };
      const settleErr = code => {
        if (settled) return;
        settled = true;
        cleanup(true);
        reject(new Error(code));
      };
      const onReady = () => {
        if (typeof prev === 'function') {
          try { prev(); } catch {}
        }
        settleOk();
      };
      const timer = setTimeout(() => settleErr('yt-api-timeout'), 12000);
      window.onYouTubeIframeAPIReady = onReady;
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.async = true;
      tag.onerror = () => settleErr('yt-api-failed');
      document.head.appendChild(tag);
    });
    ytApiPromise = p;
  }
  return ytApiPromise;
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function detectReadOnlyAudioVolume() {
  try {
    const ua = navigator.userAgent || '';
    if (/iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && Number(navigator.maxTouchPoints) > 1)) {
      return true;
    }
    const probe = document.createElement('audio');
    if (probe && 'volume' in probe) {
      probe.volume = 0.5;
      if (Math.abs(probe.volume - 0.5) > 0.05) return true;
    }
  } catch {}
  return false;
}

export function initMusicBot(ctx) {
  const { getRoom, sendWs, isHost, apiFn, getAudioContext, getMasterGain, getSpeakerId, onActiveChange, t: tr } = ctx;
  const $ = id => document.getElementById(id);
  const tt = (key, fallback, vars) => {
    try {
      const val = tr?.(key, vars);
      if (val && val !== key) return val;
    } catch {}
    return fallback;
  };

  // Persistent local preferences (independent per member)
  let musicVol = 0.35;
  let musicMuted = false;
  let musicDuckEnabled = true;
  try {
    const rv = localStorage.getItem(MUSIC_VOL_KEY);
    if (rv !== null && Number.isFinite(Number(rv))) musicVol = Math.max(0, Math.min(1, Number(rv)));
    musicMuted = localStorage.getItem(MUSIC_MUTE_KEY) === '1';
    const rd = localStorage.getItem(MUSIC_DUCK_KEY);
    if (rd !== null) musicDuckEnabled = rd !== '0';
  } catch {}

  const readOnlyNativeVol = detectReadOnlyAudioVolume();

  // Room-synced state mirror
  let state = {
    locked: false,
    queue: [],
    currentIndex: -1,
    playing: false,
    position: 0,
    updatedAt: 0,
    playId: 1,
    loopMode: 'list',
  };
  let clockSkewMs = 0;
  let roomEpoch = 0;

  // Playback engine instances (lazy created, zero idle cost)
  let playbackEpoch = 0;
  let activeTrackId = '';
  let activeProvider = '';
  let biliAudio = null;
  let biliGainBridge = null; // { audio, ctx, src, gain } — only created when native .volume is read-only & same-origin/CORS
  let biliCorsFallback = false;
  let biliEmbedEl = null;
  let biliEmbedSrc = '';
  let biliEmbedStartedPos = 0;
  let biliEmbedStartedAt = 0;
  let biliRefreshTriedId = '';
  let ytPlayer = null;
  let ytPlayerEpoch = 0;
  let ytReady = false;
  let ytPendingLoad = null;
  let ytMountEl = null;
  let ytAutoplayWatch = null;
  let progressTimer = null;
  let duckTimer = null;
  let volSaveTimer = null;
  let nearEndRetryTimer = null;
  let isDucked = false;
  let autoplayBlocked = false;
  let inlineError = '';
  let resolving = false;

  // Authoritative seek state machine: dragGesture (local UI) separated from seekPending (in-flight WS)
  let dragGesture = null; // { roomEpoch, trackId, basePlayId, changed, endTimer }
  let gestureCancelled = false;
  let seekPending = null; // { roomEpoch, trackId, basePlayId, requestId, target, timer }
  let seekQueuedTarget = null; // { trackId, target }
  let seekSeq = 0;
  let lastAppliedPlayId = 0;
  let pendingPlayerSeek = null; // { epoch, pos, playId }

  function currentTrack() {
    if (state.currentIndex < 0 || state.currentIndex >= state.queue.length) return null;
    return state.queue[state.currentIndex] || null;
  }

  function expectedPosition(clamp = true) {
    const trk = currentTrack();
    if (!trk) return 0;
    const elapsed = state.playing
      ? Math.max(0, ((Date.now() + clockSkewMs) - (state.updatedAt || Date.now())) / 1000)
      : 0;
    const raw = Math.max(0, (Number(state.position) || 0) + elapsed);
    const dur = Number(trk.duration || 0);
    return clamp && dur > 0 ? Math.min(dur, raw) : raw;
  }

  function effectiveVolume() {
    const r = getRoom();
    if (!r?.joined || r.deafened || r.serverDeafened || musicMuted) return 0;
    const master = typeof getMasterGain === 'function' ? Math.max(0, Math.min(1, Number(getMasterGain()))) : 1;
    // The cross-origin iframe has no fractional volume control. Speech must
    // never cross its mute threshold, since resuming means a full reload.
    const duckMult = musicDuckEnabled && isDucked && activeProvider !== 'bilibili-embed' ? 0.42 : 1;
    return Math.max(0, Math.min(1, musicVol * master * duckMult));
  }

  function disconnectBiliGainBridge() {
    const bridge = biliGainBridge;
    biliGainBridge = null;
    if (!bridge) return;
    try { bridge.src?.disconnect?.(); } catch {}
    try { bridge.gain?.disconnect?.(); } catch {}
    // Never close the shared AudioContext.
  }

  function isSameOriginUrl(urlStr) {
    try {
      const u = new URL(urlStr, location.href);
      return u.origin === location.origin;
    } catch {
      return false;
    }
  }

  function ensureBiliGainBridge(audio, fullUrl) {
    if (!readOnlyNativeVol || biliCorsFallback || !audio || !isSameOriginUrl(fullUrl)) return { ok: false, poisoned: false };
    if (biliGainBridge && biliGainBridge.audio === audio) {
      if (biliGainBridge.ctx?.state === 'closed') {
        disconnectBiliGainBridge();
      } else {
        return { ok: true, poisoned: false };
      }
    }
    const ac = typeof getAudioContext === 'function' ? getAudioContext() : null;
    if (!ac || ac.state === 'closed' || typeof ac.createMediaElementSource !== 'function') {
      return { ok: false, poisoned: false };
    }
    let src = null;
    let gain = null;
    try {
      src = ac.createMediaElementSource(audio);
      gain = ac.createGain();
      gain.gain.value = effectiveVolume();
      src.connect(gain);
      gain.connect(ac.destination);
      try { audio.volume = 1; } catch {} // avoid double gain multiplication
      biliGainBridge = { audio, ctx: ac, src, gain };
      return { ok: true, poisoned: false };
    } catch {
      try { src?.disconnect?.(); } catch {}
      try { gain?.disconnect?.(); } catch {}
      // Once createMediaElementSource bound the element, it must never be reused as a native element.
      return { ok: false, poisoned: Boolean(src) };
    }
  }

  function applyEffectiveVolume() {
    const v = effectiveVolume();
    const isSilent = v <= 0.001;
    if (biliAudio) {
      if (biliGainBridge && biliGainBridge.audio === biliAudio && biliGainBridge.ctx?.state !== 'closed') {
        try { biliAudio.volume = 1; } catch {}
        try { biliAudio.muted = isSilent; } catch {}
        try {
          const ac = biliGainBridge.ctx;
          const now = ac.currentTime;
          biliGainBridge.gain.gain.cancelScheduledValues(now);
          if (isSilent) {
            biliGainBridge.gain.gain.setValueAtTime(0, now);
          } else {
            if (ac.state === 'suspended') ac.resume().catch(() => {});
            biliGainBridge.gain.gain.setTargetAtTime(v, now, 0.02);
          }
        } catch {}
      } else {
        try { biliAudio.volume = v; } catch {}
        try { biliAudio.muted = isSilent; } catch {}
      }
    }
    if (activeProvider === 'bilibili-embed') {
      const trk = currentTrack();
      if (isSilent || !state.playing) {
        stopBiliEmbed();
      } else if (trk && !biliEmbedEl) {
        playBilibiliEmbed(trk, expectedPosition(), true);
      }
    }
    if (ytPlayer && ytReady) {
      try {
        const pct = Math.round(v * 100);
        if (pct <= 0) ytPlayer.mute?.();
        else {
          ytPlayer.unMute?.();
          ytPlayer.setVolume?.(pct);
        }
      } catch {}
    }
  }

  function applySpeakerSink() {
    if (!biliAudio || typeof biliAudio.setSinkId !== 'function') return;
    const sink = getSpeakerId?.() || '';
    try { biliAudio.setSinkId(sink).catch(() => {}); } catch {}
  }

  function clearDragGesture() {
    if (dragGesture?.endTimer) clearTimeout(dragGesture.endTimer);
    dragGesture = null;
  }

  function invalidateDragGesture() {
    if (!dragGesture) return;
    if (dragGesture.endTimer) { clearTimeout(dragGesture.endTimer); dragGesture.endTimer = null; }
    dragGesture.invalidated = true;
  }

  function clearSeekPending() {
    if (seekPending?.timer) clearTimeout(seekPending.timer);
    seekPending = null;
  }

  function isSeekLocked() {
    return Boolean((dragGesture && !dragGesture.invalidated) || seekPending);
  }

  function clearNearEndRetry() {
    if (nearEndRetryTimer) {
      clearTimeout(nearEndRetryTimer);
      nearEndRetryTimer = null;
    }
  }

  function stopBiliEmbed() {
    biliEmbedSrc = '';
    biliEmbedStartedPos = 0;
    biliEmbedStartedAt = 0;
    if (!biliEmbedEl) return;
    try {
      const ifr = biliEmbedEl.querySelector('iframe');
      if (ifr) ifr.src = 'about:blank';
      biliEmbedEl.remove();
    } catch {}
    biliEmbedEl = null;
  }

  function stopBiliAudio() {
    clearNearEndRetry();
    stopBiliEmbed();
    disconnectBiliGainBridge();
    if (!biliAudio) return;
    try {
      biliAudio.onended = null;
      biliAudio.onerror = null;
      biliAudio.onloadedmetadata = null;
      biliAudio.pause();
      biliAudio.removeAttribute('src');
      biliAudio.load();
    } catch {}
    biliAudio = null;
  }

  function destroyYtPlayer() {
    ytPlayerEpoch++;
    clearTimeout(ytAutoplayWatch);
    ytAutoplayWatch = null;
    ytReady = false;
    ytPendingLoad = null;
    if (ytPlayer) {
      try { ytPlayer.destroy?.(); } catch {}
      ytPlayer = null;
    }
    if (ytMountEl) {
      try { ytMountEl.remove(); } catch {}
      ytMountEl = null;
    }
  }

  function armYtAutoplayWatchdog(trackId) {
    clearTimeout(ytAutoplayWatch);
    ytAutoplayWatch = setTimeout(() => {
      if (activeTrackId !== trackId || activeProvider !== 'youtube' || !state.playing) return;
      if (!ytPlayer || !ytReady) return;
      try {
        const code = ytPlayer.getPlayerState?.();
        if (code === -1 || code === 5 || code === 2) {
          autoplayBlocked = true;
          renderUI();
        }
      } catch {}
    }, 2000);
  }

  function stopProgressTimer() {
    if (progressTimer) {
      clearInterval(progressTimer);
      progressTimer = null;
    }
  }

  function teardownEngines() {
    playbackEpoch++;
    stopProgressTimer();
    clearNearEndRetry();
    clearDragGesture();
    clearSeekPending();
    seekQueuedTarget = null;
    pendingPlayerSeek = null;
    lastAppliedPlayId = 0;
    if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
    isDucked = false;
    activeTrackId = '';
    activeProvider = '';
    autoplayBlocked = false;
    inlineError = '';
    stopBiliAudio();
    destroyYtPlayer();
    onActiveChange?.();
  }

  function reportTrackEnded(trackId, playId) {
    const trk = currentTrack();
    if (!trk || trk.id !== trackId || !state.playing || state.playId !== playId) return;
    sendWs({ type: 'music-cmd', action: 'track-ended', trackId, playId });
    // Near-end seek guard: if a listener ends within Worker's 2s debounce window before dur-1.5, re-verify once cleanly.
    clearNearEndRetry();
    const waitMs = Math.max(0, 2100 - Math.max(0, (Date.now() + clockSkewMs) - (state.updatedAt || 0)));
    if (waitMs > 0 && waitMs <= 2200) {
      const epoch = playbackEpoch;
      nearEndRetryTimer = setTimeout(() => {
        nearEndRetryTimer = null;
        if (epoch !== playbackEpoch) return;
        const cur = currentTrack();
        if (cur && cur.id === trackId && state.playing && state.playId === playId) {
          sendWs({ type: 'music-cmd', action: 'track-ended', trackId, playId });
        }
      }, waitMs);
    }
  }

  function ensureProgressTimer() {
    if (progressTimer) return;
    progressTimer = setInterval(() => {
      const trk = currentTrack();
      if (!trk) {
        stopProgressTimer();
        return;
      }
      // Do not overwrite slider/time or run drift correction while dragging or awaiting a seek ack.
      if (isSeekLocked()) return;
      if (!document.hidden && !$('topVibePopover')?.hidden && !$('vibeTabMusic')?.hidden) {
        updateProgressUI();
      }
      if (!state.playing) return;
      const target = expectedPosition();
      if (activeProvider === 'bilibili' && biliAudio && !biliAudio.paused && biliAudio.readyState >= 2) {
        if (Math.abs((biliAudio.currentTime || 0) - target) > 2.4) {
          try { biliAudio.currentTime = target; } catch {}
        }
      } else if (activeProvider === 'bilibili-embed') {
        const dur = Number(trk.duration || 0);
        if (dur > 0 && expectedPosition(false) >= dur + 1.5 && activeTrackId === trk.id) {
          reportTrackEnded(trk.id, state.playId);
        }
      } else if (activeProvider === 'youtube' && ytPlayer && ytReady) {
        try {
          const ytState = ytPlayer.getPlayerState?.();
          if (ytState === 1) {
            const cur = Number(ytPlayer.getCurrentTime?.() || 0);
            if (Math.abs(cur - target) > 2.6) ytPlayer.seekTo?.(target, true);
          }
        } catch {}
      }
    }, 1000);
  }

  function playBilibiliEmbed(trk, pos, shouldPlay, forceReload = false) {
    destroyYtPlayer();
    if (biliAudio) stopBiliAudio();
    activeProvider = 'bilibili-embed';
    inlineError = '';
    autoplayBlocked = false;

    if (!shouldPlay || effectiveVolume() <= 0.001) {
      stopBiliEmbed();
      renderLocalVolumeUI();
      return;
    }
    const idParam = trk.bvid
      ? `bvid=${encodeURIComponent(trk.bvid)}`
      : (trk.aid ? `aid=${Math.floor(Number(trk.aid) || 0)}` : '');
    if (!idParam) {
      inlineError = tt('musicBiliStreamErr', '無法載入 B站 音訊串流');
      renderUI();
      return;
    }
    const startSec = Math.max(0, Math.floor(Number(pos) || 0));
    const url = `https://player.bilibili.com/player.html?${idParam}&page=${trk.page || 1}&danmaku=0&autoplay=1&t=${startSec}`;
    if (!forceReload && biliEmbedEl && biliEmbedSrc === url) return;
    stopBiliEmbed();
    biliEmbedSrc = url;
    biliEmbedStartedPos = startSec;
    biliEmbedStartedAt = Date.now();

    const host = document.createElement('div');
    host.id = 'musicBiliEmbedHost';
    host.style.cssText = 'position:fixed;right:0;bottom:0;width:240px;height:135px;opacity:0.001;pointer-events:none;overflow:hidden;z-index:-1;';
    const ifr = document.createElement('iframe');
    ifr.src = url;
    ifr.setAttribute('sandbox', 'allow-scripts allow-same-origin');
    ifr.setAttribute('allow', 'autoplay');
    ifr.setAttribute('referrerpolicy', 'no-referrer');
    ifr.style.cssText = 'width:240px;height:135px;border:0;';
    host.appendChild(ifr);
    document.body.appendChild(host);
    biliEmbedEl = host;
    renderLocalVolumeUI();
  }

  function startBiliAudio(audio) {
    const epoch = playbackEpoch;
    const settled = blocked => {
      if (epoch !== playbackEpoch || audio !== biliAudio || !state.playing) return;
      autoplayBlocked = blocked;
      renderUI();
    };
    if (biliGainBridge && biliGainBridge.ctx?.state === 'suspended') {
      biliGainBridge.ctx.resume().catch(() => {});
    }
    audio.play().then(() => settled(false), () => settled(true));
  }

  async function playBilibiliTrack(trk) {
    destroyYtPlayer();
    stopBiliAudio();
    const epoch = playbackEpoch;
    activeProvider = 'bilibili';
    const r = getRoom();
    if (!r?.session) return;

    const current = () => epoch === playbackEpoch && getRoom() === r && r.joined && activeProvider === 'bilibili';
    let src = trk.streamUrl || '';
    if (!src && !trk.embedFallback && trk.url) {
      try {
        const res = await apiFn('music/resolve', { url: trk.url, refreshOnly: true }, r.session);
        if (res?.track?.streamUrl) src = res.track.streamUrl;
      } catch {}
    }
    if (!current()) return;
    const pos = expectedPosition();
    const shouldPlay = state.playing;
    if (!src) {
      if (trk.bvid || trk.aid) {
        playBilibiliEmbed(trk, pos, shouldPlay);
        lastAppliedPlayId = state.playId;
        renderUI();
        return;
      }
      inlineError = tt('musicBiliStreamErr', '無法載入 B站 音訊串流');
      renderUI();
      return;
    }
    stopBiliEmbed();

    const fullUrl = src + (src.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(r.session);
    const useCorsGain = readOnlyNativeVol && !biliCorsFallback && isSameOriginUrl(fullUrl);
    if (!biliAudio) {
      biliAudio = document.createElement('audio');
      biliAudio.preload = 'auto';
      biliAudio.playsInline = true;
      biliAudio.setAttribute('playsinline', '');
      if (useCorsGain) biliAudio.crossOrigin = 'anonymous';
      applySpeakerSink();
    }
    const audio = biliAudio;
    const trackId = trk.id;
    audio.onended = () => {
      if (current() && audio === biliAudio && state.playing) {
        reportTrackEnded(trackId, state.playId);
      }
    };
    audio.onloadedmetadata = () => {
      if (!current() || audio !== biliAudio) return;
      const dur = Math.round(Number(audio.duration) || 0);
      if (dur > 0 && !trk.duration && canControl()) {
        sendWs({ type: 'music-cmd', action: 'set-duration', trackId, duration: dur });
      }
      if (pendingPlayerSeek && pendingPlayerSeek.epoch === epoch) {
        const target = pendingPlayerSeek.pos;
        const pid = pendingPlayerSeek.playId;
        pendingPlayerSeek = null;
        try { audio.currentTime = target; } catch {}
        lastAppliedPlayId = pid;
      } else {
        const curPos = expectedPosition();
        if (curPos > 0.5) {
          try { audio.currentTime = curPos; } catch {}
        }
        lastAppliedPlayId = state.playId;
      }
      updateProgressUI();
    };
    audio.onerror = async () => {
      if (!current() || audio !== biliAudio) return;
      // If crossOrigin caused load failure on read-only volume path, retry once cleanly with a fresh element without crossOrigin.
      if (useCorsGain && !biliCorsFallback) {
        biliCorsFallback = true;
        playBilibiliTrack(trk);
        return;
      }
      // Retry once with fresh signed Bilibili CDN URL in case cached URL expired
      if (biliRefreshTriedId !== trackId && trk.url && getRoom()?.session) {
        biliRefreshTriedId = trackId;
        try {
          const res = await apiFn('music/resolve', { url: trk.url, refreshOnly: true }, getRoom().session);
          if (!current() || audio !== biliAudio) return;
          if (res?.track?.streamUrl) {
            trk.streamUrl = res.track.streamUrl;
            playBilibiliTrack(trk);
            return;
          }
        } catch {}
      }
      if (!current() || audio !== biliAudio) return;
      if (trk.bvid || trk.aid) {
        trk.streamUrl = '';
        trk.embedFallback = true;
        playBilibiliEmbed(trk, expectedPosition(), state.playing);
        lastAppliedPlayId = state.playId;
        renderUI();
        return;
      }
      inlineError = tt('musicPlayFailed', '音訊載入失敗，可切下一首或重新點歌');
      renderUI();
    };

    inlineError = '';
    autoplayBlocked = false;
    pendingPlayerSeek = { epoch, pos, playId: state.playId };
    audio.src = fullUrl;
    if (useCorsGain) {
      const bridgeRes = ensureBiliGainBridge(audio, fullUrl);
      if (bridgeRes.poisoned) {
        // Element was bound to a MediaElementAudioSourceNode before failing; discard and rebuild cleanly without crossOrigin.
        biliCorsFallback = true;
        playBilibiliTrack(trk);
        return;
      }
    }
    applyEffectiveVolume();
    if (shouldPlay) {
      startBiliAudio(audio);
    } else {
      audio.pause();
    }
    renderLocalVolumeUI();
  }

  async function playYouTubeTrack(trk, pos, shouldPlay) {
    stopBiliAudio();
    activeProvider = 'youtube';
    inlineError = '';
    autoplayBlocked = false;
    const trackId = trk.id;
    const epoch = playbackEpoch;
    ytPendingLoad = { videoId: trk.videoId, trackId };
    pendingPlayerSeek = { epoch, pos, playId: state.playId };
    if (ytPlayer && !ytReady) return;

    if (ytPlayer && ytReady) {
      try {
        if (shouldPlay) {
          ytPlayer.loadVideoById({ videoId: trk.videoId, startSeconds: pos });
          armYtAutoplayWatchdog(trackId);
        } else {
          ytPlayer.cueVideoById({ videoId: trk.videoId, startSeconds: pos });
        }
        lastAppliedPlayId = state.playId;
        pendingPlayerSeek = null;
        applyEffectiveVolume();
        renderLocalVolumeUI();
        return;
      } catch {}
    }

    try {
      const YT = await loadYouTubeIframeApi();
      if (epoch !== playbackEpoch || activeTrackId !== trackId || activeProvider !== 'youtube') return;
      pos = expectedPosition();
      if (!ytMountEl) {
        ytMountEl = document.createElement('div');
        ytMountEl.id = 'musicYtHost';
        ytMountEl.style.cssText = 'position:fixed;left:-9999px;top:0;width:220px;height:140px;opacity:0.001;pointer-events:none;overflow:hidden;';
        const inner = document.createElement('div');
        inner.id = 'musicYtPlayerMount';
        ytMountEl.appendChild(inner);
        document.body.appendChild(ytMountEl);
      }
      if (ytPlayer) {
        try { ytPlayer.destroy?.(); } catch {}
        ytPlayer = null;
      }
      ytReady = false;
      const myPlayerEpoch = ++ytPlayerEpoch;
      ytPlayer = new YT.Player('musicYtPlayerMount', {
        width: '220',
        height: '140',
        videoId: trk.videoId,
        playerVars: {
          autoplay: 0,
          controls: 0,
          disablekb: 1,
          fs: 0,
          modestbranding: 1,
          playsinline: 1,
          rel: 0,
          start: Math.floor(pos),
          origin: location.origin,
        },
        events: {
          onReady: ev => {
            if (activeProvider !== 'youtube' || ytPlayer !== ev.target || myPlayerEpoch !== ytPlayerEpoch) return;
            ytReady = true;
            try {
              const iframe = ev.target.getIframe?.();
              if (iframe) {
                iframe.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
                iframe.setAttribute('allow', 'autoplay; encrypted-media');
              }
            } catch {}
            applyEffectiveVolume();
            const pending = ytPendingLoad;
            const cur = currentTrack();
            const queuedSeek = pendingPlayerSeek && pendingPlayerSeek.epoch === playbackEpoch ? pendingPlayerSeek : null;
            pendingPlayerSeek = null;
            if (pending && cur && pending.trackId === cur.id) {
              const targetPos = queuedSeek ? queuedSeek.pos : expectedPosition();
              if (pending.videoId !== trk.videoId) {
                if (state.playing) {
                  ev.target.loadVideoById({ videoId: pending.videoId, startSeconds: targetPos });
                  armYtAutoplayWatchdog(cur.id);
                } else {
                  ev.target.cueVideoById({ videoId: pending.videoId, startSeconds: targetPos });
                }
              } else if (state.playing) {
                if (targetPos > 0.5 || queuedSeek) ev.target.seekTo?.(targetPos, true);
                ev.target.playVideo?.();
                armYtAutoplayWatchdog(cur.id);
              } else {
                if (queuedSeek) ev.target.seekTo?.(targetPos, true);
                ev.target.pauseVideo?.();
              }
              lastAppliedPlayId = queuedSeek ? queuedSeek.playId : state.playId;
            }
          },
          onStateChange: ev => {
            if (activeProvider !== 'youtube' || ytPlayer !== ev.target || myPlayerEpoch !== ytPlayerEpoch) return;
            const cur = currentTrack();
            if (!cur || cur.provider !== 'youtube') return;
            const videoId = ev.target.getVideoData?.()?.video_id;
            if (videoId && videoId !== cur.videoId) return;
            const stCode = ev.data;
            if (stCode === 1) { // PLAYING
              clearTimeout(ytAutoplayWatch);
              autoplayBlocked = false;
              inlineError = '';
              applyEffectiveVolume();
              const dur = Math.round(Number(ev.target.getDuration?.() || 0));
              const vdata = ev.target.getVideoData?.() || {};
              const needDur = dur > 0 && !cur.duration;
              const needTitle = Boolean(vdata.title && cur.title.startsWith('YouTube ('));
              if ((needDur || needTitle) && canControl()) {
                sendWs({
                  type: 'music-cmd',
                  action: 'set-meta',
                  trackId: cur.id,
                  ...(needDur ? { duration: dur } : {}),
                  ...(needTitle ? { title: vdata.title, author: vdata.author || '' } : {}),
                });
              }
              renderUI();
            } else if (stCode === 0) { // ENDED
              if (state.playing) {
                reportTrackEnded(cur.id, state.playId);
              }
            }
          },
          onError: ev => {
            if (activeProvider !== 'youtube' || ytPlayer !== ev.target || myPlayerEpoch !== ytPlayerEpoch) return;
            const code = Number(ev?.data || 0);
            inlineError = (code === 101 || code === 150)
              ? tt('musicYtNoEmbed', '此 YouTube 影片禁止外部嵌入播放，請換一個連結')
              : tt('musicYtErr', '無法載入 YouTube（需可存取 YouTube 的網路）');
            renderUI();
          },
        },
      });
    } catch {
      if (epoch === playbackEpoch && activeTrackId === trackId) {
        inlineError = tt('musicYtErr', '無法載入 YouTube（需可存取 YouTube 的網路）');
        renderUI();
      }
    }
  }

  function syncPlaybackToState(meta = null) {
    const r = getRoom();
    const trk = currentTrack();
    if (!r?.joined || !trk) {
      teardownEngines();
      renderUI();
      return;
    }

    if (state.playing) ensureProgressTimer();
    else stopProgressTimer();
    const pos = expectedPosition();
    const trackChanged = activeTrackId !== trk.id;
    const isAuthoritativeSeek = Boolean(meta?.cause === 'seek');
    if (trackChanged || !state.playing) {
      clearTimeout(duckTimer);
      duckTimer = null;
      isDucked = false;
    }
    if (trackChanged) {
      clearNearEndRetry();
      biliCorsFallback = false;
    }
    activeTrackId = trk.id;

    if (trackChanged) {
      playbackEpoch++;
      biliRefreshTriedId = '';
      lastAppliedPlayId = 0;
      pendingPlayerSeek = null;
      if (trk.provider === 'bilibili') playBilibiliTrack(trk);
      else if (trk.provider === 'youtube') playYouTubeTrack(trk, pos, state.playing);
    } else if (trk.provider === 'bilibili' && activeProvider === 'bilibili-embed') {
      if (!state.playing) {
        stopBiliEmbed();
        lastAppliedPlayId = state.playId;
      } else {
        const estEmbedPos = biliEmbedEl ? (biliEmbedStartedPos + Math.max(0, (Date.now() - biliEmbedStartedAt) / 1000)) : -999;
        const needReload = isAuthoritativeSeek
          ? (state.playId !== lastAppliedPlayId)
          : (!biliEmbedEl || Math.abs(estEmbedPos - pos) > 3.5);
        if (needReload) {
          playBilibiliEmbed(trk, pos, true, isAuthoritativeSeek);
        }
        lastAppliedPlayId = state.playId;
      }
    } else if (trk.provider === 'bilibili' && biliAudio) {
      const needForceSeek = isAuthoritativeSeek && state.playId !== lastAppliedPlayId;
      if (biliAudio.readyState >= 1) {
        if (needForceSeek || biliAudio.ended || Math.abs((biliAudio.currentTime || 0) - pos) > 1.8) {
          try { biliAudio.currentTime = pos; } catch {}
        }
        lastAppliedPlayId = state.playId;
        pendingPlayerSeek = null;
      } else if (needForceSeek) {
        pendingPlayerSeek = { epoch: playbackEpoch, pos, playId: state.playId };
      }
      if (state.playing && biliAudio.paused) {
        startBiliAudio(biliAudio);
      } else if (!state.playing && !biliAudio.paused) {
        biliAudio.pause();
      }
    } else if (trk.provider === 'youtube' && ytPlayer) {
      const needForceSeek = isAuthoritativeSeek && state.playId !== lastAppliedPlayId;
      if (ytReady) {
        try {
          const ytSt = ytPlayer.getPlayerState?.();
          const cur = Number(ytPlayer.getCurrentTime?.() || 0);
          if (needForceSeek || ytSt === 0 || Math.abs(cur - pos) > 2.0) {
            ytPlayer.seekTo?.(pos, true);
          }
          lastAppliedPlayId = state.playId;
          pendingPlayerSeek = null;
          if (state.playing) {
            ytPlayer.playVideo?.();
            armYtAutoplayWatchdog(trk.id);
          } else {
            clearTimeout(ytAutoplayWatch);
            ytPlayer.pauseVideo?.();
          }
        } catch {}
      } else if (needForceSeek) {
        pendingPlayerSeek = { epoch: playbackEpoch, pos, playId: state.playId };
      }
    }

    applyEffectiveVolume();
    onActiveChange?.();
    renderUI();
  }

  function canControl() {
    return !state.locked || Boolean(isHost?.());
  }

  function commitSeek(rawPos, gestureTrackId = '', gestureBasePlayId = null) {
    const trk = currentTrack();
    if (!trk || !canControl() || (gestureTrackId && gestureTrackId !== trk.id)) {
      clearSeekPending();
      updateProgressUI();
      return;
    }
    const dur = Math.max(0, Number(trk.duration || 0));
    if (dur <= 0) {
      clearSeekPending();
      updateProgressUI();
      return;
    }
    const target = Math.max(0, Math.min(dur, Math.round(Number(rawPos) || 0)));
    const useBasePlayId = Number.isInteger(Number(gestureBasePlayId)) && Number(gestureBasePlayId) > 0
      ? Number(gestureBasePlayId)
      : state.playId;
    if (seekPending) {
      seekQueuedTarget = { trackId: trk.id, target, basePlayId: useBasePlayId };
      return;
    }
    seekQueuedTarget = null;
    const requestId = `sk_${++seekSeq}_${Date.now().toString(36)}`;
    const myEpoch = roomEpoch;
    const timer = setTimeout(() => {
      if (seekPending && seekPending.requestId === requestId && myEpoch === roomEpoch) {
        clearSeekPending();
        seekQueuedTarget = null;
        updateProgressUI();
      }
    }, 2200);
    seekPending = {
      roomEpoch: myEpoch,
      trackId: trk.id,
      basePlayId: useBasePlayId,
      requestId,
      target,
      timer,
    };
    const ok = sendWs({
      type: 'music-cmd',
      action: 'seek',
      trackId: trk.id,
      basePlayId: useBasePlayId,
      requestId,
      position: target,
    });
    if (ok === false) {
      clearSeekPending();
      seekQueuedTarget = null;
      updateProgressUI();
    } else if ($('musicTimeCur')) {
      $('musicTimeCur').textContent = formatTime(target);
    }
  }

  function renderLocalVolumeUI() {
    const volRange = $('musicVolRange');
    const pct = Math.round(musicVol * 100);
    if (volRange && volRange.value !== String(pct)) volRange.value = String(pct);
    if ($('musicVolVal')) $('musicVolVal').textContent = `${pct}%`;
    const muteBtn = $('musicMuteBtn');
    if (muteBtn) {
      muteBtn.setAttribute('aria-pressed', String(musicMuted));
      const useEl = muteBtn.querySelector('use');
      if (useEl) useEl.setAttribute('href', musicMuted ? '#i-volume-off' : '#i-volume');
    }
    const duckChk = $('musicDuckToggle');
    if (duckChk) duckChk.checked = musicDuckEnabled;
    const embedNote = $('musicEmbedNote');
    if (embedNote) {
      const isEmbed = activeProvider === 'bilibili-embed' && Boolean(currentTrack());
      embedNote.hidden = !isEmbed;
    }
  }

  function updateProgressUI() {
    const trk = currentTrack();
    const seek = $('musicSeekRange');
    const curEl = $('musicTimeCur');
    const durEl = $('musicTimeDur');
    if (!trk) {
      if (seek) { seek.value = '0'; seek.max = '100'; seek.disabled = true; }
      if (curEl) curEl.textContent = '0:00';
      if (durEl) durEl.textContent = '0:00';
      return;
    }
    const dur = Math.max(0, Number(trk.duration || 0));
    const duration = dur > 0 ? formatTime(dur) : '--:--';
    if (durEl && durEl.textContent !== duration) durEl.textContent = duration;
    if (isSeekLocked()) {
      if (seek) {
        const disabled = !canControl() || dur <= 0;
        if (seek.disabled !== disabled) seek.disabled = disabled;
      }
      return;
    }
    let pos = expectedPosition();
    if (activeProvider === 'bilibili' && biliAudio && biliAudio.readyState >= 1) {
      const current = Number(biliAudio.currentTime);
      if (Number.isFinite(current) && current >= 0) pos = current;
    } else if (activeProvider === 'youtube' && ytPlayer && ytReady) {
      try {
        const ytPos = Number(ytPlayer.getCurrentTime?.());
        if (Number.isFinite(ytPos) && ytPos >= 0) pos = ytPos;
      } catch {}
    }
    const elapsed = formatTime(pos);
    if (curEl && curEl.textContent !== elapsed) curEl.textContent = elapsed;
    if (seek) {
      const max = String(dur > 0 ? dur : 100);
      const value = String(dur > 0 ? Math.min(dur, Math.floor(pos)) : 0);
      const disabled = !canControl() || dur <= 0;
      if (seek.max !== max) seek.max = max;
      if (seek.value !== value) seek.value = value;
      if (seek.disabled !== disabled) seek.disabled = disabled;
    }
  }

  function renderUI() {
    const hostOk = Boolean(isHost?.());
    const ctrlOk = canControl();
    const trk = currentTrack();

    const input = $('musicUrlInput');
    const addBtn = $('musicAddBtn');
    if (input) input.disabled = !ctrlOk || resolving;
    if (addBtn) {
      addBtn.disabled = !ctrlOk || resolving;
      addBtn.textContent = resolving ? '…' : '+';
    }
    const lockBtn = $('musicLockBtn');
    if (lockBtn) {
      lockBtn.hidden = !hostOk;
      lockBtn.setAttribute('aria-pressed', String(Boolean(state.locked)));
      lockBtn.title = state.locked
        ? tt('musicUnlockHint', '目前已鎖定（僅房主可控），點擊開放全房點歌')
        : tt('musicLockHint', '點擊鎖定點歌台（禁止其他成員操作）');
      const lockLbl = lockBtn.querySelector('span');
      if (lockLbl) lockLbl.textContent = state.locked ? tt('musicLockedShort', '僅房主') : tt('musicOpenShort', '全房可控');
    }
    const lockNotice = $('musicLockNotice');
    if (lockNotice) lockNotice.hidden = !(state.locked && !hostOk);

    const unlockBtn = $('musicUnlockAudioBtn');
    if (unlockBtn) unlockBtn.hidden = !autoplayBlocked;
    const errEl = $('musicErrorText');
    if (errEl) {
      errEl.hidden = !inlineError;
      errEl.textContent = inlineError;
    }

    const emptyEl = $('musicEmptyState');
    const nowCard = $('musicNowCard');
    if (emptyEl) emptyEl.hidden = Boolean(trk);
    if (nowCard) nowCard.hidden = !trk;
    if (trk) {
      const thumbEl = $('musicThumb');
      if (thumbEl) {
        if (trk.thumb) {
          thumbEl.src = trk.thumb;
          thumbEl.hidden = false;
        } else {
          thumbEl.hidden = true;
        }
      }
      if ($('musicNowTitle')) {
        $('musicNowTitle').textContent = trk.title;
        $('musicNowTitle').title = trk.title;
      }
      if ($('musicNowSub')) {
        const srcBadge = trk.provider === 'youtube' ? 'YouTube' : 'Bilibili';
        const by = trk.addedBy ? ` · ${trk.addedBy}` : '';
        $('musicNowSub').textContent = `${srcBadge}${trk.author ? ' · ' + trk.author : ''}${by}`;
      }
      if ($('musicPlayBtn')) {
        $('musicPlayBtn').disabled = !ctrlOk;
        $('musicPlayBtn').setAttribute('aria-pressed', String(Boolean(state.playing)));
        $('musicPlayBtn').title = state.playing ? tt('musicPause', '暫停') : tt('musicPlay', '播放');
        const useEl = $('musicPlayBtn').querySelector('use');
        if (useEl) useEl.setAttribute('href', state.playing ? '#i-pause' : '#i-play');
      }
      if ($('musicPrevBtn')) $('musicPrevBtn').disabled = !ctrlOk || state.queue.length < 2;
      if ($('musicNextBtn')) $('musicNextBtn').disabled = !ctrlOk || state.queue.length < 2;
      if ($('musicLoopBtn')) {
        $('musicLoopBtn').disabled = !ctrlOk;
        $('musicLoopBtn').dataset.mode = state.loopMode;
        $('musicLoopBtn').setAttribute('aria-pressed', String(state.loopMode !== 'off'));
        const loopMap = {
          list: tt('musicLoopList', '列表循環'),
          one: tt('musicLoopOne', '單曲循環'),
          off: tt('musicLoopOff', '順序播放'),
        };
        $('musicLoopBtn').title = loopMap[state.loopMode] || loopMap.list;
        const lbl = $('musicLoopBtn').querySelector('.music-loop-tag');
        if (lbl) lbl.textContent = state.loopMode === 'one' ? '1' : '';
      }
    }
    updateProgressUI();
    renderLocalVolumeUI();

    const qHead = $('musicQueueHead');
    const qList = $('musicQueueList');
    const qClear = $('musicClearBtn');
    if (qHead) qHead.hidden = state.queue.length === 0;
    if ($('musicQueueCount')) $('musicQueueCount').textContent = String(state.queue.length);
    if (qClear) {
      qClear.hidden = state.queue.length === 0 || !ctrlOk;
      qClear.disabled = !ctrlOk;
    }
    if (qList) {
      qList.hidden = state.queue.length === 0;
      qList.replaceChildren(...state.queue.map((item, idx) => {
        const row = document.createElement('div');
        row.className = 'music-q-item' + (idx === state.currentIndex ? ' is-current' : '');

        const main = document.createElement('button');
        main.type = 'button';
        main.className = 'music-q-main';
        main.disabled = !ctrlOk;
        main.title = item.title;
        main.onclick = () => {
          if (!canControl()) return;
          sendWs({ type: 'music-cmd', action: 'jump', index: idx });
        };

        const badge = document.createElement('span');
        badge.className = 'music-q-badge';
        badge.dataset.src = item.provider;
        badge.textContent = item.provider === 'youtube' ? 'YT' : 'B站';

        const title = document.createElement('span');
        title.className = 'music-q-title';
        title.textContent = item.title;

        main.append(badge, title);
        row.appendChild(main);

        if (ctrlOk) {
          const del = document.createElement('button');
          del.type = 'button';
          del.className = 'button quiet icon-button music-q-del';
          del.title = tt('musicRemove', '移除');
          del.setAttribute('aria-label', tt('musicRemove', '移除'));
          del.textContent = '×';
          del.onclick = e => {
            e.stopPropagation();
            if (!canControl()) return;
            sendWs({ type: 'music-cmd', action: 'remove', index: idx });
          };
          row.appendChild(del);
        }
        return row;
      }));
    }
  }

  async function submitMusicUrl() {
    const r = getRoom();
    const input = $('musicUrlInput');
    if (!r?.joined || !input || resolving) return;
    if (!canControl()) {
      inlineError = tt('musicLockedDenied', '房主已鎖定點歌台，目前僅房主可點歌');
      renderUI();
      return;
    }
    const raw = input.value.trim();
    if (!raw) return;
    resolving = true;
    inlineError = '';
    renderUI();
    try {
      const res = await apiFn('music/resolve', { url: raw }, r.session);
      if (getRoom() === r && r.joined && res?.track) {
        input.value = '';
        sendWs({ type: 'music-cmd', action: 'add', track: res.track });
      }
    } catch (err) {
      if (getRoom() === r) inlineError = err?.message || tt('musicResolveErr', '連結解析失敗，請確認為有效 YouTube 或 B站 連結');
    } finally {
      if (getRoom() === r) {
        resolving = false;
        renderUI();
      }
    }
  }

  function persistMusicVolSoon(immediate = false) {
    if (volSaveTimer) { clearTimeout(volSaveTimer); volSaveTimer = null; }
    const write = () => {
      try { localStorage.setItem(MUSIC_VOL_KEY, String(musicVol)); } catch {}
    };
    if (immediate) write();
    else volSaveTimer = setTimeout(write, 250);
  }

  function bindUI() {
    const form = $('musicAddForm');
    if (form && !form.dataset.bound) {
      form.dataset.bound = '1';
      form.onsubmit = e => {
        e.preventDefault();
        submitMusicUrl();
      };
    }
    if ($('musicPlayBtn') && !$('musicPlayBtn').dataset.bound) {
      $('musicPlayBtn').dataset.bound = '1';
      $('musicPlayBtn').onclick = () => {
        if (!canControl() || !state.queue.length) return;
        sendWs({ type: 'music-cmd', action: state.playing ? 'pause' : 'play' });
      };
    }
    if ($('musicPrevBtn') && !$('musicPrevBtn').dataset.bound) {
      $('musicPrevBtn').dataset.bound = '1';
      $('musicPrevBtn').onclick = () => {
        if (!canControl() || state.queue.length < 2) return;
        sendWs({ type: 'music-cmd', action: 'prev' });
      };
    }
    if ($('musicNextBtn') && !$('musicNextBtn').dataset.bound) {
      $('musicNextBtn').dataset.bound = '1';
      $('musicNextBtn').onclick = () => {
        if (!canControl() || state.queue.length < 2) return;
        sendWs({ type: 'music-cmd', action: 'next' });
      };
    }
    if ($('musicLoopBtn') && !$('musicLoopBtn').dataset.bound) {
      $('musicLoopBtn').dataset.bound = '1';
      $('musicLoopBtn').onclick = () => {
        if (!canControl()) return;
        sendWs({ type: 'music-cmd', action: 'loop' });
      };
    }
    if ($('musicClearBtn') && !$('musicClearBtn').dataset.bound) {
      $('musicClearBtn').dataset.bound = '1';
      $('musicClearBtn').onclick = () => {
        if (!canControl()) return;
        sendWs({ type: 'music-cmd', action: 'clear' });
      };
    }
    if ($('musicLockBtn') && !$('musicLockBtn').dataset.bound) {
      $('musicLockBtn').dataset.bound = '1';
      $('musicLockBtn').onclick = () => {
        if (!isHost?.()) return;
        sendWs({ type: 'music-cmd', action: 'set-lock', locked: !state.locked });
      };
    }
    const seek = $('musicSeekRange');
    if (seek && !seek.dataset.bound) {
      seek.dataset.bound = '1';
      const startFreshGesture = () => {
        const cur = currentTrack();
        if (seek.disabled || !canControl() || !cur) return;
        clearDragGesture();
        dragGesture = {
          roomEpoch,
          trackId: cur.id,
          basePlayId: state.playId,
          changed: false,
          invalidated: false,
          endTimer: null,
        };
      };
      const scheduleGestureRelease = () => {
        // Release uncommitted or invalidated gesture once the pointer/key interaction finishes (never touches seekPending).
        if (!dragGesture) return;
        const g = dragGesture;
        if (g.endTimer) clearTimeout(g.endTimer);
        g.endTimer = setTimeout(() => {
          if (dragGesture === g) {
            clearDragGesture();
            updateProgressUI();
          }
        }, 80);
      };
      seek.onpointerdown = startFreshGesture;
      seek.onpointerup = scheduleGestureRelease;
      seek.onlostpointercapture = scheduleGestureRelease;
      seek.onkeydown = e => {
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
          if (!dragGesture || dragGesture.invalidated) startFreshGesture();
          else if (dragGesture.endTimer) { clearTimeout(dragGesture.endTimer); dragGesture.endTimer = null; }
        }
      };
      seek.onkeyup = e => {
        if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) {
          scheduleGestureRelease();
        }
      };
      const cancelDrag = () => {
        if (dragGesture) {
          invalidateDragGesture();
          scheduleGestureRelease();
          updateProgressUI();
        }
      };
      seek.onpointercancel = cancelDrag;
      seek.onblur = cancelDrag;
      seek.oninput = () => {
        if (dragGesture?.invalidated) {
          // Stale pointer/key still moving after track change or lock: do NOT re-arm on the new track!
          updateProgressUI();
          return;
        }
        if (!dragGesture) {
          // Assistive / pointer-less direct input starts a gesture cleanly.
          startFreshGesture();
        } else if (dragGesture.endTimer) {
          clearTimeout(dragGesture.endTimer);
          dragGesture.endTimer = null;
        }
        if (dragGesture && !dragGesture.invalidated) {
          dragGesture.changed = true;
          if ($('musicTimeCur')) $('musicTimeCur').textContent = formatTime(seek.value);
        }
      };
      seek.onchange = () => {
        const g = dragGesture;
        clearDragGesture();
        const cur = currentTrack();
        if (g && (g.invalidated || g.roomEpoch !== roomEpoch || !cur || g.trackId !== cur.id)) {
          // Track changed, cancelled, or room left mid-drag: discard stale change!
          updateProgressUI();
          return;
        }
        commitSeek(seek.value, g?.trackId || cur?.id || '', g?.basePlayId ?? state.playId);
      };
    }
    const volRange = $('musicVolRange');
    if (volRange && !volRange.dataset.bound) {
      volRange.dataset.bound = '1';
      volRange.oninput = () => {
        musicVol = Math.max(0, Math.min(1, Number(volRange.value) / 100));
        if (musicVol > 0 && musicMuted) {
          musicMuted = false;
          try { localStorage.setItem(MUSIC_MUTE_KEY, '0'); } catch {}
        }
        persistMusicVolSoon(false);
        renderLocalVolumeUI();
        applyEffectiveVolume();
      };
      volRange.onchange = () => {
        persistMusicVolSoon(true);
      };
    }
    if ($('musicMuteBtn') && !$('musicMuteBtn').dataset.bound) {
      $('musicMuteBtn').dataset.bound = '1';
      $('musicMuteBtn').onclick = () => {
        musicMuted = !musicMuted;
        try { localStorage.setItem(MUSIC_MUTE_KEY, musicMuted ? '1' : '0'); } catch {}
        applyEffectiveVolume();
        renderLocalVolumeUI();
      };
    }
    const duckChk = $('musicDuckToggle');
    if (duckChk && !duckChk.dataset.bound) {
      duckChk.dataset.bound = '1';
      duckChk.onchange = () => {
        musicDuckEnabled = Boolean(duckChk.checked);
        try { localStorage.setItem(MUSIC_DUCK_KEY, musicDuckEnabled ? '1' : '0'); } catch {}
        if (!musicDuckEnabled) {
          clearTimeout(duckTimer);
          duckTimer = null;
          isDucked = false;
        }
        applyEffectiveVolume();
      };
    }
    if ($('musicUnlockAudioBtn') && !$('musicUnlockAudioBtn').dataset.bound) {
      $('musicUnlockAudioBtn').dataset.bound = '1';
      $('musicUnlockAudioBtn').onclick = () => {
        autoplayBlocked = false;
        if (biliGainBridge && biliGainBridge.ctx?.state === 'suspended') {
          biliGainBridge.ctx.resume().catch(() => {});
        }
        if (activeProvider === 'bilibili' && biliAudio) {
          biliAudio.play().catch(() => {});
        } else if (activeProvider === 'youtube' && ytPlayer && ytReady) {
          try { ytPlayer.playVideo?.(); } catch {}
        }
        renderUI();
      };
    }
    renderUI();
  }

  function needsSpeechLevels() {
    return Boolean(musicDuckEnabled && state.playing && activeTrackId &&
      activeProvider !== 'bilibili-embed' && effectiveVolume() > 0);
  }

  function onSpeakingChanged(anySpeaking) {
    if (!needsSpeechLevels()) return;
    if (anySpeaking) {
      if (duckTimer) { clearTimeout(duckTimer); duckTimer = null; }
      if (!isDucked) {
        isDucked = true;
        applyEffectiveVolume();
      }
    } else if (isDucked && !duckTimer) {
      duckTimer = setTimeout(() => {
        duckTimer = null;
        isDucked = false;
        applyEffectiveVolume();
      }, 1400);
    }
  }

  function handleWsMessage(msg) {
    if (!msg?.type) return false;
    if (msg.type === 'music-state' && msg.state) {
      if (Number.isFinite(Number(msg.serverNow))) {
        clockSkewMs = Number(msg.serverNow) - Date.now();
      }
      state = {
        locked: Boolean(msg.state.locked),
        queue: Array.isArray(msg.state.queue) ? msg.state.queue : [],
        currentIndex: Number.isFinite(Number(msg.state.currentIndex)) ? Number(msg.state.currentIndex) : -1,
        playing: Boolean(msg.state.playing),
        position: Number(msg.state.position) || 0,
        updatedAt: Number(msg.state.updatedAt) || Date.now(),
        playId: Number(msg.state.playId) || 1,
        loopMode: ['list', 'one', 'off'].includes(msg.state.loopMode) ? msg.state.loopMode : 'list',
      };
      const cur = currentTrack();
      if (dragGesture && !dragGesture.invalidated && (!cur || cur.id !== dragGesture.trackId || !canControl())) {
        invalidateDragGesture();
      }
      if (seekPending) {
        const selfUid = Number(getRoom()?.uid || 0);
        const byMatches = !msg.by || !selfUid || Number(msg.by) === selfUid;
        const matchedOwnSuccess = Boolean(!msg.stale && msg.cause === 'seek' && msg.requestId && msg.requestId === seekPending.requestId && byMatches);
        const matchedStale = Boolean(msg.stale && msg.requestId && msg.requestId === seekPending.requestId);
        const invalidated = !cur || cur.id !== seekPending.trackId || !canControl();
        if (matchedOwnSuccess || matchedStale || invalidated) {
          // Only our own successful ACK advances an active second gesture's basePlayId and permits queued resend; stale never auto-resends!
          if (matchedOwnSuccess && dragGesture && !dragGesture.invalidated && dragGesture.trackId === cur?.id) {
            dragGesture.basePlayId = state.playId;
          }
          const queued = (matchedOwnSuccess && seekQueuedTarget && seekQueuedTarget.trackId === cur?.id)
            ? seekQueuedTarget
            : null;
          seekQueuedTarget = null;
          clearSeekPending();
          syncPlaybackToState(msg);
          if (queued !== null && (!dragGesture || dragGesture.invalidated)) {
            commitSeek(queued.target, cur?.id || '', state.playId);
          }
          return true;
        }
      }
      syncPlaybackToState(msg);
      return true;
    }
    if (msg.type === 'music-denied') {
      if (seekPending && (!msg.requestId || msg.requestId === seekPending.requestId)) {
        clearSeekPending();
        seekQueuedTarget = null;
      }
      if (!canControl()) invalidateDragGesture();
      inlineError = msg.code === 'RATE_LIMITED'
        ? tt('musicRateLimited', '操作過於頻繁，請稍後再試')
        : tt('musicLockedDenied', '房主已鎖定點歌台，目前僅房主可操作');
      renderUI();
      return true;
    }
    if (msg.type === 'music-error' && msg.error) {
      inlineError = String(msg.error);
      renderUI();
      return true;
    }
    return false;
  }

  function onWsDisconnected() {
    if (seekPending || dragGesture) {
      invalidateDragGesture();
      clearSeekPending();
      seekQueuedTarget = null;
      updateProgressUI();
    }
  }

  function onLeaveRoom() {
    roomEpoch++;
    resolving = false;
    if (volSaveTimer) { clearTimeout(volSaveTimer); volSaveTimer = null; }
    state = { locked: false, queue: [], currentIndex: -1, playing: false, position: 0, updatedAt: 0, playId: 1, loopMode: 'list' };
    teardownEngines();
    renderUI();
  }

  return {
    bindUI,
    renderUI,
    handleWsMessage,
    onSpeakingChanged,
    needsSpeechLevels,
    onVolumeOrDeafenChanged: () => applyEffectiveVolume(),
    onSpeakerChanged: () => applySpeakerSink(),
    onHostChanged: () => renderUI(),
    onWsDisconnected,
    onLeaveRoom,
    isActive: () => Boolean(state.playing && currentTrack()),
  };
}
