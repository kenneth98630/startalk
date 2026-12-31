// StarTalk v2.3.2 — Vibe Module (RMS Breathing Voice Ring, Synced Music Bot, Custom Soundboard, Ambient Auto-Ducking, Physics Sticker Throw)
import { initMusicBot } from '/music.js?v=132';
import { initSoundboard } from '/soundboard.js?v=1';

const AMBIENT_SCENES = [
  { id: 'rain', label: '深夜細雨' },
  { id: 'fire', label: '溫暖壁爐' },
  { id: 'cafe', label: '深夜咖啡' },
];

const AMBIENT_VOL_KEY = 'startalk_vibe_ambient_vol';

export function initVibeModule(ctx) {
  const {
    getRoom,
    sendWs,
    isHost,
    getAudioContext,
    getStickerList,
    apiFn,
    getMasterGain,
    getSpeakerId,
    injectMicPcm16,
    canInjectMic,
    stopInjectedMicAudio,
    updateInjectedMicGain,
    hasActiveMicInject,
    t,
  } = ctx;
  const $ = id => document.getElementById(id);

  let activeVibeTab = 'music'; // 'music' | 'sfx' | 'ambient'
  let ambientScene = 'off';

  const syncActiveDot = () => {
    const active = ambientScene !== 'off' || Boolean(musicBot?.isActive?.()) || Boolean(soundboard?.isActive?.());
    if ($('vibeActiveDot')) $('vibeActiveDot').hidden = !active;
    if ($('moreVibeDot')) $('moreVibeDot').hidden = !active;
  };

  const musicBot = initMusicBot({
    getRoom,
    sendWs,
    isHost,
    apiFn,
    getAudioContext,
    getMasterGain,
    getSpeakerId,
    t,
    onActiveChange: syncActiveDot,
  });

  const soundboard = initSoundboard({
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
    t,
    onActiveChange: syncActiveDot,
  });

  // Clean up any legacy soundboard keys in localStorage
  try {
    localStorage.removeItem('startalk_sb_custom_v2');
    localStorage.removeItem('startalk_vibe_entry_chime_v2');
    localStorage.removeItem('startalk_sb_vol');
  } catch {}

  // =========================================================================
  // #2: RMS-Driven Breathing Voice Ring (Pure GPU, Zero Idle Cost)
  // =========================================================================
  const smoothEnergy = new Map();
  function onAudioLevels(levelsMap, anySpeaking) {
    const r = getRoom();
    if (!r?.joined) return;
    const speakingNow = Boolean(anySpeaking);
    updateAmbientDucking(speakingNow);
    musicBot?.onSpeakingChanged?.(speakingNow);
    // Skip decorative DOM updates when minimized or Alt+Tabbed behind a full-screen game (zero GPU/CPU cost).
    if (!levelsMap || document.hidden || $('voiceStage')?.hidden ||
        (typeof document.hasFocus === 'function' && !document.hasFocus())) return;
    if (!levelsMap.size && !smoothEnergy.size) return;

    // Only visit speakers and cards still fading out. Cache numbers, not DOM nodes.
    for (const uid of levelsMap.keys()) {
      if (!smoothEnergy.has(uid)) smoothEnergy.set(uid, 0);
    }
    for (const [uid, prev] of smoothEnergy) {
      const view = r.memberViews?.get(uid);
      const card = view?.card;
      if (!card) {
        smoothEnergy.delete(uid);
        continue;
      }
      const raw = Number(levelsMap.get(uid) || 0);
      const next = raw > prev ? prev * 0.35 + raw * 0.65 : prev * 0.72 + raw * 0.28;
      const clamped = next < 0.015 ? 0 : Math.min(1, next);
      // Keep decaying even when the change is too small to warrant a CSS write.
      // Otherwise energy below ~0.043 can stay in the map forever after silence.
      if (clamped) smoothEnergy.set(uid, clamped);
      else smoothEnergy.delete(uid);
      const drawn = view.drawnEnergy || 0;
      const peak = clamped >= 0.58;
      if (Math.abs(clamped - drawn) >= 0.012 || (clamped === 0 && drawn !== 0) || peak !== (drawn >= 0.58)) {
        view.drawnEnergy = clamped;
        card.style.setProperty('--speak-energy', clamped.toFixed(3));
        if (peak !== (drawn >= 0.58)) card.classList.toggle('is-laugh-peak', peak);
      }
    }
  }

  // =========================================================================
  // #6: Room-Synced Ambient Audio with Speech Auto-Ducking (Zero Idle Cost)
  // =========================================================================
  let ambientVol = 0.45;
  try {
    const raw = localStorage.getItem(AMBIENT_VOL_KEY);
    if (raw !== null) {
      const saved = Number(raw);
      if (Number.isFinite(saved) && saved >= 0 && saved <= 1) ambientVol = saved;
    }
  } catch {}
  let ambNodes = null;
  let ambDuckTimer = null;
  let ambDucked = false;

  function stopAmbientAudio(immediate = false) {
    if (ambDuckTimer) { clearTimeout(ambDuckTimer); ambDuckTimer = null; }
    ambDucked = false;
    if (!ambNodes) return;
    const nodes = ambNodes;
    ambNodes = null;
    const cleanup = () => {
      try { nodes.src?.stop?.(); nodes.src?.disconnect?.(); nodes.filter?.disconnect?.(); nodes.master?.disconnect?.(); } catch {}
    };
    if (immediate) {
      cleanup();
      return;
    }
    try {
      if (nodes.master && nodes.ac) nodes.master.gain.setTargetAtTime(0.0001, nodes.ac.currentTime, 0.12);
      setTimeout(cleanup, 300);
    } catch {
      cleanup();
    }
  }

  function effectiveAmbientGain() {
    const r = getRoom();
    if (!r?.joined || r.deafened || r.serverDeafened || ambientScene === 'off') return 0.0001;
    const master = typeof ctx.getMasterGain === 'function' ? Math.max(0, Math.min(1, Number(ctx.getMasterGain()))) : 1;
    const base = Math.max(0, Math.min(1, ambientVol)) * master * 0.18;
    return Math.max(0.0001, ambDucked ? base * 0.4 : base);
  }

  function applyAmbientGainSmooth(tau = 0.25) {
    if (!ambNodes?.master || !ambNodes.ac) return;
    const liveAc = getAudioContext?.();
    if (ambNodes.ac.state === 'closed' || (liveAc && ambNodes.ac !== liveAc)) {
      if (ambientScene !== 'off') startAmbientAudio(ambientScene);
      return;
    }
    try { ambNodes.master.gain.setTargetAtTime(effectiveAmbientGain(), ambNodes.ac.currentTime, tau); } catch {}
  }

  function startAmbientAudio(scene) {
    ambientScene = AMBIENT_SCENES.some(s => s.id === scene) ? scene : 'off';
    syncAmbientUI();
    stopAmbientAudio();
    const r = getRoom();
    if (ambientScene === 'off' || !r?.joined || r.deafened || r.serverDeafened) return;
    const ac = getAudioContext?.();
    if (!ac) return;
    try {
      if (ac.state === 'suspended') ac.resume().catch(() => {});
      const len = ac.sampleRate * 3;
      const buf = ac.createBuffer(1, len, ac.sampleRate);
      const data = buf.getChannelData(0);
      let lastOut = 0;
      for (let i = 0; i < len; i++) {
        const w = Math.random() * 2 - 1;
        if (ambientScene === 'fire') {
          lastOut = (lastOut + 0.02 * w) / 1.02;
          data[i] = lastOut * 2.8 + (Math.random() > 0.9985 ? (Math.random() * 0.45 - 0.22) : 0);
        } else if (ambientScene === 'cafe') {
          lastOut = (lastOut + 0.05 * w) / 1.05;
          data[i] = lastOut * 1.9;
        } else {
          lastOut = (lastOut + 0.12 * w) / 1.12;
          data[i] = lastOut * 1.4;
        }
      }
      const src = ac.createBufferSource();
      src.buffer = buf;
      src.loop = true;
      const filter = ac.createBiquadFilter();
      filter.type = ambientScene === 'rain' ? 'bandpass' : 'lowpass';
      filter.frequency.value = ambientScene === 'rain' ? 1100 : (ambientScene === 'fire' ? 360 : 620);
      if (ambientScene === 'rain') filter.Q.value = 0.55;
      const master = ac.createGain();
      master.gain.setValueAtTime(0.0001, ac.currentTime);
      master.gain.setTargetAtTime(effectiveAmbientGain(), ac.currentTime, 0.35);
      src.connect(filter);
      filter.connect(master);
      master.connect(ac.destination);
      src.start();
      ambNodes = { ac, src, filter, master };
    } catch {}
  }

  function updateAmbientDucking(anySpeaking) {
    if (!ambNodes || ambientScene === 'off') return;
    if (anySpeaking) {
      if (ambDuckTimer) { clearTimeout(ambDuckTimer); ambDuckTimer = null; }
      if (!ambDucked) { ambDucked = true; applyAmbientGainSmooth(0.18); }
    } else if (ambDucked && !ambDuckTimer) {
      ambDuckTimer = setTimeout(() => {
        ambDuckTimer = null;
        ambDucked = false;
        applyAmbientGainSmooth(0.45);
      }, 1500);
    }
  }

  function syncAmbientUI() {
    const hostOk = Boolean(isHost?.());
    for (const btn of document.querySelectorAll('#vibeAmbientList .vibe-amb-card')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.scene === ambientScene));
      btn.disabled = !hostOk;
    }
    if ($('vibeAmbientOffBtn')) {
      $('vibeAmbientOffBtn').hidden = ambientScene === 'off';
      $('vibeAmbientOffBtn').disabled = !hostOk;
    }
    if ($('vibeAmbientHint')) $('vibeAmbientHint').hidden = hostOk;
    syncActiveDot();
    musicBot?.onHostChanged?.();
    soundboard?.onHostChanged?.();
  }

  // =========================================================================
  // #8: Physics Bouncing Sticker Throw (Integrated into Chat Sticker Picker)
  // =========================================================================
  let throwModeActive = false;
  const bodies = [];
  const sparkles = [];
  const imgCache = new Map();
  let physRaf = 0;
  let lastThrowSentAt = 0;

  function loadStickerImg(src) {
    let img = imgCache.get(src);
    if (!img) {
      img = new Image();
      img.decoding = 'async';
      img.src = src;
      imgCache.set(src, img);
    }
    return img;
  }

  function stopPhysicsLoop() {
    if (physRaf) { cancelAnimationFrame(physRaf); physRaf = 0; }
    bodies.length = 0;
    sparkles.length = 0;
    const canvas = $('vibePhysicsCanvas');
    if (canvas) { canvas.width = 1; canvas.height = 1; }
  }

  function spawnSparkles(x, y) {
    for (let i = 0; i < 8; i++) {
      const ang = (Math.PI * 2 * i) / 8 + Math.random() * 0.4;
      const spd = 2.2 + Math.random() * 3.2;
      sparkles.push({ x, y, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd - 1.5, life: 1 });
    }
  }

  function spawnPhysicsSticker(opts) {
    if (document.hidden || ctx.skipBackgroundEffects?.() || !opts?.src) return;
    const canvas = $('vibePhysicsCanvas');
    if (!canvas) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    if (canvas.width !== vw || canvas.height !== vh) {
      canvas.width = vw;
      canvas.height = vh;
    }
    if (bodies.length >= 12) bodies.shift();
    const fromLeft = Boolean(opts.fromLeft);
    const size = vw <= 520 ? 52 : 64;
    bodies.push({
      id: opts.stickerId || '',
      img: loadStickerImg(opts.src),
      x: fromLeft ? 28 : vw - 28,
      y: vh * (0.28 + Math.random() * 0.22),
      vx: (fromLeft ? 1 : -1) * (opts.speedX || (5 + Math.random() * 5)),
      vy: -(opts.speedY || (6 + Math.random() * 4)),
      rot: 0,
      vrot: (fromLeft ? 1 : -1) * (0.04 + Math.random() * 0.06),
      size,
      bornAt: performance.now(),
      sparked: false,
    });
    if (!physRaf) physRaf = requestAnimationFrame(stepPhysics);
  }

  function stepPhysics(now) {
    physRaf = 0;
    const canvas = $('vibePhysicsCanvas');
    if (!canvas || document.hidden || ctx.skipBackgroundEffects?.() || (bodies.length === 0 && sparkles.length === 0)) {
      stopPhysicsLoop();
      return;
    }
    const c = canvas.getContext('2d');
    if (!c) { stopPhysicsLoop(); return; }
    const w = canvas.width;
    const h = canvas.height;
    const floor = h - 92;
    c.clearRect(0, 0, w, h);

    for (let i = bodies.length - 1; i >= 0; i--) {
      const b = bodies[i];
      const age = now - b.bornAt;
      if (age > 4200) { bodies.splice(i, 1); continue; }
      b.vy += 0.42;
      b.x += b.vx;
      b.y += b.vy;
      b.rot += b.vrot;
      const half = b.size / 2;
      if (b.x < half) { b.x = half; b.vx = Math.abs(b.vx) * 0.72; }
      else if (b.x > w - half) { b.x = w - half; b.vx = -Math.abs(b.vx) * 0.72; }
      if (b.y > floor - half) {
        b.y = floor - half;
        b.vy = -Math.abs(b.vy) * 0.56;
        b.vx *= 0.88;
        b.vrot *= 0.85;
      }
      for (let j = i - 1; j >= 0; j--) {
        const o = bodies[j];
        if (!b.sparked && o.id === b.id && Math.hypot(o.x - b.x, o.y - b.y) < b.size * 0.9) {
          b.sparked = true;
          o.sparked = true;
          spawnSparkles((b.x + o.x) / 2, (b.y + o.y) / 2);
        }
      }
      const alpha = age > 3400 ? Math.max(0, 1 - (age - 3400) / 800) : 1;
      if (b.img.complete && b.img.naturalWidth > 0) {
        c.save();
        c.globalAlpha = alpha;
        c.translate(b.x, b.y);
        c.rotate(b.rot);
        c.drawImage(b.img, -half, -half, b.size, b.size);
        c.restore();
      }
    }

    for (let i = sparkles.length - 1; i >= 0; i--) {
      const sp = sparkles[i];
      sp.x += sp.vx;
      sp.y += sp.vy;
      sp.vy += 0.14;
      sp.life -= 0.032;
      if (sp.life <= 0) { sparkles.splice(i, 1); continue; }
      c.save();
      c.globalAlpha = sp.life;
      c.fillStyle = '#FBBF24';
      c.font = 'bold 16px sans-serif';
      c.fillText('✦', sp.x, sp.y);
      c.restore();
    }

    if (bodies.length > 0 || sparkles.length > 0) {
      physRaf = requestAnimationFrame(stepPhysics);
    } else {
      stopPhysicsLoop();
    }
  }

  function throwSticker(sticker) {
    const r = getRoom();
    if (!r?.joined || !sticker?.src) return;
    const now = Date.now();
    if (now - lastThrowSentAt < 350) return;
    lastThrowSentAt = now;
    const fromLeft = Math.random() > 0.5;
    const speedX = 5 + Math.random() * 5;
    const speedY = 6 + Math.random() * 4;
    spawnPhysicsSticker({ stickerId: sticker.id, src: sticker.src, fromLeft, speedX, speedY });
    sendWs({ type: 'vibe-sticker-throw', stickerId: sticker.id, fromLeft, speedX: Math.round(speedX), speedY: Math.round(speedY) });
    window.iosApp?.haptic?.('light');
  }

  // =========================================================================
  // Topbar Vibe Popover UI (#topVibeBtn + #topVibePopover — Music Bot & Ambient)
  // =========================================================================
  function switchVibeTab(tab) {
    activeVibeTab = tab === 'ambient' ? 'ambient' : (tab === 'sfx' ? 'sfx' : 'music');
    for (const b of document.querySelectorAll('#vibeTabs .vibe-tab-btn[data-vtab]')) {
      b.setAttribute('aria-selected', String(b.dataset.vtab === activeVibeTab));
    }
    if ($('vibeTabMusic')) $('vibeTabMusic').hidden = activeVibeTab !== 'music';
    if ($('vibeTabSfx')) $('vibeTabSfx').hidden = activeVibeTab !== 'sfx';
    if ($('vibeTabAmbient')) $('vibeTabAmbient').hidden = activeVibeTab !== 'ambient';
    if (activeVibeTab === 'music') musicBot?.renderUI?.();
    else if (activeVibeTab === 'sfx') soundboard?.renderUI?.();
  }

  function bindVibePopoverUI() {
    for (const b of document.querySelectorAll('#vibeTabs .vibe-tab-btn[data-vtab]')) {
      if (!b.dataset.bound) {
        b.dataset.bound = '1';
        b.onclick = () => switchVibeTab(b.dataset.vtab);
      }
    }
    switchVibeTab(activeVibeTab);
    musicBot?.bindUI?.();
    soundboard?.bindUI?.();

    const ambList = $('vibeAmbientList');
    if (ambList && !ambList.dataset.built) {
      ambList.dataset.built = '1';
      ambList.replaceChildren(...AMBIENT_SCENES.map(sc => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'vibe-amb-card';
        b.dataset.scene = sc.id;
        b.setAttribute('aria-pressed', String(sc.id === ambientScene));
        b.innerHTML = `<span class="vibe-amb-name">${sc.label}</span>`;
        b.onclick = () => {
          if (!isHost?.()) return;
          const next = ambientScene === sc.id ? 'off' : sc.id;
          startAmbientAudio(next);
          sendWs({ type: 'vibe-ambient', scene: next });
        };
        return b;
      }));
    }
    if ($('vibeAmbientOffBtn') && !$('vibeAmbientOffBtn').dataset.bound) {
      $('vibeAmbientOffBtn').dataset.bound = '1';
      $('vibeAmbientOffBtn').onclick = () => {
        if (!isHost?.()) return;
        startAmbientAudio('off');
        sendWs({ type: 'vibe-ambient', scene: 'off' });
      };
    }
    const ambRange = $('vibeAmbientRange');
    if (ambRange && !ambRange.dataset.bound) {
      ambRange.dataset.bound = '1';
      ambRange.value = String(Math.round(ambientVol * 100));
      if ($('vibeAmbientVal')) $('vibeAmbientVal').textContent = Math.round(ambientVol * 100) + '%';
      ambRange.oninput = () => {
        ambientVol = Math.max(0, Math.min(1, Number(ambRange.value) / 100));
        try { localStorage.setItem(AMBIENT_VOL_KEY, String(ambientVol)); } catch {}
        if ($('vibeAmbientVal')) $('vibeAmbientVal').textContent = Math.round(ambientVol * 100) + '%';
        applyAmbientGainSmooth(0.08);
      };
    }
    syncAmbientUI();
  }

  const topVibeBtn = $('topVibeBtn');
  const topVibePop = $('topVibePopover');
  if (topVibeBtn && topVibePop) {
    topVibeBtn.onclick = e => {
      e.stopPropagation();
      if ($('topSpacesPopover')) { $('topSpacesPopover').hidden = true; $('topSpacesBtn')?.setAttribute('aria-expanded', 'false'); }
      const willOpen = topVibePop.hidden;
      if (willOpen) bindVibePopoverUI();
      topVibePop.hidden = !willOpen;
      topVibeBtn.setAttribute('aria-expanded', String(willOpen));
    };
    document.addEventListener('pointerdown', e => {
      if (!topVibePop.hidden && !topVibePop.contains(e.target) && !topVibeBtn.contains(e.target)) {
        topVibePop.hidden = true;
        topVibeBtn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  // =========================================================================
  // Lifecycle & WS Handler
  // =========================================================================
  function handleWsMessage(msg) {
    if (!msg?.type) return false;
    if (musicBot?.handleWsMessage?.(msg)) return true;
    if (soundboard?.handleWsMessage?.(msg)) return true;
    if (msg.type === 'vibe-ambient') {
      startAmbientAudio(typeof msg.scene === 'string' ? msg.scene : 'off');
      return true;
    }
    if (msg.type === 'vibe-sticker-throw') {
      const found = (getStickerList?.() || []).find(s => s.id === msg.stickerId);
      if (found) {
        spawnPhysicsSticker({
          stickerId: found.id, src: found.src,
          fromLeft: Boolean(msg.fromLeft),
          speedX: Number(msg.speedX) || 7, speedY: Number(msg.speedY) || 8,
        });
      }
      return true;
    }
    return false;
  }

  function onJoinRoom() {
    syncAmbientUI();
    if (ambientScene !== 'off' && !ambNodes) {
      startAmbientAudio(ambientScene);
    }
  }

  function onLeaveRoom() {
    stopAmbientAudio(true);
    ambientScene = 'off';
    musicBot?.onLeaveRoom?.();
    soundboard?.onLeaveRoom?.();
    stopPhysicsLoop();
    smoothEnergy.clear();
    syncAmbientUI();
    if (topVibePop) topVibePop.hidden = true;
    if (topVibeBtn) topVibeBtn.setAttribute('aria-expanded', 'false');
  }

  function onDeafenChanged() {
    musicBot?.onVolumeOrDeafenChanged?.();
    soundboard?.onVolumeOrDeafenChanged?.();
    if (ambientScene === 'off') return;
    const r = getRoom();
    const deaf = Boolean(!r?.joined || r.deafened || r.serverDeafened);
    if (!deaf && (!ambNodes || ambNodes.ac?.state === 'closed' || ambNodes.ac !== getAudioContext?.())) {
      startAmbientAudio(ambientScene);
    } else {
      applyAmbientGainSmooth(0.12);
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopPhysicsLoop();
  });
  window.addEventListener('resize', () => {
    if (!physRaf) return;
    const canvas = $('vibePhysicsCanvas');
    if (canvas) { canvas.width = window.innerWidth; canvas.height = window.innerHeight; }
  });

  return {
    onAudioLevels,
    needsSpeechLevels: () => (ambientScene !== 'off' && effectiveAmbientGain() > 0.0001)
      || Boolean(musicBot?.needsSpeechLevels?.()),
    handleWsMessage,
    onJoinRoom,
    onLeaveRoom,
    onDeafenChanged,
    onSpeakerChanged: () => musicBot?.onSpeakerChanged?.(),
    onWsDisconnected: () => musicBot?.onWsDisconnected?.(),
    onMicInjectChanged: () => soundboard?.onMicInjectChanged?.(),
    onServerMuted: () => soundboard?.onServerMuted?.(),
    onLangRefresh: () => {
      musicBot?.renderUI?.();
      soundboard?.renderUI?.();
    },
    syncAmbientUI,
    isThrowMode: () => throwModeActive,
    setThrowMode: (v) => { throwModeActive = Boolean(v); },
    throwSticker,
  };
}
