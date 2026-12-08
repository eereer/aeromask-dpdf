/**
 * Exact 320-point Vorbis window and mixed-radix (320 = 5 x 64) Real FFT / IFFT
 * matching `np.fft.rfft(..., n=320)` and `np.fft.irfft(..., n=320)` from fast-dpdfnet.
 */

export function makeVorbisWindow(nFft = 320) {
  const win = new Float32Array(nFft);
  const halfPi = 0.5 * Math.PI;
  for (let i = 0; i < nFft; i++) {
    const s = Math.sin((Math.PI * (i + 0.5)) / nFft);
    win[i] = Math.sin(halfPi * s * s);
  }
  return win;
}

// Precompute bit-reversal table for 64-point radix-2 FFT
const BITREV_64 = new Uint8Array(64);
for (let i = 0; i < 64; i++) {
  let x = i;
  let r = 0;
  for (let b = 0; b < 6; b++) {
    r = (r << 1) | (x & 1);
    x >>= 1;
  }
  BITREV_64[i] = r;
}

// Precompute 64-point radix-2 twiddles
const TW64_COS = new Float64Array(32);
const TW64_SIN = new Float64Array(32);
for (let k = 0; k < 32; k++) {
  const ang = (-2 * Math.PI * k) / 64;
  TW64_COS[k] = Math.cos(ang);
  TW64_SIN[k] = Math.sin(ang);
}

// Precompute 320-point Cooley-Tukey twiddles W_320^(n1 * k2) for n1=0..4, k2=0..63
const TW320_COS = new Float64Array(5 * 64);
const TW320_SIN = new Float64Array(5 * 64);
for (let n1 = 0; n1 < 5; n1++) {
  for (let k2 = 0; k2 < 64; k2++) {
    const ang = (-2 * Math.PI * n1 * k2) / 320;
    TW320_COS[n1 * 64 + k2] = Math.cos(ang);
    TW320_SIN[n1 * 64 + k2] = Math.sin(ang);
  }
}

// Precompute 5-point DFT twiddles W_5^(n1 * k1)
const TW5_COS = new Float64Array(25);
const TW5_SIN = new Float64Array(25);
for (let k1 = 0; k1 < 5; k1++) {
  for (let n1 = 0; n1 < 5; n1++) {
    const ang = (-2 * Math.PI * k1 * n1) / 5;
    TW5_COS[k1 * 5 + n1] = Math.cos(ang);
    TW5_SIN[k1 * 5 + n1] = Math.sin(ang);
  }
}

function fft64(re, im, offset, sign) {
  // Bit-reversed copy in-place via swaps
  for (let i = 0; i < 64; i++) {
    const j = BITREV_64[i];
    if (i < j) {
      const a = offset + i;
      const b = offset + j;
      const tr = re[a];
      const ti = im[a];
      re[a] = re[b];
      im[a] = im[b];
      re[b] = tr;
      im[b] = ti;
    }
  }

  for (let size = 2; size <= 64; size <<= 1) {
    const half = size >> 1;
    const step = 64 / size;
    for (let i = 0; i < 64; i += size) {
      for (let j = 0; j < half; j++) {
        const twIdx = j * step;
        const wr = TW64_COS[twIdx];
        const wi = sign * TW64_SIN[twIdx];
        const even = offset + i + j;
        const odd = even + half;
        const or = re[odd];
        const oi = im[odd];
        const tr = wr * or - wi * oi;
        const ti = wr * oi + wi * or;
        re[odd] = re[even] - tr;
        im[odd] = im[even] - ti;
        re[even] += tr;
        im[even] += ti;
      }
    }
  }
}

export class FFT320 {
  constructor() {
    this.stageRe = new Float64Array(320);
    this.stageIm = new Float64Array(320);
    this.fullRe = new Float64Array(320);
    this.fullIm = new Float64Array(320);
  }

