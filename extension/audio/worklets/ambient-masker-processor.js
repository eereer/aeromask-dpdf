/**
 * AeroMask DPDF — Procedural Ambient Masker (Brown, Pink, Soft Rain).
 * Generates stereo-decorrelated comforting noise whose gain & low-pass cutoff
 * are modulated dynamically from room chatter energy by AudioHost.
 */

const BaseProcessor =
  typeof AudioWorkletProcessor !== 'undefined'
    ? AudioWorkletProcessor
    : class {
        constructor() {
          this.port = { postMessage() {}, onmessage: null };
        }
      };

class Xorshift32 {
  constructor(seed) {
    this.state = seed >>> 0 || 2463534242;
  }
  nextUniform() {
    let x = this.state;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.state = x >>> 0;
    // Map to [-1, 1]
    return (this.state / 2147483648.0) - 1.0;
  }
}

class PinkState {
  constructor() {
    this.b0 = this.b1 = this.b2 = this.b3 = this.b4 = this.b5 = this.b6 = 0;
  }
  step(white) {
    this.b0 = 0.99886 * this.b0 + white * 0.0555179;
    this.b1 = 0.99332 * this.b1 + white * 0.0750759;
    this.b2 = 0.96900 * this.b2 + white * 0.1538520;
    this.b3 = 0.86650 * this.b3 + white * 0.3104856;
    this.b4 = 0.55000 * this.b4 + white * 0.5329522;
    this.b5 = -0.7616 * this.b5 - white * 0.0168980;
    const pink = this.b0 + this.b1 + this.b2 + this.b3 + this.b4 + this.b5 + this.b6 + white * 0.5362;
    this.b6 = white * 0.115926;
    return pink * 0.11;
  }
}

export class AmbientMaskerProcessor extends BaseProcessor {
  constructor(options) {
    super(options);
    const opts = options?.processorOptions || {};
    this.enabled = Boolean(opts.enabled ?? false);
    this.mode = opts.mode || 'brown'; // 'brown' | 'pink' | 'rain'

    this.rngL = new Xorshift32(0x13572468);
    this.rngR = new Xorshift32(0x98765432);
    this.brownL = 0;
    this.brownR = 0;
    this.pinkL = new PinkState();
    this.pinkR = new PinkState();

    // Rain droplet envelopes & 1-pole bright shimmers
    this.dropL = 0;
    this.dropR = 0;
    this.dropLpL = 0;
    this.dropLpR = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'config') {
        if (typeof msg.enabled === 'boolean') this.enabled = msg.enabled;
        if (msg.mode) this.mode = msg.mode;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const frames = output[0].length;
    const outL = output[0];
    const outR = output[1] || null;

    if (!this.enabled) {
      for (let c = 0; c < output.length; c++) {
        output[c].fill(0);
      }
      return true;
    }

    for (let i = 0; i < frames; i++) {
      const wL = this.rngL.nextUniform();
      const wR = this.rngR.nextUniform();
      let sL = 0;
      let sR = 0;

      if (this.mode === 'brown') {
        this.brownL = (this.brownL + 0.028 * wL) / 1.028;
        this.brownR = (this.brownR + 0.028 * wR) / 1.028;
        sL = this.brownL * 2.8;
        sR = this.brownR * 2.8;
      } else if (this.mode === 'pink') {
        sL = this.pinkL.step(wL);
        sR = this.pinkR.step(wR);
      } else {
        // Soft Rain: warm pink/brown bed + delicate randomized micro-droplet shimmer
        this.brownL = (this.brownL + 0.022 * wL) / 1.022;
        this.brownR = (this.brownR + 0.022 * wR) / 1.022;
        const bedL = this.pinkL.step(wL) * 0.55 + this.brownL * 1.45;
        const bedR = this.pinkR.step(wR) * 0.55 + this.brownR * 1.45;

        if (wL > 0.9965) this.dropL = 0.22 * (wL - 0.99) * 100;
        if (wR > 0.9965) this.dropR = 0.22 * (wR - 0.99) * 100;
        this.dropL *= 0.992;
        this.dropR *= 0.992;

        this.dropLpL = this.dropLpL * 0.65 + (this.dropL * wL) * 0.35;
        this.dropLpR = this.dropLpR * 0.65 + (this.dropR * wR) * 0.35;

        sL = bedL + this.dropLpL * 0.35;
        sR = bedR + this.dropLpR * 0.35;
      }

      outL[i] = Math.max(-0.95, Math.min(0.95, sL));
      if (outR) {
        outR[i] = Math.max(-0.95, Math.min(0.95, sR));
      }
    }

    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('ambient-masker-processor', AmbientMaskerProcessor);
}
