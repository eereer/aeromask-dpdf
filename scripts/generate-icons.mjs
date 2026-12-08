import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const iconsDir = path.join(rootDir, 'extension', 'icons');

fs.mkdirSync(iconsDir, { recursive: true });

// Precompute CRC32 table for PNG chunks
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  crcTable[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const crcVal = crc32(Buffer.concat([typeBuf, data]));
  crcBuf.writeUInt32BE(crcVal, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0; // filter type 0
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function blendPixel(buf, idx, r, g, b, a) {
  const alpha = Math.max(0, Math.min(1, a));
  const inv = 1 - alpha;
  buf[idx] = Math.round(buf[idx] * inv + r * alpha);
  buf[idx + 1] = Math.round(buf[idx + 1] * inv + g * alpha);
  buf[idx + 2] = Math.round(buf[idx + 2] * inv + b * alpha);
  buf[idx + 3] = Math.round(Math.min(255, buf[idx + 3] + alpha * (255 - buf[idx + 3])));
}

function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const cx = (size - 1) * 0.5;
  const cy = (size - 1) * 0.5;
  const rad = size * 0.46;
  const corner = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const dx = Math.max(0, Math.abs(x - cx) - (rad - corner));
      const dy = Math.max(0, Math.abs(y - cy) - (rad - corner));
      const sdf = Math.hypot(dx, dy) - corner;
      const aa = 1 - smoothstep(-0.8, 0.8, sdf);
      if (aa <= 0) continue;

      // Dark carbon gradient background
      const grad = (x + y) / (2 * size);
      const bgR = Math.round(14 + grad * 8);
      const bgG = Math.round(19 + grad * 10);
      const bgB = Math.round(28 + grad * 12);
      rgba[idx] = bgR;
      rgba[idx + 1] = bgG;
      rgba[idx + 2] = bgB;
      rgba[idx + 3] = Math.round(aa * 255);

      // Outer subtle metallic border
      const borderMask = smoothstep(-2.0, -0.8, sdf) * (1 - smoothstep(-0.8, 0.4, sdf));
      if (borderMask > 0) {
        blendPixel(rgba, idx, 45, 62, 85, borderMask * 0.9);
      }

      // Acoustic shield ring
      const dist = Math.hypot(x - cx, y - cy);
      const ringDist = Math.abs(dist - size * 0.33);
      const ringThickness = Math.max(1.0, size * 0.045);
      const ringAlpha = 1 - smoothstep(ringThickness * 0.5, ringThickness * 1.1, ringDist);
      if (ringAlpha > 0) {
        blendPixel(rgba, idx, 34, 211, 238, ringAlpha * 0.85);
      }

      // 5 vertical equalizer / speech enhancement bars inside the ring
      const barPositions = [-0.18, -0.09, 0.0, 0.09, 0.18];
      const barHeights = [0.11, 0.20, 0.27, 0.18, 0.10];
      const barWidth = Math.max(0.75, size * 0.032);
      for (let b = 0; b < barPositions.length; b++) {
        const bx = cx + barPositions[b] * size;
        const bh = barHeights[b] * size;
        const dxBar = Math.abs(x - bx) - barWidth;
        const dyBar = Math.abs(y - cy) - bh;
        const dBar = Math.max(dxBar, dyBar);
        const barAlpha = 1 - smoothstep(-0.6, 0.6, dBar);
        if (barAlpha > 0) {
          // Emerald center bar, cyan-teal outer bars
          if (b === 2) {
            blendPixel(rgba, idx, 16, 235, 165, barAlpha);
          } else {
            blendPixel(rgba, idx, 45, 212, 191, barAlpha * 0.95);
          }
        }
      }
    }
  }
  return encodePng(size, size, rgba);
}

for (const size of [16, 32, 48, 128]) {
  const outPath = path.join(iconsDir, `icon${size}.png`);
  fs.writeFileSync(outPath, renderIcon(size));
  console.log(`[AeroMask] Generated ${path.relative(rootDir, outPath)}`);
}
