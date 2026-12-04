import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const manifestName = 'vite-build.json';

function buildInputs(desktopRoot) {
  const { APP_VERSION, CINDY_AUTH_REGION, KWORK_BUILD_FLAVOR, AWB_CONTROL_PLANE_URL } = process.env;
  return {
    sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: desktopRoot,
      encoding: 'utf8',
    }).trim(),
    version: APP_VERSION,
    region: CINDY_AUTH_REGION,
    flavor: KWORK_BUILD_FLAVOR,
    controlPlaneUrl: AWB_CONTROL_PLANE_URL?.trim().replace(/\/+$/, ''),
  };
}

function fileHashes(directory, prefix = '') {
  const hashes = [];
  for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    const absolute = path.join(directory, item.name);
    const relative = prefix + item.name;
    if (item.isDirectory()) {
      hashes.push(...fileHashes(absolute, relative + '/'));
    } else if (item.isFile()) {
      hashes.push([relative, createHash('sha256').update(fs.readFileSync(absolute)).digest('hex')]);
    } else {
      throw new Error(`Non-regular entry in Vite output: ${relative}`);
    }
  }
  return hashes;
}

export function writeViteReleaseManifest(root, desktopRoot) {
  const files = fileHashes(path.join(root, 'vite'));
  const names = new Set(files.map(([name]) => name));
  if (!names.has('build/index.js') || !names.has('renderer/main_window/index.html')) {
    throw new Error('Vite release bundle is missing the main or renderer entry');
  }
  const manifest = { inputs: buildInputs(desktopRoot), files };
  fs.writeFileSync(path.join(root, manifestName), JSON.stringify(manifest, null, 2) + '\n');
}

export function verifyViteReleaseBundle(root, desktopRoot) {
  if (!path.isAbsolute(root)) throw new Error('KWORK_RELEASE_VITE_DIR must be an absolute path');
  const manifest = JSON.parse(fs.readFileSync(path.join(root, manifestName), 'utf8'));
  const inputs = buildInputs(desktopRoot);
  for (const [key, value] of Object.entries(inputs)) {
    if (manifest.inputs?.[key] !== value) {
      throw new Error(`Vite release bundle build input mismatch: ${key}`);
    }
  }
  const directory = path.join(root, 'vite');
  if (!fs.lstatSync(directory).isDirectory() || JSON.stringify(fileHashes(directory)) !== JSON.stringify(manifest.files)) {
    throw new Error('Vite release bundle file verification failed');
  }
  console.log(`[forge] verified prebuilt Vite bundles at ${inputs.sourceCommit}`);
  return directory;
}
