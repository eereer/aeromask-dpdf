import { extApi } from '../shared/browser-api.js';
import {
  DEFAULT_SETTINGS,
  DEFAULT_TELEMETRY,
  MSG,
  STREAM_PORT_NAME,
  TELEMETRY_PORT_NAME,
} from '../shared/constants.js';
import { FastDPDFNetEngine } from './dpdfnet-engine.js';
import { MicManager } from './mic-manager.js';

function dbToLinear(db) {
  return Math.pow(10, db / 20);
}

function makeSoftClipCurve(ceiling = 0.96) {
  const n = 2048;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i * 2) / (n - 1) - 1;
    curve[i] = Math.tanh(x * 1.35) * ceiling;
  }
  return curve;
}

export class AudioHost {
  constructor() {
    this.settings = { ...DEFAULT_SETTINGS };
    this.telemetry = { ...DEFAULT_TELEMETRY };

    this.engine = new FastDPDFNetEngine();
    this.micManager = new MicManager({
      onStateChange: (micInfo) => {
        Object.assign(this.telemetry, micInfo);
        this._broadcastTelemetry();
      },
    });

    this.ctx = null;
    this.workletsLoaded = false;
    this.masterMixBus = null;
    this.limiterNode = null;
    this.safetyClipper = null;
    this.outputAnalyser = null;

    // Raw room mic graph
    this.micSource = null;
    this.roomAnalyser = null;
    this.nlmsNode = null;
    this.humGain = null;

    // Ambient masker graph
    this.maskerNode = null;
    this.maskerFilter = null;
    this.maskerGain = null;

    // Incoming tab capture graph (Chromium)
    this.tabStream = null;
    this.tabSource = null;
    this.incomingResampler = null;
    this.incomingGain = null;

    // Control loops & connected telemetry ports
    this.analysisTimer = null;
    this.telemetryPorts = new Set();
    this.streamPorts = new Map(); // port -> streamId
    this.freqBins = null;
    this.timeDomainBuf = null;
    this.smoothedRoomDb = -70;
    this.smoothedChatter = 0;
  }

  async init(initialSettings = {}) {
    this.settings = { ...DEFAULT_SETTINGS, ...initialSettings };
    const stats = await this.engine.init();
    Object.assign(this.telemetry, stats);
    this.telemetry.hostReady = true;

    await this.micManager.checkPermissionState();
    await this.micManager.enumerateInputs();
    Object.assign(this.telemetry, this.micManager.getInfo());

    await this.applySettings(this.settings);
    this._setupPortListeners();
    return this.getFullState();
  }

  async _ensureAudioContext() {
    if (!this.ctx) {
      this.ctx = new AudioContext({ latencyHint: 'interactive' });
      await this.ctx.audioWorklet.addModule(extApi.getURL('audio/worklets/resampler-bridge-processor.js'));
      await this.ctx.audioWorklet.addModule(extApi.getURL('audio/worklets/nlms-hum-processor.js'));
      await this.ctx.audioWorklet.addModule(extApi.getURL('audio/worklets/ambient-masker-processor.js'));
      this.workletsLoaded = true;

      // Build Master Output Bus -> Hearing Protection Brick-Wall Limiter -> IEM Output
      this.masterMixBus = this.ctx.createGain();
      this.masterMixBus.gain.value = 1.0;

      this.limiterNode = this.ctx.createDynamicsCompressor();
      this.limiterNode.threshold.value = this.settings.limiterCeilingDb;
      this.limiterNode.knee.value = 0.0; // brick-wall hard knee
      this.limiterNode.ratio.value = 20.0;
      this.limiterNode.attack.value = 0.001;
      this.limiterNode.release.value = 0.08;

      this.safetyClipper = this.ctx.createWaveShaper();
      this.safetyClipper.curve = makeSoftClipCurve(0.96);
      this.safetyClipper.oversample = '2x';

      this.outputAnalyser = this.ctx.createAnalyser();
      this.outputAnalyser.fftSize = 1024;

      this.masterMixBus.connect(this.limiterNode);
      this.limiterNode.connect(this.safetyClipper);
      this.safetyClipper.connect(this.outputAnalyser);
      this.outputAnalyser.connect(this.ctx.destination);

      // Build Environmental NLMS Hum Canceller Node
      this.nlmsNode = new AudioWorkletNode(this.ctx, 'nlms-hum-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          enabled: false,
          latencyOffsetMs: this.settings.humLatencyOffsetMs,
          phaseInvert: this.settings.humPhaseInvert,
          strength: this.settings.humStrength,
        },
      });
      this.humGain = this.ctx.createGain();
      this.humGain.gain.value = 0;
      this.nlmsNode.connect(this.humGain);
      this.humGain.connect(this.masterMixBus);

