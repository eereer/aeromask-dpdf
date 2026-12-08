import { extApi, hasOffscreen, hasTabCapture, isFirefox } from '../shared/browser-api.js';
import { DEFAULT_SETTINGS, MSG, PRESETS, STORAGE_KEY } from '../shared/constants.js';

let creatingOffscreen = null;

async function getStoredSettings() {
  const data = await extApi.storageGet(STORAGE_KEY);
  return { ...DEFAULT_SETTINGS, ...(data?.[STORAGE_KEY] || {}) };
}

async function saveSettings(next) {
  await extApi.storageSet({ [STORAGE_KEY]: next });
  return next;
}

async function ensureOffscreenHost() {
  if (!hasOffscreen) return;
  if (await extApi.hasOffscreenDocument()) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = extApi.createOffscreenDocument({
    url: 'offscreen/offscreen.html',
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Run persistent Web Audio DSP and fast-dpdfnet ONNX WASM inference.',
  });
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function sendToOffscreen(type, extra = {}) {
  await ensureOffscreenHost();
  return extApi.sendMessage({
    type,
    targetOffscreen: true,
    ...extra,
  });
}

async function syncSettingsToAllTabs(settings) {
  try {
    const tabs = await extApi.tabsQuery({});
    await Promise.allSettled(
      tabs
        .filter((t) => t.id && /^https?:/i.test(t.url || ''))
        .map((t) =>
          extApi.tabsSendMessage(t.id, {
            type: MSG.PAGE_SETTINGS_SYNC,
            payload: {
              ...settings,
              isFirefox,
            },
          })
        )
    );
  } catch {
    // Ignore tabs without content bridge
  }
}

extApi.raw.runtime.onInstalled?.addListener(async () => {
  const existing = await extApi.storageGet(STORAGE_KEY);
  if (!existing?.[STORAGE_KEY]) {
    await saveSettings({ ...DEFAULT_SETTINGS });
  }
});

extApi.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type || message.targetOffscreen) return false;

  (async () => {
    switch (message.type) {
      case MSG.HOST_PING: {
        await ensureOffscreenHost();
        const settings = await getStoredSettings();
        sendResponse({ ok: true, settings: { ...settings, isFirefox } });
        break;
      }

      case MSG.GET_STATE: {
        const res = await sendToOffscreen(MSG.GET_STATE);
        sendResponse(res);
        break;
      }

      case MSG.UPDATE_SETTINGS: {
        const current = await getStoredSettings();
        const updated = await saveSettings({ ...current, ...(message.payload || {}) });
        const res = await sendToOffscreen(MSG.UPDATE_SETTINGS, { payload: updated });
        await syncSettingsToAllTabs(updated);
        sendResponse(res);
        break;
      }

      case MSG.APPLY_PRESET: {
        const preset = PRESETS[message.presetId];
        if (!preset) {
          sendResponse({ ok: false, error: 'Unknown preset' });
          break;
        }
        const current = await getStoredSettings();
        const updated = await saveSettings({ ...current, ...preset.settings });
        const res = await sendToOffscreen(MSG.UPDATE_SETTINGS, { payload: updated });
        await syncSettingsToAllTabs(updated);
        sendResponse(res);
        break;
      }

      case MSG.START_TAB_CAPTURE: {
        const tabs = await extApi.tabsQuery({ active: true, currentWindow: true });
        const tab = tabs[0];
        if (!tab?.id) {
          sendResponse({ ok: false, error: 'No active tab found' });
          break;
        }
        const current = await getStoredSettings();
        const updated = await saveSettings({
          ...current,
          incomingDenoiser: true,
          capturedTabId: tab.id,
          capturedTabTitle: tab.title || tab.url || 'Active Tab',
        });

        if (hasTabCapture) {
          const streamId = await extApi.getTabMediaStreamId(tab.id);
          await sendToOffscreen(MSG.UPDATE_SETTINGS, { payload: updated });
          const capRes = await sendToOffscreen(MSG.START_TAB_CAPTURE, {
            streamId,
            tabTitle: updated.capturedTabTitle,
          });
          sendResponse({ ok: capRes?.ok !== false, data: (await sendToOffscreen(MSG.GET_STATE))?.data, error: capRes?.error });
        } else {
          await syncSettingsToAllTabs(updated);
          sendResponse(await sendToOffscreen(MSG.GET_STATE));
        }
        break;
      }

      case MSG.STOP_TAB_CAPTURE: {
        const current = await getStoredSettings();
        const updated = await saveSettings({
          ...current,
          incomingDenoiser: false,
          capturedTabId: null,
          capturedTabTitle: '',
        });
        await sendToOffscreen(MSG.STOP_TAB_CAPTURE);
        const res = await sendToOffscreen(MSG.UPDATE_SETTINGS, { payload: updated });
        await syncSettingsToAllTabs(updated);
        sendResponse(res);
        break;
      }

      case MSG.REFRESH_DEVICES: {
        sendResponse(await sendToOffscreen(MSG.REFRESH_DEVICES));
        break;
      }

      case MSG.OPEN_MIC_SETUP: {
        await extApi.tabsCreate({ url: extApi.getURL('permissions/mic-setup.html') });
        sendResponse({ ok: true });
        break;
      }

      case MSG.MIC_PERMISSION_GRANTED: {
        sendResponse(await sendToOffscreen(MSG.MIC_PERMISSION_GRANTED));
        break;
      }

      default:
        sendResponse({ ok: false, error: `Unhandled message: ${message.type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
