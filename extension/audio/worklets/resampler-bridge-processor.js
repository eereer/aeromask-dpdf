/**
 * AeroMask DPDF — AudioWorklet 48 kHz <-> 16 kHz Polyphase Resampler + Ring Buffer Bridge.
 * Self-contained ES module for AudioWorkletGlobalScope (and Node unit tests).
 */

const BaseProcessor =
  typeof AudioWorkletProcessor !== 'undefined'
    ? AudioWorkletProcessor
    : class {
        constructor() {
          this.port = { postMessage() {}, onmessage: null };
        }
      };

// 27-tap symmetric Kaiser-windowed sinc lowpass filter (cutoff ~7.2 kHz @ 48 kHz)
// Sum normalized to 1.0 for decimation; polyphase branches scaled by 3.0 for 1:3 interpolation.
const LP27_TAPS = (() => {
  const N = 27;
  const M = (N - 1) / 2; // 13
  const fc = 0.145; // 7.2 kHz / 48 kHz
  const taps = new Float32Array(N);
  // I0 approximation for Kaiser window (beta = 6.5)
  const i0 = (x) => {
    let sum = 1.0;
    let term = 1.0;
    const halfX = x * 0.5;
    for (let k = 1; k <= 14; k++) {
      term *= (halfX / k) * (halfX / k);
      sum += term;
    }
    return sum;
  };
  const beta = 6.5;
  const denom = i0(beta);
  let total = 0;
  for (let i = 0; i < N; i++) {
    const n = i - M;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const r = (2 * i) / (N - 1) - 1;
    const win = i0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / denom;
    taps[i] = sinc * win;
    total += taps[i];
  }
  for (let i = 0; i < N; i++) {
    taps[i] /= total;
  }
  return taps;
})();

export class Polyphase3xResampler {
  constructor() {
    this.dnHist = new Float32Array(26);
    this.upHist = new Float32Array(9);
  }

  reset() {
    this.dnHist.fill(0);
    this.upHist.fill(0);
  }

  /**
   * Decimate 3*K samples @ 48 kHz -> K samples @ 16 kHz.
   */
  downsample48to16(in48, out16) {
    const K = Math.floor(in48.length / 3);
    const hist = this.dnHist;
    const buf = new Float32Array(26 + K * 3);
    buf.set(hist, 0);
    buf.set(in48.subarray(0, K * 3), 26);

    for (let k = 0; k < K; k++) {
      const base = k * 3;
      let acc = 0;
      for (let t = 0; t < 27; t++) {
        acc += buf[base + t] * LP27_TAPS[t];
      }
      out16[k] = acc;
    }

    hist.set(buf.subarray(buf.length - 26));
    return K;
  }

  /**
   * Interpolate K samples @ 16 kHz -> 3*K samples @ 48 kHz using 3-phase FIR polyphase branches.
   */
  upsample16to48(in16, out48) {
    const K = in16.length;
    const hist = this.upHist;
    const buf = new Float32Array(9 + K);
    buf.set(hist, 0);
    buf.set(in16, 9);

    for (let k = 0; k < K; k++) {
      // Phase p=0,1,2 picks LP27_TAPS[p], LP27_TAPS[p+3], ... (9 taps each, scaled by 3)
      for (let p = 0; p < 3; p++) {
        let acc = 0;
        for (let m = 0; m < 9; m++) {
          const tapIdx = m * 3 + p;
          acc += buf[k + 8 - m + 1] * LP27_TAPS[tapIdx] * 3.0;
        }
        out48[k * 3 + p] = acc;
      }
    }

    hist.set(buf.subarray(buf.length - 9));
    return K * 3;
  }
}

