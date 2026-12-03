# Meet Shirt

A Chrome extension that dresses you on camera in Google Meet when you're shirtless: a T-shirt, singlet, dress shirt or suit, or stars, hearts or a censor bar over your nipples. All video processing happens on your computer. No frames leave it.

## Build

Needs Node 20+.

```bash
sfw npm install
```

```bash
npm run build
```

This creates `dist/`, the unpacked extension. `npm run package` also writes `meet-shirt-<version>.zip` for the Chrome Web Store.

The build copies MediaPipe's runtime out of `node_modules` and downloads the pose model, which isn't on npm, from a versioned URL. The model is checked against a pinned SHA-256 and cached in `.cache/`. `dist/vendor/SOURCES.md` lists where every third-party file came from.

## Run locally

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and select `dist/`.
3. Reload any Meet tab, then turn your camera on.

After changing code, run `npm run build` again and click the reload arrow on the extension's card.

The extension only asks for the `storage` permission and only runs on `https://meet.google.com/*`. Chrome's **Allow access to file URLs** toggle on the details page appears for every extension with content scripts. This one doesn't need it, so leave it off.

## Layout

| Path | What it is |
| --- | --- |
| `src/manifest.json` | Extension manifest (MV3) |
| `src/content/inject.js` | Runs in the Meet page. Wraps `getUserMedia`, draws the garment onto each camera frame (`MediaStreamTrackProcessor` → canvas → `MediaStreamTrackGenerator`) |
| `src/content/bridge.js` | Isolated-world script. Relays settings and hosts the detector iframe |
| `src/detector/` | Hidden extension-origin iframe that runs MediaPipe Pose (Meet's page security policy blocks WebAssembly). Also scores chest skin and finds nipples |
| `src/shared/geometry.js` | Body coordinate frame, neck fit, nipple estimate and arm landmarks, shared by page and detector |
| `src/popup/` | Toolbar popup with settings |
| `src/icons/` | Extension icons, rendered from `store/icon*.svg` |
| `scripts/build.mjs` | Build and package |
| `store/` | Web Store listing text, privacy policy, icon sources and promo tile |

## How it decides

- **When:** covers you all the time by default. Switch to "Only when I look shirtless" and it compares the colour of your chest with your own cheeks. This holds up across skin tones and lighting. Covering kicks in fast and switches off slowly.
- **Fit:** everything is placed relative to MediaPipe's shoulder landmarks. The neckline sits just below your chin, estimated from your nose and mouth, and the shoulder line slopes from there to the top of each shoulder. Popup sliders nudge position and fit (tight ↔ baggy).
- **Smoothing:** poses are filtered so small jitter is damped while fast movement still comes through, and the garment eases between poses on every frame. The Smoothing slider trades steadiness for responsiveness.
- **Nipples (pasties and censor bar):** a calibrated position from the popup, corrected for torso rotation, then refined by looking nearby for a spot redder and darker than the skin around it. The search stays clear of the armpits, ignores deep shadow and needs both sides to roughly mirror each other. A slider sets the size of the pasties or bar.
- **Fail-safe:** if tracking is lost while you're uncovered, everything below your shoulders is blurred until tracking comes back.

## Known limitations

- A skin-coloured shirt can count as "shirtless", so you'd get a virtual shirt over your real one.
- Poses are detected about 12 times a second. With more smoothing, overlays trail fast movement a little more.
- "Show hands/arms in front of the shirt" is experimental and off by default.
- Turning the extension *on* mid-call needs the camera toggled off and on in Meet. Everything else applies live.

## Third-party

- [`@mediapipe/tasks-vision`](https://www.npmjs.com/package/@mediapipe/tasks-vision) 1.2.3, Apache-2.0, Google. Installed from npm.
- MediaPipe Pose Landmarker (lite, float16, v1), Apache-2.0, Google. Downloaded at build time from `storage.googleapis.com/mediapipe-models`.
