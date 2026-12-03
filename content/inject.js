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

  let settings = {
    enabled: true,
    mode: 'shirt',
    shirtColor: '#2f5d8a',
    trigger: 'auto',
    sensitivity: 50,
    fallbackBlur: true,
    debug: false
  };
  let detector = null;
  let detectorError = null;
  const pending = new Map();
  let nextId = 1;

  const DETECT_INTERVAL_MS = 80;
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
    if (msg.source !== 'meet-shirt-detector' || !detector || event.origin !== detector.origin) return;
    if (event.source !== detectorWindow()) return;
    if (msg.type === 'error') {
      detectorError = msg.message;
    } else if (msg.type === 'result') {
      const cb = pending.get(msg.id);
      pending.delete(msg.id);
      if (cb) cb(msg);
    }
  });
  window.postMessage({ source: 'meet-shirt-page', type: 'hello' }, location.origin);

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
      nip: [null, null],
      skin: null,
      covered: false,
      detectorReady: false,
      canvas: null,
      ctx: null
    };
  }

  function smooth(prev, next) {
    if (!prev) return next;
    return next.map((p, i) => {
      const q = prev[i];
      // Light smoothing: enough to stop jitter, not enough to lag behind motion.
      return {
        x: q.x * 0.35 + p.x * 0.65,
        y: q.y * 0.35 + p.y * 0.65,
        z: (q.z ?? 0) * 0.6 + (p.z ?? 0) * 0.4,
        visibility: p.visibility
      };
    });
  }

  function handleResult(state, res) {
    state.inFlight = false;
    if (res.notReady) return;
    state.detectorReady = true;
    if (!res.landmarks) return;
    const now = performance.now();
    const prevLms = state.lms;
    state.lms = smooth(state.lms, res.landmarks);
    state.lmsAt = now;
    if (res.nipples) {
      // Detected spots are stored relative to the shoulder midpoint so they
      // ride along with the body between detections.
      const mid = (l) => ({ x: (l[11].x + l[12].x) / 2, y: (l[11].y + l[12].y) / 2 });
      const m = mid(state.lms);
      const pm = prevLms ? mid(prevLms) : m;
      state.nip = res.nipples.map((n, i) => {
        const prev = state.nip[i];
        if (!n.found) {
          if (prev && prev.found && now - prev.at < 1200) {
            return { ...prev, x: prev.x + m.x - pm.x, y: prev.y + m.y - pm.y };
          }
          return { x: n.x, y: n.y, found: false, at: now };
        }
        if (prev && prev.found) {
          const px = prev.x + m.x - pm.x;
          const py = prev.y + m.y - pm.y;
          return { x: px * 0.4 + n.x * 0.6, y: py * 0.4 + n.y * 0.6, found: true, at: now };
        }
        return { x: n.x, y: n.y, found: true, at: now };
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
    if (!win) return;
    state.inFlight = true;
    state.sentAt = now;
    const w = frame.displayWidth;
    const h = frame.displayHeight;
    const scale = Math.min(1, DETECT_INPUT_MAX / Math.max(w, h));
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
        win.postMessage(
          { source: 'meet-shirt-page', type: 'frame', id, bitmap, sensitivity: settings.sensitivity },
          detector.origin,
          [bitmap]
        );
      })
      .catch(() => {
        copy.close();
        state.inFlight = false;
      });
  }

  // ---------- drawing ----------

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

  function sleeve(ctx, tf, side) {
    const sh = side > 0 ? tf.ls : tf.rs;
    const el = side > 0 ? tf.le : tf.re;
    let dx = el.x - sh.x;
    let dy = el.y - sh.y;
    const len = Math.hypot(dx, dy) || 1;
    dx /= len;
    dy /= len;
    const sl = Math.max(0.42 * tf.W, 0.55 * len);
    let nx = -dy;
    let ny = dx;
    if (nx * tf.u.x * side + ny * tf.u.y * side < 0) {
      nx = -nx;
      ny = -ny;
    }
    const half = 0.25 * tf.W;
    const end = { x: sh.x + dx * sl, y: sh.y + dy * sl };
    poly(ctx, [
      tf.at(0.36 * side, -0.24),
      { x: sh.x + tf.u.x * side * 0.17 * tf.W - tf.d.x * 0.12 * tf.W, y: sh.y + tf.u.y * side * 0.17 * tf.W - tf.d.y * 0.12 * tf.W },
      { x: end.x + nx * half, y: end.y + ny * half },
      { x: end.x - nx * half, y: end.y - ny * half },
      tf.at(0.42 * side, 0.6)
    ]);
  }

  function drawShirt(ctx, tf, color) {
    const hem = tf.T / tf.W + 0.25;
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.fillStyle = shade(color, -0.06);
    sleeve(ctx, tf, 1);
    ctx.fill();
    sleeve(ctx, tf, -1);
    ctx.fill();

    // MediaPipe's shoulder landmark is the joint; the visible shoulder line
    // (trapezius) rises well above it toward the neck.
    const to = (p) => ctx.lineTo(p.x, p.y);
    const curve = (c, p) => ctx.quadraticCurveTo(c.x, c.y, p.x, p.y);
    const neckL = tf.at(0.2, -0.32);
    const neckR = tf.at(-0.2, -0.32);
    const cp = tf.at(0, 0.08);
    ctx.beginPath();
    ctx.moveTo(neckL.x, neckL.y);
    curve(tf.at(0.48, -0.3), tf.at(0.64, -0.08));
    to(tf.at(0.55, 0.6));
    to(tf.at(0.57, hem));
    to(tf.at(-0.57, hem));
    to(tf.at(-0.55, 0.6));
    to(tf.at(-0.64, -0.08));
    curve(tf.at(-0.48, -0.3), neckR);
    curve(cp, neckL);
    ctx.closePath();
    const back = neckL;
    const left = tf.at(0.56, 0.3);
    const right = tf.at(-0.56, 0.3);
    const grad = ctx.createLinearGradient(left.x, left.y, right.x, right.y);
    grad.addColorStop(0, shade(color, -0.12));
    grad.addColorStop(0.25, color);
    grad.addColorStop(0.5, shade(color, 0.05));
    grad.addColorStop(0.75, color);
    grad.addColorStop(1, shade(color, -0.12));
    ctx.fillStyle = grad;
    ctx.fill();

    // Collar band.
    ctx.beginPath();
    ctx.moveTo(neckR.x, neckR.y);
    ctx.quadraticCurveTo(cp.x, cp.y, back.x, back.y);
    ctx.strokeStyle = shade(color, -0.2);
    ctx.lineWidth = Math.max(2, tf.W * 0.045);
    ctx.stroke();
    ctx.restore();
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

  function nipplePoints(tf, nip, w, h) {
    const est = G.nipples(tf);
    return est.map((e, i) => {
      const n = nip[i];
      return n ? { x: n.x * w, y: n.y * h, found: n.found } : { ...e, found: false };
    });
  }

  function drawPasties(ctx, tf, pts, shape, color) {
    const angle = Math.atan2(-tf.u.y, -tf.u.x);
    for (const p of pts) {
      // Larger cover when we only have the proportional estimate.
      const r = tf.W * (p.found ? 0.14 : 0.19);
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.rotate(angle);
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
    const len = Math.hypot(a.x - b.x, a.y - b.y) + tf.W * (sure ? 0.4 : 0.55);
    const thick = tf.W * (sure ? 0.3 : 0.4);
    ctx.fillStyle = '#000';
    ctx.fillRect(-len / 2, -thick / 2, len, thick);
    ctx.restore();
  }

  function drawCover(ctx, state, w, h) {
    const tf = G.torsoFrame(state.lms, w, h);
    if (!tf) return false;
    if (settings.mode === 'shirt') {
      drawShirt(ctx, tf, settings.shirtColor);
      return true;
    }
    const pts = nipplePoints(tf, state.nip, w, h);
    if (settings.mode === 'bar') drawBar(ctx, tf, pts);
    else drawPasties(ctx, tf, pts, settings.mode, settings.shirtColor);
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
    if (state.lms) {
      ctx.fillStyle = '#0f0';
      for (const l of state.lms) ctx.fillRect(l.x * w - 2, l.y * h - 2, 4, 4);
      const tf = G.torsoFrame(state.lms, w, h);
      if (tf) {
        ctx.strokeStyle = '#ff0';
        ctx.lineWidth = 2;
        poly(ctx, [tf.at(-0.36, 0.2), tf.at(0.36, 0.2), tf.at(0.36, 0.8), tf.at(-0.36, 0.8)]);
        ctx.stroke();
        for (const p of nipplePoints(tf, state.nip, w, h)) {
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

  // ---------- frame pipeline ----------

  function processFrame(frame, state) {
    if (!settings.enabled) {
      reportStatus({ state: 'off' });
      return frame;
    }
    const now = performance.now();
    maybeDetect(frame, state, now);

    const poseFresh = state.lms !== null && now - state.lmsAt < POSE_STALE_MS;
    const wantCover = settings.trigger === 'always' || state.covered;
    const cover = poseFresh && wantCover;
    const blur = !poseFresh && wantCover && settings.fallbackBlur && state.lms !== null;

    let statusState;
    if (detectorError) statusState = 'error';
    else if (!state.detectorReady) statusState = 'loading';
    else if (cover) statusState = 'covering';
    else if (blur) statusState = 'blurring';
    else if (!poseFresh) statusState = 'noPerson';
    else statusState = 'clothed';
    reportStatus({ state: statusState, skin: state.skin, message: detectorError || undefined });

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
    if (cover && !drawCover(ctx, state, w, h) && settings.fallbackBlur) drawBlur(ctx, frame, w, h, state.lms);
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
          console.warn('[meet-shirt] frame processing failed; passing frame through', err);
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
