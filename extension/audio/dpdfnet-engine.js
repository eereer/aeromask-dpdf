import { extApi } from '../shared/browser-api.js';
import { MODEL_CANDIDATES } from '../shared/constants.js';
import { FFT320, makeVorbisWindow } from './fft320.js';
import { decodeBase64Float32, parseFloatCsv, parseOnnxMetadata } from './onnx-metadata.js';

const EMA_ALPHA = Math.fround(0.9800000190734863);
const EMA_ONE_MINUS_ALPHA = Math.fround(0.019999999552965164);
const SPEC_SCALE = Math.fround(0.003125);
const ERB_DB_SCALE = Math.fround(10.0 / 2.3025851249694824);
const ERB_NORM_SCALE = Math.fround(0.025);

/**
 * Isolated per-stream recurrent & STFT state (~150 KB) for dynamic multi-stream batching.
 */
function createSeqBtStreamState(erbInit, specInit) {
  return {
    type: 'seq_bt_v1',
    erbSt: new Float32Array(erbInit),
    specSt: new Float32Array(specInit),
    stftTail: new Float32Array(160),
    olaTail: new Float32Array(160),
    erbC0Buf: new Float32Array(1 * 2 * 32),
    dfC0Buf: new Float32Array(2 * 2 * 96),
    hEnc: new Float32Array(1 * 256),
    hErb: new Float32Array(2 * 256),
    hDf: new Float32Array(2 * 256),
    dfConvpBuf: new Float32Array(64 * 4 * 96),
    maskSpecBuf: new Float32Array(2 * 161 * 2),
    coefsBuf: new Float32Array(2 * 96 * 5 * 2),
    dfSpecBuf: new Float32Array(4 * 161 * 2),
  };
}

function createT1StreamState(stateSize, erbInit, specInit) {
  const stateIn = new Float32Array(stateSize);
  stateIn.set(erbInit, 0);
  stateIn.set(specInit, erbInit.length);
  return {
    type: 't1',
    stateIn,
    stftTail: new Float32Array(160),
    olaTail: new Float32Array(160),
  };
}

function createFallbackStreamState() {
  const noisePsd = new Float32Array(161);
  noisePsd.fill(1e-4);
  return {
    type: 'fallback-wiener',
    stftTail: new Float32Array(160),
    olaTail: new Float32Array(160),
    noisePsd,
    prevGain: new Float32Array(161).fill(1.0),
    frameCount: 0,
  };
}

export class FastDPDFNetEngine {
  constructor() {
    this.session = null;
    this.mode = 'initializing'; // 'dpdfnet-seq-bt' | 'dpdfnet-t1' | 'fallback-wiener'
    this.modelName = '';
    this.modelMissing = false;
    this.fixedT = null;
    this.chunkFrames = 4; // default 40ms chunks (640 samples @ 16kHz) unless fixedT specifies e.g. 10 (100ms)
    this.vorbisWin = makeVorbisWindow(320);
    this.fft = new FFT320();

    // Model metadata
    this.erbFb = null; // Float32Array(161 * 32)
    this.erbInit = null; // Float32Array(32)
    this.specInit = null; // Float32Array(96)
    this.stateSize = 0;
    this.inputNames = [];
    this.outputNames = [];

    // Isolated per-stream states keyed by streamId ('outgoing', 'incoming', ...)
    this.streams = new Map();

    // Batch=2 coalescing queue
    this.pendingQueue = [];
    this.batchTimer = null;
    this.isProcessingBatch = false;

    // Scratch buffers for FFT
    this.frameBuf = new Float32Array(320);
    this.re161 = new Float32Array(161);
    this.im161 = new Float32Array(161);
    this.td320 = new Float32Array(320);

    // Telemetry
    this.lastInferMs = 0;
    this.avgInferMs = 0;
    this.lastBatchSize = 0;
  }

  async init() {
    const ort = globalThis.ort;
    if (ort) {
      ort.env.wasm.wasmPaths = extApi.getURL('wasm/');
      ort.env.wasm.simd = true;
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
    }

    const loaded = await this._tryLoadBestModel(ort);
    if (!loaded) {
      this.mode = 'fallback-wiener';
      this.modelName = 'Fallback Wiener DSP (place .onnx in models/)';
      this.modelMissing = true;
      this.chunkFrames = 4; // 40ms
    }

    return this.getStats();
  }

