const DEFAULTS = globalThis.MEET_SHIRT_DEFAULTS;

const $ = (id) => document.getElementById(id);
const SLIDERS = ['sleeves', 'coverSize', 'lighting', 'necklineOffset', 'shirtShiftX', 'shirtFit', 'smoothing'];

function bind(settings) {
  $('enabled').checked = settings.enabled;
  $('shirtColor').value = settings.shirtColor;
  $('emoji').value = settings.emoji;
  $('sensitivity').value = String(settings.sensitivity);
  $('fallbackBlur').checked = settings.fallbackBlur;
  $('debug').checked = settings.debug;
  $('showArms').checked = settings.showArms;
  for (const k of SLIDERS) {
    $(k).value = String(settings[k]);
  }
  for (const el of document.querySelectorAll('input[name=mode]')) el.checked = el.value === settings.mode;
  showSections(settings.mode);
  for (const el of document.querySelectorAll('input[name=trigger]')) el.checked = el.value === settings.trigger;
}

// Only the options that apply to the chosen cover: fit for garments,
// position and size for things placed on the nipples, colour where there's
// something to colour.
const GARMENT_MODES = new Set(['shirt', 'suit']);
const NIPPLE_MODES = new Set(['stars', 'hearts', 'emoji', 'bar']);
function showSections(mode) {
  $('fitSection').hidden = !GARMENT_MODES.has(mode);
  $('nippleSection').hidden = !NIPPLE_MODES.has(mode);
  $('sleevesRow').hidden = mode !== 'shirt';
  $('colorRow').hidden = mode === 'emoji' || mode === 'bar' || mode === 'topo';
}

// storage.sync allows 120 writes a minute, and a slider drag fires an input
// event per step. So changes go straight to the Meet tab for live preview,
// while writes to storage are merged and sent once input pauses.
const SAVE_DELAY_MS = 500;
let pending = {};
let saveTimer = null;

async function activeTabId() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab && tab.id !== undefined ? tab.id : null;
}

function preview(patch) {
  activeTabId()
    .then((id) => id !== null && chrome.tabs.sendMessage(id, { type: 'preview', patch }))
    .catch(() => {}); // Not a Meet tab: nothing to preview.
}

function flush() {
  clearTimeout(saveTimer);
  saveTimer = null;
  const patch = pending;
  pending = {};
  if (!Object.keys(patch).length) return;
  chrome.storage.sync.set(patch).catch((err) => {
    // Keep the values (newer edits win) and try again later.
    pending = { ...patch, ...pending };
    console.warn('Meet Shirt: saving settings failed, retrying', err);
    saveTimer = setTimeout(flush, 10000);
  });
}

function save(patch) {
  Object.assign(pending, patch);
  preview(patch);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(flush, SAVE_DELAY_MS);
}

// The popup closes as soon as it loses focus: write what's left.
window.addEventListener('pagehide', flush);

chrome.storage.sync.get(DEFAULTS, (s) => bind(meetShirtCleanSettings(s)));

$('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
$('shirtColor').addEventListener('input', (e) => save({ shirtColor: e.target.value }));
// Keep only the first character as the user sees it (an emoji can be several
// code points, e.g. skin tones or flags). Typing one switches to emoji mode.
const firstGrapheme = (text) => {
  const seg = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  return seg ? (seg.segment(text)[Symbol.iterator]().next().value || {}).segment || '' : Array.from(text)[0] || '';
};
$('emoji').addEventListener('input', (e) => {
  const one = firstGrapheme(e.target.value.trim());
  if (!one) return;
  setEmoji(one);
});
const setEmoji = (one) => {
  $('emoji').value = one;
  for (const el of document.querySelectorAll('input[name=mode]')) el.checked = el.value === 'emoji';
  showSections('emoji');
  for (const b of $('emojiGrid').children) b.setAttribute('aria-selected', String(b.textContent === one));
  save({ emoji: one, mode: 'emoji' });
};

// A short list of picks; any other emoji can be typed or pasted in the box.
const EMOJI_CHOICES = ['🥩', '🍒', '🍩', '🍪', '🌸', '⭐', '❤️', '🔥', '👀', '🎯', '🍑', '🍆', '🥚', '🍓', '🍋', '🌼', '🐙', '🦀', '🐝', '🦋', '💥', '🚫', '🔞', '🙈'];
for (const e of EMOJI_CHOICES) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = e;
  b.setAttribute('role', 'option');
  b.addEventListener('click', () => {
    setEmoji(e);
    toggleGrid(false);
  });
  $('emojiGrid').append(b);
}
function toggleGrid(open) {
  $('emojiGrid').hidden = !open;
  $('emojiPick').setAttribute('aria-expanded', String(open));
  if (open) {
    const cur = [...$('emojiGrid').children].find((b) => b.textContent === $('emoji').value);
    for (const b of $('emojiGrid').children) b.setAttribute('aria-selected', String(b === cur));
    (cur || $('emojiGrid').firstChild).focus();
  }
}
$('emojiPick').addEventListener('click', (e) => {
  e.preventDefault(); // inside a <label>: don't also toggle the radio
  toggleGrid($('emojiGrid').hidden);
});
$('emojiGrid').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    toggleGrid(false);
    $('emojiPick').focus();
  }
});

