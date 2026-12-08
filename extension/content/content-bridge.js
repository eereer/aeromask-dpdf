(() => {
  const ext = typeof globalThis.browser !== 'undefined' ? globalThis.browser : globalThis.chrome;
  if (!ext?.runtime?.getURL) return;

  const STORAGE_KEY = 'aeromask_state_v1';
  const STREAM_PORT_NAME = 'aeromask-audio-stream';
  const MSG_HOST_PING = 'aeromask:host-ping';
  const MSG_PAGE_SYNC = 'aeromask:page-settings-sync';

  const token =
    typeof crypto !== 'undefined' && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}_${Math.random().toString(36).slice(2)}`;

  const isFirefox =
    Boolean(globalThis.browser?.runtime?.getBrowserInfo) ||
    (typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent));

  // Inject page-context bridge at document_start before apps cache getUserMedia
  const script = document.createElement('script');
  script.src = ext.runtime.getURL('content/page-bridge.js');
  script.dataset.aeromaskToken = token;
  script.dataset.workletUrl = ext.runtime.getURL('audio/worklets/resampler-bridge-processor.js');
  script.dataset.isFirefox = isFirefox ? '1' : '0';
  script.async = false;
  (document.head || document.documentElement).prepend(script);
  script.remove();

  function sendRuntimeMessage(msg) {
    try {
      const maybePromise = ext.runtime.sendMessage(msg);
      if (maybePromise && typeof maybePromise.then === 'function') {
        return maybePromise;
      }
      return new Promise((resolve) => {
        ext.runtime.sendMessage(msg, (res) => resolve(res));
      });
    } catch {
      return Promise.resolve(null);
    }
  }

  function postToPage(type, payload) {
    window.postMessage(
      {
        __aeromask: true,
        token,
        source: 'content',
        type,
        payload,
      },
      '*'
    );
  }

  // Hydrate initial state and ensure offscreen/background host is awake
  async function syncInitialSettings() {
    try {
      const ping = await sendRuntimeMessage({ type: MSG_HOST_PING });
      if (ping?.settings) {
        postToPage('SETTINGS', ping.settings);
        return;
      }
    } catch {}

    try {
      const stored = await new Promise((resolve) => {
        const res = ext.storage.local.get(STORAGE_KEY, (data) => resolve(data));
        if (res && typeof res.then === 'function') res.then(resolve, () => resolve(null));
      });
      if (stored?.[STORAGE_KEY]) {
        postToPage('SETTINGS', { ...stored[STORAGE_KEY], isFirefox });
      }
    } catch {}
  }

  void syncInitialSettings();

  // Receive live setting updates from background/service-worker
  ext.runtime.onMessage.addListener((message) => {
    if (message?.type === MSG_PAGE_SYNC && message.payload) {
      postToPage('SETTINGS', message.payload);
    }
  });

  // Stream ports per streamId ('outgoing', 'incoming_<n>')
  const ports = new Map();

  async function getOrOpenPort(streamId) {
    if (ports.has(streamId)) return ports.get(streamId);

    // Wake Chromium offscreen host before connecting Port so offscreen receives onConnect
    await sendRuntimeMessage({ type: MSG_HOST_PING });

    const port = ext.runtime.connect({ name: STREAM_PORT_NAME });
    ports.set(streamId, port);

    port.onMessage.addListener((msg) => {
      if (!msg) return;
      if (msg.type === 'config') {
        postToPage('STREAM_CONFIG', {
          streamId,
          chunkSamples16k: msg.chunkSamples16k,
          engineMode: msg.engineMode,
        });
      } else if (msg.type === 'denoised' && msg.pcm) {
        const arr = msg.pcm instanceof Float32Array ? msg.pcm : new Float32Array(msg.pcm);
        postToPage('STREAM_DENOISED', {
          streamId,
          seq: msg.seq,
          pcm: arr,
        });
      }
    });

    port.onDisconnect.addListener(() => {
      if (ports.get(streamId) === port) {
        ports.delete(streamId);
      }
    });

    port.postMessage({ type: 'init', streamId });
    return port;
  }

  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    const data = ev.data;
    if (!data || !data.__aeromask || data.token !== token || data.source !== 'page') return;

    const { type, payload } = data;
    if (type === 'STREAM_START' && payload?.streamId) {
      void getOrOpenPort(payload.streamId);
    } else if (type === 'STREAM_CHUNK' && payload?.streamId && payload?.pcm) {
      void getOrOpenPort(payload.streamId).then((port) => {
        try {
          port.postMessage({
            type: 'chunk',
            streamId: payload.streamId,
            seq: payload.seq,
            pcm: Array.from(payload.pcm),
          });
        } catch {
          ports.delete(payload.streamId);
        }
      });
    } else if (type === 'STREAM_STOP' && payload?.streamId) {
      const port = ports.get(payload.streamId);
      if (port) {
        try {
          port.disconnect();
        } catch {}
        ports.delete(payload.streamId);
      }
    }
  });
})();