  async _tryLoadBestModel(ort) {
    if (!ort) return false;

    for (const relPath of MODEL_CANDIDATES) {
      const url = extApi.getURL(relPath);
      try {
        const res = await fetch(url);
        if (!res.ok) continue;
        const buf = await res.arrayBuffer();
        if (buf.byteLength < 1024) continue;

        const meta = parseOnnxMetadata(buf);
        const session = await ort.InferenceSession.create(new Uint8Array(buf), {
          executionProviders: ['wasm'],
          graphOptimizationLevel: 'all',
        });

        this.session = session;
        this.inputNames = session.inputNames || [];
        this.outputNames = session.outputNames || [];
        this.modelName = relPath.split('/').pop();
        this.modelMissing = false;

        this.erbInit = parseFloatCsv(meta.erb_norm_init || '');
        this.specInit = parseFloatCsv(meta.spec_norm_init || '');

        if (meta.fast_dpdfnet_format === 'seq_bt_v1' && meta.erb_fb_f32_b64) {
          this.mode = 'dpdfnet-seq-bt';
          this.erbFb = decodeBase64Float32(meta.erb_fb_f32_b64);
          const fixedStr = meta.fast_dpdfnet_fixed_t || '';
          this.fixedT = fixedStr ? Number.parseInt(fixedStr, 10) : null;
          this.chunkFrames = this.fixedT || 4; // 40ms dynamic or fixed 100ms (T=10)
        } else {
          this.mode = 'dpdfnet-t1';
          this.stateSize = Number.parseInt(meta.state_size || '0', 10);
          if (!this.stateSize) {
            // Infer state_size from model or fallback to typical DPDFNet baseline state length
            this.stateSize = 31020;
          }
          this.chunkFrames = 4; // 40ms
        }
        return true;
      } catch (err) {
        console.warn(`[AeroMask] Failed loading candidate ${relPath}:`, err);
      }
    }
    return false;
  }

  getChunkSamples16k() {
    return this.chunkFrames * 160;
  }

  getChunkDurationMs() {
    return this.chunkFrames * 10;
  }

  getOrCreateStream(streamId) {
    let st = this.streams.get(streamId);
    if (!st) {
      st = this._createStreamState();
      this.streams.set(streamId, st);
    }
    return st;
  }

  resetStream(streamId) {
    this.streams.delete(streamId);
  }

  _createStreamState() {
    if (this.mode === 'dpdfnet-seq-bt') {
      return createSeqBtStreamState(this.erbInit, this.specInit);
    }
    if (this.mode === 'dpdfnet-t1') {
      return createT1StreamState(this.stateSize, this.erbInit, this.specInit);
    }
    return createFallbackStreamState();
  }

  getStateMemoryKb() {
    const count = this.streams.size;
    if (!count) return 0;
    if (this.mode === 'dpdfnet-seq-bt') return count * 124;
    if (this.mode === 'dpdfnet-t1') return Math.round((count * this.stateSize * 4) / 1024);
    return count * 4;
  }

  getStats() {
    return {
      engineMode: this.mode,
      modelName: this.modelName,
      modelMissing: this.modelMissing,
      chunkMs: this.getChunkDurationMs(),
      batchSize: this.lastBatchSize,
      lastInferMs: Number(this.lastInferMs.toFixed(2)),
      avgInferMs: Number(this.avgInferMs.toFixed(2)),
      stateMemoryKb: this.getStateMemoryKb(),
      activeStreams: Array.from(this.streams.keys()),
    };
  }

