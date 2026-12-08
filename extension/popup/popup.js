import { extApi } from '../shared/browser-api.js';
import { DEFAULT_SETTINGS, DEFAULT_TELEMETRY, MSG, TELEMETRY_PORT_NAME } from '../shared/constants.js';

const el = {
  masterToggle: document.getElementById('masterToggle'),
  masterLabel: document.getElementById('masterLabel'),
  engineBadge: document.getElementById('engineBadge'),
  micPermissionBanner: document.getElementById('micPermissionBanner'),
  bannerGrantMicBtn: document.getElementById('bannerGrantMicBtn'),
  modelBanner: document.getElementById('modelBanner'),

  inputMeterFill: document.getElementById('inputMeterFill'),
  outputMeterFill: document.getElementById('outputMeterFill'),
  inputDbVal: document.getElementById('inputDbVal'),
  outputDbVal: document.getElementById('outputDbVal'),
  inferTimeVal: document.getElementById('inferTimeVal'),
  batchStateVal: document.getElementById('batchStateVal'),

  presetBtns: Array.from(document.querySelectorAll('.preset-btn')),

  micLed: document.getElementById('micLed'),
  micModeBadge: document.getElementById('micModeBadge'),
  grantMicBtn: document.getElementById('grantMicBtn'),
  refreshMicBtn: document.getElementById('refreshMicBtn'),
  micSelect: document.getElementById('micSelect'),
  micHint: document.getElementById('micHint'),

  outgoingToggle: document.getElementById('outgoingToggle'),
  incomingToggle: document.getElementById('incomingToggle'),
  incomingDesc: document.getElementById('incomingDesc'),
  humToggle: document.getElementById('humToggle'),
  humLatencySlider: document.getElementById('humLatencySlider'),
  humLatencyVal: document.getElementById('humLatencyVal'),
  humStrengthSlider: document.getElementById('humStrengthSlider'),
  humStrengthVal: document.getElementById('humStrengthVal'),
  humPhaseBtn: document.getElementById('humPhaseBtn'),

  maskerToggle: document.getElementById('maskerToggle'),
  maskerTelemetry: document.getElementById('maskerTelemetry'),
  maskerTypeBtns: Array.from(document.querySelectorAll('#maskerTypeGroup .seg-btn')),
  maskerMaxSlider: document.getElementById('maskerMaxSlider'),
  maskerMaxVal: document.getElementById('maskerMaxVal'),
  maskerSensSlider: document.getElementById('maskerSensSlider'),
  maskerSensVal: document.getElementById('maskerSensVal'),

  limiterLed: document.getElementById('limiterLed'),
  limiterGrVal: document.getElementById('limiterGrVal'),
  limiterCeilingSelect: document.getElementById('limiterCeilingSelect'),
};

let currentSettings = { ...DEFAULT_SETTINGS };
let currentTelemetry = { ...DEFAULT_TELEMETRY };
let telemetryPort = null;

function dbToPercent(db) {
  const clamped = Math.max(-80, Math.min(0, Number(db) || -80));
  return ((clamped + 80) / 80) * 100;
}

