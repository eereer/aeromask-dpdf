import { extApi } from '../shared/browser-api.js';
import { MSG, STORAGE_KEY } from '../shared/constants.js';
import { AudioHost } from '../audio/audio-host.js';

const host = new AudioHost();
let readyPromise = null;

async function boot() {
  const stored = await extApi.storageGet(STORAGE_KEY);
  await host.init(stored?.[STORAGE_KEY] || {});
}

readyPromise = boot();

extApi.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type || !message.targetOffscreen) return false;

  (async () => {
    await readyPromise;
    switch (message.type) {
      case MSG.GET_STATE:
        sendResponse({ ok: true, data: host.getFullState() });
        break;
      case MSG.UPDATE_SETTINGS:
        sendResponse({ ok: true, data: await host.applySettings(message.payload || {}) });
        break;
      case MSG.START_TAB_CAPTURE:
        sendResponse(await host.startTabCapture(message.streamId, message.tabTitle));
        break;
      case MSG.STOP_TAB_CAPTURE:
        host.stopTabCapture();
        sendResponse({ ok: true, data: host.getFullState() });
        break;
      case MSG.REFRESH_DEVICES:
        await host.micManager.acquireRawRoomMic(host.settings.selectedMicId);
        sendResponse({ ok: true, data: host.getFullState() });
        break;
      case MSG.MIC_PERMISSION_GRANTED:
        sendResponse({ ok: true, data: await host.onMicPermissionGranted() });
        break;
      default:
        sendResponse({ ok: false, error: `Unknown offscreen message: ${message.type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