  /**
   * Enqueue a 16 kHz mono Float32Array chunk for `streamId`.
   * Coalesces concurrent streams within 4ms so seq_bt_v1 runs `batch=2` in one SIMD pass.
   */
  enqueueStreamChunk(streamId, pcm16k) {
    return new Promise((resolve, reject) => {
      // Replace any stale queued chunk for the same stream? Keep FIFO per stream, cap queue
      this.pendingQueue.push({ streamId, pcm16k, resolve, reject });

      if (this.mode === 'dpdfnet-seq-bt') {
        const distinctIds = new Set(this.pendingQueue.map((item) => item.streamId));
        if (distinctIds.size >= 2 || this.pendingQueue.length >= 4) {
          if (this.batchTimer) {
            clearTimeout(this.batchTimer);
            this.batchTimer = null;
          }
          void this._flushQueue();
          return;
        }
        if (!this.batchTimer) {
          this.batchTimer = setTimeout(() => {
            this.batchTimer = null;
            void this._flushQueue();
          }, 4);
        }
      } else {
        void this._flushQueue();
      }
    });
  }

  async _flushQueue() {
    if (this.isProcessingBatch || this.pendingQueue.length === 0) return;
    this.isProcessingBatch = true;

    try {
      while (this.pendingQueue.length > 0) {
        // Pick at most 1 item per distinct streamId that shares the same chunk length
        const batchItems = [];
        const seenStreams = new Set();
        const remaining = [];
        let targetLen = -1;

        for (const item of this.pendingQueue) {
          if (
            !seenStreams.has(item.streamId) &&
            (targetLen === -1 || item.pcm16k.length === targetLen)
          ) {
            targetLen = item.pcm16k.length;
            seenStreams.add(item.streamId);
            batchItems.push(item);
          } else {
            remaining.push(item);
          }
        }
        this.pendingQueue = remaining;

        const t0 = performance.now();
        try {
          const outputs = await this._processBatch(
            batchItems.map((it) => it.pcm16k),
            batchItems.map((it) => this.getOrCreateStream(it.streamId))
          );
          const elapsed = performance.now() - t0;
          this.lastInferMs = elapsed;
          this.avgInferMs = this.avgInferMs === 0 ? elapsed : this.avgInferMs * 0.85 + elapsed * 0.15;
          this.lastBatchSize = batchItems.length;

          for (let i = 0; i < batchItems.length; i++) {
            batchItems[i].resolve(outputs[i]);
          }
        } catch (err) {
          for (const item of batchItems) {
            item.reject(err);
          }
        }
      }
    } finally {
      this.isProcessingBatch = false;
    }
  }

  async _processBatch(chunks, states) {
    if (this.mode === 'dpdfnet-seq-bt') {
      return this._runSeqBtBatch(chunks, states);
    }
    if (this.mode === 'dpdfnet-t1') {
      const outs = [];
      for (let b = 0; b < chunks.length; b++) {
        outs.push(await this._runT1Single(chunks[b], states[b]));
      }
      return outs;
    }
    return chunks.map((chunk, b) => this._runFallbackWiener(chunk, states[b]));
  }

