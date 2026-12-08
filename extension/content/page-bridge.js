(() => {
  const currentScript = document.currentScript;
  const token = currentScript?.dataset?.aeromaskToken;
  const workletUrl = currentScript?.dataset?.workletUrl;
  const initialIsFirefox = currentScript?.dataset?.isFirefox === '1';

  if (!token || globalThis.__AEROMASK_PAGE_HOOKED__) return;
  globalThis.__AEROMASK_PAGE_HOOKED__ = true;

  let settings = {
    masterEnabled: true,
    outgoingDenoiser: true,
    incomingDenoiser: false,
    selectedMicId: 'auto',
    limiterCeilingDb: -6.0,
    isFirefox: initialIsFirefox,
  };

  let streamCounter = 0;
  const activePipelines = new Map(); // streamId -> pipeline controller
  const mediaElementHooks = new WeakMap(); // HTMLMediaElement -> hook controller
  let mediaObserver = null;

  function postToContent(type, payload) {
    window.postMessage(
      {
        __aeromask: true,
        token,
        source: 'page',
        type,
        payload,
      },
      '*'
    );
  }

  // Lightweight 48k <-> 16k fallback resampler (used only if site CSP blocks AudioWorklet module)
  function createFallbackBridge(ctx, streamId, sourceNode, destNode, initialEnabled) {
    let enabled = initialEnabled;
    let chunkSamples16k = 640;
    const hostSr = ctx.sampleRate || 48000;
    const step = 16000 / hostSr;
    const upStep = 16000 / hostSr;

    const inRing = new Float32Array(16384);
    let inW = 0, inR = 0, inC = 0;
    const outRing = new Float32Array(32768);
    let outW = 0, outR = 0, outC = 0;
    let primed = false;
    let dnPhase = 0;
    let dnPrev = 0;
    let upPhase = 0;
    let upPrev = 0;
    let seq = 0;

    const sp = ctx.createScriptProcessor(512, 1, 1);
    sp.onaudioprocess = (ev) => {
      const inp = ev.inputBuffer.getChannelData(0);
      const out = ev.outputBuffer.getChannelData(0);

      if (!enabled) {
        out.set(inp);
        return;
      }

      for (let i = 0; i < inp.length; i++) {
        const cur = inp[i];
        dnPhase += step;
        if (dnPhase >= 1.0) {
          dnPhase -= 1.0;
          if (inC < inRing.length) {
            inRing[inW] = 0.5 * (dnPrev + cur);
            inW = (inW + 1) % inRing.length;
            inC++;
          }
        }
        dnPrev = cur;
      }

      while (inC >= chunkSamples16k) {
        const chunk = new Float32Array(chunkSamples16k);
        for (let i = 0; i < chunkSamples16k; i++) {
          chunk[i] = inRing[inR];
          inR = (inR + 1) % inRing.length;
        }
        inC -= chunkSamples16k;
        postToContent('STREAM_CHUNK', { streamId, seq: seq++, pcm: chunk });
      }

      for (let i = 0; i < out.length; i++) {
        if (primed && outC > 0) {
          out[i] = outRing[outR];
          outR = (outR + 1) % outRing.length;
          outC--;
        } else {
          out[i] = 0;
        }
      }
    };

    sourceNode.connect(sp);
    sp.connect(destNode);

    return {
      setEnabled(v) {
        enabled = v;
        inW = inR = inC = 0;
        outW = outR = outC = 0;
        primed = false;
      },
      setChunkSamples(n) {
        if (n >= 160) chunkSamples16k = n;
      },
      pushDenoised(pcm16) {
        if (!enabled) return;
        for (let i = 0; i < pcm16.length; i++) {
          const cur = pcm16[i];
          while (upPhase < 1.0) {
            if (outC < outRing.length) {
              outRing[outW] = upPrev + (cur - upPrev) * upPhase;
              outW = (outW + 1) % outRing.length;
              outC++;
            }
            upPhase += upStep;
          }
          upPhase -= 1.0;
          upPrev = cur;
        }
        if (!primed && outC >= Math.round(hostSr * 0.045)) {
          primed = true;
        }
      },
      destroy() {
        try {
          sourceNode.disconnect();
          sp.disconnect();
        } catch {}
      },
    };
  }

  async function createDenoisePipeline(ctx, streamId, sourceNode, destNode, initialEnabled) {
    postToContent('STREAM_START', { streamId });

    let controller = null;
    try {
      if (ctx.audioWorklet && workletUrl) {
        await ctx.audioWorklet.addModule(workletUrl);
        const workletNode = new AudioWorkletNode(ctx, 'resampler-bridge-processor', {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          processorOptions: {
            enabled: initialEnabled,
            chunkSamples16k: 640,
          },
        });
        let seq = 0;
        workletNode.port.onmessage = (ev) => {
          const msg = ev.data;
          if (msg?.type === 'chunk16k' && msg.pcm) {
            postToContent('STREAM_CHUNK', { streamId, seq: seq++, pcm: msg.pcm });
          }
        };
        sourceNode.connect(workletNode);
        workletNode.connect(destNode);

        controller = {
          setEnabled(v) {
            workletNode.port.postMessage({ type: 'config', enabled: v });
          },
          setChunkSamples(n) {
            workletNode.port.postMessage({ type: 'config', chunkSamples16k: n });
          },
          pushDenoised(pcm) {
            workletNode.port.postMessage({ type: 'denoised', pcm });
          },
          destroy() {
            try {
              workletNode.port.onmessage = null;
              sourceNode.disconnect();
              workletNode.disconnect();
            } catch {}
          },
        };
      }
    } catch {
      controller = null;
    }

    if (!controller) {
      controller = createFallbackBridge(ctx, streamId, sourceNode, destNode, initialEnabled);
    }

    activePipelines.set(streamId, controller);
    return controller;
  }

  // Receive configuration & denoised PCM from content-bridge
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const data = ev.data;
    if (!data || !data.__aeromask || data.token !== token || data.source !== 'content') return;

    const { type, payload } = data;
    if (type === 'SETTINGS' && payload) {
      settings = { ...settings, ...payload };
      syncActivePipelines();
      syncFirefoxMediaHooks();
    } else if (type === 'STREAM_CONFIG' && payload?.streamId) {
      const pipe = activePipelines.get(payload.streamId);
      if (pipe && payload.chunkSamples16k) {
        pipe.setChunkSamples(payload.chunkSamples16k);
      }
    } else if (type === 'STREAM_DENOISED' && payload?.streamId && payload?.pcm) {
      const pipe = activePipelines.get(payload.streamId);
      if (pipe) {
        pipe.pushDenoised(payload.pcm);
      }
    }
  });

  function syncActivePipelines() {
    const outOn = Boolean(settings.masterEnabled && settings.outgoingDenoiser);
    const inOn = Boolean(settings.isFirefox && settings.masterEnabled && settings.incomingDenoiser);
    for (const [sid, pipe] of activePipelines.entries()) {
      if (sid.startsWith('outgoing')) {
        pipe.setEnabled(outOn);
      } else if (sid.startsWith('incoming')) {
        pipe.setEnabled(inOn);
      }
    }
  }

  // Wrap navigator.mediaDevices.getUserMedia for Module 1 (Outgoing Voice Denoiser)
  const mediaDevices = navigator.mediaDevices;
  if (mediaDevices && typeof mediaDevices.getUserMedia === 'function') {
    const origGetUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);

    mediaDevices.getUserMedia = async function aeroMaskGetUserMedia(constraints) {
      const wantAudio = Boolean(constraints && constraints.audio);
      const isDesktopOrTabCapture = Boolean(
        constraints?.audio?.mandatory?.chromeMediaSource ||
          constraints?.audio?.chromeMediaSource
      );
      const shouldHook =
        wantAudio &&
        !isDesktopOrTabCapture &&
        Boolean(settings.masterEnabled && settings.outgoingDenoiser);

      if (!shouldHook) {
        return origGetUserMedia(constraints);
      }

      // Build raw mic constraints while preserving any requested video constraints
      const baseAudio =
        typeof constraints.audio === 'object' && constraints.audio !== null
          ? { ...constraints.audio }
          : {};

      const deviceConstraint =
        !baseAudio.deviceId && settings.selectedMicId && settings.selectedMicId !== 'auto'
          ? { deviceId: { ideal: settings.selectedMicId } }
          : {};

      const rawConstraints = {
        ...constraints,
        audio: {
          ...baseAudio,
          ...deviceConstraint,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
      };

      let rawStream;
      try {
        rawStream = await origGetUserMedia(rawConstraints);
      } catch (err) {
        // Seamless fallback to default mic if specific deviceId failed
        if (err && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
          const fallbackConstraints = {
            ...constraints,
            audio: {
              echoCancellation: false,
              noiseSuppression: false,
              autoGainControl: false,
            },
          };
          rawStream = await origGetUserMedia(fallbackConstraints);
        } else {
          throw err;
        }
      }

      const audioTracks = rawStream.getAudioTracks();
      if (audioTracks.length === 0) {
        return rawStream;
      }

      try {
        const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
        const ctx = new AudioCtx({ latencyHint: 'interactive' });
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => {});
        }

        const audioOnlyStream = new MediaStream(audioTracks);
        const source = ctx.createMediaStreamSource(audioOnlyStream);
        const dest = ctx.createMediaStreamDestination();
        const streamId = `outgoing_${++streamCounter}`;

        const pipe = await createDenoisePipeline(
          ctx,
          streamId,
          source,
          dest,
          Boolean(settings.masterEnabled && settings.outgoingDenoiser)
        );

        const cleanedTrack = dest.stream.getAudioTracks()[0];
        const origStop = cleanedTrack.stop.bind(cleanedTrack);
        const cleanup = () => {
          activePipelines.delete(streamId);
          pipe.destroy();
          postToContent('STREAM_STOP', { streamId });
          for (const t of audioTracks) {
            try {
              t.stop();
            } catch {}
          }
          ctx.close().catch(() => {});
        };
        cleanedTrack.stop = () => {
          cleanup();
          origStop();
        };

        const outStream = new MediaStream([cleanedTrack, ...rawStream.getVideoTracks()]);
        return outStream;
      } catch {
        // If page refuses AudioContext, return raw stream cleanly without breaking the call
        return rawStream;
      }
    };
  }

  // Firefox Module 2 fallback: HTMLMediaElement Web Audio hook for incoming call/tab audio
  function hookMediaElement(el) {
    if (!el || mediaElementHooks.has(el)) return;
    mediaElementHooks.set(el, { pending: true });

    try {
      const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
      const ctx = new AudioCtx({ latencyHint: 'interactive' });
      const source = ctx.createMediaElementSource(el);
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = settings.limiterCeilingDb ?? -6.0;
      limiter.knee.value = 0.0;
      limiter.ratio.value = 20.0;
      limiter.attack.value = 0.001;
      limiter.release.value = 0.08;
      limiter.connect(ctx.destination);

      const streamId = `incoming_${++streamCounter}`;
      void createDenoisePipeline(
        ctx,
        streamId,
        source,
        limiter,
        Boolean(settings.isFirefox && settings.masterEnabled && settings.incomingDenoiser)
      ).then((pipe) => {
        mediaElementHooks.set(el, { ctx, pipe, streamId });
      });

      const resumeCtx = () => {
        if (ctx.state === 'suspended') {
          void ctx.resume().catch(() => {});
        }
      };
      el.addEventListener('play', resumeCtx);
    } catch {
      // Cross-origin media element without CORS may restrict createMediaElementSource
      mediaElementHooks.set(el, { unsupported: true });
    }
  }

  function syncFirefoxMediaHooks() {
    const shouldHook = Boolean(settings.isFirefox && settings.masterEnabled && settings.incomingDenoiser);
    if (!shouldHook) {
      if (mediaObserver) {
        mediaObserver.disconnect();
        mediaObserver = null;
      }
      return;
    }

    document.querySelectorAll('audio, video').forEach((el) => hookMediaElement(el));
    if (!mediaObserver && document.documentElement) {
      mediaObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          for (const node of m.addedNodes) {
            if (!(node instanceof Element)) continue;
            if (node.matches('audio, video')) hookMediaElement(node);
            node.querySelectorAll?.('audio, video').forEach((child) => hookMediaElement(child));
          }
        }
      });
      mediaObserver.observe(document.documentElement, { childList: true, subtree: true });
    }
  }
})();