function renderState(full) {
  if (!full) return;
  if (full.settings) currentSettings = { ...currentSettings, ...full.settings };
  if (full.telemetry) currentTelemetry = { ...currentTelemetry, ...full.telemetry };

  const s = currentSettings;
  const t = currentTelemetry;

  // Header & Engine badge
  el.masterToggle.checked = Boolean(s.masterEnabled);
  el.masterLabel.textContent = s.masterEnabled ? 'ON' : 'BYPASS';

  if (t.engineMode === 'dpdfnet-seq-bt') {
    el.engineBadge.textContent = `DPDFNet SIMD · ${t.modelName}`;
  } else if (t.engineMode === 'dpdfnet-t1') {
    el.engineBadge.textContent = `DPDFNet T1 · ${t.modelName}`;
  } else if (t.engineMode === 'fallback-wiener') {
    el.engineBadge.textContent = 'Fallback Wiener DSP · No .onnx loaded';
  } else {
    el.engineBadge.textContent = 'Initializing ONNX Runtime...';
  }
  el.modelBanner.classList.toggle('hidden', !t.modelMissing);

  // Meters & Stats
  el.inputMeterFill.style.width = `${dbToPercent(t.inputDb).toFixed(1)}%`;
  el.outputMeterFill.style.width = `${dbToPercent(t.outputDb).toFixed(1)}%`;
  el.inputDbVal.textContent = `${Number(t.inputDb).toFixed(1)} dB`;
  el.outputDbVal.textContent = `${Number(t.outputDb).toFixed(1)} dB`;
  el.inferTimeVal.textContent = `${Number(t.avgInferMs || t.lastInferMs || 0).toFixed(2)} ms / ${t.chunkMs || 40}ms`;
  el.batchStateVal.textContent = `B=${t.batchSize || 0} · ${t.stateMemoryKb || 0} KB`;

  // Presets
  for (const btn of el.presetBtns) {
    btn.classList.toggle('active', btn.dataset.preset === s.activePreset);
  }

  // Mic Status & Override Dropdown
  const needsMicPermission = t.micPermission !== 'granted';
  el.micPermissionBanner.classList.toggle('hidden', !needsMicPermission);

  el.micLed.className = 'led';
  if (t.micPermission === 'denied' || t.micMode === 'unavailable') {
    el.micLed.classList.add('led-red');
    el.micModeBadge.textContent = t.lastError || 'Microphone access needed';
    el.grantMicBtn.classList.remove('hidden');
  } else if (t.micMode === 'inline-iem') {
    el.micLed.classList.add('led-emerald');
    el.micModeBadge.textContent = 'Wired IEM Inline Mic Active';
    el.grantMicBtn.classList.toggle('hidden', !needsMicPermission);
  } else if (t.micMode === 'on-device-fallback') {
    el.micLed.classList.add('led-cyan');
    el.micModeBadge.textContent = 'On-Device Mic Fallback (IEM Mic-less)';
    el.grantMicBtn.classList.toggle('hidden', !needsMicPermission);
  } else if (t.micMode === 'manual') {
    el.micLed.classList.add('led-emerald');
    el.micModeBadge.textContent = 'Manual Mic Override Active';
    el.grantMicBtn.classList.toggle('hidden', !needsMicPermission);
  } else {
    el.micLed.classList.add('led-amber');
    el.micModeBadge.textContent = t.activeMicLabel || 'Detecting Microphone...';
    el.grantMicBtn.classList.toggle('hidden', !needsMicPermission);
  }

  const devices = t.micDevices || [];
  const prevSelection = s.selectedMicId || 'auto';
  const expectedOptions = ['auto', ...devices.map((d) => d.deviceId)].join('|');
  if (el.micSelect.dataset.sig !== expectedOptions) {
    el.micSelect.dataset.sig = expectedOptions;
    el.micSelect.innerHTML = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = 'auto';
    autoOpt.textContent = 'Auto (Wired IEM Inline → On-Device Mic Fallback)';
    el.micSelect.appendChild(autoOpt);

    for (const dev of devices) {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      const tag = dev.isInlineIem ? '[IEM/Inline] ' : dev.isBuiltIn ? '[On-Device] ' : '';
      opt.textContent = `${tag}${dev.label}`;
      el.micSelect.appendChild(opt);
    }
  }
  el.micSelect.value = prevSelection;
  el.micHint.textContent = t.activeMicLabel
    ? `Active: ${t.activeMicLabel} (EC/NS/AGC OFF)`
    : 'Raw room capture: echoCancellation=false, noiseSuppression=false, AGC=false';

  // Module 1: Outgoing
  el.outgoingToggle.checked = Boolean(s.outgoingDenoiser);
  setCardActive('outgoing', s.masterEnabled && s.outgoingDenoiser);

  // Module 2: Incoming
  el.incomingToggle.checked = Boolean(s.incomingDenoiser);
  setCardActive('incoming', s.masterEnabled && s.incomingDenoiser);
  if (s.incomingDenoiser && t.tabCaptureActive) {
    const via = t.tabCaptureMode === 'mediaElement' ? 'MediaElement hook' : 'tabCapture';
    el.incomingDesc.textContent = `Active (${via}): ${s.capturedTabTitle || 'Tab Audio'}`;
  } else {
    el.incomingDesc.textContent = 'Capture active tab audio & strip remote background noise';
  }

  // Module 3: Hum Canceller
  el.humToggle.checked = Boolean(s.humCancellerEnabled);
  setCardActive('hum', s.masterEnabled && s.humCancellerEnabled);
  el.humLatencySlider.value = String(s.humLatencyOffsetMs);
  el.humLatencyVal.textContent = `${Number(s.humLatencyOffsetMs).toFixed(1)} ms`;
  el.humStrengthSlider.value = String(s.humStrength);
  el.humStrengthVal.textContent = `${Math.round(Number(s.humStrength) * 100)}%`;
  el.humPhaseBtn.classList.toggle('active', Boolean(s.humPhaseInvert));
  el.humPhaseBtn.textContent = s.humPhaseInvert ? 'Phase Invert: ON (180°)' : 'Phase Invert: OFF (0°)';

  // Module 4: Dynamic Ambient Masker
  el.maskerToggle.checked = Boolean(s.maskerEnabled);
  setCardActive('masker', s.masterEnabled && s.maskerEnabled);
  for (const b of el.maskerTypeBtns) {
    b.classList.toggle('active', b.dataset.mask === s.maskerType);
  }
  el.maskerMaxSlider.value = String(s.maskerMaxGain);
  el.maskerMaxVal.textContent = `${Math.round(Number(s.maskerMaxGain) * 100)}%`;
  el.maskerSensSlider.value = String(s.maskerSensitivity);
  el.maskerSensVal.textContent = `${Math.round(Number(s.maskerSensitivity) * 100)}%`;

  if (s.masterEnabled && s.maskerEnabled) {
    const dynPct = Math.round((t.maskerDynamicGain || 0) * 100);
    el.maskerTelemetry.textContent = `Room ${Number(t.roomDb).toFixed(0)} dB · LPF ${t.maskerCutoffHz} Hz · Gain ${dynPct}%`;
  } else {
    el.maskerTelemetry.textContent = 'Scales masking level & LPF cutoff with room chatter';
  }

  // Limiter Footer
  el.limiterCeilingSelect.value = String(s.limiterCeilingDb);
  const gr = Number(t.limiterReductionDb || 0);
  el.limiterGrVal.textContent = `${gr.toFixed(1)} dB GR`;
  el.limiterLed.className = 'led';
  el.limiterLed.classList.add(gr < -0.5 ? 'led-red' : 'led-amber');
}

