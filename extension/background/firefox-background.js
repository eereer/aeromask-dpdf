import { extApi, isFirefox } from '../shared/browser-api.js';
import { DEFAULT_SETTINGS, MSG, PRESETS, STORAGE_KEY } from '../shared/constants.js';
import { AudioHost } from '../audio/audio-host.js';

const host = new AudioHost();
let readyPromise = null;

async function getStoredSettings() {
  const data = await extApi.storageGet(STORAGE_KEY);
  return { ...DEFAULT_SETTINGS, ...(data?.[STORAGE_KEY] || {}) };
}

async function saveSettings(next) {
  await extApi.storageSet({ [STORAGE_KEY]: next });
  return next;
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
              isFirefox: true,
            },
          })
        )
    );
  } catch {
    // Ignore tabs without content script
  }
}

readyPromise = (async () => {
  if (!globalThis.ort) {
    try {
      const ortMod = await import('../wasm/ort.wasm.min.mjs');
      globalThis.ort = ortMod.default || ortMod;
    } catch {
      // Falls back cleanly to Wiener DSP if wasm assets are not present yet
    }
  }
  const initial = await getStoredSettings();
  await host.init(initial);
})();

extApi.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message?.type) return false;

  (async () => {
    await readyPromise;
    switch (message.type) {
      case MSG.HOST_PING: {
        const settings = await getStoredSettings();
        sendResponse({ ok: true, settings: { ...settings, isFirefox: true } });
        break;
      }

      case MSG.GET_STATE:
        sendResponse({ ok: true, data: host.getFullState() });
        break;

      case MSG.UPDATE_SETTINGS: {
        const current = await getStoredSettings();
        const updated = await saveSettings({ ...current, ...(message.payload || {}) });
        const data = await host.applySettings(updated);
        await syncSettingsToAllTabs(updated);
        sendResponse({ ok: true, data });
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
        const data = await host.applySettings(updated);
        await syncSettingsToAllTabs(updated);
        sendResponse({ ok: true, data });
        break;
      }

      case MSG.START_TAB_CAPTURE: {
        const tabs = await extApi.tabsQuery({ active: true, currentWindow: true });
        const tab = tabs[0];
        const current = await getStoredSettings();
        const updated = await saveSettings({
          ...current,
          incomingDenoiser: true,
          capturedTabId: tab?.id || null,
          capturedTabTitle: tab?.title || tab?.url || 'Active Tab (Media Hook)',
        });
        const data = await host.applySettings(updated);
        await syncSettingsToAllTabs(updated);
        sendResponse({ ok: true, data });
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
        const data = await host.applySettings(updated);
        await syncSettingsToAllTabs(updated);
        sendResponse({ ok: true, data });
        break;
      }

      case MSG.REFRESH_DEVICES:
        await host.micManager.acquireRawRoomMic(host.settings.selectedMicId);
        sendResponse({ ok: true, data: host.getFullState() });
        break;

      case MSG.MIC_PERMISSION_GRANTED:
        sendResponse({ ok: true, data: await host.onMicPermissionGranted() });
        break;

      case MSG.OPEN_MIC_SETUP:
        await extApi.tabsCreate({ url: extApi.getURL('permissions/mic-setup.html') });
        sendResponse({ ok: true });
        break;

      default:
        sendResponse({ ok: false, error: `Unhandled message: ${message.type}` });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || String(err) });
  });

  return true;
});
