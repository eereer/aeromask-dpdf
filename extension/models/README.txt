AeroMask DPDF — ONNX Models Directory
======================================

Place one of the exported fast-dpdfnet ONNX models in this directory:
  - dpdfnet_baseline_bt_qint8.onnx      (recommended: ~2.8 MB, supports batch=2 concurrency)
  - dpdfnet_baseline_bt_t10_qint8.onnx  (100ms chunked INT8 seq_bt_v1 export)
  - dpdfnet_baseline_t1_qint8.onnx      (~2.8 MB drop-in INT8 model)
  - dpdfnet_baseline_bt_fp32.onnx       (FP32 seq_bt_v1)
  - dpdfnet_baseline_t1_fp32.onnx       (FP32 drop-in)

To generate these models automatically, run from the project root:
  bash scripts/export_model.sh
or on Windows PowerShell:
  .\scripts\export_model.ps1

Or manually:
  pip install "fast-dpdfnet[convert] @ git+https://github.com/suyash-singh101/fast-dpdfnet.git"
  fast-dpdfnet optimize --model baseline --output-dir ./extension/models
