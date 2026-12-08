import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const extDir = path.join(rootDir, 'extension');

function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

test('Chromium and Firefox MV3 manifests exist, have strict CSP, and reference valid files', () => {
  const chromeManifest = readJson(path.join(extDir, 'manifest.json'));
  const firefoxManifest = readJson(path.join(extDir, 'manifest.firefox.json'));

  for (const [label, m] of [
    ['chromium', chromeManifest],
    ['firefox', firefoxManifest],
  ]) {
    assert.equal(m.manifest_version, 3, `${label} must be MV3`);
    assert.equal(m.name, 'AeroMask DPDF');
    assert.ok(
      m.content_security_policy?.extension_pages?.includes("'wasm-unsafe-eval'"),
      `${label} CSP must include 'wasm-unsafe-eval'`
    );
    assert.ok(
      m.content_security_policy?.extension_pages?.includes("script-src 'self'"),
      `${label} CSP must lock script-src to 'self'`
    );

    for (const iconPath of Object.values(m.icons)) {
      assert.ok(fs.existsSync(path.join(extDir, iconPath)), `Missing icon ${iconPath}`);
    }
    assert.ok(
      fs.existsSync(path.join(extDir, m.action.default_popup)),
      `Missing popup ${m.action.default_popup}`
    );
  }

  assert.ok(chromeManifest.permissions.includes('offscreen'));
  assert.ok(chromeManifest.permissions.includes('tabCapture'));
  assert.ok(fs.existsSync(path.join(extDir, chromeManifest.background.service_worker)));
  assert.ok(Array.isArray(chromeManifest.background.scripts) && chromeManifest.background.scripts.length > 0);
  for (const s of chromeManifest.background.scripts) {
    assert.ok(fs.existsSync(path.join(extDir, s)), `Missing script ${s}`);
  }
  assert.ok(chromeManifest.browser_specific_settings?.gecko?.id);

  assert.ok(Array.isArray(firefoxManifest.background?.scripts) && firefoxManifest.background.scripts.length > 0);
  for (const s of firefoxManifest.background.scripts) {
    assert.ok(fs.existsSync(path.join(extDir, s)), `Missing script ${s}`);
  }
  assert.ok(firefoxManifest.browser_specific_settings?.gecko?.id);
});

test('Local ORT WASM binaries are bundled and zero remote CDN references exist', () => {
  const wasmDir = path.join(extDir, 'wasm');
  assert.ok(fs.existsSync(path.join(wasmDir, 'ort.wasm.min.js')), 'Missing ort.wasm.min.js');
  assert.ok(fs.existsSync(path.join(wasmDir, 'ort-wasm-simd.wasm')), 'Missing ort-wasm-simd.wasm');
  assert.ok(
    fs.existsSync(path.join(wasmDir, 'ort-wasm-simd-threaded.wasm')),
    'Missing ort-wasm-simd-threaded.wasm'
  );

  const forbidden = /https?:\/\/(cdn\.|unpkg\.com|cdnjs\.|esm\.sh)/i;
  const checkFiles = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'wasm') continue;
        walk(full);
      } else if (/\.(js|html|css|json)$/i.test(entry.name)) {
        checkFiles.push(full);
      }
    }
  }
  walk(extDir);

  for (const file of checkFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.ok(!forbidden.test(content), `Remote CDN reference found in ${file}`);
  }
});

test('Built dist/chromium and dist/firefox packages match target manifests', () => {
  const distChrome = path.join(rootDir, 'dist', 'chromium');
  const distFirefox = path.join(rootDir, 'dist', 'firefox');

  assert.ok(fs.existsSync(path.join(distChrome, 'manifest.json')), 'dist/chromium/manifest.json missing');
  const chromeDistManifest = readJson(path.join(distChrome, 'manifest.json'));
  assert.ok(chromeDistManifest.background?.service_worker);
  assert.equal(chromeDistManifest.background?.scripts, undefined);
  assert.equal(chromeDistManifest.browser_specific_settings, undefined);
  assert.ok(fs.existsSync(path.join(distChrome, 'offscreen', 'offscreen.html')));
  assert.ok(!fs.existsSync(path.join(distChrome, 'manifest.firefox.json')));

  assert.ok(fs.existsSync(path.join(distFirefox, 'manifest.json')), 'dist/firefox/manifest.json missing');
  const ffDistManifest = readJson(path.join(distFirefox, 'manifest.json'));
  assert.ok(Array.isArray(ffDistManifest.background?.scripts) && ffDistManifest.background.scripts.length > 0);
  assert.equal(ffDistManifest.background?.service_worker, undefined);
  assert.ok(ffDistManifest.browser_specific_settings?.gecko?.id);
  assert.ok(!fs.existsSync(path.join(distFirefox, 'offscreen', 'offscreen.html')));
});