  async _runSeqBtBatch(chunks, states) {
    const ort = globalThis.ort;
    const B = chunks.length;
    const nSamples = chunks[0].length;
    const totalT = Math.floor(nSamples / 160);
    const stepT = this.fixedT || totalT;

    const results = Array.from({ length: B }, () => new Float32Array(totalT * 160));

    for (let pos = 0; pos + stepT <= totalT; pos += stepT) {
      const T = stepT;
      const erbFeat = new Float32Array(B * 1 * T * 32);
      const specFeat = new Float32Array(B * 2 * T * 96);
      const specScaled = new Float32Array(B * T * 161 * 2);

      const frame = this.frameBuf;
      const re = this.re161;
      const im = this.im161;
      const win = this.vorbisWin;
      const erbFb = this.erbFb;

      const pwrFrame = new Float32Array(161);
      const erbRaw = new Float32Array(32);

      for (let b = 0; b < B; b++) {
        const st = states[b];
        const pcm = chunks[b];
        const sampleOffset = pos * 160;
        const tail = st.stftTail;
        const erbSt = st.erbSt;
        const specSt = st.specSt;

        for (let t = 0; t < T; t++) {
          // Construct 320-sample analysis window with 160-sample hop
          if (t === 0) {
            for (let i = 0; i < 160; i++) frame[i] = tail[i] * win[i];
            for (let i = 0; i < 160; i++) frame[160 + i] = pcm[sampleOffset + i] * win[160 + i];
          } else {
            const base = sampleOffset + (t - 1) * 160;
            for (let i = 0; i < 320; i++) frame[i] = pcm[base + i] * win[i];
          }

          this.fft.rfft320(frame, re, im);

          const specScBase = (b * T + t) * 161 * 2;
          for (let f = 0; f < 161; f++) {
            const sr = re[f] * SPEC_SCALE;
            const si = im[f] * SPEC_SCALE;
            specScaled[specScBase + f * 2] = sr;
            specScaled[specScBase + f * 2 + 1] = si;
            pwrFrame[f] = sr * sr + si * si;
          }

          // ERB projection: pwr[161] @ erbFb[161, 32]
          erbRaw.fill(0);
          for (let f = 0; f < 161; f++) {
            const p = pwrFrame[f];
            if (p === 0) continue;
            const row = f * 32;
            for (let e = 0; e < 32; e++) {
              erbRaw[e] += p * erbFb[row + e];
            }
          }

          const erbOutBase = (b * T + t) * 32;
          for (let e = 0; e < 32; e++) {
            const db = Math.log(erbRaw[e] + 1e-10) * ERB_DB_SCALE;
            const nextSt = erbSt[e] * EMA_ALPHA + db * EMA_ONE_MINUS_ALPHA;
            erbSt[e] = nextSt;
            erbFeat[erbOutBase + e] = (db - nextSt) * ERB_NORM_SCALE;
          }

          // Spec feature: [B, 2, T, 96] (real channel 0, imag channel 1)
          const specReBase = ((b * 2 + 0) * T + t) * 96;
          const specImBase = ((b * 2 + 1) * T + t) * 96;
          for (let f = 0; f < 96; f++) {
            const mag = Math.sqrt(pwrFrame[f]);
            const nextSpecSt = specSt[f] * EMA_ALPHA + mag * EMA_ONE_MINUS_ALPHA;
            specSt[f] = nextSpecSt;
            const div = 1.0 / Math.sqrt(nextSpecSt + 1e-12);
            specFeat[specReBase + f] = specScaled[specScBase + f * 2] * div;
            specFeat[specImBase + f] = specScaled[specScBase + f * 2 + 1] * div;
          }
        }

        // Update 160-sample STFT tail for next chunk
        const tailStart = sampleOffset + (T - 1) * 160;
        for (let i = 0; i < 160; i++) {
          tail[i] = pcm[tailStart + i];
        }
      }

      // Pack batched states
      const erbC0 = new Float32Array(B * 64);
      const dfC0 = new Float32Array(B * 384);
      const hEnc = new Float32Array(1 * B * 256);
      const hErb = new Float32Array(2 * B * 256);
      const hDf = new Float32Array(2 * B * 256);
      const dfConvp = new Float32Array(B * 24576);
      const maskSpec = new Float32Array(B * 644);
      const coefs = new Float32Array(B * 1920);
      const dfSpec = new Float32Array(B * 1288);

      for (let b = 0; b < B; b++) {
        const st = states[b];
        erbC0.set(st.erbC0Buf, b * 64);
        dfC0.set(st.dfC0Buf, b * 384);
        hEnc.set(st.hEnc, b * 256);
        // hErb and hDf have shape [2, B, 256]
        hErb.set(st.hErb.subarray(0, 256), (0 * B + b) * 256);
        hErb.set(st.hErb.subarray(256, 512), (1 * B + b) * 256);
        hDf.set(st.hDf.subarray(0, 256), (0 * B + b) * 256);
        hDf.set(st.hDf.subarray(256, 512), (1 * B + b) * 256);
        dfConvp.set(st.dfConvpBuf, b * 24576);
        maskSpec.set(st.maskSpecBuf, b * 644);
        coefs.set(st.coefsBuf, b * 1920);
        dfSpec.set(st.dfSpecBuf, b * 1288);
      }

      const feeds = {
        erb_feat: new ort.Tensor('float32', erbFeat, [B, 1, T, 32]),
        spec_feat: new ort.Tensor('float32', specFeat, [B, 2, T, 96]),
        spec_scaled: new ort.Tensor('float32', specScaled, [B, T, 161, 2]),
        erb_c0_buf: new ort.Tensor('float32', erbC0, [B, 1, 2, 32]),
        df_c0_buf: new ort.Tensor('float32', dfC0, [B, 2, 2, 96]),
        h_enc: new ort.Tensor('float32', hEnc, [1, B, 256]),
        h_erb: new ort.Tensor('float32', hErb, [2, B, 256]),
        h_df: new ort.Tensor('float32', hDf, [2, B, 256]),
        df_convp_buf: new ort.Tensor('float32', dfConvp, [B, 64, 4, 96]),
        mask_spec_buf: new ort.Tensor('float32', maskSpec, [B, 2, 161, 2]),
        coefs_buf: new ort.Tensor('float32', coefs, [B, 2, 96, 5, 2]),
        df_spec_buf: new ort.Tensor('float32', dfSpec, [B, 4, 161, 2]),
      };

      const outMap = await this.session.run(feeds);
      const outNames = this.outputNames;
      const specE = outMap[outNames[0]].data;
      const outErbC0 = outMap[outNames[1]].data;
      const outDfC0 = outMap[outNames[2]].data;
      const outHEnc = outMap[outNames[3]].data;
      const outHErb = outMap[outNames[4]].data;
      const outHDf = outMap[outNames[5]].data;
      const outDfConvp = outMap[outNames[6]].data;
      const outMaskSpec = outMap[outNames[7]].data;
      const outCoefs = outMap[outNames[8]].data;
      const outDfSpec = outMap[outNames[9]].data;

      const td = this.td320;
      for (let b = 0; b < B; b++) {
        const st = states[b];
        st.erbC0Buf.set(outErbC0.subarray(b * 64, (b + 1) * 64));
        st.dfC0Buf.set(outDfC0.subarray(b * 384, (b + 1) * 384));
        st.hEnc.set(outHEnc.subarray(b * 256, (b + 1) * 256));
        st.hErb.set(outHErb.subarray((0 * B + b) * 256, (0 * B + b + 1) * 256), 0);
        st.hErb.set(outHErb.subarray((1 * B + b) * 256, (1 * B + b + 1) * 256), 256);
        st.hDf.set(outHDf.subarray((0 * B + b) * 256, (0 * B + b + 1) * 256), 0);
        st.hDf.set(outHDf.subarray((1 * B + b) * 256, (1 * B + b + 1) * 256), 256);
        st.dfConvpBuf.set(outDfConvp.subarray(b * 24576, (b + 1) * 24576));
        st.maskSpecBuf.set(outMaskSpec.subarray(b * 644, (b + 1) * 644));
        st.coefsBuf.set(outCoefs.subarray(b * 1920, (b + 1) * 1920));
        st.dfSpecBuf.set(outDfSpec.subarray(b * 1288, (b + 1) * 1288));

        // OLA synthesis
        const outPcm = results[b];
        const stepOutOffset = pos * 160;
        const ola = new Float32Array((T + 1) * 160);
        ola.set(st.olaTail, 0);

        for (let t = 0; t < T; t++) {
          const specBase = (b * T + t) * 161 * 2;
          for (let f = 0; f < 161; f++) {
            re[f] = specE[specBase + f * 2];
            im[f] = specE[specBase + f * 2 + 1];
          }
          this.fft.irfft320(re, im, td);
          const olaBase = t * 160;
          for (let i = 0; i < 320; i++) {
            ola[olaBase + i] += td[i] * win[i];
          }
        }

        outPcm.set(ola.subarray(0, T * 160), stepOutOffset);
        st.olaTail.set(ola.subarray(T * 160, (T + 1) * 160));
      }
    }

    return results;
  }