$('sensitivity').addEventListener('change', (e) => save({ sensitivity: Number(e.target.value) }));
$('fallbackBlur').addEventListener('change', (e) => save({ fallbackBlur: e.target.checked }));
$('debug').addEventListener('change', (e) => save({ debug: e.target.checked }));
$('showArms').addEventListener('change', (e) => save({ showArms: e.target.checked }));
for (const k of SLIDERS) {
  $(k).addEventListener('input', (e) => {
    save({ [k]: Number(e.target.value) });
  });
}
function resetSliders(keys) {
  const patch = {};
  for (const k of keys) {
    patch[k] = DEFAULTS[k];
    if (!$(k)) continue; // set by calibration, no slider
    $(k).value = String(DEFAULTS[k]);
  }
  save(patch);
}
$('calibrate').addEventListener('click', async () => {
  const id = await activeTabId();
  try {
    if (id === null) throw new Error('no tab');
    await chrome.tabs.sendMessage(id, { type: 'calibrate' });
  } catch {
    $('status').textContent = 'Open your Meet tab, with the camera on, to calibrate.';
    return;
  }
  window.close(); // the panel is in the Meet tab
});
// Calibration saves from the Meet tab; show the new values here.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  for (const k of SLIDERS) {
    if (!changes[k] || k in pending) continue;
    const v = changes[k].newValue;
    if (typeof v !== 'number' || !Number.isFinite(v)) continue;
    $(k).value = String(v);
  }
});
$('resetNipples').addEventListener('click', () => resetSliders(['nippleSpread', 'nippleHeight', 'coverSize']));
$('resetFit').addEventListener('click', () => resetSliders(['necklineOffset', 'shirtShiftX', 'shirtFit']));
for (const el of document.querySelectorAll('input[name=mode]')) {
  el.addEventListener('change', () => {
    showSections(el.value);
    save({ mode: el.value });
  });
}
for (const el of document.querySelectorAll('input[name=trigger]')) {
  el.addEventListener('change', () => save({ trigger: el.value }));
}

const STATUS_TEXT = {
  idle: ['Waiting for Meet to turn on your camera.', ''],
  loading: ['Camera wrapped, loading the pose model…', 'warn'],
  noPerson: ['Watching — nobody in frame.', ''],
  clothed: ['Watching — you look dressed.', 'ok'],
  covering: ['Shirtless detected — covering you.', 'ok'],
  blurring: ['Lost tracking — blurring as a precaution.', 'warn'],
  off: ['Turned off.', ''],
  unsupported: ['This browser lacks MediaStreamTrackProcessor; camera passed through unchanged.', 'bad'],
  error: ['Detector failed to start.', 'bad']
};

async function refreshStatus() {
  const el = $('status');
  try {
    const tabId = await activeTabId();
    if (tabId === null) return;
    const status = await chrome.tabs.sendMessage(tabId, { type: 'getStatus' });
    const [text, cls] = STATUS_TEXT[status.state] || [status.state, ''];
    const extra = typeof status.skin === 'number' ? ` (chest skin ${Math.round(status.skin * 100)}%)` : '';
    el.textContent = text + extra + (status.message ? ` ${status.message}` : '');
    el.className = `status ${cls}`;
  } catch {
    el.textContent = 'Open a Google Meet tab to see status.';
    el.className = 'status';
  }
}
refreshStatus();
setInterval(refreshStatus, 1000);