export class ResamplerBridgeProcessor extends BaseProcessor {
  constructor(options) {
    super(options);
    const opts = options?.processorOptions || {};
    this.enabled = Boolean(opts.enabled ?? false);
    this.chunkSamples16k = Number(opts.chunkSamples16k) || 640; // 40ms @ 16kHz
    this.hostSr = typeof sampleRate === 'number' ? sampleRate : 48000;
    this.isExact48k = Math.abs(this.hostSr - 48000) < 1;

    this.resampler = new Polyphase3xResampler();
    // Arbitrary-rate linear resampler state when hostSr != 48000
    this.dnPhase = 0;
    this.dnLastSample = 0;
    this.upPhase = 0;
    this.upLastSample = 0;

    // 16 kHz capture ring buffer -> sends chunks to main/offscreen ONNX thread
    this.in16Ring = new Float32Array(16384);
    this.in16Write = 0;
    this.in16Read = 0;
    this.in16Count = 0;

    // 48 kHz (hostSr) playback ring buffer <- receives denoised chunks
    this.outRingSize = 32768;
    this.outRing = new Float32Array(this.outRingSize);
    this.outWrite = 0;
    this.outRead = 0;
    this.outCount = 0;
    this.playbackPrimed = false;
    this.prefillSamples = Math.round(this.hostSr * 0.048); // 48ms jitter buffer

    // Scratch buffers
    this.monoScratch = new Float32Array(512);
    this.chunk16Scratch = new Float32Array(this.chunkSamples16k);
    this.dn48Scratch = new Float32Array(128);
    this.up16Scratch = new Float32Array(4096);
    this.up48Scratch = new Float32Array(12288);

    // Metering accumulators (~60ms window)
    this.inSumSq = 0;
    this.outSumSq = 0;
    this.meterSamples = 0;
    this.meterIntervalSamples = Math.round(this.hostSr * 0.06);

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'config') {
        if (typeof msg.enabled === 'boolean') {
          if (msg.enabled !== this.enabled) {
            this.enabled = msg.enabled;
            this._resetBuffers();
          }
        }
        if (typeof msg.chunkSamples16k === 'number' && msg.chunkSamples16k >= 160) {
          this.chunkSamples16k = msg.chunkSamples16k;
          this.chunk16Scratch = new Float32Array(this.chunkSamples16k);
          this.prefillSamples = Math.round((this.chunkSamples16k / 16000) * this.hostSr * 1.15);
        }
      } else if (msg.type === 'denoised' && msg.pcm) {
        this._pushDenoised16k(msg.pcm);
      }
    };
  }

  _resetBuffers() {
    this.resampler.reset();
    this.in16Write = 0;
    this.in16Read = 0;
    this.in16Count = 0;
    this.outWrite = 0;
    this.outRead = 0;
    this.outCount = 0;
    this.playbackPrimed = false;
  }

  _pushIn16(sample) {
    if (this.in16Count >= this.in16Ring.length) {
      this.in16Read = (this.in16Read + 1) % this.in16Ring.length;
      this.in16Count -= 1;
    }
    this.in16Ring[this.in16Write] = sample;
    this.in16Write = (this.in16Write + 1) % this.in16Ring.length;
    this.in16Count += 1;
  }

  _pushOutHost(sample) {
    if (this.outCount >= this.outRingSize) {
      // Drop oldest sample to prevent unbounded latency growth
      this.outRead = (this.outRead + 1) % this.outRingSize;
      this.outCount -= 1;
    }
    this.outRing[this.outWrite] = sample;
    this.outWrite = (this.outWrite + 1) % this.outRingSize;
    this.outCount += 1;
  }

  _pushDenoised16k(pcm16) {
    if (!this.enabled) return;
    const len = pcm16.length;
    if (this.isExact48k) {
      if (this.up48Scratch.length < len * 3) {
        this.up48Scratch = new Float32Array(len * 3);
      }
      const outView = this.up48Scratch.subarray(0, len * 3);
      this.resampler.upsample16to48(pcm16, outView);
      for (let i = 0; i < outView.length; i++) {
        this._pushOutHost(outView[i]);
      }
    } else {
      const ratio = 16000 / this.hostSr;
      for (let i = 0; i < len; i++) {
        const cur = pcm16[i];
        while (this.upPhase < 1.0) {
          const s = this.upLastSample + (cur - this.upLastSample) * this.upPhase;
          this._pushOutHost(s);
          this.upPhase += ratio;
        }
        this.upPhase -= 1.0;
        this.upLastSample = cur;
      }
    }

    if (!this.playbackPrimed && this.outCount >= this.prefillSamples) {
      this.playbackPrimed = true;
    }
  }

  _flushChunks16k() {
    while (this.in16Count >= this.chunkSamples16k) {
      const chunk = new Float32Array(this.chunkSamples16k);
      for (let i = 0; i < this.chunkSamples16k; i++) {
        chunk[i] = this.in16Ring[this.in16Read];
        this.in16Read = (this.in16Read + 1) % this.in16Ring.length;
      }
      this.in16Count -= this.chunkSamples16k;
      this.port.postMessage({ type: 'chunk16k', pcm: chunk }, [chunk.buffer]);
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    const frames = output[0].length;
    const numInCh = input ? input.length : 0;

    // Mix input to mono
    for (let i = 0; i < frames; i++) {
      let s = 0;
      if (numInCh === 1) {
        s = input[0][i] || 0;
      } else if (numInCh > 1) {
        for (let c = 0; c < numInCh; c++) {
          s += input[c][i] || 0;
        }
        s /= numInCh;
      }
      this.monoScratch[i] = s;
      this.inSumSq += s * s;
    }

    if (!this.enabled) {
      // Zero-latency dry pass-through
      for (let c = 0; c < output.length; c++) {
        const outCh = output[c];
        const inCh = numInCh > 0 ? input[Math.min(c, numInCh - 1)] : null;
        if (inCh) {
          outCh.set(inCh);
        } else {
          outCh.fill(0);
        }
      }
      for (let i = 0; i < frames; i++) {
        const s = this.monoScratch[i];
        this.outSumSq += s * s;
      }
    } else {
      // Downsample hostSr -> 16kHz and emit chunks
      const mono = this.monoScratch.subarray(0, frames);
      if (this.isExact48k && frames % 3 === 0) {
        const k = frames / 3;
        if (this.dn48Scratch.length < k) this.dn48Scratch = new Float32Array(k);
        const out16 = this.dn48Scratch.subarray(0, k);
        this.resampler.downsample48to16(mono, out16);
        for (let i = 0; i < k; i++) {
          this._pushIn16(out16[i]);
        }
      } else {
        const step = 16000 / this.hostSr;
        for (let i = 0; i < frames; i++) {
          const cur = mono[i];
          this.dnPhase += step;
          if (this.dnPhase >= 1.0) {
            this.dnPhase -= 1.0;
            this._pushIn16(0.5 * (this.dnLastSample + cur));
          }
          this.dnLastSample = cur;
        }
      }
      this._flushChunks16k();

      // Read denoised audio from jitter ring buffer (or zero-fade during initial prime)
      const outL = output[0];
      for (let i = 0; i < frames; i++) {
        let s = 0;
        if (this.playbackPrimed && this.outCount > 0) {
          s = this.outRing[this.outRead];
          this.outRead = (this.outRead + 1) % this.outRingSize;
          this.outCount -= 1;
        }
        outL[i] = s;
        this.outSumSq += s * s;
      }
      for (let c = 1; c < output.length; c++) {
        output[c].set(outL);
      }
    }

    this.meterSamples += frames;
    if (this.meterSamples >= this.meterIntervalSamples) {
      const inRms = Math.sqrt(this.inSumSq / this.meterSamples);
      const outRms = Math.sqrt(this.outSumSq / this.meterSamples);
      const inDb = Math.max(-90, 20 * Math.log10(inRms + 1e-5));
      const outDb = Math.max(-90, 20 * Math.log10(outRms + 1e-5));
      this.port.postMessage({ type: 'meter', inputDb: inDb, outputDb: outDb });
      this.inSumSq = 0;
      this.outSumSq = 0;
      this.meterSamples = 0;
    }

    return true;
  }
}

if (typeof registerProcessor === 'function') {
  registerProcessor('resampler-bridge-processor', ResamplerBridgeProcessor);
}
