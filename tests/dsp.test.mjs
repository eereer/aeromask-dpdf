import test from 'node:test';
import assert from 'node:assert/strict';

import { FFT320, makeVorbisWindow } from '../extension/audio/fft320.js';
import {
  decodeBase64Float32,
  parseFloatCsv,
  parseOnnxMetadata,
} from '../extension/audio/onnx-metadata.js';
import { Polyphase3xResampler } from '../extension/audio/worklets/resampler-bridge-processor.js';
import { NlmsHumCancellerCore } from '../extension/audio/worklets/nlms-hum-processor.js';
import { AmbientMaskerProcessor } from '../extension/audio/worklets/ambient-masker-processor.js';

function encodeVarint(value) {
  const bytes = [];
  let v = value >>> 0;
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return bytes;
}

function encodeStringField(fieldNum, str) {
  const payload = Buffer.from(str, 'utf8');
  return Buffer.concat([
    Buffer.from(encodeVarint((fieldNum << 3) | 2)),
    Buffer.from(encodeVarint(payload.length)),
    payload,
  ]);
}

test('makeVorbisWindow(320) satisfies Princen-Bradley COLA property', () => {
  const win = makeVorbisWindow(320);
  assert.equal(win.length, 320);
  for (let i = 0; i < 160; i++) {
    const energy = win[i] * win[i] + win[i + 160] * win[i + 160];
    assert.ok(Math.abs(energy - 1.0) < 1e-5, `COLA mismatch at ${i}: ${energy}`);
  }
});

test('FFT320 matches naive DFT and round-trips via irfft320', () => {
  const fft = new FFT320();
  const x = new Float32Array(320);
  for (let n = 0; n < 320; n++) {
    x[n] =
      0.6 * Math.sin((2 * Math.PI * 7 * n) / 320) +
      0.3 * Math.cos((2 * Math.PI * 23 * n) / 320) +
      0.1 * ((n % 11) - 5) / 5;
  }

  const re = new Float32Array(161);
  const im = new Float32Array(161);
  fft.rfft320(x, re, im);

  // Compare select bins against naive DFT
  for (const k of [0, 1, 7, 23, 85, 160]) {
    let refRe = 0;
    let refIm = 0;
    for (let n = 0; n < 320; n++) {
      const ang = (-2 * Math.PI * k * n) / 320;
      refRe += x[n] * Math.cos(ang);
      refIm += x[n] * Math.sin(ang);
    }
    assert.ok(Math.abs(re[k] - refRe) < 1e-3, `Re mismatch at bin ${k}`);
    assert.ok(Math.abs(im[k] - refIm) < 1e-3, `Im mismatch at bin ${k}`);
  }

  const recon = new Float32Array(320);
  fft.irfft320(re, im, recon);
  let maxErr = 0;
  for (let n = 0; n < 320; n++) {
    maxErr = Math.max(maxErr, Math.abs(recon[n] - x[n]));
  }
  assert.ok(maxErr < 1e-5, `Round-trip error too large: ${maxErr}`);
});

test('parseOnnxMetadata extracts ModelProto metadata_props accurately', () => {
  const erbFloats = new Float32Array([0.25, -0.5, 1.75, 0.0]);
  const erbB64 = Buffer.from(erbFloats.buffer).toString('base64');

  const entries = [
    ['fast_dpdfnet_format', 'seq_bt_v1'],
    ['fast_dpdfnet_fixed_t', '10'],
    ['erb_norm_init', '1.0,2.0,-3.5'],
    ['erb_fb_f32_b64', erbB64],
  ].map(([k, v]) => {
    const inner = Buffer.concat([encodeStringField(1, k), encodeStringField(2, v)]);
    return Buffer.concat([
      Buffer.from(encodeVarint((14 << 3) | 2)),
      Buffer.from(encodeVarint(inner.length)),
      inner,
    ]);
  });

  // Prefix with dummy ir_version varint (field 1)
  const modelBytes = Buffer.concat([Buffer.from([0x08, 0x09]), ...entries]);
  const meta = parseOnnxMetadata(modelBytes);

  assert.equal(meta.fast_dpdfnet_format, 'seq_bt_v1');
  assert.equal(meta.fast_dpdfnet_fixed_t, '10');
  const parsedCsv = parseFloatCsv(meta.erb_norm_init);
  assert.deepEqual(Array.from(parsedCsv), [1.0, 2.0, -3.5]);

  const decodedFb = decodeBase64Float32(meta.erb_fb_f32_b64);
  assert.deepEqual(Array.from(decodedFb), [0.25, -0.5, 1.75, 0.0]);
});

