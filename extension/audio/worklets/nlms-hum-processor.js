/**
 * AeroMask DPDF — Environmental Predictive Hum Canceller (NLMS Adaptive Filter).
 * Targets steady 50 Hz – 250 Hz AC / fan drones and generates a phase-aligned
 * cancellation wave with a fine-tune Latency Offset (0.0 ms – 25.0 ms) and Phase Invert toggle.
 */

const BaseProcessor =
  typeof AudioWorkletProcessor !== 'undefined'
    ? AudioWorkletProcessor
    : class {
        constructor() {
          this.port = { postMessage() {}, onmessage: null };
        }
      };

function designBiquadHighpass(fc, fs, q = 0.7071) {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 + cosW0) * 0.5) / a0,
    b1: -(1 + cosW0) / a0,
    b2: ((1 + cosW0) * 0.5) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

function designBiquadLowpass(fc, fs, q = 0.7071) {
  const w0 = (2 * Math.PI * fc) / fs;
  const cosW0 = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: ((1 - cosW0) * 0.5) / a0,
    b1: (1 - cosW0) / a0,
    b2: ((1 - cosW0) * 0.5) / a0,
    a1: (-2 * cosW0) / a0,
    a2: (1 - alpha) / a0,
  };
}

class Biquad {
  constructor(c) {
    this.c = c;
    this.x1 = 0;
    this.x2 = 0;
    this.y1 = 0;
    this.y2 = 0;
  }

  reset() {
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  step(x) {
    const { b0, b1, b2, a1, a2 } = this.c;
    const y = b0 * x + b1 * this.x1 + b2 * this.x2 - a1 * this.y1 - a2 * this.y2;
    this.x2 = this.x1;
    this.x1 = x;
    this.y2 = this.y1;
    this.y1 = y;
    return y;
  }
}

export class NlmsHumCancellerCore {
  constructor(fs = 48000) {
    this.fs = fs;
    this.enabled = false;
    this.latencyOffsetMs = 4.5;
    this.phaseInvert = true;
    this.strength = 0.85;

    // 2nd-order Butterworth bandpass (45 Hz HPF + 260 Hz LPF) isolating 50-250 Hz drones
    this.hpf1 = new Biquad(designBiquadHighpass(45, fs));
    this.lpf1 = new Biquad(designBiquadLowpass(260, fs));
    this.lpf2 = new Biquad(designBiquadLowpass(260, fs));

    // Decimate by 8x inside NLMS predictor so 64 taps cover ~10.6 ms (> half 50Hz period)
    this.decim = Math.max(1, Math.round(fs / 6000));
    this.decimCounter = 0;
    this.lastPredY = 0;
    this.prevPredY = 0;

    this.numTaps = 64;
    this.predDelay = 12; // 2ms @ 6 kHz decorrelates broadband noise while locking onto periodic hum
    this.histLen = this.numTaps + this.predDelay + 4;
    this.xHist = new Float32Array(this.histLen);
    this.xHead = 0;
    this.weights = new Float32Array(this.numTaps);

    // Fine fractional output delay line supporting 0.0ms .. 25.0ms
    this.delayBufSize = Math.ceil(fs * 0.03) + 16;
    this.delayBuf = new Float32Array(this.delayBufSize);
    this.delayWrite = 0;
  }

  setConfig(cfg) {
    if (typeof cfg.enabled === 'boolean') this.enabled = cfg.enabled;
    if (typeof cfg.latencyOffsetMs === 'number') {
      this.latencyOffsetMs = Math.max(0, Math.min(25, cfg.latencyOffsetMs));
    }
    if (typeof cfg.phaseInvert === 'boolean') this.phaseInvert = cfg.phaseInvert;
    if (typeof cfg.strength === 'number') {
      this.strength = Math.max(0, Math.min(1.5, cfg.strength));
    }
  }

  reset() {
    this.hpf1.reset();
    this.lpf1.reset();
    this.lpf2.reset();
    this.xHist.fill(0);
    this.weights.fill(0);
    this.delayBuf.fill(0);
    this.lastPredY = 0;
    this.prevPredY = 0;
  }

  processSample(rawSample) {
    // 1. Isolate 50-250 Hz drone reference band
    const bp = this.lpf2.step(this.lpf1.step(this.hpf1.step(rawSample)));

    // 2. Update 6 kHz NLMS adaptive line enhancer every `decim` samples.
    // Error is measured against unfiltered `rawSample` so NLMS weights automatically
    // compensate the bandpass filter's phase/group-delay across 50-250 Hz.
    this.decimCounter += 1;
    if (this.decimCounter >= this.decim) {
      this.decimCounter = 0;
      this.xHist[this.xHead] = bp;

      let yHat = 0;
      let normSq = 1e-5;
      for (let k = 0; k < this.numTaps; k++) {
        const idx = (this.xHead - this.predDelay - k + this.histLen * 2) % this.histLen;
        const xk = this.xHist[idx];
        yHat += this.weights[k] * xk;
        normSq += xk * xk;
      }

      const err = rawSample - yHat;
      const mu = 0.28;
      const step = (mu * err) / normSq;
      const leak = 0.99992;

      for (let k = 0; k < this.numTaps; k++) {
        const idx = (this.xHead - this.predDelay - k + this.histLen * 2) % this.histLen;
        this.weights[k] = leak * this.weights[k] + step * this.xHist[idx];
      }

      this.xHead = (this.xHead + 1) % this.histLen;
      this.prevPredY = this.lastPredY;
      this.lastPredY = yHat;
    }

    // 3. Linearly interpolate predicted hum wave back to fs
    const frac = this.decimCounter / this.decim;
    const interpHum = this.prevPredY + (this.lastPredY - this.prevPredY) * frac;

    // 4. Push into fractional latency-offset delay buffer
    this.delayBuf[this.delayWrite] = interpHum;
    const delaySamples = (this.latencyOffsetMs * 0.001) * this.fs;
    const intDelay = Math.floor(delaySamples);
    const dFrac = delaySamples - intDelay;
    const idxA = (this.delayWrite - intDelay + this.delayBufSize) % this.delayBufSize;
    const idxB = (idxA - 1 + this.delayBufSize) % this.delayBufSize;
    const delayedHum = this.delayBuf[idxA] * (1 - dFrac) + this.delayBuf[idxB] * dFrac;
    this.delayWrite = (this.delayWrite + 1) % this.delayBufSize;

    if (!this.enabled) return 0;

    const sign = this.phaseInvert ? -1.0 : 1.0;
    const wave = sign * this.strength * delayedHum;
    // Soft limit anti-hum output to protect IEM headroom
    return Math.tanh(wave * 1.2) * 0.8;
  }
}

export class NlmsHumProcessor extends BaseProcessor {
  constructor(options) {
    super(options);
    const fs = typeof sampleRate === 'number' ? sampleRate : 48000;
    this.core = new NlmsHumCancellerCore(fs);
    if (options?.processorOptions) {
      this.core.setConfig(options.processorOptions);
    }

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (msg && msg.type === 'config') {
        this.core.setConfig(msg);
      }
    };
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const frames = output[0].length;
    const inCh = input && input[0] ? input[0] : null;
    const outL = output[0];

    if (!this.core.enabled || !inCh) {
      for (let c = 0; c < output.length; c++) {
        output[c].fill(0);
      }
      return true;
    }

    for (let i = 0; i < frames; i++) {
      outL[i] = this.core.processSample(inCh[i]);
    }
    for (let c = 1; c < output.length; c++) {
      output[c].set(outL);
    }
    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('nlms-hum-processor', NlmsHumProcessor);
}
