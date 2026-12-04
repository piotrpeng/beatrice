import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { desktopClientBuildEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import { DESKTOP_ROOT, writePackageVersion } from './ci/lib.mjs';
import { writeViteReleaseManifest } from './ci/vite-release-bundle.mjs';

const [version, directory] = process.argv.slice(2);
const region = process.env.CINDY_AUTH_REGION;
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || !directory || !['cn', 'global'].includes(region)) {
  throw new Error('Usage: CINDY_AUTH_REGION=cn node build-release-vite-bundles.mjs <version> <new-directory>');
}

const output = path.resolve(directory);
if (fs.existsSync(output)) throw new Error(`Vite release output already exists: ${output}`);

process.chdir(DESKTOP_ROOT);
const status = execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim();
if (status) throw new Error('Build Vite release bundles from a clean Git checkout');

Object.assign(process.env, desktopClientBuildEnv({ allowEnvOverride: false, authRegion: region }), {
  NODE_ENV: 'production',
  APP_VERSION: version,
});
writePackageVersion(version);
const require = createRequire(import.meta.url);
const requireForge = createRequire(require.resolve('@electron-forge/core'));
const { createJiti } = requireForge('jiti');
const { build } = require('vite');
const ViteConfigGenerator = require('@electron-forge/plugin-vite/dist/ViteConfig.js').default;
const jiti = createJiti(path.join(DESKTOP_ROOT, 'forge.config.ts'));
const forge = await jiti.import('./forge.config.ts', { default: true });
const plugin = forge.plugins.find(({ name }) => name === 'vite');
const config = new ViteConfigGenerator(plugin.config, DESKTOP_ROOT, true);
const viteDir = path.join(DESKTOP_ROOT, '.vite');
fs.rmSync(viteDir, { recursive: true, force: true });

for (const target of [...await config.getBuildConfigs(), ...await config.getRendererConfig()]) {
  await build({ ...target, configFile: false, logLevel: 'error' });
}
fs.mkdirSync(output, { recursive: true });
fs.cpSync(viteDir, path.join(output, 'vite'), { recursive: true });
writeViteReleaseManifest(output, DESKTOP_ROOT);
console.log(`Vite release bundles staged at ${output}`);
