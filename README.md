# AeroMask DPDF

**Cross-browser real-time neural speech enhancement (`fast-dpdfnet` + `onnxruntime-web`), predictive NLMS hum cancellation, and dynamic ambient masking for wired IEM users.**

Compatible with **Chromium Manifest V3** (Chrome, Edge, Brave via Offscreen Document + `tabCapture`) and **Firefox / Gecko MV3** (Background Page + `HTMLMediaElement` Web Audio hook).

---

## Architecture Overview

```
extension/
├── manifest.json                 # Chromium MV3 manifest ('wasm-unsafe-eval' CSP)
├── manifest.firefox.json         # Firefox/Gecko MV3 manifest (background page)
├── audio/
│   ├── fft320.js                 # Mixed-radix 320-pt Vorbis STFT / ISTFT
│   ├── onnx-metadata.js          # Zero-dependency protobuf ONNX metadata_props parser
│   ├── dpdfnet-engine.js         # fast-dpdfnet ONNX Runtime Web WASM SIMD engine (batch=1 / batch=2)
│   ├── mic-manager.js            # Wired IEM inline mic detection + on-device fallback
│   ├── audio-host.js             # Persistent Web Audio DSP graph + hearing protection limiter
│   └── worklets/
│       ├── resampler-bridge-processor.js  # 48kHz <-> 16kHz polyphase FIR + ring buffer
│       ├── nlms-hum-processor.js          # 50Hz-250Hz NLMS adaptive hum canceller
│       └── ambient-masker-processor.js    # Procedural Brown / Pink / Soft Rain generator
├── background/
│   ├── service-worker.js         # Chromium MV3 coordinator + Offscreen + tabCapture
│   ├── firefox-background.html   # Firefox MV3 persistent audio background host
│   └── firefox-background.js
├── offscreen/                    # Chromium persistent Web Audio + ONNX WASM host
├── content/
│   ├── content-bridge.js         # Isolated-world bridge + runtime.Port PCM relay
│   └── page-bridge.js            # MAIN-world getUserMedia hook + Firefox media hook
├── permissions/                  # 1-click raw microphone permission tab (Chromium)
├── popup/                        # Dark-mode audio-hardware UI (400px rack)
├── models/                       # Drop exported fast-dpdfnet .onnx weights here
└── wasm/                         # Local onnxruntime-web WASM SIMD binaries (no CDN)
```

---

## Setup Before Loading the Extension

### 1. Bundle Local `onnxruntime-web` WASM Assets (Strict MV3 CSP)

Chromium MV3 blocks remote CDN scripts, so `ort.wasm.min.js` and `ort-wasm-simd*.wasm` must live locally in `extension/wasm/`:

```bash
npm install
npm run setup:wasm
npm run setup:icons
```

### 2. Export the 2.8 MB `fast-dpdfnet` INT8 ONNX Model

Run the provided helper script (or run the commands manually) to export `dpdfnet_baseline_bt_qint8.onnx` / `dpdfnet_baseline_t1_qint8.onnx` into `extension/models/`:

**Linux / macOS (Bash):**
```bash
bash scripts/export_model.sh
```

**Windows (PowerShell):**
```powershell
.\scripts\export_model.ps1
```

**Manual CLI:**
```bash
pip install "fast-dpdfnet[convert] @ git+https://github.com/suyash-singh101/fast-dpdfnet.git"
fast-dpdfnet optimize --model baseline --output-dir ./extension/models
```

> **Fallback behavior:** If no `.onnx` file is present yet in `extension/models/`, AeroMask DPDF boots cleanly in **Fallback Wiener DSP** mode and displays a setup hint banner in the popup until you export the ONNX model.

### 3. Build Browser Targets

```bash
npm run build
```

This outputs clean, ready-to-load bundles in:
- `dist/chromium/` (Chrome / Edge / Brave)
- `dist/firefox/` (Firefox / Gecko)

---

## Loading the Extension

### Chrome / Edge / Brave
1. Open `chrome://extensions` (or `edge://extensions`).
2. Enable **Developer mode**.
3. Click **Load unpacked** and select `dist/chromium/`.

### Firefox (121+)
1. Open `about:debugging#/runtime/this-firefox`.
2. Click **Load Temporary Add-on...**.
3. Select `dist/firefox/manifest.json`.

---

## Four Independent Audio Modules + Hearing Protection

1. **Outgoing Personal Voice Denoiser (`fast-dpdfnet`):** Hooks `navigator.mediaDevices.getUserMedia` in page context, captures raw mic audio (`echoCancellation: false, noiseSuppression: false, autoGainControl: false`), denoises via `fast-dpdfnet` at 16 kHz, and injects clean speech into Google Meet, Zoom Web, and Discord Web.
2. **Incoming Call / Tab Background Noise Removal (`fast-dpdfnet`):** Captures active tab audio via `chrome.tabCapture` (Chromium) or `HTMLMediaElement` Web Audio hooking (Firefox) and runs a second isolated `StreamState` (batched via `batch=2` concurrently when `seq_bt_v1` is loaded).
3. **Environmental Predictive Hum Canceller:** 50 Hz – 250 Hz bandpass + 64-tap leaky NLMS adaptive linear predictor with a **Latency Offset slider (`0.0 ms – 25.0 ms`)** and **Phase Invert toggle**.
4. **Dynamic Adaptive Ambient Masker:** Uses an `AnalyserNode` to measure room dB and 300–3400 Hz speech chatter energy, dynamically scaling volume and low-pass cutoff for **Brown**, **Pink**, or **Soft Rain** noise.
5. **Hearing Protection Brick-Wall Limiter:** Hard-knee `DynamicsCompressorNode` (`20:1` ratio, `1 ms` attack) + `WaveShaperNode` soft-clip guard on the IEM output bus.

---

## Verification

```bash
npm run verify
npm test
```
