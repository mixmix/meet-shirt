// Runs inside an extension-origin iframe because Meet's page CSP doesn't allow
// WebAssembly. Frames arrive as transferred ImageBitmaps and never leave the
// machine.
import { PoseLandmarker } from '../vendor/vision_bundle.mjs';

const G = globalThis.__meetShirtGeometry;

// MediaPipe's WASM prints C++ glog lines ("W1203 01:36:46.238 file.cc:12] ...")
// for routine, harmless conditions. Drop those; keep everything else.
const GLOG = /^[IWE]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ \S+:\d+\]/;
const GLOG_NOISE = /OpenGL error checking is disabled|NORM_RECT without IMAGE_DIMENSIONS|GL version:|Graph successfully started/;
for (const level of ['log', 'info', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    const first = typeof args[0] === 'string' ? args[0] : '';
    if ((GLOG.test(first) && level !== 'error') || GLOG_NOISE.test(first)) return;
    orig(...args);
  };
}
const PARENT_ORIGIN = 'https://meet.google.com';

let landmarker = null;
let lastTs = 0;
const canvas = new OffscreenCanvas(1, 1);
const ctx = canvas.getContext('2d', { willReadFrequently: true });

function reply(msg) {
  window.parent.postMessage({ source: 'meet-shirt-detector', ...msg }, PARENT_ORIGIN);
}

async function create(delegate) {
  return PoseLandmarker.createFromOptions(
    {
      wasmLoaderPath: new URL('../vendor/wasm/vision_wasm_internal.js', import.meta.url).href,
      wasmBinaryPath: new URL('../vendor/wasm/vision_wasm_internal.wasm', import.meta.url).href
    },
    {
      baseOptions: {
        modelAssetPath: new URL('../vendor/pose_landmarker_lite.task', import.meta.url).href,
        delegate
      },
      runningMode: 'VIDEO',
      numPoses: 1,
      minPoseDetectionConfidence: 0.5,
      minPosePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5
    }
  );
}

async function init() {
  let delegate = 'GPU';
  try {
    landmarker = await create('GPU');
  } catch (err) {
    console.warn('[meet-shirt] GPU delegate unavailable, using CPU', err);
    delegate = 'CPU';
    landmarker = await create('CPU');
  }
  reply({ type: 'ready', delegate });
}

function toYCbCr(r, g, b) {
  return [
    0.299 * r + 0.587 * g + 0.114 * b,
    128 - 0.168736 * r - 0.331264 * g + 0.5 * b,
    128 + 0.5 * r - 0.418688 * g - 0.081312 * b
  ];
}

function median(values) {
  if (values.length === 0) return NaN;
  const s = values.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
}

function sampleBlock(data, w, h, cx, cy, r) {
  let R = 0;
  let Gc = 0;
  let B = 0;
  let n = 0;
  const x0 = Math.max(0, Math.floor(cx - r));
  const x1 = Math.min(w - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r));
  const y1 = Math.min(h - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * w + x) * 4;
      R += data[i];
      Gc += data[i + 1];
      B += data[i + 2];
      n++;
    }
  }
  return n ? toYCbCr(R / n, Gc / n, B / n) : null;
}

function faceReference(data, w, h, landmarks) {
  const regions = G.faceRegions(landmarks, w, h);
  if (!regions) return null;
  const ys = [];
  const cbs = [];
  const crs = [];
  for (const reg of regions) {
    const step = Math.max(1, reg.r / 3);
    for (let dy = -reg.r; dy <= reg.r; dy += step) {
      for (let dx = -reg.r; dx <= reg.r; dx += step) {
        const x = Math.round(reg.x + dx);
        const y = Math.round(reg.y + dy);
        if (x < 0 || y < 0 || x >= w || y >= h) continue;
        const i = (y * w + x) * 4;
        const [Y, Cb, Cr] = toYCbCr(data[i], data[i + 1], data[i + 2]);
        ys.push(Y);
        cbs.push(Cb);
        crs.push(Cr);
      }
    }
  }
  if (ys.length < 6) return null;
  return { Y: median(ys), Cb: median(cbs), Cr: median(crs) };
}