      // Build Dynamic Adaptive Ambient Masker Graph
      this.maskerNode = new AudioWorkletNode(this.ctx, 'ambient-masker-processor', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          enabled: false,
          mode: this.settings.maskerType,
        },
      });
      this.maskerFilter = this.ctx.createBiquadFilter();
      this.maskerFilter.type = 'lowpass';
      this.maskerFilter.frequency.value = 950;
      this.maskerFilter.Q.value = 0.707;

      this.maskerGain = this.ctx.createGain();
      this.maskerGain.gain.value = 0;

      this.maskerNode.connect(this.maskerFilter);
      this.maskerFilter.connect(this.maskerGain);
      this.maskerGain.connect(this.masterMixBus);

      this.roomAnalyser = this.ctx.createAnalyser();
      this.roomAnalyser.fftSize = 2048;
      this.roomAnalyser.smoothingTimeConstant = 0.75;
      this.freqBins = new Uint8Array(this.roomAnalyser.frequencyBinCount);
      this.timeDomainBuf = new Float32Array(this.roomAnalyser.fftSize);
    }

    if (this.ctx.state === 'suspended') {
      await this.ctx.resume().catch(() => {});
    }
  }

  _needRawRoomMic() {
    if (!this.settings.masterEnabled) return false;
    return (
      this.settings.humCancellerEnabled ||
      this.settings.maskerEnabled ||
      this.telemetryPorts.size > 0
    );
  }

  async _syncRoomMicGraph(forceReacquire = false, { forceMicPrompt = false } = {}) {
    const needed = this._needRawRoomMic();
    if (!needed) {
      if (this.micSource) {
        try {
          this.micSource.disconnect();
        } catch {}
        this.micSource = null;
      }
      this.micManager.stop();
      return;
    }

    await this._ensureAudioContext();
    if (!this.micManager.stream || !this.micManager.stream.active || forceReacquire) {
      const stream = await this.micManager.acquireRawRoomMic(this.settings.selectedMicId, {
        force: forceMicPrompt,
      });
      if (!stream) return;

      if (this.micSource) {
        try {
          this.micSource.disconnect();
        } catch {}
      }
      this.micSource = this.ctx.createMediaStreamSource(stream);
      this.micSource.connect(this.roomAnalyser);
      this.micSource.connect(this.nlmsNode);
    }
  }

  async onMicPermissionGranted() {
    this.micManager.permission = 'granted';
    await this._ensureAudioContext();
    await this._syncRoomMicGraph(true, { forceMicPrompt: true });
    this._syncControlLoop();
    this._broadcastTelemetry();
    return this.getFullState();
  }

  _syncControlLoop() {
    const active =
      this.settings.masterEnabled &&
      (this.settings.maskerEnabled ||
        this.settings.humCancellerEnabled ||
        this.settings.incomingDenoiser ||
        this.telemetryPorts.size > 0);

    if (active && !this.analysisTimer) {
      this.analysisTimer = setInterval(() => this._tickRoomAndMeters(), 33);
    } else if (!active && this.analysisTimer) {
      clearInterval(this.analysisTimer);
      this.analysisTimer = null;
    }
  }

  _tickRoomAndMeters() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;

    // 1. Measure room dB & speech-band chatter energy (300 Hz - 3400 Hz)
    if (this.roomAnalyser && this.micSource && this.micManager.stream?.active) {
      this.roomAnalyser.getFloatTimeDomainData(this.timeDomainBuf);
      let sumSq = 0;
      for (let i = 0; i < this.timeDomainBuf.length; i++) {
        const s = this.timeDomainBuf[i];
        sumSq += s * s;
      }
      const rms = Math.sqrt(sumSq / this.timeDomainBuf.length);
      const roomDb = Math.max(-90, 20 * Math.log10(rms + 1e-5));
      this.smoothedRoomDb = this.smoothedRoomDb * 0.78 + roomDb * 0.22;

      this.roomAnalyser.getByteFrequencyData(this.freqBins);
      const binHz = this.ctx.sampleRate / this.roomAnalyser.fftSize;
      const startBin = Math.max(1, Math.floor(300 / binHz));
      const endBin = Math.min(this.freqBins.length - 1, Math.ceil(3400 / binHz));
      let speechSum = 0;
      for (let b = startBin; b <= endBin; b++) {
        speechSum += this.freqBins[b];
      }
      const chatterNorm = speechSum / ((endBin - startBin + 1) * 255);
      this.smoothedChatter = this.smoothedChatter * 0.75 + chatterNorm * 0.25;

      this.telemetry.roomDb = Number(this.smoothedRoomDb.toFixed(1));
      this.telemetry.chatterEnergy = Number(this.smoothedChatter.toFixed(3));
      if (!this.tabStream && this.streamPorts.size === 0) {
        this.telemetry.inputDb = this.telemetry.roomDb;
      }
    }

    // 2. Dynamic Adaptive Ambient Masker scaling (volume & LPF cutoff)
    if (this.maskerGain && this.maskerFilter) {
      if (this.settings.masterEnabled && this.settings.maskerEnabled) {
        const roomFactor = Math.max(0, Math.min(1, (this.smoothedRoomDb + 62) / 38));
        const chatterFactor = Math.max(0, Math.min(1, this.smoothedChatter * 2.1));
        const sens = this.settings.maskerSensitivity;
        const drive = Math.max(roomFactor, chatterFactor * 1.1) * sens + 0.18 * (1 - sens);
        const clampedDrive = Math.max(0.12, Math.min(1.0, drive));

        const targetGain = this.settings.maskerMaxGain * clampedDrive;
        const targetCutoff = 480 + clampedDrive * 1920; // 480 Hz .. 2400 Hz

        this.maskerGain.gain.setTargetAtTime(targetGain, now, 0.14);
        this.maskerFilter.frequency.setTargetAtTime(targetCutoff, now, 0.18);

        this.telemetry.maskerDynamicGain = Number(targetGain.toFixed(3));
        this.telemetry.maskerCutoffHz = Math.round(targetCutoff);
      } else {
        this.maskerGain.gain.setTargetAtTime(0, now, 0.05);
        this.telemetry.maskerDynamicGain = 0;
      }
    }

    // 3. Measure Hearing Protection Limiter gain reduction & master output dB
    if (this.limiterNode && this.outputAnalyser) {
      this.telemetry.limiterReductionDb = Number((this.limiterNode.reduction || 0).toFixed(2));
      const outBuf = new Float32Array(this.outputAnalyser.fftSize);
      this.outputAnalyser.getFloatTimeDomainData(outBuf);
      let outSum = 0;
      for (let i = 0; i < outBuf.length; i++) {
        outSum += outBuf[i] * outBuf[i];
      }
      const outRms = Math.sqrt(outSum / outBuf.length);
      this.telemetry.outputDb = Number(Math.max(-90, 20 * Math.log10(outRms + 1e-5)).toFixed(1));
    }

    // 4. Refresh engine stats
    Object.assign(this.telemetry, this.engine.getStats());
    this._broadcastTelemetry();
  }

  async applySettings(nextSettings) {
    const prevMic = this.settings.selectedMicId;
    this.settings = { ...this.settings, ...nextSettings };

    const micChanged = prevMic !== this.settings.selectedMicId;
    const anyWorkletNeeded =
      this.settings.masterEnabled &&
      (this.settings.humCancellerEnabled ||
        this.settings.maskerEnabled ||
        this.settings.incomingDenoiser);

    if (anyWorkletNeeded || this.ctx) {
      await this._ensureAudioContext();
    }

    if (this.limiterNode) {
      this.limiterNode.threshold.setTargetAtTime(
        this.settings.limiterCeilingDb,
        this.ctx.currentTime,
        0.02
      );
    }

    // Update Module 3: NLMS Hum Canceller
    if (this.nlmsNode && this.humGain) {
      const humOn = this.settings.masterEnabled && this.settings.humCancellerEnabled;
      this.nlmsNode.port.postMessage({
        type: 'config',
        enabled: humOn,
        latencyOffsetMs: this.settings.humLatencyOffsetMs,
        phaseInvert: this.settings.humPhaseInvert,
        strength: this.settings.humStrength,
      });
      this.humGain.gain.setTargetAtTime(humOn ? 1.0 : 0.0, this.ctx.currentTime, 0.03);
    }

    // Update Module 4: Dynamic Adaptive Ambient Masker
    if (this.maskerNode && this.maskerGain) {
      const maskOn = this.settings.masterEnabled && this.settings.maskerEnabled;
      this.maskerNode.port.postMessage({
        type: 'config',
        enabled: maskOn,
        mode: this.settings.maskerType,
      });
      if (!maskOn) {
        this.maskerGain.gain.setTargetAtTime(0.0, this.ctx.currentTime, 0.04);
      }
    }

    // Update Module 2: Incoming Tab Capture denoiser toggle if active
    if (this.incomingResampler) {
      const inOn = this.settings.masterEnabled && this.settings.incomingDenoiser;
      this.incomingResampler.port.postMessage({
        type: 'config',
        enabled: inOn,
        chunkSamples16k: this.engine.getChunkSamples16k(),
      });
      if (!inOn && !this.settings.incomingDenoiser) {
        this.stopTabCapture();
      }
    }

    await this._syncRoomMicGraph(micChanged);
    this._syncControlLoop();
    this._broadcastTelemetry();
    return this.getFullState();
  }

  /**
   * Chromium Module 2: Captures active tab audio via tabCapture streamId and routes through fast-dpdfnet.
   */
  async startTabCapture(streamId, tabTitle = '') {
    await this._ensureAudioContext();
    this.stopTabCapture();

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          mandatory: {
            chromeMediaSource: 'tab',
            chromeMediaSourceId: streamId,
          },
        },
        video: false,
      });

      this.tabStream = stream;
      this.tabSource = this.ctx.createMediaStreamSource(stream);
      this.incomingResampler = new AudioWorkletNode(this.ctx, 'resampler-bridge-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
        processorOptions: {
          enabled: this.settings.masterEnabled && this.settings.incomingDenoiser,
          chunkSamples16k: this.engine.getChunkSamples16k(),
        },
      });
      this.incomingGain = this.ctx.createGain();
      this.incomingGain.gain.value = 1.0;

      this.incomingResampler.port.onmessage = async (ev) => {
        const msg = ev.data;
        if (!msg) return;
        if (msg.type === 'chunk16k' && msg.pcm) {
          try {
            const clean = await this.engine.enqueueStreamChunk('incoming', msg.pcm);
            if (this.incomingResampler) {
              this.incomingResampler.port.postMessage(
                { type: 'denoised', pcm: clean },
                [clean.buffer]
              );
            }
          } catch (err) {
            this.telemetry.lastError = err.message || 'Incoming inference error';
          }
        } else if (msg.type === 'meter') {
          this.telemetry.inputDb = Number(msg.inputDb.toFixed(1));
        }
      };

      this.tabSource.connect(this.incomingResampler);
      this.incomingResampler.connect(this.incomingGain);
      this.incomingGain.connect(this.masterMixBus);

      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        this.stopTabCapture();
      });

      this.telemetry.tabCaptureActive = true;
      this.telemetry.tabCaptureMode = 'tabCapture';
      this.telemetry.lastError = '';
      if (tabTitle) this.settings.capturedTabTitle = tabTitle;
      this._syncControlLoop();
      this._broadcastTelemetry();
      return { ok: true };
    } catch (err) {
      this.telemetry.lastError = err.message || 'Failed to capture tab audio';
      this._broadcastTelemetry();
      return { ok: false, error: this.telemetry.lastError };
    }
  }

  stopTabCapture() {
    this.engine.resetStream('incoming');
    if (this.incomingResampler) {
      try {
        this.incomingResampler.port.onmessage = null;
        this.incomingResampler.disconnect();
      } catch {}
      this.incomingResampler = null;
    }
    if (this.incomingGain) {
      try {
        this.incomingGain.disconnect();
      } catch {}
      this.incomingGain = null;
    }
    if (this.tabSource) {
      try {
        this.tabSource.disconnect();
      } catch {}
      this.tabSource = null;
    }
    if (this.tabStream) {
      for (const t of this.tabStream.getTracks()) t.stop();
      this.tabStream = null;
    }
    this.telemetry.tabCaptureActive = false;
    this.telemetry.tabCaptureMode = 'none';
    this._broadcastTelemetry();
  }

  _setupPortListeners() {
    extApi.onConnect.addListener((port) => {
      if (port.name === TELEMETRY_PORT_NAME) {
        this.telemetryPorts.add(port);
        this._syncControlLoop();
        void this._syncRoomMicGraph(false);
        port.postMessage({ type: MSG.TELEMETRY_UPDATE, payload: this.getFullState() });
        port.onDisconnect.addListener(() => {
          this.telemetryPorts.delete(port);
          this._syncControlLoop();
          void this._syncRoomMicGraph(false);
        });
        return;
      }

      if (port.name === STREAM_PORT_NAME) {
        let portStreamId = null;
        port.onMessage.addListener(async (msg) => {
          if (!msg) return;
          if (msg.type === 'init') {
            portStreamId = msg.streamId || `stream_${Date.now()}`;
            this.streamPorts.set(port, portStreamId);
            if (portStreamId.startsWith('incoming')) {
              this.telemetry.tabCaptureActive = true;
              this.telemetry.tabCaptureMode = 'mediaElement';
            }
            port.postMessage({
              type: 'config',
              chunkSamples16k: this.engine.getChunkSamples16k(),
              engineMode: this.engine.mode,
            });
            this._syncControlLoop();
            return;
          }

          if (msg.type === 'chunk' && msg.pcm) {
            const sid = msg.streamId || portStreamId || 'outgoing';
            portStreamId = sid;
            const pcm = msg.pcm instanceof Float32Array ? msg.pcm : new Float32Array(msg.pcm);

            // Compute outgoing input dB for live UI meter
            let sumSq = 0;
            for (let i = 0; i < pcm.length; i++) sumSq += pcm[i] * pcm[i];
            const inDb = Math.max(-90, 20 * Math.log10(Math.sqrt(sumSq / pcm.length) + 1e-5));
            this.telemetry.inputDb = Number(inDb.toFixed(1));

            try {
              const clean = await this.engine.enqueueStreamChunk(sid, pcm);
              port.postMessage({
                type: 'denoised',
                streamId: sid,
                seq: msg.seq,
                pcm: Array.from(clean), // Structured-clone safe across extension ports in both Chrome & Firefox
              });
            } catch (err) {
              this.telemetry.lastError = err.message || 'Denoise stream error';
            }
          }
        });

        port.onDisconnect.addListener(() => {
          const sid = this.streamPorts.get(port) || portStreamId;
          this.streamPorts.delete(port);
          if (sid) {
            this.engine.resetStream(sid);
            if (sid.startsWith('incoming') && !this.tabStream) {
              this.telemetry.tabCaptureActive = false;
              this.telemetry.tabCaptureMode = 'none';
            }
          }
          this._syncControlLoop();
        });
      }
    });
  }

  _broadcastTelemetry() {
    if (this.telemetryPorts.size === 0) return;
    const payload = this.getFullState();
    for (const port of this.telemetryPorts) {
      try {
        port.postMessage({ type: MSG.TELEMETRY_UPDATE, payload });
      } catch {
        this.telemetryPorts.delete(port);
      }
    }
  }

  getFullState() {
    return {
      settings: { ...this.settings },
      telemetry: {
        ...this.telemetry,
        ...this.engine.getStats(),
        ...this.micManager.getInfo(),
      },
    };
  }
}
