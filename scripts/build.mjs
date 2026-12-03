// Assembles the unpacked extension in dist/ from src/ plus third-party
// runtime files. `--zip` also writes meet-shirt-<version>.zip for the Chrome
// Web Store.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const cache = path.join(root, '.cache');
const require = createRequire(import.meta.url);

// The pose model isn't published to npm, so it's fetched from Google's model
// bucket at a versioned path and checked against a pinned hash.
const MODEL = {
  url: 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task',
  sha256: '59929e1d1ee95287735ddd833b19cf4ac46d29bc7afddbbf6753c459690d574a',
  file: 'pose_landmarker_lite.task'
};

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function fetchModel() {
  const cached = path.join(cache, MODEL.file);
  if (await exists(cached)) {
    const buf = await readFile(cached);
    if (sha256(buf) === MODEL.sha256) return buf;
  }
  console.log(`Downloading ${MODEL.url}`);
  const res = await fetch(MODEL.url);
  if (!res.ok) throw new Error(`Model download failed: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const got = sha256(buf);
  if (got !== MODEL.sha256) throw new Error(`Model hash mismatch: expected ${MODEL.sha256}, got ${got}`);
  await mkdir(cache, { recursive: true });
  await writeFile(cached, buf);
  return buf;
}

// The package's "exports" map hides package.json, so resolve its entry point
// and walk up to the folder whose package.json names it.
async function packageDir(name) {
  let dir = path.dirname(require.resolve(name));
  while (true) {
    const pj = path.join(dir, 'package.json');
    if ((await exists(pj)) && JSON.parse(await readFile(pj, 'utf8')).name === name) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`Cannot find package root for ${name}`);
    dir = parent;
  }
}

async function main() {
  const pkgDir = await packageDir('@mediapipe/tasks-vision');
  const mp = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  const manifest = JSON.parse(await readFile(path.join(root, 'src/manifest.json'), 'utf8'));
  const own = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  if (manifest.version !== own.version) {
    throw new Error(`Version mismatch: src/manifest.json ${manifest.version}, package.json ${own.version}`);
  }

  // Empty dist/ rather than deleting it: Chrome has this folder loaded as an
  // unpacked extension, and removing the folder itself can leave the
  // extension errored until it's reloaded.
  await mkdir(dist, { recursive: true });
  for (const entry of await readdir(dist)) await rm(path.join(dist, entry), { recursive: true, force: true });
  await cp(path.join(root, 'src'), dist, { recursive: true });

  const vendor = path.join(dist, 'vendor');
  await mkdir(path.join(vendor, 'wasm'), { recursive: true });
  await cp(path.join(pkgDir, 'vision_bundle.mjs'), path.join(vendor, 'vision_bundle.mjs'));
  for (const f of ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']) {
    await cp(path.join(pkgDir, 'wasm', f), path.join(vendor, 'wasm', f));
  }
  await writeFile(path.join(vendor, MODEL.file), await fetchModel());

  await writeFile(
    path.join(vendor, 'SOURCES.md'),
    [
      '# Third-party files in this folder',
      '',
      `- \`vision_bundle.mjs\`, \`wasm/vision_wasm_internal.js\`, \`wasm/vision_wasm_internal.wasm\`: npm package \`${mp.name}@${mp.version}\` (${mp.license}, Google), https://www.npmjs.com/package/${mp.name}/v/${mp.version}`,
      `- \`${MODEL.file}\`: MediaPipe Pose Landmarker, lite, float16, model version 1 (Apache-2.0, Google), ${MODEL.url}, sha256 ${MODEL.sha256}`,
      ''
    ].join('\n')
  );
  console.log(`Built ${manifest.name} ${manifest.version} into dist/ (MediaPipe ${mp.version})`);

  if (process.argv.includes('--zip')) {
    const zip = path.join(root, `meet-shirt-${manifest.version}.zip`);
    await rm(zip, { force: true });
    execFileSync('zip', ['-qr', zip, '.'], { cwd: dist, stdio: 'inherit' });
    console.log(`Packaged ${path.relative(root, zip)}`);
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
