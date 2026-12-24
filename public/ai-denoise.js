// StarTalk Local AI Noise Suppression Pipeline (Lazy-Loaded, Zero Idle Cost)
// Chain: 85Hz High-Pass Filter -> GTCRN 48kHz Neural Network (WASM) -> Smooth Hysteresis Noise Gate

const ASSET_VER = 'v2';
const GTCRN_WASM_URL = `/audio/gtcrn.wasm?${ASSET_VER}`;
const GTCRN_WORKLET_URL = `/audio/gtcrn-worklet.js?${ASSET_VER}`;
const GATE_WORKLET_URL = `/audio/smooth-gate-worklet.js?${ASSET_VER}`;

let wasmPromise = null;
const registeredGtcrn = new WeakSet();
const registeredGate = new WeakSet();

function loadGtcrnWasm() {
  if (!wasmPromise) {
    wasmPromise = fetch(GTCRN_WASM_URL, { credentials: 'same-origin' })
      .then(res => {
        if (!res.ok) throw new Error(`gtcrn wasm HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .catch(err => {
        wasmPromise = null;
        throw err;
      });
  }
  return wasmPromise;
}

/**
 * Attaches the local AI noise suppression chain between `sourceNode` and `nextNode`.
 * Gracefully degrades if AudioWorklet or WASM fails — never breaks microphone capture.
 *
 * @param {AudioContext} ctx
 * @param {AudioNode} sourceNode
 * @returns {Promise<{ tail: AudioNode, aiActive: boolean, destroy: () => void }>}
 */
export async function attachAiDenoiseChain(ctx, sourceNode) {
  const nodes = [];
  const destroyables = [];
  let tail = sourceNode;
  let aiActive = false;

  // Stage 1: 85Hz High-Pass Filter (strips AC hum, PC fan rumble, desk bumps)
  try {
    const hpf = ctx.createBiquadFilter();
    hpf.type = 'highpass';
    hpf.frequency.value = 85;
    hpf.Q.value = 0.707;
    tail.connect(hpf);
    tail = hpf;
    nodes.push(hpf);
  } catch {}

  const canWorklet = Boolean(ctx?.audioWorklet && typeof AudioWorkletNode !== 'undefined');
  const srSupported = ctx.sampleRate === 48000 || ctx.sampleRate === 16000;

  // Stage 2: GTCRN Neural Speech Enhancement (48kHz / 16kHz WASM AudioWorklet)
  if (canWorklet && srSupported) {
    try {
      const [wasmBuf] = await Promise.all([
        loadGtcrnWasm(),
        registeredGtcrn.has(ctx)
          ? Promise.resolve()
          : ctx.audioWorklet.addModule(GTCRN_WORKLET_URL).then(() => registeredGtcrn.add(ctx)),
      ]);
      if (ctx.state === 'closed') throw new Error('ctx-closed');
      // Slice a copy so transferring/instantiating never detaches the cached ArrayBuffer.
      const gtcrnNode = new AudioWorkletNode(ctx, '@sapphi-red/web-noise-suppressor/gtcrn', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        channelCount: 1,
        channelCountMode: 'explicit',
        processorOptions: {
          maxChannels: 1,
          wasmBinary: wasmBuf.slice(0),
        },
      });
      tail.connect(gtcrnNode);
      tail = gtcrnNode;
      nodes.push(gtcrnNode);
      destroyables.push(gtcrnNode);
      aiActive = true;
    } catch {
      // Fallback: continue with HPF + Smooth Gate without breaking mic.
    }
  }

  // Stage 3: Click-Free Smooth Hysteresis Noise Gate (silences dead air between words)
  if (canWorklet && ctx.state !== 'closed') {
    try {
      if (!registeredGate.has(ctx)) {
        await ctx.audioWorklet.addModule(GATE_WORKLET_URL);
        registeredGate.add(ctx);
      }
      if (ctx.state !== 'closed') {
        const gateNode = new AudioWorkletNode(ctx, 'startalk-smooth-gate', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          channelCount: 1,
          channelCountMode: 'explicit',
          processorOptions: {
            openDb: aiActive ? -46 : -40,
            closeDb: aiActive ? -52 : -46,
            holdMs: 240,
            attackMs: 4,
            releaseMs: 140,
          },
        });
        tail.connect(gateNode);
        tail = gateNode;
        nodes.push(gateNode);
        destroyables.push(gateNode);
      }
    } catch {}
  }

  const destroy = () => {
    for (const d of destroyables) {
      try { d.port.postMessage('destroy'); } catch {}
    }
    for (const n of nodes) {
      try { n.disconnect(); } catch {}
    }
    nodes.length = 0;
    destroyables.length = 0;
  };

  return { tail, aiActive, destroy };
}
