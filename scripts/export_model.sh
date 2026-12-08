#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
MODEL_DIR="${ROOT_DIR}/extension/models"

echo "=== AeroMask DPDF :: Model Export & WASM Bundler ==="

if ! command -v python3 >/dev/null 2>&1; then
  echo "Error: python3 is required to export the fast-dpdfnet ONNX model." >&2
  exit 1
fi

mkdir -p "${MODEL_DIR}"

echo "[1/3] Installing fast-dpdfnet converter dependencies..."
python3 -m pip install --upgrade "fast-dpdfnet[convert] @ git+https://github.com/suyash-singh101/fast-dpdfnet.git"

echo "[2/3] Exporting optimized DPDFNet ONNX models into ${MODEL_DIR}..."
fast-dpdfnet optimize --model baseline --output-dir "${MODEL_DIR}"

# Also create a stable alias if fast-dpdfnet exports dpdfnet_baseline_bt_t10_qint8.onnx
if [[ -f "${MODEL_DIR}/dpdfnet_baseline_bt_t10_qint8.onnx" && ! -f "${MODEL_DIR}/dpdfnet_baseline_bt_qint8.onnx" ]]; then
  cp "${MODEL_DIR}/dpdfnet_baseline_bt_t10_qint8.onnx" "${MODEL_DIR}/dpdfnet_baseline_bt_qint8.onnx"
fi

echo "[3/3] Bundling local onnxruntime-web WASM assets..."
if command -v node >/dev/null 2>&1; then
  (cd "${ROOT_DIR}" && node scripts/copy-ort-wasm.mjs)
else
  echo "Warning: node not found; run 'npm install && npm run setup:wasm' manually."
fi

echo "Done! Exported models:"
ls -lh "${MODEL_DIR}"/*.onnx || true