  _cfft320(inRe, inIm, outRe, outIm, inverse) {
    const sign = inverse ? -1 : 1;
    const sRe = this.stageRe;
    const sIm = this.stageIm;

    // Step 1: Deinterleave into 5 sequences of length 64 and run 64-pt FFTs
    for (let n1 = 0; n1 < 5; n1++) {
      const base = n1 * 64;
      for (let n2 = 0; n2 < 64; n2++) {
        const idx = n1 + 5 * n2;
        sRe[base + n2] = inRe[idx];
        sIm[base + n2] = inIm ? inIm[idx] : 0;
      }
      fft64(sRe, sIm, base, sign);

      // Step 2: Multiply by twiddle W_320^(n1 * k2)
      if (n1 > 0) {
        for (let k2 = 0; k2 < 64; k2++) {
          const wr = TW320_COS[base + k2];
          const wi = sign * TW320_SIN[base + k2];
          const yr = sRe[base + k2];
          const yi = sIm[base + k2];
          sRe[base + k2] = wr * yr - wi * yi;
          sIm[base + k2] = wr * yi + wi * yr;
        }
      }
    }

    // Step 3: 5-point DFT across n1=0..4 for each k2=0..63
    const scale = inverse ? 1 / 320 : 1;
    for (let k2 = 0; k2 < 64; k2++) {
      const y0r = sRe[k2], y0i = sIm[k2];
      const y1r = sRe[64 + k2], y1i = sIm[64 + k2];
      const y2r = sRe[128 + k2], y2i = sIm[128 + k2];
      const y3r = sRe[192 + k2], y3i = sIm[192 + k2];
      const y4r = sRe[256 + k2], y4i = sIm[256 + k2];

      for (let k1 = 0; k1 < 5; k1++) {
        const twBase = k1 * 5;
        const w1r = TW5_COS[twBase + 1], w1i = sign * TW5_SIN[twBase + 1];
        const w2r = TW5_COS[twBase + 2], w2i = sign * TW5_SIN[twBase + 2];
        const w3r = TW5_COS[twBase + 3], w3i = sign * TW5_SIN[twBase + 3];
        const w4r = TW5_COS[twBase + 4], w4i = sign * TW5_SIN[twBase + 4];

        const reSum =
          y0r +
          (w1r * y1r - w1i * y1i) +
          (w2r * y2r - w2i * y2i) +
          (w3r * y3r - w3i * y3i) +
          (w4r * y4r - w4i * y4i);
        const imSum =
          y0i +
          (w1r * y1i + w1i * y1r) +
          (w2r * y2i + w2i * y2r) +
          (w3r * y3i + w3i * y3r) +
          (w4r * y4i + w4i * y4r);

        const k = k1 * 64 + k2;
        outRe[k] = reSum * scale;
        outIm[k] = imSum * scale;
      }
    }
  }

  /**
   * Forward real FFT: 320 real samples -> 161 complex bins (real/imag Float32Arrays).
   */
  rfft320(input320, outRe161, outIm161) {
    this._cfft320(input320, null, this.fullRe, this.fullIm, false);
    for (let k = 0; k < 161; k++) {
      outRe161[k] = this.fullRe[k];
      outIm161[k] = this.fullIm[k];
    }
  }

  /**
   * Inverse real FFT: 161 complex bins -> 320 real samples (Float32Array).
   */
  irfft320(inRe161, inIm161, outReal320) {
    const fRe = this.fullRe;
    const fIm = this.fullIm;
    fRe[0] = inRe161[0];
    fIm[0] = 0;
    fRe[160] = inRe161[160];
    fIm[160] = 0;
    for (let k = 1; k < 160; k++) {
      const r = inRe161[k];
      const im = inIm161[k];
      fRe[k] = r;
      fIm[k] = im;
      fRe[320 - k] = r;
      fIm[320 - k] = -im;
    }

    // Reuse stageRe/stageIm? _cfft320 overwrites stageRe/stageIm, so pass separate targets
    // Use temp view or write into outReal320 directly via dedicated scratch
    if (!this.outTmpRe) {
      this.outTmpRe = new Float64Array(320);
      this.outTmpIm = new Float64Array(320);
    }
    this._cfft320(fRe, fIm, this.outTmpRe, this.outTmpIm, true);
    for (let n = 0; n < 320; n++) {
      outReal320[n] = this.outTmpRe[n];
    }
  }
}