  async _runT1Single(pcm, st) {
    const ort = globalThis.ort;
    const T = Math.floor(pcm.length / 160);
    const out = new Float32Array(T * 160);
    const ola = new Float32Array((T + 1) * 160);
    ola.set(st.olaTail, 0);

    const frame = this.frameBuf;
    const re = this.re161;
    const im = this.im161;
    const td = this.td320;
    const win = this.vorbisWin;
    const specData = new Float32Array(161 * 2);

    const inSpecName = this.inputNames[0] || 'spec';
    const inStateName = this.inputNames[1] || 'state_in';
    const outSpecName = this.outputNames[0] || 'spec_e';
    const outStateName = this.outputNames[1] || 'state_out';

    for (let t = 0; t < T; t++) {
      if (t === 0) {
        for (let i = 0; i < 160; i++) frame[i] = st.stftTail[i] * win[i];
        for (let i = 0; i < 160; i++) frame[160 + i] = pcm[i] * win[160 + i];
      } else {
        const base = (t - 1) * 160;
        for (let i = 0; i < 320; i++) frame[i] = pcm[base + i] * win[i];
      }

      this.fft.rfft320(frame, re, im);
      for (let f = 0; f < 161; f++) {
        specData[f * 2] = re[f];
        specData[f * 2 + 1] = im[f];
      }

      const feeds = {
        [inSpecName]: new ort.Tensor('float32', specData, [1, 1, 161, 2]),
        [inStateName]: new ort.Tensor('float32', st.stateIn, [st.stateIn.length]),
      };
      const outMap = await this.session.run(feeds);
      const specE = outMap[outSpecName].data;
      const nextState = outMap[outStateName].data;
      st.stateIn.set(nextState);

      for (let f = 0; f < 161; f++) {
        re[f] = specE[f * 2];
        im[f] = specE[f * 2 + 1];
      }
      this.fft.irfft320(re, im, td);
      const olaBase = t * 160;
      for (let i = 0; i < 320; i++) {
        ola[olaBase + i] += td[i] * win[i];
      }
    }

    if (T > 0) {
      st.stftTail.set(pcm.subarray((T - 1) * 160, T * 160));
    }
    out.set(ola.subarray(0, T * 160));
    st.olaTail.set(ola.subarray(T * 160, (T + 1) * 160));
    return out;
  }

