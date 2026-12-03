const DEFAULTS = {
  enabled: true,
  mode: 'shirt',
  shirtColor: '#2f5d8a',
  trigger: 'auto',
  sensitivity: 50,
  fallbackBlur: true,
  debug: false
};

const $ = (id) => document.getElementById(id);

function bind(settings) {
  $('enabled').checked = settings.enabled;
  $('shirtColor').value = settings.shirtColor;
  $('sensitivity').value = String(settings.sensitivity);
  $('fallbackBlur').checked = settings.fallbackBlur;
  $('debug').checked = settings.debug;
  for (const el of document.querySelectorAll('input[name=mode]')) el.checked = el.value === settings.mode;
  for (const el of document.querySelectorAll('input[name=trigger]')) el.checked = el.value === settings.trigger;
}

function save(patch) {
  chrome.storage.sync.set(patch);
}

chrome.storage.sync.get(DEFAULTS, (s) => bind({ ...DEFAULTS, ...s }));

$('enabled').addEventListener('change', (e) => save({ enabled: e.target.checked }));
$('shirtColor').addEventListener('input', (e) => save({ shirtColor: e.target.value }));
$('sensitivity').addEventListener('change', (e) => save({ sensitivity: Number(e.target.value) }));
$('fallbackBlur').addEventListener('change', (e) => save({ fallbackBlur: e.target.checked }));
$('debug').addEventListener('change', (e) => save({ debug: e.target.checked }));
for (const el of document.querySelectorAll('input[name=mode]')) {
  el.addEventListener('change', () => save({ mode: el.value }));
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
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || tab.id === undefined) return;
    const status = await chrome.tabs.sendMessage(tab.id, { type: 'getStatus' });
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