function setCardActive(moduleName, active) {
  const card = document.querySelector(`.module-card[data-module="${moduleName}"]`);
  if (card) card.classList.toggle('active', Boolean(active));
}

async function updateSettings(patch) {
  const next = { ...patch, activePreset: 'custom' };
  const res = await extApi.sendMessage({ type: MSG.UPDATE_SETTINGS, payload: next });
  if (res?.data) renderState(res.data);
}

function bindEvents() {
  el.masterToggle.addEventListener('change', () => {
    void updateSettings({ masterEnabled: el.masterToggle.checked });
  });

  el.outgoingToggle.addEventListener('change', () => {
    void updateSettings({ outgoingDenoiser: el.outgoingToggle.checked });
  });

  el.incomingToggle.addEventListener('change', async () => {
    const enabled = el.incomingToggle.checked;
    const res = await extApi.sendMessage({
      type: enabled ? MSG.START_TAB_CAPTURE : MSG.STOP_TAB_CAPTURE,
    });
    if (res?.data) renderState(res.data);
  });

  el.humToggle.addEventListener('change', () => {
    const enabled = el.humToggle.checked;
    void updateSettings({ humCancellerEnabled: enabled });
    if (enabled && currentTelemetry.micPermission !== 'granted') {
      void extApi.sendMessage({ type: MSG.OPEN_MIC_SETUP });
    }
  });

  el.humLatencySlider.addEventListener('input', () => {
    const v = Number.parseFloat(el.humLatencySlider.value);
    el.humLatencyVal.textContent = `${v.toFixed(1)} ms`;
    void updateSettings({ humLatencyOffsetMs: v });
  });

  el.humStrengthSlider.addEventListener('input', () => {
    const v = Number.parseFloat(el.humStrengthSlider.value);
    el.humStrengthVal.textContent = `${Math.round(v * 100)}%`;
    void updateSettings({ humStrength: v });
  });

  el.humPhaseBtn.addEventListener('click', () => {
    void updateSettings({ humPhaseInvert: !currentSettings.humPhaseInvert });
  });

  el.maskerToggle.addEventListener('change', () => {
    const enabled = el.maskerToggle.checked;
    void updateSettings({ maskerEnabled: enabled });
    if (enabled && currentTelemetry.micPermission !== 'granted') {
      void extApi.sendMessage({ type: MSG.OPEN_MIC_SETUP });
    }
  });

  for (const btn of el.maskerTypeBtns) {
    btn.addEventListener('click', () => {
      void updateSettings({ maskerType: btn.dataset.mask });
    });
  }

  el.maskerMaxSlider.addEventListener('input', () => {
    const v = Number.parseFloat(el.maskerMaxSlider.value);
    el.maskerMaxVal.textContent = `${Math.round(v * 100)}%`;
    void updateSettings({ maskerMaxGain: v });
  });

  el.maskerSensSlider.addEventListener('input', () => {
    const v = Number.parseFloat(el.maskerSensSlider.value);
    el.maskerSensVal.textContent = `${Math.round(v * 100)}%`;
    void updateSettings({ maskerSensitivity: v });
  });

  el.limiterCeilingSelect.addEventListener('change', () => {
    void updateSettings({ limiterCeilingDb: Number.parseFloat(el.limiterCeilingSelect.value) });
  });

  el.micSelect.addEventListener('change', () => {
    void updateSettings({ selectedMicId: el.micSelect.value });
  });

  el.refreshMicBtn.addEventListener('click', async () => {
    const res = await extApi.sendMessage({ type: MSG.REFRESH_DEVICES });
    if (res?.data) renderState(res.data);
  });

  const openMicSetup = () => extApi.sendMessage({ type: MSG.OPEN_MIC_SETUP });
  el.grantMicBtn.addEventListener('click', openMicSetup);
  el.bannerGrantMicBtn.addEventListener('click', openMicSetup);

  for (const btn of el.presetBtns) {
    btn.addEventListener('click', async () => {
      const presetId = btn.dataset.preset;
      const res = await extApi.sendMessage({
        type: MSG.APPLY_PRESET,
        presetId,
      });
      if (res?.data) renderState(res.data);
      const needsMic = presetId === 'focus' || presetId === 'fanDrone' || presetId === 'noisyCall';
      if (needsMic && currentTelemetry.micPermission !== 'granted') {
        void extApi.sendMessage({ type: MSG.OPEN_MIC_SETUP });
      }
    });
  }
}

async function initPopup() {
  bindEvents();
  try {
    const res = await extApi.sendMessage({ type: MSG.GET_STATE });
    if (res?.data) renderState(res.data);
  } catch (err) {
    el.engineBadge.textContent = `Host error: ${err?.message || err}`;
  }

  try {
    telemetryPort = extApi.connect({ name: TELEMETRY_PORT_NAME });
    telemetryPort.onMessage.addListener((msg) => {
      if (msg?.type === MSG.TELEMETRY_UPDATE && msg.payload) {
        renderState(msg.payload);
      }
    });
  } catch {}
}

void initPopup();
