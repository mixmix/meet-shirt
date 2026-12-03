// Isolated-world helper: relays settings from chrome.storage to the page
// script and hosts the detector iframe.
(() => {
  const DEFAULTS = globalThis.MEET_SHIRT_DEFAULTS;
  const IFRAME_ID = 'meet-shirt-detector-frame';
  const EXT_ORIGIN = new URL(chrome.runtime.getURL('')).origin;

  let settings = { ...DEFAULTS };
  let lastStatus = { state: 'idle' };

  function sendSettings() {
    window.postMessage(
      { source: 'meet-shirt-bridge', type: 'settings', settings, detector: { id: IFRAME_ID, origin: EXT_ORIGIN } },
      location.origin
    );
  }

  function ensureIframe() {
    if (document.getElementById(IFRAME_ID)) return;
    const root = document.body || document.documentElement;
    if (!root) return;
    const f = document.createElement('iframe');
    f.id = IFRAME_ID;
    f.src = chrome.runtime.getURL('detector/detector.html');
    f.setAttribute('aria-hidden', 'true');
    f.tabIndex = -1;
    f.style.cssText =
      'position:fixed!important;width:1px!important;height:1px!important;left:-10px!important;top:-10px!important;border:0!important;opacity:0!important;pointer-events:none!important;';
    root.appendChild(f);
  }

  chrome.storage.sync.get(DEFAULTS, (stored) => {
    settings = meetShirtCleanSettings(stored);
    sendSettings();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    const next = { ...settings };
    for (const [k, v] of Object.entries(changes)) next[k] = v.newValue;
    settings = meetShirtCleanSettings(next);
    sendSettings();
  });

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== 'meet-shirt-page') return;
    if (msg.type === 'hello') {
      ensureIframe();
      sendSettings();
    } else if (msg.type === 'status') {
      lastStatus = msg.status;
    } else if (msg.type === 'calibrated' && msg.patch) {
      // Only the two calibrated numbers, checked like any stored setting.
      const patch = {};
      for (const k of ['nippleSpread', 'nippleHeight']) {
        if (typeof msg.patch[k] === 'number' && Number.isFinite(msg.patch[k])) patch[k] = msg.patch[k];
      }
      settings = meetShirtCleanSettings({ ...settings, ...patch });
      chrome.storage.sync.set(patch).catch((err) => console.warn('[meet-shirt] saving calibration failed', err));
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg) return;
    if (msg.type === 'getStatus') sendResponse(lastStatus);
    if (msg.type === 'calibrate') {
      window.postMessage({ source: 'meet-shirt-bridge', type: 'calibrate' }, location.origin);
      sendResponse({ ok: true });
    }
    // Live preview from the popup while a slider is dragged; the popup saves
    // to storage separately, at a rate storage.sync allows.
    if (msg.type === 'preview' && msg.patch && typeof msg.patch === 'object') {
      settings = meetShirtCleanSettings({ ...settings, ...msg.patch });
      sendSettings();
    }
  });

  const start = () => {
    ensureIframe();
    sendSettings();
    // Meet re-renders aggressively; put the detector back if it gets removed.
    setInterval(ensureIframe, 5000);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();