// Generic, deliberately wide skin gate in YCbCr; covers light to dark skin.
function looksLikeSkin(Y, Cb, Cr) {
  return Y > 25 && Cr >= 128 && Cr <= 185 && Cb >= 75 && Cb <= 135;
}

// Refines each proportional (rotation-corrected) estimate by looking nearby
// for an areola: a spot redder and darker than the skin on *all* sides of it.
// Centre-surround contrast ignores creases and the pec/arm edge, which are
// only darker on one side. Keeps the estimate when nothing stands out (chest
// hair, low light, a shirt).
//
// Armpits look a lot like that too (a dark fold with skin around it), so:
// the search never goes past MAX_A from the centre, deep shadow is ignored,
// the surrounding ring must be mostly evenly lit skin, spots far from the
// estimate are penalised, and the two sides must roughly mirror each other.
const MAX_A = 0.38;
const SEARCH_A = 0.07;
const SEARCH_B = 0.08;

function findNipples(data, w, h, tf, base, cal) {
  const est = G.nipples(tf, cal);
  const r = Math.max(1, tf.W * 0.022);
  const ringDist = r * 3;
  const ringDirs = Array.from({ length: 8 }, (_, i) => [Math.cos((i * Math.PI) / 4), Math.sin((i * Math.PI) / 4)]);
  const found = est.map((e) => {
    if (!base) return null;
    let best = null;
    for (let db = -SEARCH_B; db <= SEARCH_B + 1e-9; db += 0.02) {
      for (let da = -SEARCH_A; da <= SEARCH_A + 1e-9; da += 0.0175) {
        const a = e.a + da;
        if (Math.abs(a) > MAX_A) continue;
        const b = e.b + db;
        const p = tf.at(a, b);
        if (p.x < r || p.y < r || p.x >= w - r || p.y >= h - r) continue;
        const s = sampleBlock(data, w, h, p.x, p.y, r);
        if (!s) continue;
        const [Y, Cb, Cr] = s;
        if (Cr - base.Cr < 2 || !looksLikeSkin(Y + 20, Cb, Cr)) continue;
        if (Y < base.Y * 0.5) continue; // deep shadow: armpit, fold, edge
        let ringY = 0;
        let ringCr = 0;
        let minRed = Infinity;
        let n = 0;
        let skinRing = 0;
        for (const [dx, dy] of ringDirs) {
          const q = sampleBlock(data, w, h, p.x + dx * ringDist, p.y + dy * ringDist, r);
          if (!q) continue;
          ringY += q[0];
          ringCr += q[2];
          minRed = Math.min(minRed, Cr - q[2]);
          if (looksLikeSkin(q[0], q[1], q[2]) && q[0] > base.Y * 0.65 && q[0] < base.Y * 1.5) skinRing++;
          n++;
        }
        if (n < 6 || skinRing < 7) continue;
        const off = Math.hypot(da / SEARCH_A, db / SEARCH_B);
        const score = Cr - ringCr / n + 0.2 * (ringY / n - Y) + 0.5 * Math.min(0, minRed) - 2 * off;
        if (!best || score > best.score) best = { score, x: p.x, y: p.y, a, b };
      }
    }
    return best && best.score >= 5 ? best : null;
  });

  // Both sides found: they should sit at about the same height and the same
  // distance from the centre (after the rotation shift). If not, keep the
  // stronger one.
  if (found[0] && found[1]) {
    const shift = est[0].a + est[1].a; // twice the turn shift
    const asym = Math.abs(found[0].a + found[1].a - shift);
    if (Math.abs(found[0].b - found[1].b) > 0.1 || asym > 0.12) {
      found[found[0].score >= found[1].score ? 1 : 0] = null;
    }
  }
  return est.map((e, i) =>
    found[i] ? { x: found[i].x / w, y: found[i].y / h, found: true } : { x: e.x / w, y: e.y / h, found: false }
  );
}

