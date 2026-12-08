/**
 * AeroMask DPDF — Automatic Microphone Detector & Raw Audio Capture Manager.
 *
 * Detects wired IEM inline microphones; if wired IEMs lack an inline mic,
 * seamlessly falls back to the default on-device microphone without errors.
 * Captures raw room audio with echoCancellation/noiseSuppression/autoGainControl disabled.
 */

const INLINE_IEM_RE = /\b(headset|inline|earphone|earbud|iem|trrs|usb-c|usb audio|dongle|jack)\b/i;
const BUILTIN_MIC_RE = /\b(built-in|internal|array|microphone \(|realtek|macbook|laptop|default)\b/i;
const VIRTUAL_MIC_RE = /\b(virtual|cable|stereo mix|loopback|blackhole|obs)\b/i;

export class MicManager {
  constructor({ onStateChange } = {}) {
    this.onStateChange = onStateChange || (() => {});
    this.stream = null;
    this.devices = [];
    this.activeDeviceId = '';
    this.activeLabel = 'Not initialized';
    this.mode = 'detecting'; // 'inline-iem' | 'on-device-fallback' | 'manual' | 'unavailable' | 'detecting'
    this.permission = 'unknown'; // 'granted' | 'prompt' | 'denied' | 'error' | 'unknown'
    this.selectedMicId = 'auto';
    this.lastError = '';
    this._boundDeviceChange = () => {
      void this.refreshAndRecover();
    };
    if (navigator?.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', this._boundDeviceChange);
    }
  }

  async checkPermissionState() {
    try {
      if (navigator.permissions?.query) {
        const status = await navigator.permissions.query({ name: 'microphone' });
        this.permission = status.state;
        return status.state;
      }
    } catch {
      // Firefox or restricted context may not support permissions.query({ name: 'microphone' })
    }

    // Fallback for Firefox: non-empty audioinput labels indicate persistent mic permission was granted
    try {
      if (navigator?.mediaDevices?.enumerateDevices) {
        const all = await navigator.mediaDevices.enumerateDevices();
        const inputs = all.filter((d) => d.kind === 'audioinput');
        const hasLabel = inputs.some((d) => Boolean(d.label && d.label.trim().length > 0));
        this.permission = hasLabel ? 'granted' : 'prompt';
        return this.permission;
      }
    } catch {}

    return this.permission;
  }

  async enumerateInputs() {
    if (!navigator?.mediaDevices?.enumerateDevices) {
      this.devices = [];
      return [];
    }
    const all = await navigator.mediaDevices.enumerateDevices();
    const inputs = all
      .filter((d) => d.kind === 'audioinput')
      .map((d, idx) => {
        const label = d.label || `Microphone ${idx + 1}`;
        const isInlineIem = INLINE_IEM_RE.test(label) && !VIRTUAL_MIC_RE.test(label);
        const isBuiltIn = BUILTIN_MIC_RE.test(label) && !VIRTUAL_MIC_RE.test(label);
        return {
          deviceId: d.deviceId,
          groupId: d.groupId || '',
          label,
          isInlineIem,
          isBuiltIn,
        };
      });

    this.devices = inputs;
    return inputs;
  }

  _pickBestDevice(inputs, preferredId) {
    if (!inputs.length) return { device: null, mode: 'unavailable' };

    if (preferredId && preferredId !== 'auto') {
      const exact = inputs.find((d) => d.deviceId === preferredId);
      if (exact) {
        return { device: exact, mode: 'manual' };
      }
    }

    // Prefer wired headset / IEM inline microphone if present
    const inline = inputs.find((d) => d.isInlineIem);
    if (inline) {
      return { device: inline, mode: 'inline-iem' };
    }

    // Seamless fallback to default / built-in on-device mic when wired IEMs lack an inline mic
    const def = inputs.find((d) => d.deviceId === 'default') || inputs.find((d) => d.isBuiltIn) || inputs[0];
    return { device: def, mode: 'on-device-fallback' };
  }

  async acquireRawRoomMic(selectedMicId = this.selectedMicId, { force = false } = {}) {
    this.selectedMicId = selectedMicId || 'auto';
    this.lastError = '';

    if (!navigator?.mediaDevices?.getUserMedia) {
      this.mode = 'unavailable';
      this.permission = 'error';
      this.lastError = 'mediaDevices.getUserMedia is unavailable';
      this._emit();
      return null;
    }

    if (!force) {
      await this.checkPermissionState();
    } else {
      this.permission = 'granted';
    }

    const inputs = await this.enumerateInputs();

    // Hidden background pages / offscreen documents cannot display the browser permission dialog.
    // Wait until the user grants access via permissions/mic-setup.html instead of hanging or failing silently.
    if (!force && this.permission !== 'granted') {
      this.mode = 'unavailable';
      this.lastError = 'Click "Allow Microphone" to enable';
      this._emit();
      return null;
    }

    const chosen = this._pickBestDevice(inputs, this.selectedMicId);

    const buildConstraints = (deviceId) => ({
      audio: {
        ...(deviceId && deviceId !== 'auto' ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: { ideal: 1 },
        sampleRate: { ideal: 48000 },
      },
      video: false,
    });

    let stream = null;
    let usedMode = chosen.mode;

    try {
      const targetId = chosen.device?.deviceId;
      stream = await navigator.mediaDevices.getUserMedia(buildConstraints(targetId));
    } catch (err) {
      // Seamless fallback to default on-device mic if specific/IEM mic failed
      if (err.name === 'OverconstrainedError' || err.name === 'NotFoundError') {
        try {
          stream = await navigator.mediaDevices.getUserMedia(buildConstraints(null));
          usedMode = 'on-device-fallback';
        } catch (fallbackErr) {
          this._handleAcquireError(fallbackErr);
          return null;
        }
      } else {
        this._handleAcquireError(err);
        return null;
      }
    }

    this.stop();
    this.stream = stream;
    this.permission = 'granted';

    // Re-enumerate now that labels are unlocked by granted permission
    const updatedInputs = await this.enumerateInputs();
    const track = stream.getAudioTracks()[0];
    const settings = track?.getSettings?.() || {};
    const activeId = settings.deviceId || chosen.device?.deviceId || 'default';
    const matched = updatedInputs.find((d) => d.deviceId === activeId) || updatedInputs[0];

    this.activeDeviceId = matched?.deviceId || activeId;
    this.activeLabel = track?.label || matched?.label || 'Default On-Device Microphone';

    if (this.selectedMicId !== 'auto' && matched?.deviceId === this.selectedMicId) {
      this.mode = 'manual';
    } else if (matched?.isInlineIem || INLINE_IEM_RE.test(this.activeLabel)) {
      this.mode = 'inline-iem';
    } else {
      this.mode = usedMode === 'manual' ? 'on-device-fallback' : usedMode;
    }

    if (track) {
      track.addEventListener('ended', () => {
        void this.refreshAndRecover();
      });
    }

    this._emit();
    return this.stream;
  }

  _handleAcquireError(err) {
    if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
      this.permission = 'denied';
      this.mode = 'unavailable';
      this.lastError = 'Microphone permission needed';
    } else {
      this.permission = 'error';
      this.mode = 'unavailable';
      this.lastError = err.message || err.name || 'Microphone capture error';
    }
    this._emit();
  }

  async refreshAndRecover() {
    const inputs = await this.enumerateInputs();
    if (this.stream && this.stream.active) {
      const stillPresent = inputs.some((d) => d.deviceId === this.activeDeviceId);
      if (stillPresent) {
        this._emit();
        return this.stream;
      }
    }
    if (this.permission === 'granted' || this.stream) {
      return this.acquireRawRoomMic(this.selectedMicId);
    }
    this._emit();
    return null;
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
  }

  getInfo() {
    return {
      micPermission: this.permission,
      micMode: this.mode,
      activeMicId: this.activeDeviceId,
      activeMicLabel: this.activeLabel,
      micDevices: this.devices,
      lastError: this.lastError,
    };
  }

  _emit() {
    this.onStateChange(this.getInfo());
  }

  destroy() {
    this.stop();
    if (navigator?.mediaDevices?.removeEventListener) {
      navigator.mediaDevices.removeEventListener('devicechange', this._boundDeviceChange);
    }
  }
}
