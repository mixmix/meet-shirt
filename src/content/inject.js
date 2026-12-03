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
    // Detected spots are kept in body coordinates (taken from the pose they
    // were found in), so they ride along with the smoothed pose between
    // detections. `null` means "use the calibrated estimate".
    const tfD = res.nipples && state.size ? G.torsoFrame(res.landmarks, state.size.w, state.size.h) : null;
    if (tfD) {
      const { w, h } = state.size;
      const k = 0.25 + 0.5 * smoothAmt(); // weight kept from the previous spot
      state.nip = res.nipples.map((n, i) => {
        const prev = state.nip[i];
        if (!n.found) return prev && now - prev.at < 1200 ? prev : null;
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
        try {
          win.postMessage(
            { source: 'meet-shirt-page', type: 'frame', id, bitmap, sensitivity: settings.sensitivity, cal: cal() },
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

  // ---------- drawing ----------

  const cal = () => ({ spread: settings.nippleSpread, height: settings.nippleHeight });
  const GARMENTS = new Set(['shirt', 'singlet', 'dressShirt', 'suit']);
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
  function place(tf, a, b) {
    const fit = settings.shirtFit || 1;
    const m = Math.abs(a);
    const fa = Math.sign(a) * (Math.min(m, 0.2) + Math.max(0, m - 0.2) * fit);
    return tf.at(fa + (settings.shirtShiftX || 0), b);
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
  const acromionB = (n) => Math.max(n + 0.03, -0.1); // top of the shoulder

  function shoulderEdge(n, neckA, side, rev) {
    const acB = acromionB(n);
    const s = side;
    const N = [neckA * s, n];
    const c = [0.4 * s, n + (acB - n) * 0.45 - 0.015];
    const A = [0.56 * s, acB];
    const k1 = [0.65 * s, acB + 0.01];
    const k2 = [0.69 * s, 0.04];
    const D = [0.68 * s, 0.16];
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
      ['L', 0.62, 0.55],
      ['L', 0.6, hem],
      ['L', -0.6, hem],
      ['L', -0.62, 0.55],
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
    // Stop the cuff a little short of the wrist so the hand stays visible.
    return [start, sh, el, { x: el.x + (wr.x - el.x) * 0.88, y: el.y + (wr.y - el.y) * 0.88 }];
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
        const tb = ta >= 0.56 ? acB + (ta - 0.56) * 1.0 : n + (acB - n) * ((ta - 0.19) / (0.56 - 0.19));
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

  // Each garment has a `body` (what covers the chest) and `sleeves` (drawn
  // last, on top of any arm in front). Colours are flat on purpose. Every
  // shape hangs off the neck base `n` so it fits the wearer's neck.
  const garmentStyles = {
    shirt: {
      body(ctx, tf, color) {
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
        drawSleeves(ctx, tf, lms, w, h, color, false, 0.5);
      },
      forearms() {}
    },

    singlet: {
      body(ctx, tf, color) {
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
      },
      sleeves() {},
      forearms() {}
    },

    dressShirt: {
      body(ctx, tf, color) {
        const n = neckOf(tf);
        const hem = hemOf(tf);
        const line = shade(color, -0.18);
        const top = n + 0.14;
        fillBody(ctx, tf, torsoCmds(tf, n, 0.17, ['L', 0, n + 0.12]), color);
        bodyPath(ctx, tf, [['M', -0.035, top], ['L', 0.035, top], ['L', 0.035, hem], ['L', -0.035, hem]]);
        ctx.strokeStyle = line;
        ctx.lineWidth = Math.max(1, tf.W * 0.008);
        ctx.stroke();
        drawButtons(ctx, tf, 0, top + 0.1, hem, 0.24, line);
        drawCollarPoints(ctx, tf, n, shade(color, 0.03), line, shade(color, -0.22));
      },
      sleeves(ctx, tf, lms, w, h, color) {
        drawSleeves(ctx, tf, lms, w, h, color, true);
      },
      forearms(ctx, tf, lms, w, h, color) {
        drawSleeves(ctx, tf, lms, w, h, color, true, 1, true);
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
    ctx.save();
    style.sleeves(ctx, tf, state.view, w, h, color);
    ctx.restore();
    ctx.save();
    style.body(ctx, tf, color);
    ctx.restore();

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
    ctx.save();
    ctx.beginPath();
    for (const p of nipplePoints(tf, state.nip)) {
      ctx.moveTo(p.x + tf.W * 0.11, p.y);
      ctx.arc(p.x, p.y, tf.W * 0.11, 0, Math.PI * 2);
    }
    ctx.clip();
    style.body(ctx, tf, color);
    ctx.restore();

    // Long sleeves sit on the forearm, in front of the body.
    ctx.save();
    style.forearms(ctx, tf, state.view, w, h, color);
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

  function drawCover(ctx, frame, state, w, h) {
    const tf = G.torsoFrame(state.view, w, h);
    if (!tf) return false;
    if (GARMENTS.has(settings.mode)) {
      drawGarment(ctx, frame, tf, state, w, h);
      return true;
    }
    const pts = nipplePoints(tf, state.nip);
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
    if (cover && !drawCover(ctx, frame, state, w, h) && settings.fallbackBlur) drawBlur(ctx, frame, w, h, state.lms);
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
