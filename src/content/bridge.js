// Isolated-world helper: relays settings from chrome.storage to the page
// script and hosts the detector iframe.
(() => {
  const DEFAULTS = {
    enabled: true,
    mode: 'shirt',
    shirtColor: '#2f5d8a',
    trigger: 'auto',
    sensitivity: 50,
    fallbackBlur: true,
    showArms: false,
    necklineOffset: 0,
    shirtShiftX: 0,
    shirtFit: 1,
    nippleSpread: 0.41,
    nippleHeight: 0.25,
    debug: false
  };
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
    settings = { ...DEFAULTS, ...stored };
    sendSettings();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    for (const [k, v] of Object.entries(changes)) settings[k] = v.newValue;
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
    }
  });

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === 'getStatus') sendResponse(lastStatus);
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
