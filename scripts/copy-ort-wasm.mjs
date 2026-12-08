import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const ortDistDir = path.join(rootDir, 'node_modules', 'onnxruntime-web', 'dist');
const wasmOutDir = path.join(rootDir, 'extension', 'wasm');

if (!fs.existsSync(ortDistDir)) {
  console.error(`[AeroMask] Missing ${ortDistDir}. Run "npm install" first.`);
  process.exit(1);
}

fs.mkdirSync(wasmOutDir, { recursive: true });

// Clean previous ORT artifacts to keep bundle minimal and deterministic
for (const entry of fs.readdirSync(wasmOutDir)) {
  if (entry.startsWith('ort')) {
    fs.rmSync(path.join(wasmOutDir, entry), { force: true });
  }
}

const copied = [];

function copyIfExists(srcName, dstName = srcName) {
  const srcPath = path.join(ortDistDir, srcName);
  if (!fs.existsSync(srcPath)) return false;
  const dstPath = path.join(wasmOutDir, dstName);
  fs.copyFileSync(srcPath, dstPath);
  const bytes = fs.statSync(dstPath).size;
  copied.push({ file: dstName, bytes });
  return true;
}

// 1. Copy JS entry bundle for WASM execution (local, CSP-compliant)
const hasWasmMinJs = copyIfExists('ort.wasm.min.js');
if (!hasWasmMinJs) {
  if (!copyIfExists('ort.min.js', 'ort.wasm.min.js')) {
    console.error('[AeroMask] Could not find ort.wasm.min.js or ort.min.js in onnxruntime-web/dist');
    process.exit(1);
  }
}
copyIfExists('ort.wasm.min.mjs');

// 2. Copy all core SIMD/threaded WASM binaries and worker/glue scripts
for (const entry of fs.readdirSync(ortDistDir)) {
  if (
    entry.startsWith('ort-wasm') &&
    (entry.endsWith('.wasm') || entry.endsWith('.mjs')) &&
    !entry.includes('.jsep.') &&
    !entry.includes('.asyncify.') &&
    !entry.includes('.jspi.')
  ) {
    copyIfExists(entry);
  }
}

// 3. Ensure ort-wasm-simd.wasm alias exists if ORT ships only ort-wasm-simd-threaded.wasm
const simdWasmPath = path.join(wasmOutDir, 'ort-wasm-simd.wasm');
const simdThreadedWasmPath = path.join(wasmOutDir, 'ort-wasm-simd-threaded.wasm');
if (!fs.existsSync(simdWasmPath) && fs.existsSync(simdThreadedWasmPath)) {
  fs.copyFileSync(simdThreadedWasmPath, simdWasmPath);
  copied.push({ file: 'ort-wasm-simd.wasm (alias)', bytes: fs.statSync(simdWasmPath).size });
}

const simdMjsPath = path.join(wasmOutDir, 'ort-wasm-simd.mjs');
const simdThreadedMjsPath = path.join(wasmOutDir, 'ort-wasm-simd-threaded.mjs');
if (!fs.existsSync(simdMjsPath) && fs.existsSync(simdThreadedMjsPath)) {
  fs.copyFileSync(simdThreadedMjsPath, simdMjsPath);
  copied.push({ file: 'ort-wasm-simd.mjs (alias)', bytes: fs.statSync(simdMjsPath).size });
}

console.log('[AeroMask] Copied local ONNX Runtime Web WASM assets to extension/wasm/:');
for (const item of copied) {
  const mb = (item.bytes / (1024 * 1024)).toFixed(2);
  console.log(`  - ${item.file} (${mb} MB)`);
}
