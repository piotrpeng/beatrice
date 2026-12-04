import { installDesktopWidgets } from '../../native/desktop-widgets/build.mjs';
import { AGENT_ACTIVITY_ADDON_RELATIVE_PATH, buildAgentActivityAddon, installAgentActivityExtension } from '../../native/agent-island/live-activity/build.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// macOS 验收包沿用 Cindy 的 ad-hoc 签名和 ditto 归档。由内向外签名，
// 保留 Electron framework 的符号链接，并实际启动解压出来的程序。
const nativeMagic = new Set(['cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf']);

function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit' });
}

function signNativeTree(directory, sign, entitlements) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      signNativeTree(target, sign, entitlements);
      if (entry.name.endsWith('.app')) sign(target, entitlements);
      if (entry.name.endsWith('.framework')) sign(target);
    } else if (entry.isFile()) {
      const fd = fs.openSync(target, 'r');
      const header = Buffer.alloc(4);
      try {
        fs.readSync(fd, header, 0, header.length, 0);
      } finally {
        fs.closeSync(fd);
      }
      if (nativeMagic.has(header.toString('hex'))) sign(target);
    }
  }
}

export function finishMacPackage({ packagedDir, artifactDir, baseName, appName, arch }) {
  const appPath = path.join(packagedDir, `${appName}.app`);
  const contents = path.join(appPath, 'Contents');
  const resourcesDir = path.join(contents, 'Resources');
  const desktopWidgets = installDesktopWidgets(appPath, arch);
  const liveActivity = buildAgentActivityAddon(path.join(resourcesDir, AGENT_ACTIVITY_ADDON_RELATIVE_PATH), arch)
    && installAgentActivityExtension(appPath, arch);
  if (!liveActivity && process.env.KWORK_REQUIRE_LIVE_ACTIVITY === '1') {
    throw new Error('The macOS package requires the Kwork Live Activity extension.');
  }
  const plist = path.join(contents, 'Info.plist');
  const plistBuddy = '/usr/libexec/PlistBuddy';
  try {
    run(plistBuddy, ['-c', 'Set :CFBundleDisplayName Kwork', plist]);
  } catch {
    run(plistBuddy, ['-c', 'Add :CFBundleDisplayName string Kwork', plist]);
  }
  const localNetworkCopy = {
    en: 'Kwork connects to your company server to sign in and check for updates.',
    'zh-Hans': 'Kwork 需要连接公司服务器才能登录和检查更新。',
    'zh-Hant': 'Kwork 需要連線至公司伺服器才能登入和檢查更新。',
    ja: 'Kwork はログインと更新の確認のために社内サーバーへ接続します。',
    ko: 'Kwork는 로그인 및 업데이트 확인을 위해 회사 서버에 연결합니다.',
  };
  for (const [language, description] of Object.entries(localNetworkCopy)) {
    const localeDir = path.join(resourcesDir, `${language}.lproj`);
    const localizedMetadata = path.join(localeDir, 'InfoPlist.strings');
    fs.mkdirSync(localeDir, { recursive: true });
    const existing = fs.existsSync(localizedMetadata) ? fs.readFileSync(localizedMetadata) : Buffer.alloc(0);
    const bigEndian = existing[0] === 0xfe && existing[1] === 0xff;
    const utf16 = bigEndian || (existing[0] === 0xff && existing[1] === 0xfe);
    const contents = (bigEndian ? Buffer.from(existing).swap16() : existing)
      .toString(utf16 ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '');
    const copy = { CFBundleDisplayName: 'Kwork', NSLocalNetworkUsageDescription: description };
    if (contents.startsWith('bplist') || /^\s*(?:<\?xml|<plist)/.test(contents)) {
      const options = JSON.parse(execFileSync('/usr/bin/plutil', [
        '-convert', 'json', '-o', '-', localizedMetadata,
      ], { encoding: 'utf8' }));
      fs.writeFileSync(localizedMetadata, JSON.stringify({ ...options, ...copy }));
      run('/usr/bin/plutil', ['-convert', 'binary1', localizedMetadata]);
    } else {
      const retained = contents.replace(/^\s*"(?:CFBundleDisplayName|NSLocalNetworkUsageDescription)"\s*=.*?;[ \t]*$/gm, '');
      const lines = Object.entries(copy).map(([key, value]) =>
        `${JSON.stringify(key)} = ${JSON.stringify(value)};`,
      );
      fs.writeFileSync(localizedMetadata, `${retained}\n${lines.join('\n')}\n`);
    }
  }
  run(process.execPath, [
    fileURLToPath(new URL('../../../../scripts/generate-third-party-notices.mjs', import.meta.url)),
    '--macos-arm64', resourcesDir,
  ]);
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kwork-mac-package-'));
  const archivePath = path.join(artifactDir, `${baseName}-macos-${arch}.app.zip`);
  try {
    const entitlements = path.join(temp, 'entitlements.plist');
    fs.writeFileSync(entitlements, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
  <key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>
  <key>com.apple.security.cs.disable-library-validation</key><true/>
  <key>com.apple.security.device.audio-input</key><true/>
</dict>
</plist>
`);
    const sign = (target, entitlementFile) => run('/usr/bin/codesign', [
      '--force', '--options', 'runtime', '--sign', '-',
      ...(entitlementFile ? ['--entitlements', entitlementFile] : []),
      target,
    ]);
    for (const directory of [
      path.join(contents, 'Frameworks'), path.join(resourcesDir, 'app.asar.unpacked'),
      path.join(resourcesDir, 'tools'),
    ]) {
      signNativeTree(directory, sign, entitlements);
    }
    sign(appPath, entitlements);
    run('/usr/bin/ditto', ['-c', '-k', '--keepParent', appPath, archivePath]);

    const extracted = path.join(temp, 'extracted');
    run('/usr/bin/ditto', ['-x', '-k', archivePath, extracted]);
    const extractedApp = path.join(extracted, path.basename(appPath));
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', extractedApp]);
    const extractedResources = path.join(extractedApp, 'Contents', 'Resources');
    for (const [built, name] of [[desktopWidgets, 'KworkDesktopWidgets'], [liveActivity, 'KworkAgentActivity']]) {
      if (!built) continue;
      const extensionPath = path.join(extractedApp, 'Contents/PlugIns', `${name}.appex`, 'Contents');
      fs.accessSync(path.join(extensionPath, 'MacOS', name), fs.constants.X_OK);
      fs.accessSync(path.join(extensionPath, 'Resources/Assets.car'));
      if (execFileSync(plistBuddy, ['-c', 'Print :CFBundleDisplayName', path.join(extensionPath, 'Info.plist')],
        { encoding: 'utf8' }).trim() !== 'Kwork') throw new Error('Incorrect Kwork extension display name');
    }
    for (const file of [
      'cli/kwork',
      'tools/agent-island/xdt-macos-agent-island-helper',
      'tools/computer-permission-guide/xdt-macos-computer-permission-guide-helper',
      'tools/session-drag-release/xdt-macos-session-drag-release-helper',
      'tools/region-gif/xdt-macos-region-gif-helper',
    ]) {
      fs.accessSync(path.join(extractedResources, file), fs.constants.X_OK);
    }
    fs.accessSync(path.join(extractedResources, 'tools/login-item/cindy-login-item.node'));
    fs.accessSync(path.join(extractedResources, 'THIRD-PARTY-SBOM.spdx.json'));
    run('/usr/bin/lipo', [path.join(extractedApp, 'Contents', 'MacOS', appName), '-verify_arch', arch]);
    run(process.execPath, [
      fileURLToPath(new URL('../smoke-packaged.mjs', import.meta.url)),
      '--platform=darwin', `--arch=${arch}`, `--app-name=${appName}`, `--out-dir=${extracted}`,
    ]);
    const hotfixPath = path.join(artifactDir, `${baseName}-${arch}-hotfix.zip`);
    fs.copyFileSync(archivePath, hotfixPath);
    return { archivePath, hotfixPath };
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}
