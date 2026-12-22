// StarTalk Smooth Hysteresis Noise Gate AudioWorklet
// Zero-click 4ms attack, 240ms hold, 140ms release — silences residual keyboard/fan noise between speech.
class StartalkSmoothGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const o = options?.processorOptions || {};
    this.openLin = 10 ** ((o.openDb ?? -44) / 20);
    this.closeLin = 10 ** ((o.closeDb ?? -50) / 20);
    this.holdSamples = Math.max(1, Math.round(((o.holdMs ?? 240) / 1000) * sampleRate));
    this.attackStep = 1 / Math.max(1, Math.round(((o.attackMs ?? 4) / 1000) * sampleRate));
    this.releaseStep = 1 / Math.max(1, Math.round(((o.releaseMs ?? 140) / 1000) * sampleRate));
    this.isOpen = false;
    this.holdLeft = 0;
    this.env = 0;
    this.destroyed = false;
    this.port.onmessage = (e) => {
      if (e.data === 'destroy') this.destroyed = true;
    };
  }

  process(inputs, outputs) {
    if (this.destroyed) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!input || !input.length || !output || !output.length) return true;
    const ch0 = input[0];
    const n = ch0.length;
    if (!n) return true;

    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const s = ch0[i];
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / n);

    if (rms >= this.openLin) {
      this.isOpen = true;
      this.holdLeft = this.holdSamples;
    } else if (this.isOpen) {
      if (rms >= this.closeLin) {
        this.holdLeft = this.holdSamples;
      } else {
        this.holdLeft -= n;
        if (this.holdLeft <= 0) {
          this.isOpen = false;
          this.holdLeft = 0;
        }
      }
    }

    const chCount = Math.min(input.length, output.length);
    const target = this.isOpen ? 1 : 0;
    let env = this.env;
    const step = target > env ? this.attackStep : this.releaseStep;

    for (let i = 0; i < n; i++) {
      if (target > env) {
        env = Math.min(1, env + step);
      } else if (target < env) {
        env = Math.max(0, env - step);
      }
      for (let c = 0; c < chCount; c++) {
        output[c][i] = input[c][i] * env;
      }
    }
    this.env = env;
    return true;
  }
}

registerProcessor('startalk-smooth-gate', StartalkSmoothGateProcessor);
