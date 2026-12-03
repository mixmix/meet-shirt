# Meet Shirt

A Chrome extension that puts a virtual shirt on you in Google Meet when you're on camera shirtless. It can also cover your nipples with stars, hearts or a censor bar instead. Everything runs on your computer: no frames are uploaded anywhere.

## Install (unpacked)

1. Unzip `meet-shirt.zip` somewhere permanent. Chrome loads it from that folder.
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the `meet-shirt` folder (the one that holds `manifest.json`).
4. Pin the extension and click it to choose a style.
5. Reload any open Meet tab. The extension wraps the camera when Meet turns it on.

Works in Chrome and Edge (Chromium 111+). Not Firefox or Safari: they don't support the video-track APIs it uses.

## How it works

- `content/inject.js` runs in the Meet page and wraps `navigator.mediaDevices.getUserMedia`. Your camera track goes through `MediaStreamTrackProcessor` → overlay → `MediaStreamTrackGenerator`, and Meet gets the processed track. Meet's self-view shows exactly what others see.
- `detector/` is a hidden extension iframe that runs MediaPipe Pose (`vendor/`). It sits in an iframe because Meet's page security policy blocks WebAssembly. About 12 times a second it receives a downscaled frame and returns body landmarks plus a "chest skin" score.
- **Shirtless detection** compares the colour of your chest with the colour of your own cheeks. Comparing against your own face works across skin tones and lighting. Covering kicks in fast and switches off slowly.
- **Nipple placement** starts from body proportions relative to your shoulders. It's corrected for torso rotation using MediaPipe's depth estimate, then refined by looking nearby for a spot that's redder and darker than the skin around it.
- **Fail-safe:** if tracking is lost while you're uncovered, everything below your shoulders is blurred until tracking comes back. You can turn this off.

## Settings (toolbar popup)

| Setting | Notes |
| --- | --- |
| Cover with | Shirt, stars, hearts, or a censor bar |
| Color | Shirt / pasties colour |
| When | *Only when I look shirtless* (auto), or *Always* |
| Sensitivity | Higher = covers more readily |
| Blur if tracking is lost | Fail-safe described above |
| Debug overlay | Draws landmarks and the skin score **on your outgoing video** |

## Known limitations

- A shirt that's close to your skin colour (beige, tan, pink) can count as "shirtless", so you'll get a virtual shirt over your real one. Lower the sensitivity or switch the extension off.
- The overlay is drawn from about 12 detections a second, so it can lag slightly behind fast movement. The shapes are oversized to absorb this.
- Pasties are positioned by estimate. Shirt mode covers much more area and is the safest choice.
- Arms crossed over the chest get drawn over.
- Turning the extension **on** mid-call needs the camera to restart, since only cameras opened after the extension loaded are wrapped. Toggle the camera off and on in Meet. Turning it off, and every other setting, applies live.
- Peers' video isn't touched yet. That would mean processing each incoming `<video>` tile and drawing a canvas over it, which is a natural next step.

## Third-party

- `vendor/vision_bundle.mjs` and `vendor/wasm/*`: `@mediapipe/tasks-vision` 1.2.3 (Apache-2.0, Google).
- `vendor/pose_landmarker_lite.task`: MediaPipe Pose Landmarker (lite) model (Apache-2.0, Google).
