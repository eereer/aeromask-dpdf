$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $ScriptDir
$ModelDir = Join-Path $RootDir "extension\models"

Write-Host "=== AeroMask DPDF :: Model Export & WASM Bundler (Windows) ==="

if (-not (Get-Command python -ErrorAction SilentlyContinue)) {
    Write-Error "Python is required to export the fast-dpdfnet ONNX model."
    exit 1
}

New-Item -ItemType Directory -Force -Path $ModelDir | Out-Null

Write-Host "[1/3] Installing fast-dpdfnet converter dependencies..."
python -m pip install --upgrade "fast-dpdfnet[convert] @ git+https://github.com/suyash-singh101/fast-dpdfnet.git"

Write-Host "[2/3] Exporting optimized DPDFNet ONNX models into $ModelDir..."
python -m fast_dpdfnet.cli optimize --model baseline --output-dir $ModelDir

$BtT10 = Join-Path $ModelDir "dpdfnet_baseline_bt_t10_qint8.onnx"
$BtAlias = Join-Path $ModelDir "dpdfnet_baseline_bt_qint8.onnx"
if ((Test-Path $BtT10) -and (-not (Test-Path $BtAlias))) {
    Copy-Item $BtT10 $BtAlias
}

Write-Host "[3/3] Bundling local onnxruntime-web WASM assets..."
if (Get-Command node -ErrorAction SilentlyContinue) {
    Push-Location $RootDir
    node scripts/copy-ort-wasm.mjs
    Pop-Location
}

Write-Host "Done! Exported models:"
Get-ChildItem -Path $ModelDir -Filter *.onnx | Select-Object Name, @{Name="SizeMB";Expression={[math]::Round($_.Length / 1MB, 2)}}
