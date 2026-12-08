export const STORAGE_KEY = 'aeromask_state_v1';

export const STREAM_PORT_NAME = 'aeromask-audio-stream';
export const TELEMETRY_PORT_NAME = 'aeromask-telemetry';

export const MSG = Object.freeze({
  GET_STATE: 'aeromask:get-state',
  UPDATE_SETTINGS: 'aeromask:update-settings',
  APPLY_PRESET: 'aeromask:apply-preset',
  START_TAB_CAPTURE: 'aeromask:start-tab-capture',
  STOP_TAB_CAPTURE: 'aeromask:stop-tab-capture',
  REFRESH_DEVICES: 'aeromask:refresh-devices',
  OPEN_MIC_SETUP: 'aeromask:open-mic-setup',
  MIC_PERMISSION_GRANTED: 'aeromask:mic-permission-granted',
  TELEMETRY_UPDATE: 'aeromask:telemetry-update',
  HOST_PING: 'aeromask:host-ping',
  PAGE_SETTINGS_SYNC: 'aeromask:page-settings-sync',
});

export const MODEL_CANDIDATES = Object.freeze([
  'models/dpdfnet_baseline_bt_qint8.onnx',
  'models/dpdfnet_baseline_bt_t10_qint8.onnx',
  'models/dpdfnet_baseline_t1_qint8.onnx',
  'models/dpdfnet_baseline_bt_fp32.onnx',
  'models/dpdfnet_baseline_t1_fp32.onnx',
  'models/dpdfnet_baseline.onnx',
]);

export const DEFAULT_SETTINGS = Object.freeze({
  masterEnabled: true,
  activePreset: 'custom',

  // Module 1: Outgoing Personal Voice Denoiser (fast-dpdfnet on mic -> getUserMedia hook)
  outgoingDenoiser: true,

  // Module 2: Incoming Call / Tab Background Noise Removal (fast-dpdfnet on tab audio)
  incomingDenoiser: false,
  capturedTabId: null,
  capturedTabTitle: '',

  // Module 3: Environmental Predictive Hum Canceller (NLMS 50Hz-250Hz)
  humCancellerEnabled: false,
  humLatencyOffsetMs: 4.5,
  humPhaseInvert: true,
  humStrength: 0.85,

  // Module 4: Dynamic Adaptive Ambient Masker (Brown / Pink / Soft Rain)
  maskerEnabled: false,
  maskerType: 'brown', // 'brown' | 'pink' | 'rain'
  maskerMaxGain: 0.35,
  maskerSensitivity: 0.72,

  // Hearing Protection Brick-Wall Limiter
  limiterCeilingDb: -6.0,

  // Microphone selection ('auto' = prefer wired IEM inline mic, fallback to on-device mic)
  selectedMicId: 'auto',
});

export const PRESETS = Object.freeze({
  focus: {
    id: 'focus',
    label: 'Focus / Study',
    settings: {
      masterEnabled: true,
      activePreset: 'focus',
      outgoingDenoiser: false,
      incomingDenoiser: false,
      humCancellerEnabled: true,
      humLatencyOffsetMs: 4.0,
      humPhaseInvert: true,
      humStrength: 0.85,
      maskerEnabled: true,
      maskerType: 'rain',
      maskerMaxGain: 0.42,
      maskerSensitivity: 0.78,
    },
  },
  noisyCall: {
    id: 'noisyCall',
    label: 'Noisy Call Mode',
    settings: {
      masterEnabled: true,
      activePreset: 'noisyCall',
      outgoingDenoiser: true,
      incomingDenoiser: true,
      humCancellerEnabled: true,
      humLatencyOffsetMs: 3.5,
      humPhaseInvert: true,
      humStrength: 0.75,
      maskerEnabled: false,
    },
  },
  fanDrone: {
    id: 'fanDrone',
    label: 'Fan / AC Drone',
    settings: {
      masterEnabled: true,
      activePreset: 'fanDrone',
      outgoingDenoiser: true,
      incomingDenoiser: false,
      humCancellerEnabled: true,
      humLatencyOffsetMs: 6.5,
      humPhaseInvert: true,
      humStrength: 0.95,
      maskerEnabled: true,
      maskerType: 'brown',
      maskerMaxGain: 0.25,
      maskerSensitivity: 0.6,
    },
  },
});

export const DEFAULT_TELEMETRY = Object.freeze({
  hostReady: false,
  engineMode: 'initializing', // 'dpdfnet-seq-bt' | 'dpdfnet-t1' | 'fallback-wiener' | 'initializing'
  modelName: 'Searching models/...',
  modelMissing: false,
  chunkMs: 40,
  batchSize: 0,
  lastInferMs: 0,
  avgInferMs: 0,
  stateMemoryKb: 0,
  activeStreams: [],
  inputDb: -90,
  outputDb: -90,
  roomDb: -90,
  chatterEnergy: 0,
  maskerDynamicGain: 0,
  maskerCutoffHz: 1200,
  limiterReductionDb: 0,
  micPermission: 'unknown', // 'granted' | 'prompt' | 'denied' | 'error' | 'unknown'
  micMode: 'detecting', // 'inline-iem' | 'on-device-fallback' | 'manual' | 'unavailable' | 'detecting'
  activeMicId: '',
  activeMicLabel: 'Detecting microphone...',
  micDevices: [],
  tabCaptureActive: false,
  tabCaptureMode: 'none', // 'tabCapture' | 'mediaElement' | 'none'
  lastError: '',
});
