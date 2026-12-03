# Chrome Web Store submission

Everything the developer dashboard asks for, ready to paste.

## Publishing from a personal account

1. In Chrome, switch to a profile signed in with your **personal** Google account (profile menu, top right). The developer dashboard uses whichever account that profile is signed in with.
2. Open <https://chrome.google.com/webstore/devconsole> and register as a developer. There's a one-time US$5 fee, and you'll need to verify a contact email.
3. Run `npm run package` and upload `meet-shirt-<version>.zip` (**Items → New item**).
4. Fill in the tabs below, then **Submit for review**. Review usually takes a few days.
5. For a soft launch, set **Visibility** to *Unlisted*: only people with the link can find it.

## Store listing tab

**Name:** Meet Shirt

Consider "Meet Shirt for Google Meet" or a name without "Meet" if review objects. Google's branding rules allow "for Google Meet" but not names that look like a Google product.

**Summary** (132 characters max):

> Wear a virtual shirt, suit, rainbow bodysuit or pasties in Google Meet when you're on camera shirtless. Video never leaves your computer.

**Description:**

> Hot day? Just out of the shower? Meet Shirt puts a virtual shirt on you in Google Meet, so nobody in the call sees you shirtless.
>
> • Covers you all the time, or set it to notice when you're shirtless and cover you only then
> • Choose a shirt (vest to long sleeves), a suit or a rainbow heat-map bodysuit, or go cheeky with stars, hearts, a censor bar or any emoji you like (🥩, anyone?)
> • Fits your body: the neckline follows your chin, with sliders for position and tight-to-baggy fit
> • Fail-safe blur if tracking is ever lost while you're uncovered
> • Private by design: all video processing happens on your computer, and nothing is uploaded or tracked
>
> How to use: install, open Google Meet, turn your camera on. Click the toolbar icon to pick a style and colour. Your self-view shows exactly what others see.
>
> Meet Shirt is not affiliated with or endorsed by Google.

**Category:** Communication. **Language:** English.

**Graphics:**

- Store icon: `src/icons/icon128.png`
- Small promo tile (440×280): `store/promo-small-440x280.png`
- Screenshots (at least one, 1280×800 or 640×400): take these yourself in Meet with the debug overlay off. Show a few garment styles and the popup. Don't use third-party photos.

## Privacy tab

**Single purpose:**

> Covers the user's bare chest in their own outgoing Google Meet camera video with a virtual garment.

**Permission justifications:**

- `storage`: Saves the user's settings (garment style, colour, fit sliders, toggles).
- Host access via content scripts on `https://meet.google.com/*`: Needed to process the user's own outgoing camera video in Google Meet. The extension runs on no other site.
- `web_accessible_resources` (`detector/detector.html`): Hosts the on-device pose model in an extension-origin frame, because Meet's page security policy blocks WebAssembly.
- `'wasm-unsafe-eval'` in the extension CSP: Required to run the bundled MediaPipe WebAssembly module.

**Remote code:** No. All JavaScript, WebAssembly and the model are packaged in the extension.

**Data usage:** tick nothing under "collects". Then certify:

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL:** host `store/PRIVACY.md` publicly and paste its URL. For example, put it in a public GitHub gist or repo under your personal account.
