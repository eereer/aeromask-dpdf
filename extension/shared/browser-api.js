/**
 * Cross-browser WebExtension API wrapper (Chromium MV3 + Firefox/Gecko MV3).
 * Normalizes Promise-based `browser.*` and callback-based `chrome.*` APIs.
 */

const rawBrowser = typeof globalThis.browser !== 'undefined' ? globalThis.browser : null;
const rawChrome = typeof globalThis.chrome !== 'undefined' ? globalThis.chrome : null;
const api = rawBrowser || rawChrome;

export const isFirefox =
  Boolean(rawBrowser?.runtime?.getBrowserInfo) ||
  (typeof navigator !== 'undefined' && /Firefox\//i.test(navigator.userAgent));

export const hasOffscreen = Boolean(rawChrome?.offscreen?.createDocument);
export const hasTabCapture = Boolean(rawChrome?.tabCapture?.getMediaStreamId);

function promisify(fn, ctx, ...args) {
  if (!fn) {
    return Promise.reject(new Error('Extension API unavailable in current context'));
  }
  if (rawBrowser && fn.length <= args.length) {
    try {
      const res = fn.apply(ctx, args);
      if (res && typeof res.then === 'function') {
        return res;
      }
    } catch (err) {
      return Promise.reject(err);
    }
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = fn.call(ctx, ...args, (result) => {
        const lastErr = rawChrome?.runtime?.lastError || rawBrowser?.runtime?.lastError;
        if (lastErr) {
          reject(new Error(lastErr.message || String(lastErr)));
          return;
        }
        resolve(result);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export const extApi = {
  raw: api,

  getURL(path) {
    return api.runtime.getURL(path);
  },

  sendMessage(message) {
    return promisify(api.runtime.sendMessage, api.runtime, message);
  },

  connect(connectInfo) {
    return api.runtime.connect(connectInfo);
  },

  onMessage: {
    addListener(fn) {
      api.runtime.onMessage.addListener(fn);
    },
    removeListener(fn) {
      api.runtime.onMessage.removeListener(fn);
    },
  },

  onConnect: {
    addListener(fn) {
      api.runtime.onConnect.addListener(fn);
    },
    removeListener(fn) {
      api.runtime.onConnect.removeListener(fn);
    },
  },

  storageGet(keys) {
    return promisify(api.storage.local.get, api.storage.local, keys);
  },

  storageSet(items) {
    return promisify(api.storage.local.set, api.storage.local, items);
  },

  tabsQuery(queryInfo) {
    return promisify(api.tabs.query, api.tabs, queryInfo);
  },

  tabsSendMessage(tabId, message) {
    return promisify(api.tabs.sendMessage, api.tabs, tabId, message);
  },

  tabsCreate(createProperties) {
    return promisify(api.tabs.create, api.tabs, createProperties);
  },

  async hasOffscreenDocument() {
    if (!hasOffscreen) return false;
    if (typeof rawChrome.offscreen.hasDocument === 'function') {
      return rawChrome.offscreen.hasDocument();
    }
    if (typeof rawChrome.runtime.getContexts === 'function') {
      const contexts = await rawChrome.runtime.getContexts({
        contextTypes: ['OFFSCREEN_DOCUMENT'],
      });
      return contexts.length > 0;
    }
    return false;
  },

  async createOffscreenDocument(options) {
    if (!hasOffscreen) return;
    return rawChrome.offscreen.createDocument(options);
  },

  async getTabMediaStreamId(tabId) {
    if (!hasTabCapture) {
      throw new Error('tabCapture API is unavailable on this browser');
    }
    return promisify(rawChrome.tabCapture.getMediaStreamId, rawChrome.tabCapture, {
      targetTabId: tabId,
    });
  },
};