  /**
   * Fallback STFT minimum-statistics Wiener speech denoiser on 320-pt Vorbis STFT
   * when no exported .onnx file is present yet in models/.
   */
  _runFallbackWiener(pcm, st) {
    const T = Math.floor(pcm.length / 160);
    const out = new Float32Array(T * 160);
    const ola = new Float32Array((T + 1) * 160);
    ola.set(st.olaTail, 0);

    const frame = this.frameBuf;
    const re = this.re161;
    const im = this.im161;
    const td = this.td320;
    const win = this.vorbisWin;

    for (let t = 0; t < T; t++) {
      if (t === 0) {
        for (let i = 0; i < 160; i++) frame[i] = st.stftTail[i] * win[i];
        for (let i = 0; i < 160; i++) frame[160 + i] = pcm[i] * win[160 + i];
      } else {
        const base = (t - 1) * 160;
        for (let i = 0; i < 320; i++) frame[i] = pcm[base + i] * win[i];
      }

      this.fft.rfft320(frame, re, im);
      st.frameCount += 1;

      for (let f = 0; f < 161; f++) {
        const pwr = re[f] * re[f] + im[f] * im[f];
        // Asymmetric noise floor tracker (fast downward, slow upward tracking)
        const prevN = st.noisePsd[f];
        const alphaN = pwr < prevN ? 0.82 : 0.992;
        const nextN = prevN * alphaN + pwr * (1 - alphaN);
        st.noisePsd[f] = Math.max(1e-9, nextN);

        const postSnr = pwr / st.noisePsd[f];
        const priorSnr = Math.max(0.05, 0.92 * st.prevGain[f] * st.prevGain[f] * postSnr + 0.08 * Math.max(0, postSnr - 1));
        const wiener = priorSnr / (1.0 + priorSnr);
        // Protect speech fundamental & formants (bins 2..80 => 100Hz..4kHz) slightly
        const floor = f >= 2 && f <= 80 ? 0.16 : 0.08;
        const g = Math.max(floor, Math.min(1.0, wiener));
        st.prevGain[f] = g;
        re[f] *= g;
        im[f] *= g;
      }

      this.fft.irfft320(re, im, td);
      const olaBase = t * 160;
      for (let i = 0; i < 320; i++) {
        ola[olaBase + i] += td[i] * win[i];
      }
    }

    if (T > 0) {
      st.stftTail.set(pcm.subarray((T - 1) * 160, T * 160));
    }
    out.set(ola.subarray(0, T * 160));
    st.olaTail.set(ola.subarray(T * 160, (T + 1) * 160));
    return out;
  }
}
