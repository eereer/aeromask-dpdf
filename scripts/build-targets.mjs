import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extDir = path.join(rootDir, 'extension');
const distDir = path.join(rootDir, 'dist');

function copyTree(src, dst, filterFn) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const relPath = path.relative(extDir, srcPath).replace(/\\/g, '/');
    if (filterFn && !filterFn(relPath, entry)) continue;
    const dstPath = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyTree(srcPath, dstPath, filterFn);
    } else {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

fs.rmSync(distDir, { recursive: true, force: true });

// 1. Build Chromium MV3 bundle
const chromiumOut = path.join(distDir, 'chromium');
copyTree(extDir, chromiumOut, (rel) => {
  if (rel === 'manifest.firefox.json') return false;
  if (rel === 'background/firefox-background.html') return false;
  return true;
});

// 2. Build Firefox / Gecko MV3 bundle
const firefoxOut = path.join(distDir, 'firefox');
copyTree(extDir, firefoxOut, (rel) => {
  if (rel === 'manifest.json') return false;
  if (rel === 'manifest.firefox.json') return false;
  if (rel === 'offscreen' || rel.startsWith('offscreen/')) return false;
  if (rel === 'background/service-worker.js') return false;
  return true;
});
fs.copyFileSync(
  path.join(extDir, 'manifest.firefox.json'),
  path.join(firefoxOut, 'manifest.json')
);

console.log('[AeroMask] Built browser targets:');
console.log(`  - Chromium MV3: ${path.relative(rootDir, chromiumOut)}`);
console.log(`  - Firefox  MV3: ${path.relative(rootDir, firefoxOut)}`);