// Fraction of the chest region whose colour matches the person's own face.
// Returns null when too little of the chest is in view to decide.
function chestSkinFraction(data, w, h, landmarks, sensitivity, cal) {
  const tf = G.torsoFrame(landmarks, w, h);
  if (!tf) return { skin: null, face: false, nipples: null };
  const ref = faceReference(data, w, h, landmarks);
  const tol = 5 + (sensitivity / 100) * 14;
  const r = Math.max(1, tf.W * 0.02);

  let inFrame = 0;
  let matches = 0;
  const skinY = [];
  const skinCr = [];
  const cols = 14;
  const rows = 12;
  for (let j = 0; j < rows; j++) {
    const b = 0.05 + (j / (rows - 1)) * 0.6;
    for (let i = 0; i < cols; i++) {
      const a = -0.36 + (i / (cols - 1)) * 0.72;
      const p = tf.at(a, b);
      if (p.x < r || p.y < r || p.x >= w - r || p.y >= h - r) continue;
      const s = sampleBlock(data, w, h, p.x, p.y, r);
      if (!s) continue;
      inFrame++;
      const [Y, Cb, Cr] = s;
      if (!looksLikeSkin(Y, Cb, Cr)) continue;
      if (ref) {
        if (Math.abs(Cb - ref.Cb) > tol || Math.abs(Cr - ref.Cr) > tol) continue;
        if (Y < ref.Y * 0.35 || Y > ref.Y * 1.7) continue;
      }
      matches++;
      skinY.push(Y);
      skinCr.push(Cr);
    }
  }
  const base = skinY.length >= 10 ? { Y: median(skinY), Cr: median(skinCr) } : null;
  const nipples = findNipples(data, w, h, tf, base, cal);
  if (inFrame < 15) return { skin: null, face: !!ref, nipples };
  return { skin: matches / inFrame, face: !!ref, nipples };
}

function analyze(bitmap, sensitivity, cal) {
  const w = bitmap.width;
  const h = bitmap.height;
  const ts = Math.max(performance.now(), lastTs + 1);
  lastTs = ts;
  const result = landmarker.detectForVideo(bitmap, ts);
  const lms = result.landmarks && result.landmarks[0];
  if (!lms) return { landmarks: null, skin: null, face: false };

  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  ctx.drawImage(bitmap, 0, 0);
  const data = ctx.getImageData(0, 0, w, h).data;
  const { skin, face, nipples } = chestSkinFraction(data, w, h, lms, sensitivity, cal);
  return {
    landmarks: lms.map((l) => ({ x: l.x, y: l.y, z: l.z ?? 0, visibility: l.visibility ?? 1, presence: l.presence ?? 1 })),
    skin,
    face,
    nipples
  };
}

window.addEventListener('message', (event) => {
  if (event.origin !== PARENT_ORIGIN) return;
  const msg = event.data;
  if (!msg || msg.source !== 'meet-shirt-page' || msg.type !== 'frame') return;
  const bitmap = msg.bitmap;
  try {
    if (!landmarker) {
      reply({ type: 'result', id: msg.id, landmarks: null, skin: null, face: false, notReady: true });
      return;
    }
    reply({ type: 'result', id: msg.id, ...analyze(bitmap, msg.sensitivity ?? 50, msg.cal) });
  } catch (err) {
    reply({ type: 'result', id: msg.id, landmarks: null, skin: null, face: false, error: String(err) });
  } finally {
    bitmap.close();
  }
});

init().catch((err) => {
  console.error('[meet-shirt] detector failed to start', err);
  reply({ type: 'error', message: String(err && err.message ? err.message : err) });
});
