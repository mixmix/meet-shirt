// Page-world script: wraps Meet's camera track so every outgoing frame passes
// through us. Uses insertable streams (not canvas + rAF) so it keeps running
// when the Meet tab is in the background.
(() => {
  const G = globalThis.__meetShirtGeometry;
  const md = navigator.mediaDevices;
  if (!G || !md || typeof md.getUserMedia !== 'function') return;

  const supported =
    typeof MediaStreamTrackProcessor === 'function' &&
    typeof MediaStreamTrackGenerator === 'function' &&
    typeof VideoFrame === 'function' &&
    typeof OffscreenCanvas === 'function';

  // Everything comes from the bridge, which reads storage. Until its first
  // message arrives, frames pass through untouched. (shared/defaults.js is
  // loaded only in the bridge's world: Chrome injects a file once per page,
  // so listing it for both worlds leaves one of them without it.)
  let settings = { enabled: false };
  let detector = null;
  let detectorError = null;
  // The detector window that has said it's ready. A freshly (re)created
  // iframe is briefly about:blank with Meet's origin, and posting to it then
  // throws, so frames only go to a window that has announced itself.
  let readyWin = null;
  const pending = new Map();
  let nextId = 1;

  const DETECT_INTERVAL_MS = 80;
  // Calibration looks for small spots, so it gets bigger frames.
  const CALIBRATE_INPUT_MAX = 720;
  const DETECT_INPUT_MAX = 384;
  const POSE_STALE_MS = 500;
  const COVER_ON = 0.5;
  const COVER_OFF = 0.3;

  function detectorWindow() {
    if (!detector) return null;
    const f = document.getElementById(detector.id);
    return f && f.contentWindow ? f.contentWindow : null;
  }

  window.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (event.source === window && msg.source === 'meet-shirt-bridge' && msg.type === 'settings') {
      settings = { ...settings, ...msg.settings };
      detector = msg.detector;
      return;
    }
    if (event.source === window && msg.source === 'meet-shirt-bridge' && msg.type === 'calibrate') {
      openPanel();
      return;
    }
    if (msg.source !== 'meet-shirt-detector' || !detector || event.origin !== detector.origin) return;
    if (event.source !== detectorWindow()) return;
    if (msg.type === 'result' && msg.error) reportError('detector failed on a frame', msg.error);
    if (msg.type === 'ready') readyWin = event.source;
    if (msg.type === 'error') {
      detectorError = msg.message;
    } else if (msg.type === 'result') {
      const cb = pending.get(msg.id);
      pending.delete(msg.id);
      try {
        if (cb) cb(msg);
      } catch (err) {
        reportError('handling a detection failed', err);
      }
    }
  });
  window.postMessage({ source: 'meet-shirt-page', type: 'hello' }, location.origin);

  // Logs each distinct failure once, as an error so it shows in the console's
  // default view.
  const reported = new Set();
  function reportError(what, err) {
    const key = `${what}: ${err && err.message}`;
    if (reported.has(key)) return;
    reported.add(key);
    console.error(`[meet-shirt] ${what}`, err);
  }

  let lastStatusAt = 0;
  let lastStatusKey = '';
  function reportStatus(status) {
    const now = performance.now();
    const key = `${status.state}|${status.skin == null ? '' : Math.round(status.skin * 20)}`;
    if (key === lastStatusKey && now - lastStatusAt < 1000) return;
    lastStatusKey = key;
    lastStatusAt = now;
    window.postMessage({ source: 'meet-shirt-page', type: 'status', status }, location.origin);
  }

  // ---------- per-track state ----------

  function newState() {
    return {
      inFlight: false,
      sentAt: -Infinity,
      lms: null,
      lmsAt: -Infinity,
      filt: null,
      view: null,
      viewAt: 0,
      nip: [null, null],
      skin: null,
      covered: false,
      detectorReady: false,
      canvas: null,
      ctx: null,
      size: null
    };
  }

  // Two stages of smoothing, both set by the `smoothing` slider (0 = raw,
  // 1 = steadiest):
  // 1. Each detection goes through a One Euro filter: small movements
  //    (landmark jitter) are damped hard, fast movements pass with little lag.
  // 2. Every video frame, the drawn pose eases toward the filtered one, so the
  //    garment glides between detections (~12 a second) instead of stepping.
  const smoothAmt = () => Math.max(0, Math.min(1, settings.smoothing ?? 0.5));

  function oneEuro(filt, lms, now) {
    const s = smoothAmt();
    const minCutoff = 4 * Math.pow(0.06, s); // Hz: 4 at 0, ~1 at 0.5, 0.24 at 1
    const beta = 12;
    const dCutoff = 1;
    const alpha = (cutoff, dt) => 1 - Math.exp(-2 * Math.PI * cutoff * dt);
    if (!filt) {
      return { at: now, pts: lms.map((l) => ({ ...l, dx: 0, dy: 0 })) };
    }
    const dt = Math.max(0.001, (now - filt.at) / 1000);
    const pts = lms.map((l, i) => {
      const q = filt.pts[i];
      const ad = alpha(dCutoff, dt);
      const dx = q.dx + ad * ((l.x - q.x) / dt - q.dx);
      const dy = q.dy + ad * ((l.y - q.y) / dt - q.dy);
      const a = alpha(minCutoff + beta * Math.hypot(dx, dy), dt);
      return {
        x: q.x + a * (l.x - q.x),
        y: q.y + a * (l.y - q.y),
        z: q.z + alpha(minCutoff, dt) * ((l.z ?? 0) - q.z),
        dx,
        dy,
        visibility: l.visibility,
        presence: l.presence
      };
    });
    return { at: now, pts };
  }

  // Moves the drawn pose toward the latest filtered pose; call once per frame.
  function updateView(state, now) {
    if (!state.lms) return;
    const target = state.lms;
    if (!state.view || state.view.length !== target.length) {
      state.view = target.map((l) => ({ ...l }));
      state.viewAt = now;
      return;
    }
    const tau = 0.02 + smoothAmt() * 0.1; // seconds
    const dt = Math.max(0, (now - state.viewAt) / 1000);
    state.viewAt = now;
    const k = 1 - Math.exp(-dt / tau);
    state.view = state.view.map((v, i) => {
      const t = target[i];
      return {
        x: v.x + (t.x - v.x) * k,
        y: v.y + (t.y - v.y) * k,
        z: v.z + (t.z - v.z) * k,
        visibility: t.visibility,
        presence: t.presence
      };
    });
  }

  function handleResult(state, res) {
    state.inFlight = false;
    if (res.notReady) return;
    state.detectorReady = true;
    if (!res.landmarks) return;
    const now = performance.now();
    state.filt = oneEuro(state.filt, res.landmarks, now);
    state.lms = state.filt.pts;
    state.lmsAt = now;
    if (res.calib) addCalibrationSample(res.calib);
    if (res.personMask) state.personMask = { ...res.personMask, at: now };
    // Detected spots are kept in body coordinates (taken from the pose they
    // were found in), so they ride along with the smoothed pose between
    // detections. `null` means "use the calibrated estimate".
    const tfD = res.nipples && state.size ? G.torsoFrame(res.landmarks, state.size.w, state.size.h) : null;
    if (tfD) {
      const { w, h } = state.size;
      const k = 0.25 + 0.5 * smoothAmt(); // weight kept from the previous spot
      state.nip = res.nipples.map((n, i) => {
        const prev = state.nip[i];
        // Not seen this time (e.g. off the bottom of the picture): keep the
        // last spot, riding along with the body, until they're found again.
        if (!n.found) return prev || null;
        const dx = n.x * w - tfD.mid.x;
        const dy = n.y * h - tfD.mid.y;
        const a = (dx * tfD.u.x + dy * tfD.u.y) / tfD.W;
        const b = (dx * tfD.d.x + dy * tfD.d.y) / tfD.W;
        if (!prev) return { a, b, at: now };
        return { a: prev.a * k + a * (1 - k), b: prev.b * k + b * (1 - k), at: now };
      });
    }
    if (typeof res.skin === 'number') {
      // Rise fast, fall slow: better to cover a beat too long than too late.
      const alpha = state.skin == null || res.skin > state.skin ? 0.6 : 0.2;
      state.skin = state.skin == null ? res.skin : state.skin * (1 - alpha) + res.skin * alpha;
      const sens = settings.sensitivity / 100;
      const on = COVER_ON + (0.5 - sens) * 0.3;
      const off = COVER_OFF + (0.5 - sens) * 0.2;
      if (!state.covered && state.skin >= on) state.covered = true;
      else if (state.covered && state.skin < off) state.covered = false;
    }
  }

  function maybeDetect(frame, state, now) {
    if (state.inFlight && now - state.sentAt < 1500) return;
    if (now - state.sentAt < DETECT_INTERVAL_MS) return;
    const win = detectorWindow();
    if (!win || win !== readyWin) return;
    state.inFlight = true;
    state.sentAt = now;
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    const calibrating = !!calib;
    const scale = Math.min(1, (calibrating ? CALIBRATE_INPUT_MAX : DETECT_INPUT_MAX) / Math.max(w, h));
    const copy = frame.clone();
    createImageBitmap(copy, {
      resizeWidth: Math.max(1, Math.round(w * scale)),
      resizeHeight: Math.max(1, Math.round(h * scale)),
      resizeQuality: 'medium'
    })
      .then((bitmap) => {
        copy.close();
        const id = nextId++;
        pending.set(id, (res) => handleResult(state, res));
        if (pending.size > 20) pending.delete(pending.keys().next().value);
        try {
          win.postMessage(
            { source: 'meet-shirt-page', type: 'frame', id, bitmap, sensitivity: settings.sensitivity, cal: cal(), calibrate: calibrating, mask: settings.mode === 'topo' },
            detector.origin,
            [bitmap]
          );
        } catch (err) {
          // The detector frame was swapped out mid-flight; a new one
          // announces itself when ready.
          bitmap.close();
          pending.delete(id);
          state.inFlight = false;
        }
      })
      .catch(() => {
        copy.close();
        state.inFlight = false;
      });
  }

  // ---------- nipple calibration ----------
  // "Calibrate" in the popup opens a panel over the Meet page showing your
  // own camera (only you see it; the call keeps getting your cover). While
  // it's open the detector scans the whole chest on sharper frames, and a
  // heat map with contour lines rippling in toward the likely spots shows
  // where it thinks your nipples are. Click each one, or accept the
  // highlighted guess. The result becomes the calibrated spread/height
  // (saved through the bridge) that the per-frame search starts from.
  let calib = null; // { samples: [[{a,b},{a,b}], ...], last, heat }
  let calibNote = null; // { text, until }

  // The heat map: each frame's scan scores (normalised to its strongest
  // spot), averaged over frames, smoothed, and turned into a small image.
  function addHeat(c, h) {
    if (!h || !h.data) return;
    const n = h.cols * h.rows;
    let mx = 0;
    for (let i = 0; i < n; i++) mx = Math.max(mx, h.data[i]);
    if (!c.heat || c.heat.cols !== h.cols || c.heat.rows !== h.rows) {
      const img = new OffscreenCanvas(h.cols, h.rows);
      c.heat = { ...h, acc: new Float32Array(n), grid: new Float32Array(n), tmp: new Float32Array(n), img, ictx: img.getContext('2d'), frames: 0 };
    }
    const H = c.heat;
    if (mx > 0) {
      const k = H.frames++ === 0 ? 1 : 0.35;
      // Square root widens the peaks into hills you can see.
      for (let i = 0; i < n; i++) H.acc[i] = H.acc[i] * (1 - k) + Math.sqrt(h.data[i] / mx) * k;
    }
    // Four 5x5 box blurs (about 0.06 shoulder widths) for smooth hills and
    // round contours.
    const { cols, rows } = H;
    let src = H.acc;
    for (const dst of [H.tmp, H.grid, H.tmp, H.grid]) {
      for (let y = 0; y < rows; y++) {
        for (let x = 0; x < cols; x++) {
          let sum = 0;
          let cnt = 0;
          for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
              const xx = x + dx;
              const yy = y + dy;
              if (xx < 0 || yy < 0 || xx >= cols || yy >= rows) continue;
              sum += src[yy * cols + xx];
              cnt++;
            }
          }
          dst[y * cols + x] = sum / cnt;
        }
      }
      src = dst;
    }
    // Fade out toward the edges of the scanned area, so it has no hard
    // borders.
    const edge = (i, len) => Math.min(1, Math.min(i, len - 1 - i) / 5);
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const e = edge(x, cols) * edge(y, rows);
        H.grid[y * cols + x] *= e * e * (3 - 2 * e);
      }
    }
    let gm = 0;
    for (let i = 0; i < n; i++) gm = Math.max(gm, H.grid[i]);
    if (gm > 0) for (let i = 0; i < n; i++) H.grid[i] /= gm;
    // Thermal colours: clear -> violet -> red -> orange -> pale yellow.
    const img = H.ictx.createImageData(cols, rows);
    const stops = [
      [0, 40, 0, 90, 0],
      [0.25, 110, 20, 160, 0.35],
      [0.5, 220, 40, 60, 0.55],
      [0.75, 255, 140, 0, 0.65],
      [1, 255, 250, 180, 0.75]
    ];
    for (let i = 0; i < n; i++) {
      const v = H.grid[i];
      let j = 1;
      while (j < stops.length - 1 && v > stops[j][0]) j++;
      const [v0, r0, g0, b0, a0] = stops[j - 1];
      const [v1, r1, g1, b1, a1] = stops[j];
      const t = Math.max(0, Math.min(1, (v - v0) / (v1 - v0)));
      img.data[i * 4] = r0 + (r1 - r0) * t;
      img.data[i * 4 + 1] = g0 + (g1 - g0) * t;
      img.data[i * 4 + 2] = b0 + (b1 - b0) * t;
      img.data[i * 4 + 3] = 255 * (a0 + (a1 - a0) * t);
    }
    H.ictx.putImageData(img, 0, 0);
  }

  function addCalibrationSample(c) {
    if (!calib || !c) return;
    addHeat(calib, c.heat);
    if (c.pair) {
      calib.samples.push(c.pair);
      calib.last = c.pair;
    }
  }

  function applyCalibration(state, spread, height, how) {
    const round = (v) => Math.round(v * 100) / 100;
    const patch = {
      nippleSpread: round(Math.max(0.15, Math.min(0.55, spread))),
      nippleHeight: round(Math.max(0.1, Math.min(0.6, height)))
    };
    settings = { ...settings, ...patch };
    if (state) state.nip = [null, null];
    window.postMessage({ source: 'meet-shirt-page', type: 'calibrated', patch }, location.origin);
    calibNote = { text: `Calibrated ${how}: spread ${patch.nippleSpread}, height ${patch.nippleHeight}.`, until: performance.now() + 8000 };
  }

  // Contour lines of `g` at `level`, by marching squares, in grid units.
  function contourPath(ctx, g, cols, rows, level) {
    for (let y = 0; y < rows - 1; y++) {
      for (let x = 0; x < cols - 1; x++) {
        const v = [g[y * cols + x], g[y * cols + x + 1], g[(y + 1) * cols + x + 1], g[(y + 1) * cols + x]];
        const c = [
          [x, y],
          [x + 1, y],
          [x + 1, y + 1],
          [x, y + 1]
        ];
        const pts = [];
        for (let e = 0; e < 4; e++) {
          const p = v[e];
          const q = v[(e + 1) % 4];
          if (p < level === q < level) continue;
          const t = (level - p) / (q - p);
          const [x0, y0] = c[e];
          const [x1, y1] = c[(e + 1) % 4];
          pts.push([x0 + (x1 - x0) * t, y0 + (y1 - y0) * t]);
        }
        for (let i = 0; i + 1 < pts.length; i += 2) {
          ctx.moveTo(pts[i][0], pts[i][1]);
          ctx.lineTo(pts[i + 1][0], pts[i + 1][1]);
        }
      }
    }
  }

  // Heat map and contour lines rippling in toward the hottest spots, drawn
  // in frame coordinates onto `ctx` (which may already be scaled/mirrored).
  const RIPPLE_LEVELS = 6;
  function drawCalibration(ctx, tf, now) {
    const H = calib && calib.heat;
    ctx.save();
    if (H && H.frames) {
      const sx = tf.W * H.step;
      const o = tf.at(H.a0, H.b0);
      ctx.save();
      ctx.transform(tf.u.x * sx, tf.u.y * sx, tf.d.x * sx, tf.d.y * sx, o.x, o.y);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(H.img, -0.5, -0.5);
      // Each line's level rises over time, so it shrinks in toward the peaks
      // and a new one starts from the outside.
      ctx.lineWidth = Math.max(1.5, tf.W * 0.006) / sx;
      const phase = (now / 1000) * 0.9;
      for (let k = 0; k < RIPPLE_LEVELS; k++) {
        const level = ((k + phase) % RIPPLE_LEVELS) / RIPPLE_LEVELS;
        if (level < 0.1) continue;
        ctx.strokeStyle = `rgba(255,255,255,${(0.15 + 0.75 * level).toFixed(2)})`;
        ctx.beginPath();
        contourPath(ctx, H.grid, H.cols, H.rows, level);
        ctx.stroke();
      }
      ctx.restore();
    }
    ctx.restore();
  }

  // ---------- calibration panel ----------
  // Built with createElement/textContent only: Meet enforces Trusted Types,
  // so innerHTML would throw.
  // Full-window overlay; the camera picture fills it (at most 1280 pixels
  // wide internally).
  const PANEL_MAX_W = 1280;
  let panel = null;

  function panelEl(tag, css, text) {
    const e = document.createElement(tag);
    if (css) e.style.cssText = css;
    if (text) e.textContent = text;
    return e;
  }

  function openPanel() {
    if (panel) return;
    const root = panelEl(
      'div',
      'position:fixed;inset:0;z-index:2147483647;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;' +
        'padding:16px;box-sizing:border-box;background:rgba(32,33,36,.97);color:#fff;font:16px/1.4 system-ui,sans-serif'
    );
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Meet Shirt calibration');
    const title = panelEl('div', 'font-weight:600;font-size:28px', 'Click on your nipples');
    const msg = panelEl('div', 'color:#bdc1c6;min-height:1.4em;text-align:center', 'Waiting for the camera…');
    // Sized to fill the window each frame (see renderPanel).
    const canvas = panelEl('canvas', 'display:block;flex:none;border-radius:8px;cursor:crosshair;background:#000');
    canvas.width = 1280;
    canvas.height = 720;
    const row = panelEl('div', 'display:flex;gap:10px;justify-content:center');
    const button = (text, primary) =>
      panelEl(
        'button',
        `font:inherit;padding:8px 18px;border-radius:8px;border:0;cursor:pointer;${primary ? 'background:#8ab4f8;color:#202124' : 'background:#3c4043;color:#fff'}`,
        text
      );
    const undo = button('Undo');
    const use = button('Use highlighted', true);
    const cancel = button('Cancel');
    row.append(undo, use, cancel);
    const note = panelEl('div', 'color:#9aa0a6;font-size:13px', 'Only you see this screen. The call keeps seeing your cover.');
    root.append(title, msg, canvas, row, note);
    (document.body || document.documentElement).append(root);

    panel = { root, canvas, ctx: canvas.getContext('2d'), msg, use, clicks: [], state: null, w: 0, h: 0, done: false };
    calib = { samples: [], last: null, heat: null };

    canvas.addEventListener('click', onPanelClick);
    undo.addEventListener('click', () => panel && panel.clicks.pop());
    use.addEventListener('click', () => {
      if (!panel || !calib || calib.samples.length < 3) return;
      const s = calib.samples;
      const spread = median(s.map(([l, r]) => (l.a - r.a) / 2));
      const height = median(s.map(([l, r]) => (l.b + r.b) / 2));
      applyCalibration(panel.state, spread, height, `from ${s.length} frames`);
      finishPanel('Saved the highlighted spots.');
    });
    cancel.addEventListener('click', closePanel);
    root.addEventListener('keydown', (e) => e.key === 'Escape' && closePanel());
    cancel.focus();
  }

  function closePanel() {
    if (!panel) return;
    panel.root.remove();
    panel = null;
    calib = null;
  }

  function finishPanel(text) {
    panel.done = true;
    panel.msg.textContent = text;
    setTimeout(closePanel, 1200);
  }

  function onPanelClick(e) {
    if (!panel || panel.done || !panel.state) return;
    const tf = G.torsoFrame(panel.state.view, panel.w, panel.h);
    if (!tf) {
      panel.msg.textContent = "I can't see your shoulders. Sit back so they're in the picture.";
      return;
    }
    const rect = panel.canvas.getBoundingClientRect();
    const cx = ((e.clientX - rect.left) * panel.canvas.width) / rect.width;
    const cy = ((e.clientY - rect.top) * panel.canvas.height) / rect.height;
    // The panel shows the picture mirrored, like Meet's self-view.
    const s = panel.canvas.width / panel.w;
    const x = (panel.canvas.width - cx) / s;
    const y = cy / s;
    const dx = x - tf.mid.x;
    const dy = y - tf.mid.y;
    panel.clicks.push({ a: (dx * tf.u.x + dy * tf.u.y) / tf.W, b: (dx * tf.d.x + dy * tf.d.y) / tf.W });
    if (panel.clicks.length < 2) return;
    const [p, q] = panel.clicks[0].a >= panel.clicks[1].a ? panel.clicks : [panel.clicks[1], panel.clicks[0]];
    const spread = (p.a - q.a) / 2;
    if (spread < 0.08 || Math.abs(p.b - q.b) > 0.25) {
      panel.clicks = [];
      panel.msg.textContent = "Those two don't look like a pair. Click one nipple, then the other.";
      return;
    }
    applyCalibration(panel.state, spread, (p.b + q.b) / 2, 'by hand');
    finishPanel('Saved.');
  }

  // Called for every camera frame while the panel is open.
  function renderPanel(frame, state, w, h, now) {
    if (!panel) return;
    panel.state = state;
    panel.w = w;
    panel.h = h;
    const c = panel.canvas;
    const cw = Math.min(w, PANEL_MAX_W);
    const ch = Math.round((cw * h) / w);
    if (c.width !== cw) c.width = cw;
    if (c.height !== ch) c.height = ch;
    // As large as the window allows, keeping the picture's shape.
    const fit = Math.min((innerWidth - 32) / cw, (innerHeight - 190) / ch);
    const cssW = `${Math.max(100, Math.floor(cw * fit))}px`;
    if (c.style.width !== cssW) {
      c.style.width = cssW;
      c.style.height = `${Math.max(56, Math.floor(ch * fit))}px`;
    }
    const s = c.width / w;
    const ctx = panel.ctx;
    ctx.setTransform(-s, 0, 0, s, c.width, 0);
    ctx.drawImage(frame, 0, 0, w, h);
    const tf = state.view && G.torsoFrame(state.view, w, h);
    if (tf) {
      drawCalibration(ctx, tf, now);
      ctx.fillStyle = '#34a853';
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = Math.max(2, tf.W * 0.01);
      for (const k of panel.clicks) {
        const p = tf.at(k.a, k.b);
        ctx.beginPath();
        ctx.arc(p.x, p.y, tf.W * 0.03, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    if (panel.done) return;
    const ready = calib && calib.samples.length >= 3;
    panel.use.disabled = !ready;
    panel.use.style.opacity = ready ? '1' : '0.5';
    let text;
    if (!tf) text = "Looking for you… make sure your shoulders are in the picture.";
    else if (panel.clicks.length === 0) text = 'Click on one nipple. The glowing areas are where I think they are.';
    else text = 'Now click on the other one.';
    if (panel.msg.textContent !== text) panel.msg.textContent = text;
  }

  // ---------- drawing ----------

  const cal = () => ({ spread: settings.nippleSpread, height: settings.nippleHeight });
  const GARMENTS = new Set(['shirt', 'suit']);
  const SHIRT_WHITE = '#f3f2ee';
  const TIE = '#7a1f2b';

  function shade(hex, amt) {
    const n = parseInt(hex.slice(1), 16);
    const c = (v) => Math.max(0, Math.min(255, Math.round(v + amt * 255)));
    return `rgb(${c((n >> 16) & 255)},${c((n >> 8) & 255)},${c(n & 255)})`;
  }

  function poly(ctx, pts) {
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
  }

  // Garment placement in body coordinates: `shirtFit` widens/narrows
  // everything outside the neck opening, `shirtShiftX` slides sideways.
  // Positive a is toward your left shoulder; the slider is negated so that
  // dragging it right moves the shirt right in Meet's mirrored self-view.
  function place(tf, a, b) {
    const fit = settings.shirtFit || 1;
    const m = Math.abs(a);
    const fa = Math.sign(a) * (Math.min(m, 0.2) + Math.max(0, m - 0.2) * fit);
    return tf.at(fa - (settings.shirtShiftX || 0), b);
  }

  // Tiny path language in body coordinates (a across, b down, in shoulder
  // widths): ['M', a, b], ['L', a, b], ['Q', ca, cb, a, b],
  // ['C', c1a, c1b, c2a, c2b, a, b].
  function bodyPath(ctx, tf, cmds, open) {
    ctx.beginPath();
    addBodyPath(ctx, tf, cmds);
    if (!open) ctx.closePath();
  }

  // Appends `cmds` to the current path without starting a new one.
  function addBodyPath(ctx, tf, cmds) {
    for (const [op, ...n] of cmds) {
      if (op === 'M' || op === 'L') {
        const p = place(tf, n[0], n[1]);
        if (op === 'M') ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      } else if (op === 'Q') {
        const c = place(tf, n[0], n[1]);
        const p = place(tf, n[2], n[3]);
        ctx.quadraticCurveTo(c.x, c.y, p.x, p.y);
      } else {
        const c1 = place(tf, n[0], n[1]);
        const c2 = place(tf, n[2], n[3]);
        const p = place(tf, n[4], n[5]);
        ctx.bezierCurveTo(c1.x, c1.y, c2.x, c2.y, p.x, p.y);
      }
    }
  }

  function fillBody(ctx, tf, cmds, fill, outline) {
    bodyPath(ctx, tf, cmds);
    ctx.fillStyle = fill;
    ctx.fill();
    if (outline) {
      ctx.lineWidth = Math.max(1.5, tf.W * 0.012);
      ctx.strokeStyle = outline;
      ctx.stroke();
    }
  }

  const hemOf = (tf) => tf.T / tf.W + 0.25;

  // Neck base for this frame, in body b units (see geometry), plus the
  // user's manual nudge.
  const neckOf = (tf) => tf.neckB + (settings.necklineOffset || 0);

  // Shoulder line for one side (+1 or -1), in body coordinates. It follows
  // the slope of the trapezius from the side of the neck down to the top of
  // the shoulder (just above and outside MediaPipe's shoulder joint, which sits
  // inside the arm), then rounds over the deltoid to the side of the body.
  // `rev` gives the same edge traced from the outside in, ending at the neck.
  // Top of the shoulder: measured on webcam frames at ~0.18 shoulder-widths
  // above MediaPipe's shoulder joints (which sit inside the deltoid). Drawn a
  // touch higher so no skin shows along the seam.
  const acromionB = (n) => Math.max(n + 0.03, -0.2);

  function shoulderEdge(n, neckA, side, rev) {
    const acB = acromionB(n);
    const s = side;
    const N = [neckA * s, n];
    const c = [0.4 * s, n + (acB - n) * 0.45 - 0.015];
    const A = [0.52 * s, acB];
    const k1 = [0.68 * s, acB + 0.01];
    const k2 = [0.76 * s, 0.0];
    const D = [0.74 * s, 0.2];
    if (!rev) return [['Q', ...c, ...A], ['C', ...k1, ...k2, ...D]];
    return [['L', ...D], ['C', ...k2, ...k1, ...A], ['Q', ...c, ...N]];
  }

  // Torso from the neck base `n` (neck opening `neckA` wide each side); the
  // `collar` command closes the neck opening from the left side back to the
  // right.
  function torsoCmds(tf, n, neckA, collar) {
    const hem = hemOf(tf);
    return [
      ['M', neckA, n],
      ...shoulderEdge(n, neckA, 1),
      ['L', 0.68, 0.55],
      ['L', 0.64, hem],
      ['L', -0.64, hem],
      ['L', -0.68, 0.55],
      ...shoulderEdge(n, neckA, -1, true),
      collar
    ];
  }

  // Sleeves follow the arm: shoulder -> elbow (-> wrist for long sleeves).
  // `reach` is how far down the upper arm a short sleeve ends.
  function sleevePath(tf, lms, w, h, side, long, reach) {
    const sh = side > 0 ? tf.ls : tf.rs;
    const arm = G.arm(lms, w, h, side);
    const el = arm.elbow || (side > 0 ? tf.le : tf.re);
    const start = place(tf, 0.38 * side, neckOf(tf) + 0.32);
    if (!long) {
      return [start, sh, { x: sh.x + (el.x - sh.x) * reach, y: sh.y + (el.y - sh.y) * reach }];
    }
    const wr = arm.wrist || { x: el.x + (el.x - sh.x) * 0.9, y: el.y + (el.y - sh.y) * 0.9 };
    // `reach` is how far down the forearm the cuff goes; at most a little
    // short of the wrist so the hand stays visible.
    const f = 0.88 * Math.max(0.1, Math.min(1, reach ?? 1));
    return [start, sh, el, { x: el.x + (wr.x - el.x) * f, y: el.y + (wr.y - el.y) * f }];
  }

  // Sleeves, drawn under the body. The upper sleeve is one shape: its top
  // edge carries on from the garment's shoulder curve, rounds over the
  // shoulder and runs down the outside of the arm; its bottom edge starts
  // inside the body (the armpit seam is hidden under the torso) and runs
  // down the inside of the arm. Long sleeves add a tapered forearm piece
  // with a disc at the elbow, so there's no notch whichever way the arm
  // bends. `forearmsOnly` redraws just elbow->cuff, on top of revealed arms.
  function drawSleeves(ctx, tf, lms, w, h, color, long, reach, forearmsOnly) {
    const fit = settings.shirtFit || 1;
    const n = neckOf(tf);
    const acB = acromionB(n);
    const hwShoulder = tf.W * 0.21 * fit;
    const hwElbow = tf.W * (long ? 0.15 : 0.19) * fit;
    const hwCuff = tf.W * 0.14 * fit;
    ctx.save();
    ctx.fillStyle = color;
    for (const side of [1, -1]) {
      const pts = sleevePath(tf, lms, w, h, side, long, reach);
      const sh = pts[1];
      const end = pts[2]; // elbow (long) or where the short sleeve stops
      const len = Math.hypot(end.x - sh.x, end.y - sh.y);
      if (len < 1) continue;
      const vx = (end.x - sh.x) / len;
      const vy = (end.y - sh.y) / len;
      // Normal pointing away from the body and up: outward for a hanging arm,
      // up for a raised one.
      let nx = -vy;
      let ny = vx;
      const ox = tf.u.x * side - tf.d.x;
      const oy = tf.u.y * side - tf.d.y;
      if (nx * ox + ny * oy < 0) [nx, ny] = [-nx, -ny];
      if (!forearmsOnly) {
        // The more the arm is lifted, the closer to the neck the sleeve's top
        // edge leaves the shoulder, and the less it rounds over the deltoid
        // (which would otherwise make a hook).
        const vb = vx * tf.d.x + vy * tf.d.y; // 1 hanging, 0 level, <0 raised
        const lift = Math.max(0, Math.min(1, 0.5 - vb));
        const ta = 0.6 - 0.18 * lift;
        const tb = ta >= 0.52 ? acB + (ta - 0.52) * 1.0 : n + (acB - n) * ((ta - 0.19) / (0.52 - 0.19));
        const top = place(tf, ta * side, tb + 0.02);
        const bulge = { x: sh.x + nx * hwShoulder, y: sh.y + ny * hwShoulder };
        const outMid = { x: (bulge.x + end.x + nx * hwElbow) / 2, y: (bulge.y + end.y + ny * hwElbow) / 2 };
        const round = {
          x: bulge.x + (((top.x + outMid.x) / 2) - bulge.x) * lift,
          y: bulge.y + (((top.y + outMid.y) / 2) - bulge.y) * lift
        };
        const outEnd = { x: end.x + nx * hwElbow, y: end.y + ny * hwElbow };
        const inEnd = { x: end.x - nx * hwElbow, y: end.y - ny * hwElbow };
        const armpit = { x: sh.x - nx * hwShoulder, y: sh.y - ny * hwShoulder };
        const inside = place(tf, 0.3 * side, 0.2);
        ctx.beginPath();
        ctx.moveTo(inside.x, inside.y);
        ctx.lineTo(top.x, top.y);
        ctx.quadraticCurveTo(round.x, round.y, (round.x + outEnd.x) / 2, (round.y + outEnd.y) / 2);
        ctx.lineTo(outEnd.x, outEnd.y);
        ctx.lineTo(inEnd.x, inEnd.y);
        ctx.lineTo(armpit.x, armpit.y);
        ctx.closePath();
        ctx.fill();
      }
      if (long && pts.length > 3) {
        const cuff = pts[3];
        const fl = Math.hypot(cuff.x - end.x, cuff.y - end.y);
        if (fl >= 1) {
          const fx = -(cuff.y - end.y) / fl;
          const fy = (cuff.x - end.x) / fl;
          poly(ctx, [
            { x: end.x + fx * hwElbow, y: end.y + fy * hwElbow },
            { x: cuff.x + fx * hwCuff, y: cuff.y + fy * hwCuff },
            { x: cuff.x - fx * hwCuff, y: cuff.y - fy * hwCuff },
            { x: end.x - fx * hwElbow, y: end.y - fy * hwElbow }
          ]);
          ctx.fill();
        }
        ctx.beginPath();
        ctx.arc(end.x, end.y, hwElbow, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  // Pointed shirt collar seen from the front: each wing runs from the side
  // of the neck down to where it meets its twin just below the throat, so the
  // opening is a shallow V and no band shows behind the neck. A flat drop
  // shadow underneath gives it some depth without gradients.
  function drawCollarPoints(ctx, tf, n, fill, line, shadow) {
    for (const s of [1, -1]) {
      const wing = (dy) => [
        ['M', 0.015 * s, n + 0.12 + dy],
        ['L', 0.17 * s, n + dy],
        ['Q', 0.215 * s, n + 0.1 + dy, 0.15 * s, n + 0.3 + dy],
        ['Q', 0.07 * s, n + 0.2 + dy, 0.015 * s, n + 0.12 + dy]
      ];
      fillBody(ctx, tf, wing(0.03), shadow);
      fillBody(ctx, tf, wing(0), fill, line);
    }
  }

  function drawButtons(ctx, tf, a, from, to, step, color) {
    ctx.fillStyle = color;
    for (let b = from; b <= to; b += step) {
      const p = place(tf, a, b);
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1.5, tf.W * 0.016), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // Sleeve length from the slider, in arm segments: 0 none (a vest), 1 to
  // the elbow, 2 to the wrist. The bottom tenth of the slider is the vest.
  function sleeveLength() {
    const v = Math.max(0, Math.min(1, settings.sleeves ?? 0.33));
    return v < 0.1 ? 0 : ((v - 0.1) / 0.9) * 2;
  }

  // Each garment has a `body` (what covers the chest) and `sleeves` (drawn
  // last, on top of any arm in front). Colours are flat on purpose. Every
  // shape hangs off the neck base `n` so it fits the wearer's neck.
  const garmentStyles = {
    // One shirt, from vest to long sleeves (`sleeves` slider). Short sleeves
    // run part way to the elbow; past the elbow they continue down the
    // forearm.
    shirt: {
      body(ctx, tf, color) {
        if (sleeveLength() === 0) {
          // Vest.
          const n = neckOf(tf);
          const sp = settings.nippleSpread;
          const ht = settings.nippleHeight;
          // Armholes and scoop adapt to the calibrated nipple position so the
          // cut-outs never reach it.
          const ca = Math.max(0.42, sp + 0.04);
          const cb = Math.max(n + 0.3, ht);
          const pa = Math.max(0.6, sp + 0.2);
          const pb = ht + 0.15;
          const scoopBottom = Math.min(n + 0.3, ht - 0.18);
          const scoop = 2 * scoopBottom - n;
          const hem = hemOf(tf);
          const cmds = [
            ['M', 0.17, n],
            ['L', 0.33, n + 0.03],
            ['Q', ca, cb, pa, pb],
            ['L', pa - 0.03, hem],
            ['L', -(pa - 0.03), hem],
            ['L', -pa, pb],
            ['Q', -ca, cb, -0.33, n + 0.03],
            ['L', -0.17, n],
            ['Q', 0, scoop, 0.17, n]
          ];
          fillBody(ctx, tf, cmds, color, shade(color, -0.18));
          return;
        }
        const n = neckOf(tf);
        // Rounded crew neck with a ribbed band and a stitch line below it.
        const neck = (o) => [['M', -0.2 - o, n + o * 0.2], ['C', -0.17 - o, n + 0.27 + o, 0.17 + o, n + 0.27 + o, 0.2 + o, n + o * 0.2]];
        fillBody(ctx, tf, torsoCmds(tf, n, 0.2, ['C', -0.17, n + 0.27, 0.17, n + 0.27, 0.2, n]), color);
        ctx.lineCap = 'round';
        bodyPath(ctx, tf, neck(0), true);
        ctx.strokeStyle = shade(color, -0.1);
        ctx.lineWidth = Math.max(2, tf.W * 0.05);
        ctx.stroke();
        bodyPath(ctx, tf, neck(0.035), true);
        ctx.strokeStyle = shade(color, -0.2);
        ctx.lineWidth = Math.max(1, tf.W * 0.007);
        ctx.stroke();
      },
      sleeves(ctx, tf, lms, w, h, color) {
        const L = sleeveLength();
        if (L === 0) return;
        if (L <= 1) drawSleeves(ctx, tf, lms, w, h, color, false, Math.max(0.25, L));
        else drawSleeves(ctx, tf, lms, w, h, color, true, L - 1);
      },
      forearms(ctx, tf, lms, w, h, color) {
        const L = sleeveLength();
        if (L > 1) drawSleeves(ctx, tf, lms, w, h, color, true, L - 1, true);
      }
    },

    suit: {
      body(ctx, tf, color) {
        const n = neckOf(tf);
        const hem = hemOf(tf);
        const vBottom = Math.max(0.75, n + 0.9);
        // White shirt and tie underneath; the jacket goes over them with a V
        // opening.
        fillBody(
          ctx,
          tf,
          [['M', -0.25, n + 0.01], ['L', -0.17, n], ['L', 0, n + 0.12], ['L', 0.17, n], ['L', 0.25, n + 0.01], ['L', 0, vBottom + 0.05]],
          SHIRT_WHITE
        );
        fillBody(
          ctx,
          tf,
          [['M', -0.035, n + 0.19], ['L', 0.035, n + 0.19], ['L', 0.08, vBottom - 0.12], ['L', 0, vBottom - 0.02], ['L', -0.08, vBottom - 0.12]],
          TIE
        );
        // Knot top sits just under the point of the collar V.
        fillBody(ctx, tf, [['M', -0.055, n + 0.11], ['L', 0.055, n + 0.11], ['L', 0.035, n + 0.21], ['L', -0.035, n + 0.21]], shade(TIE, -0.06));
        drawCollarPoints(ctx, tf, n, SHIRT_WHITE, 'rgb(190,190,186)', 'rgb(205,205,200)');
        const jacket = torsoCmds(tf, n + 0.01, 0.24, ['L', 0, vBottom]);
        fillBody(ctx, tf, jacket, color);
        for (const s of [1, -1]) {
          fillBody(
            ctx,
            tf,
            [
              ['M', 0.24 * s, n + 0.01],
              ['L', 0, vBottom],
              ['L', 0.06 * s, vBottom - 0.05],
              ['L', 0.34 * s, n + 0.45],
              ['L', 0.28 * s, n + 0.39],
              ['L', 0.34 * s, n + 0.06]
            ],
            shade(color, -0.07),
            shade(color, -0.2)
          );
        }
        bodyPath(ctx, tf, [['M', 0, vBottom], ['L', 0, hem]]);
        ctx.strokeStyle = shade(color, -0.2);
        ctx.lineWidth = Math.max(1, tf.W * 0.01);
        ctx.stroke();
        drawButtons(ctx, tf, 0.03, vBottom + 0.08, vBottom + 0.32, 0.22, shade(color, -0.25));
      },
      sleeves(ctx, tf, lms, w, h, color) {
        drawSleeves(ctx, tf, lms, w, h, color, true);
      },
      forearms(ctx, tf, lms, w, h, color) {
        drawSleeves(ctx, tf, lms, w, h, color, true, 1, true);
      }
    }
  };

  // Capsules {p, q, r} where an arm or hand is in front of the torso. The
  // upper arm only counts when it crosses the chest; hanging at the side it's
  // outside the garment anyway, and revealing it would expose the armpit.
  function armCapsules(tf, lms, w, h) {
    const caps = [];
    for (const side of [1, -1]) {
      const sh = side > 0 ? tf.ls : tf.rs;
      const { elbow, wrist, hand } = G.arm(lms, w, h, side);
      if (elbow) {
        const ea = ((elbow.x - tf.mid.x) * tf.u.x + (elbow.y - tf.mid.y) * tf.u.y) / tf.W;
        if (Math.abs(ea) < 0.4) {
          caps.push({ p: { x: sh.x + (elbow.x - sh.x) * 0.3, y: sh.y + (elbow.y - sh.y) * 0.3 }, q: elbow, r: tf.W * 0.15 });
        }
      }
      if (elbow && wrist) caps.push({ p: elbow, q: wrist, r: tf.W * 0.11 });
      if (wrist && hand.length) {
        // Hand landmarks are knuckles; fingers reach about as far again.
        let cx = wrist.x;
        let cy = wrist.y;
        let far = 0;
        for (const p of hand) {
          cx += p.x;
          cy += p.y;
          far = Math.max(far, Math.hypot(p.x - wrist.x, p.y - wrist.y));
        }
        cx /= hand.length + 1;
        cy /= hand.length + 1;
        const tip = { x: wrist.x + (cx - wrist.x) * 2.2, y: wrist.y + (cy - wrist.y) * 2.2 };
        caps.push({ p: wrist, q: tip, r: Math.max(tf.W * 0.07, far * 0.75) });
      }
    }
    return caps;
  }

  function drawGarment(ctx, frame, tf, state, w, h) {
    const style = garmentStyles[settings.mode];
    const color = settings.shirtColor;
    // Sleeves go under the body so they never hide collars or lapels.
    withLight(ctx, state, w, h, (c) => {
      c.save();
      style.sleeves(c, tf, state.view, w, h, color);
      c.restore();
      style.body(c, tf, color);
    });

    const caps = settings.showArms ? armCapsules(tf, state.view, w, h) : [];
    if (!caps.length) return;

    // Experimental: paint arm shapes into a mask, keep only camera pixels
    // inside them, and lay that over the garment.
    if (!state.mask || state.mask.width !== w || state.mask.height !== h) {
      state.mask = new OffscreenCanvas(w, h);
      state.mctx = state.mask.getContext('2d');
    }
    const m = state.mctx;
    m.globalCompositeOperation = 'source-over';
    m.clearRect(0, 0, w, h);
    m.strokeStyle = '#fff';
    m.lineCap = 'round';
    for (const c of caps) {
      m.lineWidth = c.r * 2;
      m.beginPath();
      m.moveTo(c.p.x, c.p.y);
      m.lineTo(c.q.x, c.q.y);
      m.stroke();
    }
    m.globalCompositeOperation = 'source-in';
    m.drawImage(frame, 0, 0, w, h);
    m.globalCompositeOperation = 'source-over';
    ctx.drawImage(state.mask, 0, 0);

    // Detection runs a few frames behind fast arm motion, so keep the
    // nipples themselves covered even where an arm was just detected.
    withLight(ctx, state, w, h, (c) => {
      c.beginPath();
      for (const p of nipplePoints(tf, state.nip)) {
        c.moveTo(p.x + tf.W * 0.11, p.y);
        c.arc(p.x, p.y, tf.W * 0.11, 0, Math.PI * 2);
      }
      c.clip();
      style.body(c, tf, color);
    });

    // Long sleeves sit on the forearm, in front of the body.
    withLight(ctx, state, w, h, (c) => style.forearms(c, tf, state.view, w, h, color));
  }

  function starPath(ctx, r) {
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const rad = i % 2 === 0 ? r : r * 0.45;
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      ctx.lineTo(Math.cos(a) * rad, Math.sin(a) * rad);
    }
    ctx.closePath();
  }

  function heartPath(ctx, r) {
    ctx.beginPath();
    ctx.moveTo(0, r * 0.95);
    ctx.bezierCurveTo(-r * 1.3, r * 0.1, -r * 0.9, -r * 1.05, 0, -r * 0.4);
    ctx.bezierCurveTo(r * 0.9, -r * 1.05, r * 1.3, r * 0.1, 0, r * 0.95);
    ctx.closePath();
  }

  function nipplePoints(tf, nip) {
    const est = G.nipples(tf, cal());
    return est.map((e, i) => {
      const n = nip[i];
      return n ? { ...tf.at(n.a, n.b), found: true } : { ...e, found: false };
    });
  }

  // Any emoji, centred on the nipple and turned with the torso.
  function emojiPath(ctx, r, emoji) {
    ctx.font = `${Math.round(r * 2)}px "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(emoji, 0, r * 0.08);
  }

  function drawPasties(ctx, tf, pts, shape, color) {
    const angle = Math.atan2(-tf.u.y, -tf.u.x);
    const size = settings.coverSize || 1;
    for (const p of pts) {
      const r = tf.W * (p.found ? 0.16 : 0.19) * size;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(angle);
      if (shape === 'emoji') {
        // Upright relative to the body (the shoulder line's direction depends
        // on whether the camera is mirrored, so use "up the torso" instead).
        ctx.rotate(-angle + Math.atan2(tf.d.y, tf.d.x) - Math.PI / 2);
        emojiPath(ctx, r * 1.25, settings.emoji || '🥩');
        ctx.restore();
        continue;
      }
      if (shape === 'stars') starPath(ctx, r * 1.25);
      else heartPath(ctx, r * 1.1);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.lineWidth = Math.max(1.5, r * 0.08);
      ctx.strokeStyle = shade(color, -0.25);
      ctx.stroke();
      ctx.restore();
    }
  }

  function drawBar(ctx, tf, pts) {
    const [a, b] = pts;
    const angle = Math.atan2(a.y - b.y, a.x - b.x);
    const sure = a.found && b.found;
    ctx.save();
    ctx.translate((a.x + b.x) / 2, (a.y + b.y) / 2);
    ctx.rotate(angle);
    const size = settings.coverSize || 1;
    const len = Math.hypot(a.x - b.x, a.y - b.y) + tf.W * (sure ? 0.4 : 0.55) * size;
    const thick = tf.W * (sure ? 0.3 : 0.4) * size;
    ctx.fillStyle = '#000';
    ctx.fillRect(-len / 2, -thick / 2, len, thick);
    ctx.restore();
  }

  const median = (v) => v.slice().sort((x, y) => x - y)[v.length >> 1];

  // ---------- room lighting ----------
  // Covers are drawn flat, then made to sit in the room's light:
  // 1. Shading: a heavily blurred greyscale copy of the camera picture is
  //    soft-lit over the cover, so the side of you nearer the lamp is
  //    brighter and the far side falls into shadow. The blur is wide enough
  //    that no detail of what's underneath comes through.
  // 2. Colour cast: the picture's average colour is multiplied in (a warm
  //    lamp makes the shirt warmer too).
  // 3. Grade: brightness, saturation and contrast follow the picture's
  //    overall lightness, colourfulness and contrast.
  // `lighting` (0-1) scales all three; 0 draws covers flat.
  const LIGHT_STATS_EVERY = 6; // frames between measurements
  const lightAmt = () => Math.max(0, Math.min(1, settings.lighting ?? 0.7));

  function lightBuffers(state, w, h) {
    let L = state.light;
    if (L && L.w === w && L.h === h) return L;
    const make = (cw, ch, opts) => {
      const c = new OffscreenCanvas(cw, ch);
      return [c, c.getContext('2d', opts)];
    };
    const sw = Math.max(8, Math.round(w / 8));
    const sh = Math.max(8, Math.round(h / 8));
    const [a, actx] = make(w, h);
    const [b, bctx] = make(w, h);
    const [shade, shctx] = make(sw, sh, { willReadFrequently: true });
    const [stat, stctx] = make(64, Math.max(8, Math.round((64 * h) / w)), { willReadFrequently: true });
    L = state.light = { w, h, a, actx, b, bctx, shade, shctx, sw, sh, stat, stctx, frames: 0, stats: null, torsoY: 0.5 };
    return L;
  }

  // Called once per covered frame, before drawing.
  function measureLight(state, frame, w, h) {
    if (lightAmt() <= 0.01) return;
    const L = lightBuffers(state, w, h);
    const tf = state.view && G.torsoFrame(state.view, w, h);
    if (!tf) return;

    // Shading map, blurred to a twelfth of the shoulder width.
    const blur = Math.max(1, ((tf.W * L.sw) / w) * 0.08);
    L.shctx.filter = `grayscale(1) blur(${blur.toFixed(1)}px)`;
    L.shctx.drawImage(frame, 0, 0, L.sw, L.sh);
    L.shctx.filter = 'none';

    if (L.frames++ % LIGHT_STATS_EVERY !== 0 && L.stats) return;

    // Average shading across the chest: the soft-light pass is centred on
    // it, so it only adds the variation, not the overall level.
    const sd = L.shctx.getImageData(0, 0, L.sw, L.sh).data;
    let sum = 0;
    let n = 0;
    for (let b = 0.1; b <= 0.8; b += 0.1) {
      for (let a = -0.4; a <= 0.4; a += 0.1) {
        const p = tf.at(a, b);
        const x = Math.round((p.x * L.sw) / w);
        const y = Math.round((p.y * L.sh) / h);
        if (x < 0 || y < 0 || x >= L.sw || y >= L.sh) continue;
        sum += sd[(y * L.sw + x) * 4] / 255;
        n++;
      }
    }

    // Whole-picture lightness, colourfulness, contrast and colour cast.
    const sw = L.stat.width;
    const sh = L.stat.height;
    L.stctx.drawImage(frame, 0, 0, sw, sh);
    const d = L.stctx.getImageData(0, 0, sw, sh).data;
    let R = 0;
    let Gs = 0;
    let B = 0;
    let Y = 0;
    let Y2 = 0;
    let S = 0;
    const N = sw * sh;
    for (let i = 0; i < d.length; i += 4) {
      const r = d[i] / 255;
      const g = d[i + 1] / 255;
      const b = d[i + 2] / 255;
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const mx = Math.max(r, g, b);
      R += r;
      Gs += g;
      B += b;
      Y += y;
      Y2 += y * y;
      S += mx > 0.04 ? (mx - Math.min(r, g, b)) / mx : 0;
    }
    const now = {
      y: Y / N,
      sd: Math.sqrt(Math.max(0, Y2 / N - (Y / N) ** 2)),
      sat: S / N,
      rgb: [R / N, Gs / N, B / N],
      torsoY: n ? sum / n : 0.5
    };
    // Ease toward new measurements so a flicker in the room doesn't flicker
    // the shirt.
    const prev = L.stats;
    const mix = (p, q) => (prev ? p * 0.7 + q * 0.3 : q);
    L.stats = {
      y: mix(prev && prev.y, now.y),
      sd: mix(prev && prev.sd, now.sd),
      sat: mix(prev && prev.sat, now.sat),
      rgb: now.rgb.map((v, i) => mix(prev && prev.rgb[i], v)),
      torsoY: mix(prev && prev.torsoY, now.torsoY)
    };
  }

  // Draws `draw(layerCtx)` onto `ctx`, lit to match the room.
  function withLight(ctx, state, w, h, draw) {
    const k = lightAmt();
    const L = state.light;
    if (k <= 0.01 || !L || !L.stats || L.w !== w || L.h !== h) {
      ctx.save();
      draw(ctx);
      ctx.restore();
      return;
    }
    const st = L.stats;
    const A = L.actx;
    A.clearRect(0, 0, w, h);
    A.save();
    draw(A);
    A.restore();

    const Bc = L.bctx;
    Bc.globalCompositeOperation = 'copy';
    Bc.globalAlpha = 1;
    Bc.drawImage(L.a, 0, 0);
    // Shading, centred on the chest's average so mid-grey = no change.
    Bc.globalCompositeOperation = 'soft-light';
    // Contrast exaggerates the light/shadow differences around that grey;
    // a dark shirt shows them far less than skin does otherwise.
    Bc.globalAlpha = k;
    Bc.filter = `brightness(${(0.5 / Math.max(0.08, st.torsoY)).toFixed(3)}) contrast(2.2)`;
    Bc.imageSmoothingQuality = 'high';
    Bc.drawImage(L.shade, 0, 0, w, h);
    Bc.filter = 'none';
    // Colour cast, normalised so only the tint matters, not the level, and
    // kept faint: the average colour is mostly the background's (a green
    // park isn't green light).
    const mx = Math.max(...st.rgb, 0.01);
    const cast = st.rgb.map((v) => Math.round(255 * (1 - 0.3 * (1 - Math.min(1, v / mx)))));
    Bc.globalCompositeOperation = 'multiply';
    Bc.globalAlpha = 0.5 * k;
    Bc.fillStyle = `rgb(${cast.join(',')})`;
    Bc.fillRect(0, 0, w, h);
    Bc.globalAlpha = 1;
    Bc.globalCompositeOperation = 'destination-in';
    Bc.drawImage(L.a, 0, 0);
    Bc.globalCompositeOperation = 'source-over';

    // Grade toward the picture: a typical well-lit webcam frame (mean
    // lightness ~0.45, saturation ~0.3, contrast ~0.2) leaves it unchanged.
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const toward = (t) => 1 + k * (t - 1);
    const bright = toward(clamp(Math.pow(st.y / 0.45, 0.7), 0.5, 1.25));
    const sat = toward(clamp(Math.pow(st.sat / 0.3, 0.6), 0.45, 1.15));
    const con = toward(clamp(Math.pow(st.sd / 0.2, 0.5), 0.7, 1.1));
    ctx.save();
    ctx.filter = `brightness(${bright.toFixed(3)}) saturate(${sat.toFixed(3)}) contrast(${con.toFixed(3)})`;
    ctx.drawImage(L.b, 0, 0);
    ctx.restore();
  }

  // ---------- topo cover ----------
  // A rainbow heat-map bodysuit over your body. Where you are comes from three
  // sources, combined at low resolution every frame:
  // - MediaPipe's person mask (from the detector, about 12 a second);
  // - a learned background: webcams rarely move and rooms are mostly still,
  //   so near your pose, anything that differs from the background is you.
  //   Being close to the camera, you move far more in the picture than
  //   anything behind you, so this keeps up with fast movement between masks;
  // - the T-shirt shape from the pose, always covered whatever the other two
  //   say.
  // Face, hair and raised hands stay visible; the suit stops below the chin.
  // Inside, a skeleton placed from the pose shapes an estimate of the body's
  // surface (see bodySurface), and a model of where bodies run warm turns
  // that into a banded rainbow heat map (see shadeRainbow).
  const TOPO_W = 160;
  const smoothstep = (e0, e1, x) => {
    const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
    return t * t * (3 - 2 * t);
  };

  function topoBuffers(state, w, h) {
    const lw = TOPO_W;
    const lh = Math.max(1, Math.round((TOPO_W * h) / w));
    let T = state.topo;
    if (T && T.lw === lw && T.lh === lh) return T;
    const make = (cw, ch, opts) => {
      const c = new OffscreenCanvas(cw, ch);
      return [c, c.getContext('2d', opts)];
    };
    const [small, sctx] = make(lw, lh, { willReadFrequently: true });
    const [region, rctx] = make(lw, lh, { willReadFrequently: true });
    const [img, ictx] = make(lw, lh);
    const n = lw * lh;
    T = state.topo = {
      lw,
      lh,
      small,
      sctx,
      region,
      rctx,
      img,
      ictx,
      image: ictx.createImageData(lw, lh),
      bg: new Float32Array(n * 3),
      bgSeen: new Uint8Array(n),
      mask: new Float32Array(n),
      dist: new Float32Array(n),
      height: new Float32Array(n),
      maskImg: new OffscreenCanvas(lw, lh),
      layer: null
    };
    T.mctx = T.maskImg.getContext('2d');
    T.maskData = T.mctx.createImageData(lw, lh);
    return T;
  }

  function drawTopo(ctx, frame, tf, state, w, h, now) {
    const T = topoBuffers(state, w, h);
    const { lw, lh, mask, bg, bgSeen } = T;
    const N = lw * lh;
    const sx = lw / w;
    const sy = lh / h;

    // Pose regions. Alpha 255: always covered (the T-shirt). Alpha ~110:
    // near you, where the person mask and background model may add more.
    const r = T.rctx;
    r.setTransform(1, 0, 0, 1, 0, 0);
    r.clearRect(0, 0, lw, lh);
    r.setTransform(sx, 0, 0, sy, 0, 0);
    r.globalAlpha = 0.43;
    r.fillStyle = r.strokeStyle = '#fff';
    r.lineCap = r.lineJoin = 'round';
    r.lineWidth = tf.W * 0.7;
    for (const side of [1, -1]) {
      const sh = side > 0 ? tf.ls : tf.rs;
      const arm = G.arm(state.view, w, h, side);
      const el = arm.elbow || (side > 0 ? tf.le : tf.re);
      r.beginPath();
      r.moveTo(sh.x, sh.y);
      r.lineTo(el.x, el.y);
      if (arm.elbow && arm.wrist) r.lineTo(arm.wrist.x, arm.wrist.y);
      r.stroke();
    }
    const n = neckOf(tf);
    const hem = hemOf(tf) + 0.4;
    poly(r, [tf.at(-0.9, n - 0.1), tf.at(0.9, n - 0.1), tf.at(0.9, hem), tf.at(-0.9, hem)]);
    r.fill();
    // Hands stay uncovered (unless in front of the chest, below).
    r.globalAlpha = 1;
    r.globalCompositeOperation = 'destination-out';
    for (const side of [1, -1]) {
      const arm = G.arm(state.view, w, h, side);
      if (!arm.wrist) continue;
      const wr = arm.wrist;
      const from = arm.elbow || (side > 0 ? tf.le : tf.re);
      let tip;
      let rad = tf.W * 0.1;
      if (arm.hand.length) {
        let cx = wr.x;
        let cy = wr.y;
        for (const p of arm.hand) {
          cx += p.x;
          cy += p.y;
          rad = Math.max(rad, Math.hypot(p.x - wr.x, p.y - wr.y) * 0.8);
        }
        cx /= arm.hand.length + 1;
        cy /= arm.hand.length + 1;
        tip = { x: wr.x + (cx - wr.x) * 2.2, y: wr.y + (cy - wr.y) * 2.2 };
      } else {
        const len = Math.hypot(wr.x - from.x, wr.y - from.y) || 1;
        tip = { x: wr.x + ((wr.x - from.x) / len) * tf.W * 0.25, y: wr.y + ((wr.y - from.y) / len) * tf.W * 0.25 };
      }
      r.lineWidth = rad * 2;
      r.beginPath();
      r.moveTo(wr.x, wr.y);
      r.lineTo(tip.x, tip.y);
      r.stroke();
    }
    r.globalCompositeOperation = 'source-over';
    // The always-covered core: chest and upper belly, kept inside the body's
    // own outline so the shape still comes from you, not from a template.
    r.globalAlpha = 1;
    bodyPath(r, tf, [
      ['M', -0.2, n + 0.02],
      ['Q', 0, n + 0.2, 0.2, n + 0.02],
      ['L', 0.42, 0.05],
      ['L', 0.4, 0.95],
      ['L', -0.4, 0.95],
      ['L', -0.42, 0.05]
    ]);
    r.fill();
    const reg = r.getImageData(0, 0, lw, lh).data;

    T.sctx.drawImage(frame, 0, 0, lw, lh);
    const px = T.sctx.getImageData(0, 0, lw, lh).data;

    const pm = state.personMask && now - state.personMask.at < 700 ? state.personMask : null;
    const k = 0.35 * smoothAmt();
    // The suit's neck stops below the chin, and never reaches the face
    // (also when the head is turned, so the face sits off-centre).
    const headB = tf.neckB + (settings.necklineOffset || 0) + 0.04;
    const face = [0, 9, 10]
      .map((k) => state.view[k])
      .filter((l) => l && (l.visibility ?? 1) > 0.5)
      .map((l) => ({ x: l.x * w, y: l.y * h }));
    const faceR2 = (tf.W * 0.3) ** 2;
    for (let y = 0; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        const i = y * lw + x;
        const regA = reg[i * 4 + 3];
        const must = regA > 200;
        const near = regA > 60;
        let target = 0;
        if (must) target = 1;
        else if (near) {
          // Face and hair stay visible.
          const dx = (x + 0.5) / sx - tf.mid.x;
          const dy = (y + 0.5) / sy - tf.mid.y;
          const a = (dx * tf.u.x + dy * tf.u.y) / tf.W;
          const b = (dx * tf.d.x + dy * tf.d.y) / tf.W;
          const X = (x + 0.5) / sx;
          const Y = (y + 0.5) / sy;
          const onFace = face.some((p) => (X - p.x) ** 2 + (Y - p.y) ** 2 < faceR2);
          if (!(b < headB && Math.abs(a) < 0.33) && !onFace) {
            const pv = pm ? pm.data[Math.floor((y * pm.h) / lh) * pm.w + Math.floor((x * pm.w) / lw)] / 255 : 0;
            let fg = 0;
            if (bgSeen[i] >= 8) {
              const diff =
                (Math.abs(px[i * 4] - bg[i * 3]) + Math.abs(px[i * 4 + 1] - bg[i * 3 + 1]) + Math.abs(px[i * 4 + 2] - bg[i * 3 + 2])) /
                (3 * 255);
              fg = smoothstep(0.07, 0.16, diff);
            }
            target = Math.max(pv, fg * 0.9);
          }
        }
        // Learn the background wherever you clearly aren't.
        if (target < 0.2 && (!pm || !near || (pm.data[Math.floor((y * pm.h) / lh) * pm.w + Math.floor((x * pm.w) / lw)] < 60))) {
          if (bgSeen[i] === 0) {
            bg[i * 3] = px[i * 4];
            bg[i * 3 + 1] = px[i * 4 + 1];
            bg[i * 3 + 2] = px[i * 4 + 2];
          } else {
            bg[i * 3] += (px[i * 4] - bg[i * 3]) * 0.05;
            bg[i * 3 + 1] += (px[i * 4 + 1] - bg[i * 3 + 1]) * 0.05;
            bg[i * 3 + 2] += (px[i * 4 + 2] - bg[i * 3 + 2]) * 0.05;
          }
          if (bgSeen[i] < 255) bgSeen[i]++;
        }
        mask[i] = mask[i] * k + target * (1 - k);
      }
    }

    const sk = skeleton(tf, state.view, w, h, n);
    const height = bodySurface(T, tf, sk, sx, sy);
    const heat = shadeRainbow(T, tf, sk, height, sx, sy);

    // Full-resolution layer: lit suit, contour lines, panel seams, then cut
    // to the body.
    if (!T.layer || T.layer.width !== w || T.layer.height !== h) {
      T.layer = new OffscreenCanvas(w, h);
      T.lctx = T.layer.getContext('2d');
    }
    const L = T.lctx;
    L.globalCompositeOperation = 'copy';
    L.imageSmoothingEnabled = true;
    L.imageSmoothingQuality = 'high';
    L.drawImage(T.img, 0, 0, w, h);
    L.globalCompositeOperation = 'source-over';
    // Thin light lines along the band edges.
    L.save();
    L.scale(1 / sx, 1 / sy);
    L.translate(0.5, 0.5);
    L.lineWidth = Math.max(1, tf.W * 0.003) * sx;
    L.strokeStyle = 'rgba(255,255,255,0.3)';
    L.beginPath();
    for (let lv = 1; lv < RAINBOW_BANDS; lv++) contourPath(L, heat, lw, lh, lv / RAINBOW_BANDS);
    L.stroke();
    L.restore();

    // Cut everything to the body.
    const md = T.maskData.data;
    for (let i = 0; i < N; i++) md[i * 4 + 3] = 255 * smoothstep(0.35, 0.6, mask[i]);
    T.mctx.putImageData(T.maskData, 0, 0);
    L.globalCompositeOperation = 'destination-in';
    L.drawImage(T.maskImg, 0, 0, w, h);
    L.globalCompositeOperation = 'source-over';
    ctx.drawImage(T.layer, 0, 0);
  }

  // Distance (in pixels) from each inside pixel to the nearest outside one;
  // the picture's border doesn't count as outside (you continue past it).
  function chamfer(inside, dist, lw, lh) {
    const N = lw * lh;
    for (let i = 0; i < N; i++) dist[i] = inside[i] > 0.5 ? 1e6 : 0;
    const D = 1.4142;
    for (let y = 0; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        const i = y * lw + x;
        if (!dist[i]) continue;
        let d = dist[i];
        if (x > 0) d = Math.min(d, dist[i - 1] + 1);
        if (y > 0) {
          d = Math.min(d, dist[i - lw] + 1);
          if (x > 0) d = Math.min(d, dist[i - lw - 1] + D);
          if (x < lw - 1) d = Math.min(d, dist[i - lw + 1] + D);
        }
        dist[i] = d;
      }
    }
    for (let y = lh - 1; y >= 0; y--) {
      for (let x = lw - 1; x >= 0; x--) {
        const i = y * lw + x;
        if (!dist[i]) continue;
        let d = dist[i];
        if (x < lw - 1) d = Math.min(d, dist[i + 1] + 1);
        if (y < lh - 1) {
          d = Math.min(d, dist[i + lw] + 1);
          if (x < lw - 1) d = Math.min(d, dist[i + lw + 1] + D);
          if (x > 0) d = Math.min(d, dist[i + lw - 1] + D);
        }
        dist[i] = d;
      }
    }
  }

  // A rough skeleton in pixels, from the pose. The jugular notch (the dip at
  // the base of the neck where the collarbones meet) sits a little below the
  // neck base, about level with the shoulder joints; the collarbones run out
  // from it in a shallow S, rising slightly to the top of each shoulder; the
  // ribs start just under them and wrap out and down.
  function skeleton(tf, lms, w, h, n) {
    const notchB = Math.max(-0.1, Math.min(0.08, n + 0.17));
    const at = (a, b) => tf.at(a, b);
    const sk = { notchB, notch: at(0, notchB), clavicles: [], ribs: [], arms: [], pecB: Math.max(notchB + 0.2, Math.min(0.42, settings.nippleHeight - 0.06)) };
    for (const s of [1, -1]) {
      const pts = [];
      for (let j = 0; j <= 6; j++) {
        const f = j / 6;
        const a = s * (0.035 + f * 0.45);
        // Shallow S: dips just past the notch, then rises to the shoulder.
        const b = notchB - 0.01 - 0.07 * f + 0.025 * Math.sin(f * Math.PI * 1.6);
        pts.push(at(a, b));
      }
      sk.clavicles.push(pts);
    }
    for (let k = 0; k < 10; k++) {
      const b0 = notchB + 0.07 + k * 0.085;
      const reach = Math.min(0.44, 0.2 + k * 0.05); // upper ribs are short
      for (const s of [1, -1]) {
        const pts = [];
        for (let j = 0; j <= 5; j++) {
          const f = j / 5;
          pts.push(at(s * (0.04 + f * reach), b0 + (0.1 + k * 0.012) * f ** 1.5));
        }
        sk.ribs.push({ pts, k });
      }
    }
    for (const side of [1, -1]) {
      const sh = side > 0 ? tf.ls : tf.rs;
      const arm = G.arm(lms, w, h, side);
      const el = arm.elbow || (side > 0 ? tf.le : tf.re);
      sk.arms.push({ sh, el, wr: arm.elbow && arm.wrist ? arm.wrist : null, sure: arm.elbow ? 1 : 0.5 });
    }
    return sk;
  }

  // Segments with a soft profile, evaluated only within 3 sigma.
  function ridgeField(segs) {
    for (const g of segs) {
      const r = g.s * 3;
      g.vx = g.q.x - g.p.x;
      g.vy = g.q.y - g.p.y;
      g.l2 = g.vx * g.vx + g.vy * g.vy || 1;
      g.inv = 1 / (2 * g.s * g.s);
      g.r2 = r * r;
      g.x0 = Math.min(g.p.x, g.q.x) - r;
      g.x1 = Math.max(g.p.x, g.q.x) + r;
      g.y0 = Math.min(g.p.y, g.q.y) - r;
      g.y1 = Math.max(g.p.y, g.q.y) + r;
    }
    return (X, Y, row) => {
      let sum = 0;
      for (const g of row) {
        if (X < g.x0 || X > g.x1) continue;
        const t = Math.max(0, Math.min(1, ((X - g.p.x) * g.vx + (Y - g.p.y) * g.vy) / g.l2));
        const ex = X - (g.p.x + g.vx * t);
        const ey = Y - (g.p.y + g.vy * t);
        const d2 = ex * ex + ey * ey;
        if (d2 < g.r2) {
          const v = g.k * Math.exp(-d2 * g.inv);
          if (Math.abs(v) > Math.abs(sum)) sum = v;
        }
      }
      return sum;
    };
  }

  // The body's surface height (0 at the outline, about 1 on top), from:
  // - roundness: limbs and torso are roughly cylinders, so the surface rises
  //   steeply from the outline and levels off about an arm's radius in;
  // - muscle: pecs, shoulder caps and the belly as soft swellings;
  // - bone: collarbone and rib ridges, a groove down the sternum and the
  //   dip of the jugular notch, from the skeleton.
  // Smoothed over time so the contour lines hold still.
  function bodySurface(T, tf, sk, sx, sy) {
    const { lw, lh, mask, dist, height } = T;
    chamfer(mask, dist, lw, lh);
    const W = tf.W;
    const segs = [];
    const line = (pts, sigma, k) => {
      for (let j = 1; j < pts.length; j++) segs.push({ p: pts[j - 1], q: pts[j], s: sigma * W, k });
    };
    for (const c of sk.clavicles) line(c, 0.025, 0.22);
    for (const r of sk.ribs) line(r.pts, 0.02, 0.04 - r.k * 0.002);
    line([sk.notch, tf.at(0, 0.62)], 0.03, -0.1); // sternum groove
    const ridge = ridgeField(segs);
    const rows = [];
    for (let y = 0; y < lh; y++) {
      const Y = (y + 0.5) / sy;
      rows.push(segs.filter((g) => Y >= g.y0 && Y <= g.y1));
    }
    const g2 = (a, b, ca, cb, sa, sb) => Math.exp(-(((a - ca) / sa) ** 2 + ((b - cb) / sb) ** 2) / 2);
    const radius = Math.max(1, W * sx * 0.2);
    for (let y = 0; y < lh; y++) {
      const Y = (y + 0.5) / sy;
      for (let x = 0; x < lw; x++) {
        const i = y * lw + x;
        if (mask[i] <= 0.5) {
          height[i] *= 0.5;
          continue;
        }
        const t = Math.min(1, dist[i] / radius);
        const round = Math.sqrt(1 - (1 - t) * (1 - t));
        const X = (x + 0.5) / sx;
        const dx = X - tf.mid.x;
        const dy = Y - tf.mid.y;
        const a = (dx * tf.u.x + dy * tf.u.y) / W;
        const b = (dx * tf.d.x + dy * tf.d.y) / W;
        const muscle =
          0.25 * (g2(a, b, 0.2, sk.pecB, 0.14, 0.12) + g2(a, b, -0.2, sk.pecB, 0.14, 0.12)) +
          0.2 * (g2(a, b, 0.5, 0.0, 0.1, 0.12) + g2(a, b, -0.5, 0.0, 0.1, 0.12)) +
          0.12 * g2(a, b, 0, 0.9, 0.22, 0.25) +
          0.07 * (g2(a, b, 0.075, 0.62, 0.055, 0.06) + g2(a, b, -0.075, 0.62, 0.055, 0.06)) +
          0.07 * (g2(a, b, 0.075, 0.78, 0.055, 0.06) + g2(a, b, -0.075, 0.78, 0.055, 0.06)) +
          0.07 * (g2(a, b, 0.075, 0.94, 0.055, 0.06) + g2(a, b, -0.075, 0.94, 0.055, 0.06)) -
          0.3 * g2(a, b, 0, sk.notchB, 0.05, 0.04);
        const v = round * (0.72 + muscle + ridge(X, Y, rows[y]));
        height[i] = height[i] * 0.6 + Math.max(0, v) * 0.4;
      }
    }
    return height;
  }

  // Banded rainbow palette, cool to hot: deep blue, violet, magenta, pink,
  // orange, yellow, green.
  const RAINBOW = [
    [0, 30, 40, 170],
    [0.16, 50, 100, 255],
    [0.32, 150, 60, 235],
    [0.48, 240, 60, 200],
    [0.62, 255, 80, 120],
    [0.76, 255, 160, 40],
    [0.9, 245, 240, 60],
    [1, 90, 235, 110]
  ];
  const RAINBOW_BANDS = 9;

  // Body heat (0-1) as a thermal camera would roughly see it, then coloured
  // in bands and lightly lit from the surface; written into T.img. Warm:
  // throat, the middle of the chest, armpits, inner elbows, belly. Cool:
  // edges that turn away from the camera, shoulder tops, forearms. The
  // muscle and bone shape of the surface ripples the bands (pecs, ribs, abs).
  function shadeRainbow(T, tf, sk, height, sx, sy) {
    const { lw, lh, mask, dist } = T;
    const N = lw * lh;
    if (!T.heat || T.heat.length !== N) T.heat = new Float32Array(N);
    if (!T.smooth || T.smooth.length !== N) T.smooth = new Float32Array(N);
    const heat = T.heat;
    const hs = T.smooth;
    for (let y = 0; y < lh; y++) {
      for (let x = 0; x < lw; x++) {
        let sum = 0;
        let cnt = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            const yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= lw || yy >= lh) continue;
            sum += height[yy * lw + xx];
            cnt++;
          }
        }
        hs[y * lw + x] = sum / cnt;
      }
    }
    const W = tf.W;
    const radius = Math.max(1, W * sx * 0.2);
    const g2 = (a, b, ca, cb, sa, sb) => Math.exp(-(((a - ca) / sa) ** 2 + ((b - cb) / sb) ** 2) / 2);
    const elbows = sk.arms.filter((m) => m.sure === 1).map((m) => m.el);
    const relief = W * sx * 0.3;
    let lx = -0.45;
    let ly = -0.6;
    let lz = 0.66;
    const ll = Math.hypot(lx, ly, lz);
    lx /= ll;
    ly /= ll;
    lz /= ll;
    const data = T.image.data;
    for (let y = 0; y < lh; y++) {
      const Y = (y + 0.5) / sy;
      for (let x = 0; x < lw; x++) {
        const i = y * lw + x;
        if (mask[i] <= 0.3) {
          heat[i] = 0;
          data[i * 4 + 3] = 0;
          continue;
        }
        const X = (x + 0.5) / sx;
        const dx = X - tf.mid.x;
        const dy = Y - tf.mid.y;
        const a = (dx * tf.u.x + dy * tf.u.y) / W;
        const b = (dx * tf.d.x + dy * tf.d.y) / W;
        const t = Math.min(1, dist[i] / radius);
        const round = Math.sqrt(1 - (1 - t) * (1 - t));
        const detail = height[i] - 0.72 * round;
        const warm =
          0.35 * g2(a, b, 0, sk.notchB - 0.06, 0.12, 0.12) +
          0.3 * g2(a, b, 0, sk.pecB + 0.05, 0.1, 0.28) +
          0.35 * (g2(a, b, 0.4, sk.notchB + 0.25, 0.07, 0.1) + g2(a, b, -0.4, sk.notchB + 0.25, 0.07, 0.1)) +
          0.15 * g2(a, b, 0, 0.8, 0.22, 0.22);
        let elbow = 0;
        for (const e of elbows) elbow = Math.max(elbow, Math.exp(-(((X - e.x) ** 2 + (Y - e.y) ** 2) / (W * W * 0.012))));
        const dSh = Math.min(Math.hypot(X - tf.ls.x, Y - tf.ls.y), Math.hypot(X - tf.rs.x, Y - tf.rs.y)) / W;
        const armness = smoothstep(0.42, 0.56, Math.abs(a)) * (b < 0.9 ? 1 : 0.4);
        const cool = 0.3 * armness * Math.min(1, dSh / 1.3) + 0.12 * g2(a, b, 0.5, -0.05, 0.08, 0.08) + 0.12 * g2(a, b, -0.5, -0.05, 0.08, 0.08);
        const v = Math.max(0, Math.min(1, 0.18 + 0.45 * round + warm + 0.15 * elbow + 1.3 * detail - cool));
        heat[i] = v;

        // Bands with soft edges.
        const q = v * RAINBOW_BANDS;
        const band = Math.min(1, (Math.floor(q) + smoothstep(0.78, 1, q - Math.floor(q))) / RAINBOW_BANDS);
        let j = 1;
        while (j < RAINBOW.length - 1 && band > RAINBOW[j][0]) j++;
        const [v0, r0, g0, b0] = RAINBOW[j - 1];
        const [v1, r1, gg1, b1] = RAINBOW[j];
        const f = Math.max(0, Math.min(1, (band - v0) / (v1 - v0)));

        // Light: soft diffuse and a little sheen.
        const hx = (hs[y * lw + Math.min(lw - 1, x + 1)] - hs[y * lw + Math.max(0, x - 1)]) / 2;
        const hy = (hs[Math.min(lh - 1, y + 1) * lw + x] - hs[Math.max(0, y - 1) * lw + x]) / 2;
        let nx = -hx * relief;
        let ny = -hy * relief;
        let nz = 1;
        const nl = Math.hypot(nx, ny, nz);
        nx /= nl;
        ny /= nl;
        nz /= nl;
        const ndl = nx * lx + ny * ly + nz * lz;
        const lit = 0.78 + 0.27 * Math.max(0, ndl);
        const sheen = 60 * Math.pow(Math.max(0, 2 * ndl * nz - lz), 20);
        data[i * 4] = Math.min(255, (r0 + (r1 - r0) * f) * lit + sheen);
        data[i * 4 + 1] = Math.min(255, (g0 + (gg1 - g0) * f) * lit + sheen);
        data[i * 4 + 2] = Math.min(255, (b0 + (b1 - b0) * f) * lit + sheen);
        data[i * 4 + 3] = 255 * smoothstep(0.35, 0.6, mask[i]);
      }
    }
    T.ictx.putImageData(T.image, 0, 0);
    return heat;
  }

  const NIPPLE_MODES = new Set(['stars', 'hearts', 'emoji', 'bar']);
  const NIP_LOST_MS = 1000;

  // Pasties never vanish: if the pose drops out (say you lean so your chest
  // leaves the picture), they stay where they last were until it's back.
  function drawCover(ctx, frame, state, w, h) {
    let tf = G.torsoFrame(state.view, w, h);
    if (NIPPLE_MODES.has(settings.mode)) {
      if (tf) state.lastTf = tf;
      else tf = state.lastTf;
    }
    if (!tf) return false;
    if (settings.mode === 'topo') {
      drawTopo(ctx, frame, tf, state, w, h, performance.now());
      return true;
    }
    if (GARMENTS.has(settings.mode)) {
      drawGarment(ctx, frame, tf, state, w, h);
      return true;
    }
    const pts = nipplePoints(tf, state.nip);
    withLight(ctx, state, w, h, (c) => {
      if (settings.mode === 'bar') drawBar(c, tf, pts);
      else drawPasties(c, tf, pts, settings.mode, settings.shirtColor);
    });
    return true;
  }

  function drawBlur(ctx, frame, w, h, lms) {
    let top = h * 0.35;
    if (lms) {
      const tf = G.torsoFrame(lms, w, h);
      if (tf) top = Math.max(0, Math.min(tf.ls.y, tf.rs.y) - tf.W * 0.1);
    }
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, top, w, h - top);
    ctx.clip();
    ctx.filter = `blur(${Math.max(8, Math.round(w / 25))}px)`;
    ctx.drawImage(frame, 0, 0, w, h);
    ctx.restore();
  }

  function drawDebug(ctx, state, w, h, label) {
    ctx.save();
    if (state.view) {
      ctx.fillStyle = '#0f0';
      for (const l of state.view) ctx.fillRect(l.x * w - 2, l.y * h - 2, 4, 4);
      const tf = G.torsoFrame(state.view, w, h);
      if (tf) {
        ctx.strokeStyle = '#ff0';
        ctx.lineWidth = 2;
        poly(ctx, [tf.at(-0.36, 0.05), tf.at(0.36, 0.05), tf.at(0.36, 0.65), tf.at(-0.36, 0.65)]);
        ctx.stroke();
        for (const p of nipplePoints(tf, state.nip)) {
          ctx.fillStyle = p.found ? '#f0f' : '#0ff';
          ctx.fillRect(p.x - 4, p.y - 4, 8, 8);
        }
      }
    }
    ctx.font = `${Math.round(h / 22)}px sans-serif`;
    ctx.fillStyle = 'rgba(0,0,0,.6)';
    ctx.fillRect(0, 0, w, h / 14);
    ctx.fillStyle = '#fff';
    ctx.fillText(label, 8, h / 20);
    ctx.restore();
  }

  // Lost: no fresh pose, no usable shoulders, or a nipple not seen for a
  // second (its pasty is held where it last was).
  function nipplesLost(state, poseFresh, w, h, now) {
    if (!poseFresh || !G.torsoFrame(state.view, w, h)) return true;
    return state.nip.some((n) => n && now - n.at > NIP_LOST_MS);
  }

  function drawLostNote(ctx, w, h) {
    const size = Math.max(11, Math.round(h / 34));
    ctx.save();
    ctx.font = `${size}px sans-serif`;
    const text = 'Nipple location lost';
    const tw = ctx.measureText(text).width;
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    ctx.fillRect(w - tw - size * 1.4, size * 0.5, tw + size, size * 1.6);
    ctx.fillStyle = '#fff';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, w - tw - size * 0.9, size * 1.3);
    ctx.restore();
  }

  // ---------- frame pipeline ----------

  function processFrame(frame, state) {
    if (!settings.enabled) {
      reportStatus({ state: 'off' });
      return frame;
    }
    const now = performance.now();
    if (!state.size || state.size.w !== frame.displayWidth || state.size.h !== frame.displayHeight) {
      state.size = { w: frame.displayWidth, h: frame.displayHeight };
      state.nip = [null, null];
    }
    maybeDetect(frame, state, now);

    updateView(state, now);
    const poseFresh = state.lms !== null && now - state.lmsAt < POSE_STALE_MS;
    const wantCover = settings.trigger === 'always' || state.covered;
    const holdPasties = NIPPLE_MODES.has(settings.mode) && !!state.lastTf;
    const cover = (poseFresh || holdPasties) && wantCover;
    const blur = !cover && wantCover && settings.fallbackBlur && state.lms !== null;

    let statusState;
    if (detectorError) statusState = 'error';
    else if (!state.detectorReady) statusState = 'loading';
    else if (cover) statusState = 'covering';
    else if (blur) statusState = 'blurring';
    else if (!poseFresh) statusState = 'noPerson';
    else statusState = 'clothed';
    if (calibNote && now > calibNote.until) calibNote = null;
    const note = panel ? 'Calibrating: click on your nipples in the panel.' : calibNote && calibNote.text;
    reportStatus({ state: statusState, skin: state.skin, message: [detectorError, note].filter(Boolean).join(' ') || undefined });

    renderPanel(frame, state, frame.displayWidth, frame.displayHeight, now);
    if (!cover && !blur && !settings.debug) return frame;

    const w = frame.displayWidth;
    const h = frame.displayHeight;
    if (!state.canvas || state.canvas.width !== w || state.canvas.height !== h) {
      state.canvas = new OffscreenCanvas(w, h);
      state.ctx = state.canvas.getContext('2d', { alpha: false });
    }
    const ctx = state.ctx;
    ctx.drawImage(frame, 0, 0, w, h);
    if (blur) drawBlur(ctx, frame, w, h, state.lms);
    if (cover) measureLight(state, frame, w, h);
    if (cover && !drawCover(ctx, frame, state, w, h) && settings.fallbackBlur) drawBlur(ctx, frame, w, h, state.lms);
    if (cover && NIPPLE_MODES.has(settings.mode) && nipplesLost(state, poseFresh, w, h, now)) drawLostNote(ctx, w, h);
    if (settings.debug) {
      const skin = state.skin == null ? '–' : `${Math.round(state.skin * 100)}%`;
      drawDebug(ctx, state, w, h, `meet-shirt ${statusState} skin=${skin}`);
    }
    const out = new VideoFrame(state.canvas, {
      timestamp: frame.timestamp,
      duration: frame.duration ?? undefined,
      alpha: 'discard'
    });
    frame.close();
    return out;
  }

  function wrapVideoTrack(source) {
    const processor = new MediaStreamTrackProcessor({ track: source });
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    const state = newState();

    const transformer = new TransformStream({
      transform(frame, controller) {
        let out = frame;
        try {
          out = processFrame(frame, state);
        } catch (err) {
          reportError('frame processing failed; passing frame through', err);
        }
        controller.enqueue(out);
      }
    });
    processor.readable
      .pipeThrough(transformer)
      .pipeTo(generator.writable)
      .catch((err) => console.warn('[meet-shirt] pipeline ended', err));

    // Meet inspects, reconfigures and clones the track it gets back. Forward
    // those calls to the real camera, and only release the camera once every
    // clone has been stopped.
    let live = 0;
    const handles = new Set();
    const decorate = (t) => {
      live++;
      handles.add(t);
      const nativeStop = t.stop.bind(t);
      const nativeClone = t.clone.bind(t);
      let stopped = false;
      t.stop = () => {
        if (stopped) return;
        stopped = true;
        nativeStop();
        handles.delete(t);
        if (--live === 0) source.stop();
      };
      t.clone = () => decorate(nativeClone());
      t.getSettings = () => source.getSettings();
      t.getCapabilities = () => source.getCapabilities();
      t.getConstraints = () => source.getConstraints();
      t.applyConstraints = (c) => source.applyConstraints(c);
      Object.defineProperty(t, 'label', { get: () => source.label });
      t.__meetShirtNativeStop = nativeStop;
      return t;
    };
    source.addEventListener('ended', () => {
      for (const t of handles) {
        t.__meetShirtNativeStop();
        t.dispatchEvent(new Event('ended'));
      }
      handles.clear();
    });
    return decorate(generator);
  }

  const nativeGetUserMedia = md.getUserMedia.bind(md);
  md.getUserMedia = async function getUserMedia(constraints) {
    const stream = await nativeGetUserMedia(constraints);
    if (!constraints || !constraints.video || stream.getVideoTracks().length === 0) return stream;
    if (!supported) {
      reportStatus({ state: 'unsupported' });
      return stream;
    }
    try {
      reportStatus({ state: 'loading' });
      const tracks = stream.getTracks().map((t) => (t.kind === 'video' ? wrapVideoTrack(t) : t));
      return new MediaStream(tracks);
    } catch (err) {
      console.warn('[meet-shirt] could not wrap camera; using it unchanged', err);
      return stream;
    }
  };
})();
