// Default settings, shared by the popup and the isolated-world bridge (which
// passes complete settings on to the page script).
globalThis.MEET_SHIRT_DEFAULTS = Object.freeze({
  enabled: true,
  mode: 'shirt',
  shirtColor: '#2f5d8a',
  trigger: 'always',
  sensitivity: 50,
  fallbackBlur: true,
  showArms: false,
  necklineOffset: 0,
  shirtShiftX: 0,
  shirtFit: 1,
  smoothing: 0.5,
  nippleSpread: 0.3,
  nippleHeight: 0.36,
  coverSize: 1,
  sleeves: 0.33,
  lighting: 0.7,
  emoji: '🥩',
  debug: false
});

// Fills in missing keys and replaces stored values whose type doesn't match
// the default (e.g. a slider saved as null), so the UI never shows NaN.
const MEET_SHIRT_MODES = ['shirt', 'suit', 'topo', 'stars', 'hearts', 'emoji', 'bar'];
// Covers that were merged into the shirt: mode -> sleeves slider value.
const MEET_SHIRT_OLD_MODES = { singlet: 0, dressShirt: 1 };

globalThis.meetShirtCleanSettings = (stored) => {
  const out = {};
  for (const [k, def] of Object.entries(globalThis.MEET_SHIRT_DEFAULTS)) {
    const v = stored ? stored[k] : undefined;
    const ok = typeof def === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeof v === typeof def;
    out[k] = ok && !(typeof def === 'string' && v === '') ? v : def;
  }
  if (out.mode in MEET_SHIRT_OLD_MODES) {
    out.sleeves = MEET_SHIRT_OLD_MODES[out.mode];
    out.mode = 'shirt';
  }
  if (!MEET_SHIRT_MODES.includes(out.mode)) out.mode = globalThis.MEET_SHIRT_DEFAULTS.mode;
  return out;
};
