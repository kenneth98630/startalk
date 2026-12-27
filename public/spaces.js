// StarTalk v2 Beta — Batch 2: Optional Spaces (ALL OFF by default, Zero Idle Cost, Clean Teardown)
// #5 15s Instant Replay Clip | #7 2D Spatial Audio Lounge | #10 Watch Party Cinema | #12 Tactical Board & Mini Gomoku

export function initSpacesModule(ctx) {
  const { getRoom, sendWs, isHost, getMembers, uploadChatFile, applySpatialGain, noteText } = ctx;
  const $ = id => document.getElementById(id);

  let activeMode = 'none'; // 'none' | 'spatial' | 'cinema' | 'board'

  // =========================================================================
  // #5: 15-Second Instant Replay Clip (Lazy MediaRecorder Ring Buffer)
  // =========================================================================
  let clipRecorder = null;
  let clipStream = null;
  let clipVideoEl = null;
  let clipInitChunk = null;
  let clipTailChunks = [];
  let clipMime = '';

  function stopClipBuffer() {
    if (clipRecorder) {
      const rec = clipRecorder;
      clipRecorder = null;
      try { rec.ondataavailable = null; } catch {}
      try { rec.onerror = null; } catch {}
      try { if (rec.state !== 'inactive') rec.stop(); } catch {}
    }
    if (clipStream) {
      for (const tr of clipStream.getTracks?.() || []) {
        try { tr.stop(); } catch {}
      }
      clipStream = null;
    }
    clipVideoEl = null;
    clipInitChunk = null;
    clipTailChunks = [];
    clipMime = '';
    const btn = $('stageClipBtn');
    if (btn) {
      btn.setAttribute('aria-pressed', 'false');
      btn.title = '開啟 15 秒高光緩衝（點擊開始緩衝，再點即截取發送）';
    }
  }

  function findActiveStageVideo() {
    return document.querySelector('#video video')
      || document.querySelector('#multiVideoGrid .multi-tile[data-audio="true"] video')
      || document.querySelector('#multiVideoGrid video');
  }

  function startClipBuffer() {
    const vid = findActiveStageVideo();
    if (!vid || typeof MediaRecorder === 'undefined') {
      noteText?.('當前無可錄製直播畫面或瀏覽器不支援');
      return;
    }
    const stream = vid.captureStream?.() || vid.mozCaptureStream?.();
    if (!stream) {
      noteText?.('當前畫面暫不支援高光截取');
      return;
    }
    const mime = ['video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find(m => MediaRecorder.isTypeSupported(m)) || '';
    try {
      clipInitChunk = null;
      clipTailChunks = [];
      clipStream = stream;
      clipVideoEl = vid;
      clipMime = mime || 'video/webm';
      const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 1800000 } : undefined);
      rec.ondataavailable = e => {
        if (clipRecorder !== rec) return;
        if (e.data && e.data.size > 0) {
          if (!clipInitChunk) {
            // Preserve WebM/MP4 container initialization header forever so >15s clips stay playable.
            clipInitChunk = e.data;
          } else {
            clipTailChunks.push(e.data);
            while (clipTailChunks.length > 14) clipTailChunks.shift();
          }
        }
      };
      rec.onerror = () => {
        if (clipRecorder !== rec) return;
        stopClipBuffer();
      };
      rec.start(1000);
      clipRecorder = rec;
      const btn = $('stageClipBtn');
      if (btn) {
        btn.setAttribute('aria-pressed', 'true');
        btn.title = '高光緩衝中：再點一下立刻截取最近 15 秒發送到聊天室';
      }
      noteText?.('🎬 已開啟 15 秒高光緩衝，再點一下即可截取發送');
    } catch {
      stopClipBuffer();
      noteText?.('無法啟動高光緩衝');
    }
  }

  async function saveClipNow() {
    const parts = clipInitChunk ? [clipInitChunk, ...clipTailChunks] : [];
    if (!parts.length) {
      noteText?.('正在緩衝畫面，請稍候 2 秒再截取');
      return;
    }
    const blob = new Blob(parts, { type: clipMime || 'video/webm' });
    const ext = (clipMime || '').includes('mp4') ? 'mp4' : 'webm';
    const file = new File([blob], `startalk-clip-${Date.now()}.${ext}`, { type: blob.type });
    if (blob.size <= 9.8 * 1024 * 1024 && typeof uploadChatFile === 'function') {
      noteText?.(`正在發送高光片段（${(blob.size / 1048576).toFixed(1)} MB）…`);
      await uploadChatFile(file);
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = file.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      noteText?.('片段超過 10MB，已直接下載至本機');
    }
  }

  if ($('stageClipBtn')) {
    $('stageClipBtn').onclick = () => {
      if (!clipRecorder) startClipBuffer();
      else saveClipNow().catch(() => {});
    };
  }

  // =========================================================================
  // #7: 2D Spatial Audio Lounge (GPU Transform Drag + Pan/Distance Attenuation)
  // =========================================================================
  const spatialCoords = new Map(); // uid -> { x: 0..1, y: 0..1 }
  let spatialDragging = false;
  let lastSpatialSend = 0;

  function ensureCoord(uid) {
    if (!spatialCoords.has(uid)) {
      const memberSlot = Math.max(0, Math.floor(Number(uid) / 2) - 1);
      const presets = [
        { x: 0.25, y: 0.52 },
        { x: 0.42, y: 0.56 },
        { x: 0.28, y: 0.72 },
        { x: 0.76, y: 0.34 },
        { x: 0.76, y: 0.76 },
      ];
      const base = presets[memberSlot % presets.length];
      spatialCoords.set(uid, { x: base.x, y: base.y, shout: false });
    }
    return spatialCoords.get(uid);
  }

  let selfShout = false;
  let ringActive = false;
  let ringFadeTimer = null;

  function showRangeRing(autoFadeMs = 0) {
    if (ringFadeTimer) { clearTimeout(ringFadeTimer); ringFadeTimer = null; }
    ringActive = true;
    const selfNode = $('spacesSpatialStage')?.querySelector('.spatial-node.is-self');
    if (selfNode) selfNode.classList.add('is-ring-active');
    recomputeSpatialAudio();
    if (autoFadeMs > 0) {
      ringFadeTimer = setTimeout(() => {
        ringFadeTimer = null;
        if (spatialDragging) return;
        ringActive = false;
        const stage = $('spacesSpatialStage');
        stage?.querySelector('.spatial-node.is-self')?.classList.remove('is-ring-active');
        for (const el of stage?.querySelectorAll('.spatial-node.is-audible') || []) el.classList.remove('is-audible');
      }, autoFadeMs);
    }
  }

  function getSpatialZone(x, y) {
    if (x > 0.58 && y > 0.50) return 'whisper';
    if (x > 0.58 && y <= 0.50) return 'afk';
    return 'game';
  }

  function getSpatialRangePx(stage, zone, shout) {
    const w = Math.max(240, stage?.clientWidth || 720);
    const h = Math.max(220, stage?.clientHeight || 380);
    if (shout) return Math.hypot(w, h) * 0.95;
    if (zone === 'whisper') return w * 0.11; // diameter = 22% of canvas width
    return w * 0.19; // diameter = 38% of canvas width
  }

  function syncSpatialZonesAndHalo(selfPos, rangePx) {
    const stage = $('spacesSpatialStage');
    if (!stage) return;
    const zone = getSpatialZone(selfPos.x, selfPos.y);
    for (const z of stage.querySelectorAll('.spatial-zone[data-zone]')) {
      z.dataset.active = String(z.dataset.zone === zone);
    }
    const selfNode = stage.querySelector('.spatial-node.is-self');
    const halo = selfNode?.querySelector('.spatial-halo');
    if (halo) {
      halo.dataset.mode = selfShout ? 'shout' : zone;
      halo.style.setProperty('--halo-d', `${Math.round(rangePx * 2)}px`);
    }
  }

  function recomputeSpatialAudio() {
    const r = getRoom();
    const stage = $('spacesSpatialStage');
    if (!r?.joined || !stage || activeMode !== 'spatial') return;
    const selfPos = ensureCoord(r.uid);
    const selfZone = getSpatialZone(selfPos.x, selfPos.y);
    const stageW = Math.max(240, stage.clientWidth || 720);
    const stageH = Math.max(220, stage.clientHeight || 380);
    const rangePx = getSpatialRangePx(stage, selfZone, selfShout);
    syncSpatialZonesAndHalo(selfPos, rangePx);

    const arcSvg = $('spatialArcSvg');
    const arcPaths = [];
    for (const m of getMembers?.() || []) {
      if (m.self) continue;
      const pos = ensureCoord(m.uid);
      const peerZone = getSpatialZone(pos.x, pos.y);
      const dxNorm = pos.x - selfPos.x;
      const dxPx = dxNorm * stageW;
      const dyPx = (pos.y - selfPos.y) * stageH;
      const distPx = Math.hypot(dxPx, dyPx);
      const pan = Math.max(-1, Math.min(1, dxNorm * 2.2));
      const crossWhisper = (selfZone === 'whisper') !== (peerZone === 'whisper');
      let atten = 0;
      let inRange = false;
      if (selfShout || pos.shout) {
        atten = 1;
        inRange = true;
      } else if (!crossWhisper && distPx < rangePx) {
        const innerPx = rangePx * 0.35;
        if (distPx <= innerPx) {
          atten = 1;
        } else {
          const u = (distPx - innerPx) / Math.max(1, rangePx - innerPx);
          atten = Math.max(0, Math.cos(u * Math.PI * 0.5));
        }
        inRange = atten > 0.01;
      } else {
        atten = 0;
        inRange = false;
      }
      applySpatialGain?.(m.uid, pan, atten);
      window.iosApp?.setSpatialPosition?.(m.uid, pan, atten);

      const peerEl = stage.querySelector(`.spatial-node[data-uid="${m.uid}"]`);
      if (peerEl) peerEl.classList.toggle('is-audible', Boolean(ringActive && inRange));

      if (arcSvg && inRange && atten >= 0.18) {
        const x1 = selfPos.x * 1000, y1 = selfPos.y * 500;
        const x2 = pos.x * 1000, y2 = pos.y * 500;
        const mx = (x1 + x2) / 2;
        const my = (y1 + y2) / 2 - Math.min(44, Math.hypot(x2 - x1, y2 - y1) * 0.18);
        const op = (0.16 + atten * 0.48).toFixed(2);
        arcPaths.push(`<path d="M${x1.toFixed(1)},${y1.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${x2.toFixed(1)},${y2.toFixed(1)}" style="opacity:${op}"/>`);
      }
    }
    if (arcSvg) arcSvg.innerHTML = arcPaths.join('');
  }

  function bindSpatialStageInteractions() {
    const stage = $('spacesSpatialStage');
    if (stage && !stage.dataset.glideBound) {
      stage.dataset.glideBound = '1';
      stage.addEventListener('click', e => {
        if (spatialDragging) return;
        if (e.target.closest('.spatial-node, .spatial-shout-btn')) return;
        const r = getRoom();
        if (!r?.joined || activeMode !== 'spatial') return;
        const rect = stage.getBoundingClientRect();
        const nx = Math.max(0.10, Math.min(0.90, (e.clientX - rect.left) / Math.max(1, rect.width)));
        const ny = Math.max(0.22, Math.min(0.86, (e.clientY - rect.top) / Math.max(1, rect.height)));
        spatialCoords.set(r.uid, { x: nx, y: ny, shout: selfShout });
        const selfNode = stage.querySelector('.spatial-node.is-self');
        if (selfNode) {
          selfNode.style.left = (nx * 100).toFixed(2) + '%';
          selfNode.style.top = (ny * 100).toFixed(2) + '%';
        }
        showRangeRing(860);
        sendWs({ type: 'spatial-pos', x: Number(nx.toFixed(3)), y: Number(ny.toFixed(3)), shout: selfShout });
        window.iosApp?.haptic?.('selection');
      });
    }
    const shoutBtn = $('spatialShoutBtn');
    if (shoutBtn && !shoutBtn.dataset.bound) {
      shoutBtn.dataset.bound = '1';
      shoutBtn.onclick = e => {
        e.stopPropagation();
        selfShout = !selfShout;
        shoutBtn.setAttribute('aria-pressed', String(selfShout));
        const r = getRoom();
        if (r?.joined) {
          const p = ensureCoord(r.uid);
          p.shout = selfShout;
          showRangeRing(900);
          sendWs({ type: 'spatial-pos', x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)), shout: selfShout });
        }
        window.iosApp?.haptic?.('light');
      };
    }
  }

  function renderSpatialLounge() {
    const stage = $('spacesSpatialStage');
    const r = getRoom();
    if (!stage || !r?.joined || activeMode !== 'spatial') return;
    bindSpatialStageInteractions();
    const members = getMembers?.() || [];
    const seen = new Set();
    for (const m of members) {
      seen.add(m.uid);
      const pos = ensureCoord(m.uid);
      let node = stage.querySelector(`.spatial-node[data-uid="${m.uid}"]`);
      if (!node) {
        node = document.createElement('div');
        node.className = 'spatial-node' + (m.self ? ' is-self' : '');
        node.dataset.uid = String(m.uid);
        node.innerHTML = `${m.self ? '<span class="spatial-halo" aria-hidden="true"></span>' : ''}<div class="spatial-avatar"></div><span class="spatial-name"><svg class="icon spatial-mute-ic" hidden aria-hidden="true"><use href="#i-mic-off"/></svg><span class="spatial-name-txt"></span></span>`;
        if (m.self) {
          node.addEventListener('pointerdown', e => {
            e.preventDefault();
            spatialDragging = true;
            node.classList.add('is-dragging');
            node.setPointerCapture?.(e.pointerId);
            showRangeRing(0);
          });
          node.addEventListener('pointermove', e => {
            if (!spatialDragging) return;
            const rect = stage.getBoundingClientRect();
            const nx = Math.max(0.10, Math.min(0.90, (e.clientX - rect.left) / Math.max(1, rect.width)));
            const ny = Math.max(0.22, Math.min(0.86, (e.clientY - rect.top) / Math.max(1, rect.height)));
            spatialCoords.set(r.uid, { x: nx, y: ny, shout: selfShout });
            node.style.left = (nx * 100).toFixed(2) + '%';
            node.style.top = (ny * 100).toFixed(2) + '%';
            recomputeSpatialAudio();
            const now = Date.now();
            if (now - lastSpatialSend >= 90) {
              lastSpatialSend = now;
              sendWs({ type: 'spatial-pos', x: Number(nx.toFixed(3)), y: Number(ny.toFixed(3)), shout: selfShout });
            }
          });
          const endDrag = () => {
            if (!spatialDragging) return;
            spatialDragging = false;
            node.classList.remove('is-dragging');
            showRangeRing(600);
            const p = spatialCoords.get(r.uid);
            if (p) sendWs({ type: 'spatial-pos', x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)), shout: selfShout });
          };
          node.addEventListener('pointerup', endDrag);
          node.addEventListener('pointercancel', endDrag);
          node.addEventListener('lostpointercapture', endDrag);
        }
        stage.appendChild(node);
      }
      const avEl = node.querySelector('.spatial-avatar');
      if (avEl && m.avatarSrc && avEl.dataset.src !== m.avatarSrc) {
        avEl.dataset.src = m.avatarSrc;
        avEl.innerHTML = `<img src="${m.avatarSrc}" alt="">`;
      } else if (avEl && !m.avatarSrc && !avEl.textContent) {
        avEl.textContent = (m.name || '?').slice(0, 1);
      }
      const nmTxt = node.querySelector('.spatial-name-txt');
      if (nmTxt) nmTxt.textContent = m.name || '';
      const muteIc = node.querySelector('.spatial-mute-ic');
      if (muteIc) muteIc.hidden = !m.muted;
      node.style.left = (pos.x * 100).toFixed(2) + '%';
      node.style.top = (pos.y * 100).toFixed(2) + '%';
    }
    for (const el of stage.querySelectorAll('.spatial-node[data-uid]')) {
      if (!seen.has(Number(el.dataset.uid))) el.remove();
    }
    pruneDepartedSpatialCoords(seen);
    recomputeSpatialAudio();
  }

  function pruneDepartedSpatialCoords(liveUids) {
    const r = getRoom();
    const selfUid = Number(r?.uid || 0);
    for (const uid of [...spatialCoords.keys()]) {
      const n = Number(uid);
      if (n === selfUid || liveUids.has(n)) continue;
      // Reset spatial gain/pan BEFORE removing departed coordinates so rejoin starts neutral.
      try { applySpatialGain?.(n, 0, 1); } catch {}
      try { window.iosApp?.setSpatialPosition?.(n, 0, 1); } catch {}
      spatialCoords.delete(uid);
    }
  }

  function teardownSpatial() {
    spatialDragging = false;
    ringActive = false;
    if (ringFadeTimer) { clearTimeout(ringFadeTimer); ringFadeTimer = null; }
    selfShout = false;
    if ($('spatialShoutBtn')) $('spatialShoutBtn').setAttribute('aria-pressed', 'false');
    if ($('spatialArcSvg')) $('spatialArcSvg').innerHTML = '';
    applySpatialGain?.(null, 0, 1); // reset all peers to neutral 1.0
    const r = getRoom();
    if (r?.joined) {
      const resetUids = new Set();
      for (const m of getMembers?.() || []) {
        if (!m.self) resetUids.add(Number(m.uid));
      }
      for (const uid of spatialCoords.keys()) {
        if (Number(uid) !== Number(r.uid)) resetUids.add(Number(uid));
      }
      for (const uid of resetUids) {
        if (Number.isFinite(uid) && uid > 0) window.iosApp?.setSpatialPosition?.(uid, 0, 1);
      }
    }
    const stage = $('spacesSpatialStage');
    if (stage) {
      for (const el of stage.querySelectorAll('.spatial-node')) el.remove();
      for (const z of stage.querySelectorAll('.spatial-zone')) delete z.dataset.active;
    }
  }

  try { localStorage.removeItem('startalk_bili_auth_v1'); } catch {}

  // =========================================================================
  // #12: Tactical Whiteboard & Mini Gomoku (15x15) — Lazy Init, 1x1 Teardown
  // =========================================================================
  let boardTab = 'draw'; // 'draw' | 'gomoku'
  let boardPenColor = '#7CC6FE';
  let boardDrawing = false;
  let boardLastPt = null;
  let boardStrokes = [];
  let gomokuGrid = Array.from({ length: 15 }, () => Array(15).fill(0));
  let gomokuTurn = 1; // 1 = black, 2 = white
  let gomokuWinner = 0;
  let gomokuBlackUid = 0;
  let gomokuWhiteUid = 0;
  let gomokuBlackLeaveTimer = null;
  let gomokuWhiteLeaveTimer = null;
  const gomokuSeatGraceMs = Number.isFinite(Number(ctx.gomokuSeatGraceMs)) ? Number(ctx.gomokuSeatGraceMs) : 12000;

  function clearGomokuLeaveTimers() {
    if (gomokuBlackLeaveTimer) { clearTimeout(gomokuBlackLeaveTimer); gomokuBlackLeaveTimer = null; }
    if (gomokuWhiteLeaveTimer) { clearTimeout(gomokuWhiteLeaveTimer); gomokuWhiteLeaveTimer = null; }
  }

  function syncGomokuSeatsWithRoster() {
    if (!gomokuBlackUid && !gomokuWhiteUid) {
      clearGomokuLeaveTimers();
      return;
    }
    const liveUids = new Set((getMembers?.() || []).map(m => Number(m?.uid || 0)).filter(u => u > 0));
    if (gomokuBlackUid > 0) {
      if (liveUids.has(gomokuBlackUid)) {
        if (gomokuBlackLeaveTimer) { clearTimeout(gomokuBlackLeaveTimer); gomokuBlackLeaveTimer = null; }
      } else if (!gomokuBlackLeaveTimer && !gomokuWinner) {
        const missingUid = gomokuBlackUid;
        gomokuBlackLeaveTimer = setTimeout(() => {
          gomokuBlackLeaveTimer = null;
          const nowLive = new Set((getMembers?.() || []).map(m => Number(m?.uid || 0)).filter(u => u > 0));
          if (gomokuBlackUid === missingUid && !nowLive.has(missingUid) && !gomokuWinner) {
            gomokuBlackUid = 0;
            renderGomoku();
          }
        }, gomokuSeatGraceMs);
      }
    } else if (gomokuBlackLeaveTimer) {
      clearTimeout(gomokuBlackLeaveTimer);
      gomokuBlackLeaveTimer = null;
    }
    if (gomokuWhiteUid > 0) {
      if (liveUids.has(gomokuWhiteUid)) {
        if (gomokuWhiteLeaveTimer) { clearTimeout(gomokuWhiteLeaveTimer); gomokuWhiteLeaveTimer = null; }
      } else if (!gomokuWhiteLeaveTimer && !gomokuWinner) {
        const missingUid = gomokuWhiteUid;
        gomokuWhiteLeaveTimer = setTimeout(() => {
          gomokuWhiteLeaveTimer = null;
          const nowLive = new Set((getMembers?.() || []).map(m => Number(m?.uid || 0)).filter(u => u > 0));
          if (gomokuWhiteUid === missingUid && !nowLive.has(missingUid) && !gomokuWinner) {
            gomokuWhiteUid = 0;
            renderGomoku();
          }
        }, gomokuSeatGraceMs);
      }
    } else if (gomokuWhiteLeaveTimer) {
      clearTimeout(gomokuWhiteLeaveTimer);
      gomokuWhiteLeaveTimer = null;
    }
  }

  function redrawAllBoardStrokes() {
    const cv = $('spacesBoardCanvas');
    if (!cv || cv.width <= 1) return;
    const g = cv.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, cv.width, cv.height);
    for (const seg of boardStrokes) {
      g.strokeStyle = seg.color || '#7CC6FE';
      g.lineWidth = 3;
      g.lineCap = 'round';
      g.beginPath();
      g.moveTo(seg.x0 * cv.width, seg.y0 * cv.height);
      g.lineTo(seg.x1 * cv.width, seg.y1 * cv.height);
      g.stroke();
    }
  }

  function resizeBoardCanvas() {
    const cv = $('spacesBoardCanvas');
    if (!cv || activeMode !== 'board') return;
    const rect = cv.getBoundingClientRect();
    const w = Math.max(280, Math.round(rect.width || 640));
    const h = Math.max(220, Math.round(rect.height || 400));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
      redrawAllBoardStrokes();
    }
  }

  function drawBoardSegment(x0, y0, x1, y1, color, record = true) {
    if (record) {
      boardStrokes.push({ x0, y0, x1, y1, color: color || '#7CC6FE' });
      if (boardStrokes.length > 400) boardStrokes.shift();
    }
    const cv = $('spacesBoardCanvas');
    if (!cv || cv.width <= 1) return;
    const g = cv.getContext('2d');
    if (!g) return;
    g.strokeStyle = color || '#7CC6FE';
    g.lineWidth = 3;
    g.lineCap = 'round';
    g.beginPath();
    g.moveTo(x0 * cv.width, y0 * cv.height);
    g.lineTo(x1 * cv.width, y1 * cv.height);
    g.stroke();
  }

  function checkGomokuWin(r, c, color) {
    const dirs = [[1, 0], [0, 1], [1, 1], [1, -1]];
    for (const [dr, dc] of dirs) {
      let count = 1;
      for (const s of [-1, 1]) {
        let nr = r + dr * s, nc = c + dc * s;
        while (nr >= 0 && nr < 15 && nc >= 0 && nc < 15 && gomokuGrid[nr][nc] === color) {
          count++; nr += dr * s; nc += dc * s;
        }
      }
      if (count >= 5) return true;
    }
    return false;
  }

  function renderGomoku() {
    const cv = $('spacesGomokuCanvas');
    if (!cv || activeMode !== 'board' || boardTab !== 'gomoku') return;
    const maxByH = Math.max(190, window.innerHeight - 280);
    const size = Math.max(190, Math.min(380, maxByH, Math.round(cv.parentElement?.clientWidth - 24 || 320)));
    if (cv.width !== size || cv.height !== size) { cv.width = size; cv.height = size; }
    const g = cv.getContext('2d');
    if (!g) return;
    const pad = 18;
    const step = (size - pad * 2) / 14;
    const isDark = document.documentElement.dataset.theme === 'dark';

    g.clearRect(0, 0, size, size);
    g.strokeStyle = isDark ? 'rgba(255,255,255,0.16)' : 'rgba(59,75,100,0.22)';
    g.lineWidth = 1;
    for (let i = 0; i < 15; i++) {
      const p = pad + i * step;
      g.beginPath(); g.moveTo(pad, p); g.lineTo(size - pad, p); g.stroke();
      g.beginPath(); g.moveTo(p, pad); g.lineTo(p, size - pad); g.stroke();
    }
    for (let r = 0; r < 15; r++) {
      for (let c = 0; c < 15; c++) {
        const v = gomokuGrid[r][c];
        if (!v) continue;
        const x = pad + c * step;
        const y = pad + r * step;
        g.beginPath();
        g.arc(x, y, step * 0.41, 0, Math.PI * 2);
        g.fillStyle = v === 1 ? '#1E2025' : '#F8FAFC';
        g.fill();
        g.strokeStyle = v === 1 ? 'rgba(255,255,255,0.35)' : 'rgba(59,75,100,0.35)';
        g.lineWidth = 1.2;
        g.stroke();
      }
    }
    const st = $('spacesGomokuStatus');
    if (st) {
      st.textContent = gomokuWinner
        ? (gomokuWinner === 1 ? '⚫ 黑棋五連獲勝！' : '⚪ 白棋五連獲勝！')
        : (gomokuTurn === 1 ? '輪到 ⚫ 黑棋落子' : '輪到 ⚪ 白棋落子');
    }
  }

  function resetGomoku(broadcast = false) {
    clearGomokuLeaveTimers();
    gomokuGrid = Array.from({ length: 15 }, () => Array(15).fill(0));
    gomokuTurn = 1;
    gomokuWinner = 0;
    gomokuBlackUid = 0;
    gomokuWhiteUid = 0;
    renderGomoku();
    if (broadcast) sendWs({ type: 'board-event', kind: 'gomoku-reset' });
  }

  let lastBoardStrokeSent = 0;
  let boardLastSentPt = null;

  function bindBoardControls() {
    const cv = $('spacesBoardCanvas');
    if (cv && !cv.dataset.bound) {
      cv.dataset.bound = '1';
      cv.addEventListener('pointerdown', e => {
        e.preventDefault();
        boardDrawing = true;
        cv.setPointerCapture?.(e.pointerId);
        const r = cv.getBoundingClientRect();
        boardLastPt = [(e.clientX - r.left) / Math.max(1, r.width), (e.clientY - r.top) / Math.max(1, r.height)];
        boardLastSentPt = boardLastPt;
        lastBoardStrokeSent = 0;
      });
      cv.addEventListener('pointermove', e => {
        if (!boardDrawing || !boardLastPt) return;
        e.preventDefault();
        const r = cv.getBoundingClientRect();
        const pt = [(e.clientX - r.left) / Math.max(1, r.width), (e.clientY - r.top) / Math.max(1, r.height)];
        drawBoardSegment(boardLastPt[0], boardLastPt[1], pt[0], pt[1], boardPenColor);
        boardLastPt = pt;
        const now = Date.now();
        if (now - lastBoardStrokeSent >= 28 && boardLastSentPt) {
          lastBoardStrokeSent = now;
          sendWs({ type: 'board-event', kind: 'stroke', x0: boardLastSentPt[0], y0: boardLastSentPt[1], x1: pt[0], y1: pt[1], color: boardPenColor });
          boardLastSentPt = pt;
        }
      });
      const stop = () => {
        if (boardDrawing && boardLastPt && boardLastSentPt && (boardLastPt[0] !== boardLastSentPt[0] || boardLastPt[1] !== boardLastSentPt[1])) {
          sendWs({ type: 'board-event', kind: 'stroke', x0: boardLastSentPt[0], y0: boardLastSentPt[1], x1: boardLastPt[0], y1: boardLastPt[1], color: boardPenColor });
        }
        boardDrawing = false;
        boardLastPt = null;
        boardLastSentPt = null;
      };
      cv.addEventListener('pointerup', stop);
      cv.addEventListener('pointercancel', stop);
      cv.addEventListener('lostpointercapture', stop);
    }

    const gcv = $('spacesGomokuCanvas');
    if (gcv && !gcv.dataset.bound) {
      gcv.dataset.bound = '1';
      gcv.onclick = e => {
        if (gomokuWinner) return;
        const r = getRoom();
        const myUid = Number(r?.uid || 0);
        const members = getMembers() || [];
        const soloPractice = members.length <= 1;
        const color = gomokuTurn;
        if (!soloPractice && myUid > 0) {
          if (color === 1) {
            if (gomokuBlackUid && gomokuBlackUid !== myUid) {
              noteText?.('目前輪到黑棋方落子');
              return;
            }
            if (gomokuWhiteUid === myUid) {
              noteText?.('你是白棋方，請等待黑棋落子');
              return;
            }
          } else {
            if (gomokuWhiteUid && gomokuWhiteUid !== myUid) {
              noteText?.('目前輪到白棋方落子');
              return;
            }
            if (gomokuBlackUid === myUid) {
              noteText?.('你是黑棋方，請等待對手執白落子');
              return;
            }
          }
        }
        const rect = gcv.getBoundingClientRect();
        const pad = 18;
        const step = (gcv.width - pad * 2) / 14;
        const cx = ((e.clientX - rect.left) / rect.width) * gcv.width;
        const cy = ((e.clientY - rect.top) / rect.height) * gcv.height;
        const col = Math.round((cx - pad) / step);
        const row = Math.round((cy - pad) / step);
        if (row < 0 || row >= 15 || col < 0 || col >= 15 || gomokuGrid[row][col]) return;
        if (!soloPractice && myUid > 0) {
          if (color === 1 && !gomokuBlackUid) gomokuBlackUid = myUid;
          if (color === 2 && !gomokuWhiteUid) gomokuWhiteUid = myUid;
        }
        gomokuGrid[row][col] = color;
        if (checkGomokuWin(row, col, color)) gomokuWinner = color;
        else gomokuTurn = color === 1 ? 2 : 1;
        renderGomoku();
        sendWs({ type: 'board-event', kind: 'stone', row, col, color });
      };
    }

    for (const btn of document.querySelectorAll('.board-tab-btn[data-btab]')) {
      if (btn.dataset.bound) continue;
      btn.dataset.bound = '1';
      btn.onclick = () => {
        boardTab = btn.dataset.btab;
        for (const b of document.querySelectorAll('.board-tab-btn[data-btab]')) {
          b.setAttribute('aria-pressed', String(b.dataset.btab === boardTab));
        }
        if ($('spacesDrawPane')) $('spacesDrawPane').hidden = boardTab !== 'draw';
        if ($('spacesGomokuPane')) $('spacesGomokuPane').hidden = boardTab !== 'gomoku';
        if (boardTab === 'draw') resizeBoardCanvas();
        else renderGomoku();
      };
    }
    for (const sw of document.querySelectorAll('.board-color-dot[data-color]')) {
      if (sw.dataset.bound) continue;
      sw.dataset.bound = '1';
      sw.onclick = () => {
        boardPenColor = sw.dataset.color;
        for (const x of document.querySelectorAll('.board-color-dot')) x.setAttribute('aria-pressed', String(x === sw));
      };
    }
    if ($('spacesBoardClear') && !$('spacesBoardClear').dataset.bound) {
      $('spacesBoardClear').dataset.bound = '1';
      $('spacesBoardClear').onclick = () => {
        boardStrokes = [];
        const c = $('spacesBoardCanvas');
        if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
        sendWs({ type: 'board-event', kind: 'clear' });
      };
    }
    if ($('spacesGomokuReset') && !$('spacesGomokuReset').dataset.bound) {
      $('spacesGomokuReset').dataset.bound = '1';
      $('spacesGomokuReset').onclick = () => resetGomoku(true);
    }
  }

  function teardownBoard() {
    boardDrawing = false;
    boardLastPt = null;
    boardStrokes = [];
    const cv = $('spacesBoardCanvas');
    if (cv) { cv.width = 1; cv.height = 1; }
    const gcv = $('spacesGomokuCanvas');
    if (gcv) { gcv.width = 1; gcv.height = 1; }
  }

  // =========================================================================
  // Unified Optional Mode Switcher (Zero Idle Cost, 100% Clean Restore)
  // =========================================================================
  function setActiveMode(next, broadcast = true) {
    const prev = activeMode;
    if (activeMode === next && broadcast) next = 'none';
    if (activeMode === 'spatial') teardownSpatial();
    if (activeMode === 'board') teardownBoard();
    activeMode = next;

    const voiceGrid = $('voiceGrid');
    const spatialWrap = $('spacesSpatialWrap');
    const boardWrap = $('spacesBoardWrap');

    if (voiceGrid) voiceGrid.hidden = activeMode !== 'none';
    if (spatialWrap) spatialWrap.hidden = activeMode !== 'spatial';
    if (boardWrap) boardWrap.hidden = activeMode !== 'board';

    for (const btn of document.querySelectorAll('#topSpacesPopover .top-pop-item[data-mode]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.mode === activeMode));
    }
    if ($('topSpacesBtn')) {
      $('topSpacesBtn').setAttribute('aria-pressed', String(activeMode !== 'none'));
    }

    if (broadcast && (activeMode === 'spatial' || prev === 'spatial')) {
      sendWs({ type: 'room_mode', mode: activeMode === 'spatial' ? 'spatial' : 'grid' });
    }
    if (activeMode === 'spatial') {
      renderSpatialLounge();
      const r = getRoom();
      if (r?.joined) {
        const p = ensureCoord(r.uid);
        sendWs({ type: 'spatial-pos', x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)), shout: selfShout });
      }
    }
    if (activeMode === 'board') {
      bindBoardControls();
      requestAnimationFrame(() => {
        if (boardTab === 'draw') resizeBoardCanvas();
        else renderGomoku();
      });
    }
    window.iosApp?.haptic?.('light');
  }

  // Wire topbar Spaces Popover (#topSpacesBtn + #topSpacesPopover)
  function initPopoverEntries() {
    const btn = $('topSpacesBtn');
    const pop = $('topSpacesPopover');
    if (btn && pop) {
      btn.onclick = e => {
        e.stopPropagation();
        if ($('topVibePopover')) { $('topVibePopover').hidden = true; $('topVibeBtn')?.setAttribute('aria-expanded', 'false'); }
        const willOpen = pop.hidden;
        pop.hidden = !willOpen;
        btn.setAttribute('aria-expanded', String(willOpen));
      };
      document.addEventListener('pointerdown', e => {
        if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) {
          pop.hidden = true;
          btn.setAttribute('aria-expanded', 'false');
        }
      });
      for (const item of pop.querySelectorAll('.top-pop-item[data-mode]')) {
        item.onclick = () => {
          setActiveMode(item.dataset.mode);
          pop.hidden = true;
          btn.setAttribute('aria-expanded', 'false');
        };
      }
    }
    for (const closeBtn of document.querySelectorAll('.spaces-close-btn')) {
      closeBtn.onclick = () => setActiveMode('none');
    }
  }
  initPopoverEntries();

  function handleWsMessage(msg) {
    if (!msg?.type) return false;
    if (msg.type === 'room_mode') {
      if (Array.isArray(msg.coords)) {
        for (const c of msg.coords) {
          const uid = Number(c?.uid);
          if (Number.isFinite(uid) && uid > 0) {
            const cx = Number(c.x);
            const cy = Number(c.y);
            spatialCoords.set(uid, { x: Number.isFinite(cx) ? cx : 0.3, y: Number.isFinite(cy) ? cy : 0.5, shout: Boolean(c.shout) });
          }
        }
      }
      const targetMode = msg.mode === 'spatial' ? 'spatial' : 'none';
      // Do not forcibly close a user's Tactical Board / Gomoku when another peer exits spatial mode.
      if (targetMode === 'spatial') {
        if (activeMode !== 'spatial') setActiveMode('spatial', false);
        else renderSpatialLounge();
      } else if (activeMode === 'spatial') {
        setActiveMode('none', false);
      }
      if (!msg.snapshot && msg.fromName) {
        noteText?.(targetMode === 'spatial' ? `${msg.fromName} 開啟了 2D 空間座位` : `${msg.fromName} 切回了卡片視圖`);
      }
      return true;
    }
    if (msg.type === 'spatial-pos' || msg.type === 'spatial_move') {
      const uid = Number(msg.fromUid);
      if (Number.isFinite(uid) && uid > 0) {
        const mx = Number(msg.x);
        const my = Number(msg.y);
        spatialCoords.set(uid, { x: Number.isFinite(mx) ? mx : 0.5, y: Number.isFinite(my) ? my : 0.5, shout: Boolean(msg.shout) });
        if (activeMode === 'spatial') renderSpatialLounge();
      }
      return true;
    }
    if (msg.type === 'board-event') {
      if (msg.kind === 'stroke') {
        drawBoardSegment(msg.x0, msg.y0, msg.x1, msg.y1, msg.color);
      } else if (msg.kind === 'clear') {
        boardStrokes = [];
        const c = $('spacesBoardCanvas');
        if (c) c.getContext('2d')?.clearRect(0, 0, c.width, c.height);
      } else if (msg.kind === 'stone') {
        const r = Number(msg.row), c = Number(msg.col), col = Number(msg.color);
        const senderUid = Number(msg.fromUid || 0);
        if (!gomokuWinner && r >= 0 && r < 15 && c >= 0 && c < 15 && !gomokuGrid[r][c] && (col === 1 || col === 2)) {
          if (senderUid > 0) {
            const liveUids = new Set((getMembers?.() || []).map(m => Number(m?.uid || 0)).filter(u => u > 0));
            if (col === 1) {
              if (!gomokuBlackUid || (gomokuBlackUid !== senderUid && !liveUids.has(gomokuBlackUid))) {
                gomokuBlackUid = senderUid;
                if (gomokuBlackLeaveTimer) { clearTimeout(gomokuBlackLeaveTimer); gomokuBlackLeaveTimer = null; }
              }
            } else if (col === 2) {
              if (!gomokuWhiteUid || (gomokuWhiteUid !== senderUid && !liveUids.has(gomokuWhiteUid))) {
                gomokuWhiteUid = senderUid;
                if (gomokuWhiteLeaveTimer) { clearTimeout(gomokuWhiteLeaveTimer); gomokuWhiteLeaveTimer = null; }
              }
            }
          }
          gomokuGrid[r][c] = col;
          if (checkGomokuWin(r, c, col)) gomokuWinner = col;
          else gomokuTurn = col === 1 ? 2 : 1;
          renderGomoku();
        }
      } else if (msg.kind === 'gomoku-reset') {
        resetGomoku(false);
      }
      return true;
    }
    return false;
  }

  function onJoinRoom() {
    if (activeMode === 'spatial') {
      renderSpatialLounge();
      const r = getRoom();
      if (r?.joined) {
        const p = ensureCoord(r.uid);
        sendWs({ type: 'spatial-pos', x: Number(p.x.toFixed(3)), y: Number(p.y.toFixed(3)), shout: selfShout });
      }
    }
  }

  function onRosterChanged() {
    const liveUids = new Set((getMembers?.() || []).map(m => Number(m?.uid || 0)).filter(u => u > 0));
    pruneDepartedSpatialCoords(liveUids);
    if (activeMode === 'spatial') renderSpatialLounge();
    syncGomokuSeatsWithRoster();
  }

  function onStreamChanged(hasTrack) {
    const btn = $('stageClipBtn');
    if (btn) btn.disabled = !hasTrack;
    const curVid = findActiveStageVideo();
    if (!hasTrack || (clipRecorder && clipVideoEl && curVid !== clipVideoEl)) {
      stopClipBuffer();
    }
  }

  function onLeaveRoom() {
    stopClipBuffer();
    // Pass broadcast=false so leaving never kicks remaining room members out of 2D Spatial Lounge!
    if (activeMode !== 'none') setActiveMode('none', false);
    resetGomoku(false);
    boardStrokes = [];
    spatialCoords.clear();
  }

  window.addEventListener('resize', () => {
    if (activeMode === 'spatial') recomputeSpatialAudio();
    else if (activeMode === 'board') {
      if (boardTab === 'draw') resizeBoardCanvas();
      else renderGomoku();
    }
  });

  return {
    handleWsMessage,
    onJoinRoom,
    onRosterChanged,
    onStreamChanged,
    onLeaveRoom,
    setActiveMode,
  };
}