test('Polyphase3xResampler preserves 1 kHz sine across 48k -> 16k -> 48k', () => {
  const resampler = new Polyphase3xResampler();
  const num48 = 4800; // 100ms
  const in48 = new Float32Array(num48);
  for (let i = 0; i < num48; i++) {
    in48[i] = Math.sin((2 * Math.PI * 1000 * i) / 48000);
  }
  const mid16 = new Float32Array(num48 / 3);
  const out48 = new Float32Array(num48);

  resampler.downsample48to16(in48, mid16);
  resampler.upsample16to48(mid16, out48);

  // Measure energy correlation after filter settle (skip first 200 samples)
  let maxOut = 0;
  for (let i = 200; i < num48 - 200; i++) {
    maxOut = Math.max(maxOut, Math.abs(out48[i]));
  }
  assert.ok(maxOut > 0.85 && maxOut < 1.15, `Unexpected 1 kHz gain: ${maxOut}`);

  // Confirm 18 kHz ultrasonic tone is attenuated by > 30 dB
  resampler.reset();
  const hi48 = new Float32Array(num48);
  for (let i = 0; i < num48; i++) {
    hi48[i] = Math.sin((2 * Math.PI * 18000 * i) / 48000);
  }
  resampler.downsample48to16(hi48, mid16);
  let hiRms = 0;
  for (let i = 100; i < mid16.length; i++) hiRms += mid16[i] * mid16[i];
  hiRms = Math.sqrt(hiRms / (mid16.length - 100));
  assert.ok(hiRms < 0.03, `18 kHz alias energy too high: ${hiRms}`);
});

test('NlmsHumCancellerCore locks onto 60 Hz + 120 Hz AC hum and attenuates it', () => {
  const fs = 48000;
  const nlms = new NlmsHumCancellerCore(fs);
  nlms.setConfig({
    enabled: true,
    latencyOffsetMs: 0.0,
    phaseInvert: true,
    strength: 1.0,
  });

  // Run 1.5s of 60Hz + 120Hz drone
  const totalSamples = Math.floor(fs * 1.5);
  let humPow = 0;
  let residualPow = 0;

  for (let n = 0; n < totalSamples; n++) {
    const hum =
      0.22 * Math.sin((2 * Math.PI * 60 * n) / fs) +
      0.10 * Math.sin((2 * Math.PI * 120 * n) / fs);
    const antiHum = nlms.processSample(hum);

    if (n > fs * 1.0) {
      humPow += hum * hum;
      const residual = hum + antiHum;
      residualPow += residual * residual;
    }
  }

  const attenuationDb = 10 * Math.log10(humPow / (residualPow + 1e-12));
  assert.ok(attenuationDb > 12, `Expected >12 dB hum cancellation, got ${attenuationDb.toFixed(2)} dB`);
});

test('AmbientMaskerProcessor synthesizes bounded stereo noise in all 3 modes', () => {
  for (const mode of ['brown', 'pink', 'rain']) {
    const proc = new AmbientMaskerProcessor({ processorOptions: { enabled: true, mode } });
    const outL = new Float32Array(256);
    const outR = new Float32Array(256);
    proc.process([], [[outL, outR]]);

    let sumSq = 0;
    for (let i = 0; i < 256; i++) {
      assert.ok(Number.isFinite(outL[i]) && Math.abs(outL[i]) <= 0.95);
      assert.ok(Number.isFinite(outR[i]) && Math.abs(outR[i]) <= 0.95);
      sumSq += outL[i] * outL[i];
    }
    assert.ok(sumSq > 1e-5, `Mode ${mode} produced silence`);
  }
});
