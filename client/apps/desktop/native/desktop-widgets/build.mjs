// Modified by the Kwork project.
import { compileBrandAssets } from '../agent-island/live-activity/build.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';

const source = path.dirname(fileURLToPath(import.meta.url));
const desktop = path.resolve(source, '../..');
const require = createRequire(path.join(desktop, 'package.json'));
const MIN_SDK = [14, 0];
const MIN_SYSTEM = '14.0';
const MODULE_NAME = 'KworkDesktopWidgets';
const EXTENSION_NAME = 'KworkDesktopWidgets';
export const DESKTOP_WIDGETS_ADDON_RELATIVE_PATH = 'tools/desktop-widgets/kwork-desktop-widgets.node';
function log(message) {
  console.log(`[desktop-widgets] ${message}`);
}

function triple(arch) {
  return `${arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos${MIN_SYSTEM}`;
}

/** Returns why the widgets cannot be built here, or null when they can. */
export function desktopWidgetsBuildSkipReason(arch = process.arch) {
  if (process.platform !== 'darwin') return 'not macOS';
  if (process.env.KWORK_DESKTOP_WIDGETS === '0') return 'KWORK_DESKTOP_WIDGETS=0';
  if (arch !== 'arm64' && arch !== 'x64') return `unsupported arch ${arch}`;
  const probe = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-version'], { encoding: 'utf8' });
  const version = probe.status === 0 ? probe.stdout.trim() : '';
  const [major = 0, minor = 0] = version.split('.').map((part) => Number.parseInt(part, 10) || 0);
  if (major < MIN_SDK[0] || (major === MIN_SDK[0] && minor < MIN_SDK[1])) {
    return `macOS SDK ${version || 'unknown'} < ${MIN_SDK.join('.')}`;
  }
  return null;
}

/** Home-relative folder the app writes and the extension reads. */
export function desktopWidgetDataPath(appId) {
  return `Library/Application Support/${appId}/Widgets`;
}

function nodeApiHeaders() {
  const headers = path.join(os.homedir(), 'Library/Caches/node-gyp', process.versions.node, 'include/node');
  if (!fs.existsSync(path.join(headers, 'node_api.h'))) {
    const rebuild = createRequire(require.resolve('@electron/rebuild'));
    execFileSync(process.execPath, [rebuild.resolve('node-gyp/bin/node-gyp.js'), 'install', '--ensure'], {
      stdio: 'inherit',
    });
  }
  return headers;
}

function swiftc(arch, args) {
  execFileSync('xcrun', ['swiftc', '-module-name', MODULE_NAME, '-target', triple(arch), '-O', ...args], {
    stdio: 'inherit',
  });
}

/** Builds the addon to `output`, or removes a stale one when the build is skipped. */
export function buildDesktopWidgetsAddon(output, arch = process.arch) {
  const skip = desktopWidgetsBuildSkipReason(arch);
  if (skip) {
    fs.rmSync(output, { force: true });
    log(`addon skipped: ${skip}`);
    return false;
  }
  const headers = nodeApiHeaders();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kwork-desktop-widgets-'));
  try {
    const shim = path.join(work, 'addon.o');
    execFileSync(
      'xcrun',
      [
        'clang++', '-std=c++17', '-c', '-arch', arch === 'x64' ? 'x86_64' : 'arm64',
        `-mmacosx-version-min=${MIN_SYSTEM}`, '-I', headers, path.join(source, 'addon.mm'), '-o', shim,
      ],
      { stdio: 'inherit' },
    );
    const built = path.join(work, 'kwork-desktop-widgets.node');
    swiftc(arch, [
      '-emit-library',
      path.join(source, 'DesktopWidgetsController.swift'),
      shim,
      '-Xlinker', '-undefined', '-Xlinker', 'dynamic_lookup',
      '-o', built,
    ]);
    execFileSync('codesign', ['--force', '--sign', '-', built], { stdio: 'inherit' });
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(built, output);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  log(`addon -> ${output}`);
  return true;
}

function plistBuddy(plist, command) {
  const result = spawnSync('/usr/libexec/PlistBuddy', ['-c', command, plist], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`[desktop-widgets] PlistBuddy "${command}" failed: ${result.stderr}`);
  return result.stdout.trim();
}

function plistSet(plist, key, type, value) {
  const set = spawnSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist]);
  if (set.status !== 0) plistBuddy(plist, `Add :${key} ${type} ${value}`);
}

function xmlEscape(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function installDesktopWidgets(appPath, arch = process.arch) {
  const contents = path.join(appPath, 'Contents');
  const resources = path.join(contents, 'Resources');
  if (!buildDesktopWidgetsAddon(path.join(resources, DESKTOP_WIDGETS_ADDON_RELATIVE_PATH), arch)) return false;
  const appPlist = path.join(contents, 'Info.plist');
  const appId = plistBuddy(appPlist, 'Print :CFBundleIdentifier');
  const version = plistBuddy(appPlist, 'Print :CFBundleShortVersionString');
  const build = plistBuddy(appPlist, 'Print :CFBundleVersion');
  const dataPath = desktopWidgetDataPath(appId);
  const appex = path.join(contents, 'PlugIns', 'KworkDesktopWidgets.appex');
  const extension = path.join(appex, 'Contents');
  fs.mkdirSync(path.join(extension, 'MacOS'), { recursive: true });
  swiftc(arch, [
    '-parse-as-library', '-application-extension', path.join(source, 'KworkUsageWidget.swift'),
    '-Xlinker', '-e', '-Xlinker', '_NSExtensionMain',
    '-o', path.join(extension, 'MacOS', EXTENSION_NAME),
  ]);
  compileBrandAssets(path.join(extension, 'Resources'), path.join(resources, 'icon-dock.png'), MIN_SYSTEM);
  const plist = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>${body}</dict></plist>`;
  fs.writeFileSync(path.join(extension, 'Info.plist'), plist(`
    <key>CFBundleDevelopmentRegion</key><string>en</string>
    <key>CFBundleDisplayName</key><string>Kwork</string>
    <key>CFBundleExecutable</key><string>${EXTENSION_NAME}</string>
    <key>CFBundleIdentifier</key><string>${xmlEscape(appId)}.desktop-widgets</string>
    <key>CFBundleName</key><string>Kwork</string>
    <key>CFBundlePackageType</key><string>XPC!</string>
    <key>CFBundleSupportedPlatforms</key><array><string>MacOSX</string></array>
    <key>CFBundleShortVersionString</key><string>${xmlEscape(version)}</string>
    <key>CFBundleVersion</key><string>${xmlEscape(build)}</string>
    <key>LSMinimumSystemVersion</key><string>${MIN_SYSTEM}</string>
    <key>KworkWidgetDataPath</key><string>${xmlEscape(dataPath)}</string>
    <key>NSExtension</key><dict><key>NSExtensionPointIdentifier</key><string>com.apple.widgetkit-extension</string></dict>
  `));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kwork-widget-entitlements-'));
  try {
    const entitlements = path.join(work, 'entitlements.plist');
    fs.writeFileSync(entitlements, plist(`
      <key>com.apple.security.app-sandbox</key><true/>
      <key>com.apple.security.temporary-exception.files.home-relative-path.read-only</key>
      <array><string>/${xmlEscape(dataPath)}/</string></array>
    `));
    execFileSync('codesign', ['--force', '--sign', '-', '--entitlements', entitlements, appex], { stdio: 'inherit' });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  plistSet(appPlist, 'KworkDesktopWidgetDataPath', 'string', `"${dataPath}"`);
  return true;
}
