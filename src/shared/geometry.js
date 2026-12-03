// Torso geometry shared by the detector iframe (skin sampling) and the page
// script (drawing). Points are in pixel space of whatever frame they describe.
(() => {
  const LM = {
    NOSE: 0,
    L_EYE: 2,
    R_EYE: 5,
    MOUTH_L: 9,
    MOUTH_R: 10,
    L_SHOULDER: 11,
    R_SHOULDER: 12,
    L_ELBOW: 13,
    R_ELBOW: 14,
    L_HIP: 23,
    R_HIP: 24
  };

  const MIN_VIS = 0.5;

  function px(lm, w, h) {
    return { x: lm.x * w, y: lm.y * h, v: lm.visibility ?? 1, p: lm.presence ?? 1 };
  }

  // Builds a body-aligned frame from the shoulders: `u` runs across the body,
  // `d` points from the shoulders toward the hips. Returns null when the
  // shoulders aren't trustworthy.
  function torsoFrame(landmarks, w, h) {
    if (!landmarks || landmarks.length < 25) return null;
    const ls = px(landmarks[LM.L_SHOULDER], w, h);
    const rs = px(landmarks[LM.R_SHOULDER], w, h);
    if (ls.v < MIN_VIS || rs.v < MIN_VIS) return null;

    const W = Math.hypot(ls.x - rs.x, ls.y - rs.y);
    if (W < 8) return null;
    const u = { x: (ls.x - rs.x) / W, y: (ls.y - rs.y) / W };
    let d = { x: -u.y, y: u.x };
    // Pick the perpendicular that points away from the head.
    const nose = px(landmarks[LM.NOSE], w, h);
    const mid = { x: (ls.x + rs.x) / 2, y: (ls.y + rs.y) / 2 };
    if ((nose.x - mid.x) * d.x + (nose.y - mid.y) * d.y > 0) d = { x: -d.x, y: -d.y };

    // Reject collapsed skeletons (MediaPipe sometimes squeezes a whole body
    // onto a head when the torso is ambiguous): real shoulders sit clearly
    // below the nose and are several eye-widths apart.
    if (nose.v >= MIN_VIS) {
      const noseAbove = -((nose.x - mid.x) * d.x + (nose.y - mid.y) * d.y);
      if (noseAbove < 0.2 * W) return null;
      const le = px(landmarks[LM.L_EYE], w, h);
      const re = px(landmarks[LM.R_EYE], w, h);
      if (le.v >= MIN_VIS && re.v >= MIN_VIS && W < 2.5 * Math.hypot(le.x - re.x, le.y - re.y)) return null;
    }

    // Webcams usually crop at the chest, so hips are often guesses; only
    // trust them when MediaPipe is confident.
    const lh = px(landmarks[LM.L_HIP], w, h);
    const rh = px(landmarks[LM.R_HIP], w, h);
    let T = 1.45 * W;
    if (lh.v >= MIN_VIS && rh.v >= MIN_VIS) {
      const hipMid = { x: (lh.x + rh.x) / 2, y: (lh.y + rh.y) / 2 };
      const measured = (hipMid.x - mid.x) * d.x + (hipMid.y - mid.y) * d.y;
      if (measured > 0.8 * W && measured < 2.2 * W) T = measured;
    }

    const elbow = (idx, shoulder) => {
      const e = px(landmarks[idx], w, h);
      return e.v >= 0.3 ? e : { x: shoulder.x + d.x * W * 0.8, y: shoulder.y + d.y * W * 0.8, v: 0 };
    };

    // Torso yaw from shoulder depth. MediaPipe's z uses the same scale as
    // normalized x, so convert to pixels via the frame width.
    const zl = landmarks[LM.L_SHOULDER].z ?? 0;
    const zr = landmarks[LM.R_SHOULDER].z ?? 0;
    const turn = Math.max(-1.2, Math.min(1.2, ((zl - zr) * w) / W));

    // Neck base (in body b units) just below the chin. Where the shoulder
    // joints land relative to the visible shoulder line varies a lot with
    // camera angle and posture, so the face is the better anchor.
    let neckB = -0.3;
    const ml = px(landmarks[LM.MOUTH_L], w, h);
    const mr = px(landmarks[LM.MOUTH_R], w, h);
    if (nose.v >= MIN_VIS && ml.v >= MIN_VIS && mr.v >= MIN_VIS) {
      const mm = { x: (ml.x + mr.x) / 2, y: (ml.y + mr.y) / 2 };
      const chin = { x: mm.x + (mm.x - nose.x) * 1.6, y: mm.y + (mm.y - nose.y) * 1.6 };
      const chinB = ((chin.x - mid.x) * d.x + (chin.y - mid.y) * d.y) / W;
      // On a webcam (slightly above, looking down) the sides of the neck meet
      // the shoulders at about chin height; always above the shoulder joints.
      neckB = Math.max(-0.5, Math.min(-0.15, chinB + 0.03));
    }

    return {
      W,
      T,
      u,
      d,
      turn,
      neckB,
      mid,
      ls,
      rs,
      le: elbow(LM.L_ELBOW, ls),
      re: elbow(LM.R_ELBOW, rs),
      // Map body coords (a = across, in shoulder widths from centre;
      // b = down, in shoulder widths from shoulder line) to pixels.
      at(a, b) {
        return {
          x: mid.x + u.x * a * W + d.x * b * W,
          y: mid.y + u.y * a * W + d.y * b * W
        };
      }
    };
  }

  // Nipple positions in shoulder-width units: `spread` out from the centre,
  // `height` down from the shoulder line. Proportions vary a lot between
  // bodies and webcam framings, so both are user-calibrated. The chest sits in
  // front of the shoulder joints, so a turned torso slides its projection
  // toward the far shoulder; 0.2 is that depth as a fraction of shoulder width.
  function nipples(tf, cal) {
    const spread = cal && cal.spread != null ? cal.spread : 0.3;
    const b = cal && cal.height != null ? cal.height : 0.36;
    // MediaPipe's z is smaller for the shoulder nearer the camera, so
    // `turn` < 0 means the +u shoulder is nearer and the far shoulder is -u.
    const shift = 0.2 * tf.turn;
    return [spread + shift, -spread + shift].map((a) => ({ ...tf.at(a, b), a, b }));
  }

  // Arm landmarks for one side (+1 = landmark 11 side), each null when
  // MediaPipe isn't confident about it.
  function arm(landmarks, w, h, side) {
    // MediaPipe guesses limbs outside the frame, sometimes onto the chest,
    // with high visibility but low presence; only trust in-frame, present
    // points.
    const pick = (i) => {
      const p = px(landmarks[i], w, h);
      const inFrame = p.x >= 0 && p.y >= 0 && p.x < w && p.y < h;
      return inFrame && p.v >= MIN_VIS && p.p >= 0.4 ? p : null;
    };
    const L = side > 0;
    return {
      elbow: pick(L ? LM.L_ELBOW : LM.R_ELBOW),
      wrist: pick(L ? 15 : 16),
      hand: [L ? 17 : 18, L ? 19 : 20, L ? 21 : 22].map(pick).filter(Boolean)
    };
  }

  function faceRegions(landmarks, w, h) {
    const nose = px(landmarks[LM.NOSE], w, h);
    const le = px(landmarks[LM.L_EYE], w, h);
    const re = px(landmarks[LM.R_EYE], w, h);
    if (nose.v < MIN_VIS || le.v < MIN_VIS || re.v < MIN_VIS) return null;
    const eyeDist = Math.hypot(le.x - re.x, le.y - re.y);
    if (eyeDist < 4) return null;
    const ux = (le.x - re.x) / eyeDist;
    const uy = (le.y - re.y) / eyeDist;
    const r = eyeDist * 0.18;
    // Cheeks sit beside and slightly below the nose; avoids eyes, beard
    // (mostly) and hair.
    const down = { x: -uy, y: ux };
    const cheek = (s) => ({
      x: nose.x + ux * s * eyeDist * 0.55 + down.x * eyeDist * 0.1,
      y: nose.y + uy * s * eyeDist * 0.55 + down.y * eyeDist * 0.1,
      r
    });
    return [cheek(1), cheek(-1), { x: nose.x, y: nose.y, r: r * 0.8 }];
  }

  globalThis.__meetShirtGeometry = { LM, torsoFrame, nipples, arm, faceRegions };
})();
