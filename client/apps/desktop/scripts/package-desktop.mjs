#!/usr/bin/env node
// Modified by the Kwork project.

// =============================================================================
// package-desktop.mjs — 桌面端统一打包入口(只打包,不发布)
//
// 打包/发布拆分(2026-07):本脚本产出可分发的本地产物 + build-info.json,
// 全程不写 OSS/CDN;发布(上传、update manifest、canary/stable)由后续的
// publish 侧脚本读 build-info.json 接手。
//
// 宿主目标:Windows x64 正式分发、Linux x64 tar.gz/deb、macOS arm64 验收 ZIP。
//
// 用法:
//   node scripts/package-desktop.mjs [options]
//
//   --platform win32|linux|darwin  只能等于宿主平台(缺省即宿主)
//   --arch     x64|arm64            随打包目标确定
//   --region   cn|global|dev        版本无关包默认 global；传 --version 时必填，
//                                   决定应用身份、端点清单与发布目标
//   --version  x.y.z|major|minor|patch
//              缺省 = 版本无关打包:占位版本 0.0.0,包不参与热更新
//              (updateService 对 0.0.0 短路),开源社区拉仓即可打;
//              bump 关键字会只读拉一次 CDN manifest 取基线——这是打包阶段
//              仅存的 CDN 依赖,显式 x.y.z 则不再碰 CDN manifest。
//              (ripgrep 走缓存优先的 ensureBinary:已就位且版本匹配 pin 时
//              跳过下载;首次打包仍需网络拉一次,之后可离线。)
//   --skip-smoke                    跳过 packaged smoke test(调试用)
//   --allow-unsigned                有版本打包放行无签名(缺 CINDY_WIN_SIGN_CMD 时)
//   --no-sign                       主动跳过签名(即使签名配置在手;隐含 --allow-unsigned)。
//                                   外部签名命令依赖发布方自己的环境,不具备
//                                   该环境的机器打版本无关包时用它
//
// 产物: <仓库根>/release/<version|unversioned>/client/win32-x64/
//   kwork-<version|unversioned>-Setup.exe             安装包(NSIS)
//   kwork-<version>-hotfix.zip                        热更包(仅有版本时)
//   build-info.json                                      发布侧唯一输入
// =============================================================================

import { packageReady } from '../../../../scripts/release/package-notice.mjs';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBinary } from '../../../scripts/ensure-agent-binaries.mjs';
import { resolveBunInvocation, usableBunExecPath } from '../../../scripts/shared/bun-invocation.mjs';
import { desktopClientBuildEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import {
  DESKTOP_ROOT,
  REPO_RELEASE_DIR,
  loadDotenv,
  packagedAppName,
  sha256,
  writePackageVersion,
  runDbValidate,
  verifyPackagedDrizzle,
  runSmokeTest,
  fetchExistingManifestIfAvailable,
} from './ci/lib.mjs';
import {
  TARGET_PLATFORM,
  TARGET_ARCH,
  TARGET_PLATFORM_KEY,
  parsePackageArgs,
  resolvePackageVersion,
  artifactRelDir,
  artifactBaseName,
  buildBuildInfo,
} from './ci/package-lib.mjs';
import { finishMacPackage } from './ci/package-macos.mjs';
import { applyReleaseCdnBaseUrlToEnv } from './ci/release-regions.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── 构建元数据收集(commit / drizzle journal / electron 版本)────────────────

function collectBuildMeta() {
  const journal = JSON.parse(
    fs.readFileSync(path.join(DESKTOP_ROOT, 'drizzle', 'meta', '_journal.json'), 'utf8'),
  );
  const entries = Array.isArray(journal.entries) ? journal.entries : [];
  const schemaVersionMax = entries.reduce(
    (max, e) => (typeof e.idx === 'number' && e.idx > max ? e.idx : max),
    -1,
  );
  const migrationFiles = fs
    .readdirSync(path.join(DESKTOP_ROOT, 'drizzle'))
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();

  let commitSha = '';
  try {
    commitSha = execSync('git rev-parse HEAD', { encoding: 'utf8', cwd: DESKTOP_ROOT }).trim();
  } catch { /* not in a git work tree */ }

  let electronVersion = '';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8'));
    electronVersion = pkg.devDependencies?.electron ?? '';
  } catch { /* ignore */ }

  return { schemaVersionMax, migrationFiles, commitSha, electronVersion };
}

function verifyPackagedSourceMetadata({ resourcesDir, expectedCommit }) {
  const metadataPath = path.join(resourcesDir, 'cindy-source.json');
  if (!fs.existsSync(metadataPath)) {
    throw new Error(`packaged source metadata missing at ${metadataPath}`);
  }
  let metadata;
  try {
    metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'));
  } catch (err) {
    throw new Error(`packaged source metadata is invalid JSON: ${err.message}`);
  }
  if (
    !metadata ||
    typeof metadata.sourceCommit !== 'string' ||
    !metadata.sourceCommit ||
    typeof metadata.builtAt !== 'string' ||
    !metadata.builtAt ||
    Number.isNaN(Date.parse(metadata.builtAt))
  ) {
    throw new Error(`packaged source metadata has invalid sourceCommit/builtAt: ${metadataPath}`);
  }
  if (metadata.sourceCommit !== expectedCommit) {
    throw new Error(
      `packaged source metadata commit mismatch: expected ${expectedCommit}, got ${metadata.sourceCommit}`,
    );
  }
  console.log(`    verified packaged source metadata: ${metadata.sourceCommit}`);
}

// ── CDN 基线(仅 --version major/minor/patch 时调用,只读)─────────────────────

async function fetchCdnBaselineVersion(platformKey, region) {
  // 打包不发布,env 里通常没有 CDN 配置——按 region 从 release-regions.json
  // 只注入 cdnBaseUrl(env 显式值优先),满足这次只读拉取即可。
  applyReleaseCdnBaseUrlToEnv(region);
  const manifest = await fetchExistingManifestIfAvailable(platformKey, region);
  if (!manifest) {
    throw new Error(`CDN 上没有 ${platformKey} 的 manifest,无法计算 bump 基线;请显式传 --version x.y.z`);
  }
  return manifest.app?.version ?? '';
}

// ── 通用步骤 ────────────────────────────────────────────────────────────────

// Windows 上杀掉所有可执行文件位于 dir 下的进程(打包 smoke/验收常留下
// out/ 里的 Kwork.exe 实例,其 cwd 与二进制都会锁住 out 树)。
function killProcessesUnderDir(dir) {
  let out = '';
  try {
    out = execFileSync(
      'powershell',
      [
        '-NoProfile', '-Command',
        'Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.ToLower().StartsWith($env:LOCK_DIR.ToLower()) } | ForEach-Object { "$($_.ProcessId)	$($_.Name)" }',
      ],
      { env: { ...process.env, LOCK_DIR: dir } },
    ).toString();
  } catch {
    return [];
  }
  const procs = out
    .split('\n')
    .map((l) => l.trim().split('\t'))
    .filter(([pid, name]) => pid && name && /^\d+$/.test(pid))
    .map(([pid, name]) => ({ pid: Number(pid), name }));
  for (const { pid, name } of procs) {
    console.log(`==> Killing ${name} (pid ${pid}) running under out/ ...`);
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore' });
    } catch {
      // 已退出或无权限:继续,删除重试会兜底。
    }
  }
  return procs;
}

// 删除带重试:Windows Defender / Windows Search 扫描大 asar 时的句柄是瞬时的,
// 立即失败重试几秒通常就能过;持续失败再交给调用方报诊断。
function rmSyncWithRetry(target, attempts = 4, delayMs = 3000) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return null;
    } catch (err) {
      lastErr = err;
      if (i + 1 < attempts) {
        console.log(`==> ${path.basename(target)} 被占用,${delayMs / 1000}s 后重试 (${i + 1}/${attempts})...`);
        execSync(`node -e "setTimeout(()=>process.exit(0), ${delayMs})`);
      }
    }
  }
  return lastErr;
}

function cleanOutDir() {
  const outDir = path.join(DESKTOP_ROOT, 'out');
  if (!fs.existsSync(outDir)) return;
  console.log('==> Cleaning previous build output...');
  killProcessesUnderDir(outDir);
  const err = rmSyncWithRetry(outDir);
  if (!err) return;
  killProcessesUnderDir(outDir);
  const retry2 = rmSyncWithRetry(outDir, 2, 5000);
  if (!retry2) return;
  console.error(`ERROR: Cannot remove ${outDir} — 文件被占用且重试用尽。常见原因与解法:`);
  console.error('  1) 杀毒/Windows Search 正在扫描大文件:用管理员 PowerShell 把仓库加入排除,');
  console.error('     Add-MpPreference -ExclusionPath "C:\\Document\\项目管理系统\\kwork"');
  console.error('  2) 某个终端/资源管理器的当前目录停在 out/ 里面:cd 出去再重跑');
  console.error('  3) 内核态句柄残留(以上都无效):重启机器后重跑');
  console.error(retry2.message);
  process.exit(1);
}

function runForgeMake({ region, version, noSign }) {
  console.log('==> Building remote bundles...');
  execSync('node scripts/build-remote-bundles.mjs', { cwd: DESKTOP_ROOT, stdio: 'inherit' });

  console.log(`==> Running electron-forge make (${TARGET_PLATFORM_KEY}, region=${region})...`);
  const forgeEnv = {
    ...process.env,
    NODE_ENV: 'production',
    // 烘焙面只含 region + 端点清单自举基址,按 region 二选一。
    ...desktopClientBuildEnv({ allowEnvOverride: false, authRegion: region }),
    // forge.config.ts 的 NSIS appId / AUMID 优先读这个(与 VITE_ 同源,双保险)。
    CINDY_AUTH_REGION: region,
    // forge.config.ts 注入 packagerConfig.appVersion;版本无关时为占位 0.0.0。
    APP_VERSION: version,
  };
  // Git Bash(agent 常用 shell)会导出 NoDefaultCurrentDirectoryInExePath=1,
  // 使 cmd.exe 不再搜索当前目录——node-pty rebuild 时 winpty.gyp 的
  // `cmd /c "cd shared && GetCommitHash.bat"` 会直接 not recognized 挂掉。
  // 人类在 cmd/PowerShell 跑没有这个变量;这里对构建子进程摘掉它,
  // 把 agent shell 归一到人类 shell 的行为(仅作用于 forge make 子进程)。
  for (const key of Object.keys(forgeEnv)) {
    if (key.toLowerCase() === 'nodefaultcurrentdirectoryinexepath') delete forgeEnv[key];
  }
  // --no-sign:摘掉 CINDY_WIN_SIGN_CMD,让 forge postPackage 的内部 exe 签名一并
  // 跳过(forge.config.ts 只认这个 env;不摘的话外部签名命令失败会挂整个 make)。
  if (noSign) delete forgeEnv.CINDY_WIN_SIGN_CMD;
  // 走 bun 的本地 bin 解析(仓库没有 npm runner):electron-forge 是
  // apps/desktop 的 devDependency,`bun run --cwd <包目录> <bin>` 会把它解析到
  // 本地安装的那份再执行。bun 的调用形态走仓库唯一真源
  // resolveBunInvocation(Windows 上 bun 可能只有 .cmd/.ps1 垫片,不走 shell 时
  // Node 不认 PATHEXT);helper 用环境变量传参,路径里的元字符同样不会被展开。
  const bunMake = resolveBunInvocation(
    // Linux 只要应用目录,tar.gz / deb 由 finishLinux 自己出,不走 forge makers。
    [...(TARGET_PLATFORM === 'darwin' ? ['--bun'] : []), 'run', '--cwd', DESKTOP_ROOT, 'electron-forge', TARGET_PLATFORM === 'win32' ? 'make' : 'package', '--platform', TARGET_PLATFORM, '--arch', TARGET_ARCH],
    { bunExecPath: usableBunExecPath(process.env.npm_execpath, (target) => fs.existsSync(target)) },
  );
  execFileSync(bunMake.command, bunMake.args, {
    stdio: 'inherit',
    shell: bunMake.shell,
    ...(bunMake.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    env: { ...forgeEnv, ...(bunMake.env ?? {}) },
  });
  // electron-packager 把应用目录命名成 <appName>-<platform>-<arch>：appName 由
  // region 派生（cn/global 都是 Kwork），不是平台键本身。
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${packagedAppName(region)}-${TARGET_PLATFORM_KEY}`);
  if (!fs.existsSync(packagedDir)) {
    throw new Error(
      `electron-forge make 结束但没有应用目录 ${packagedDir}。不要把空成功当成已打包。`,
    );
  }
}

/** PowerShell 单引号字面量转义:内嵌 ' 双写,防路径含单引号时命令截断。 */
function psq(value) {
  return String(value).replaceAll("'", "''");
}

function fileEntry(role, filePath) {
  return {
    role,
    name: path.basename(filePath),
    sha256: sha256(filePath),
    size: fs.statSync(filePath).size,
  };
}

// ── 平台收尾:签名 + 产物归集,返回 files/signing 供 build-info ────────────────

function findSetupExe(makeBaseDir) {
  // 只认文件名含 setup 的 .exe(NSIS 产物目录里可能还有其它 exe)。
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full);
        if (found) return found;
      } else if (entry.name.endsWith('.exe') && entry.name.toLowerCase().includes('setup')) {
        return full;
      }
    }
    return null;
  }
  return walk(makeBaseDir);
}

async function finishWindows({ artifactDir, baseName, versionless, allowUnsigned, noSign, region }) {
  const makeBaseDir = path.join(DESKTOP_ROOT, 'out', 'make');
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${packagedAppName(region)}-${TARGET_PLATFORM_KEY}`);
  if (!fs.existsSync(packagedDir)) {
    console.error(`ERROR: packaged app directory missing: ${packagedDir}`);
    process.exit(1);
  }
  const setupExe = findSetupExe(makeBaseDir);
  if (!setupExe) {
    console.error(`ERROR: No Setup.exe found under ${makeBaseDir}`);
    process.exit(1);
  }

  // 签名已全部在 forge make 阶段完成,这里不再后置补签:
  //   - 包内 exe(Cindy/cindy-updater/loudness/node-pty/rg)由
  //     forge.config.ts 的 postPackage signPackagedExes 签;
  //   - 安装器 Setup.exe + 卸载器 Uninstall <App>.exe 由 NSIS maker 的
  //     win.sign(customSign)签(Issue #998)。
  // 两处都经 forge.config.ts 的 CINDY_WIN_SIGN_CMD 可插拔外部签名命令(发布方
  // 在构建环境注入,仓库不绑定任何签名实现)。
  // 门禁在拷贝进 release 产物目录之前跑:失败时产物目录不留「看起来能用」
  // 的未签名 Setup.exe。校验对象是 make 产出的源文件。
  const winSignCmd = noSign ? undefined : process.env.CINDY_WIN_SIGN_CMD;
  let installerSigned = false;
  if (noSign) {
    console.log('==> --no-sign: installer / uninstaller / internal exes are UNSIGNED');
  } else if (winSignCmd) {
    // make 阶段用同一签名命令已签全部 exe + installer + uninstaller;签名命令
    // 失败会让 make 直接挂掉(forge fail closed)。这里再验一道「产物确实带
    // Authenticode 签名块」,防外部命令被误配成 no-op(退出 0 但没签)时
    // build-info 记下假阳性签名状态。只验签名存在,不验证书链——构建机不一定
    // 信任发布证书,按 Valid 判定会误伤。
    // 坏状态清单:NotSigned(没签)与 HashMismatch(签名后文件被改/签名损坏)
    // 一票否决;UnknownError / NotTrusted 属「构建机不信任证书链」的正常状态,
    // 放行——这正是不按 Valid 判定的原因。
    const badSigStatuses = ['NotSigned', 'HashMismatch'];
    // execFileSync 数组传参:不经 cmd.exe,路径里的 % ^ & 等元字符不会被外层
    // shell 展开;psq 只需管 PowerShell 单引号字面量这一层。
    const sigStatus = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', `(Get-AuthenticodeSignature '${psq(setupExe)}').Status`],
      { encoding: 'utf8' },
    ).trim();
    if (badSigStatuses.includes(sigStatus)) {
      console.error(`ERROR: CINDY_WIN_SIGN_CMD 已设置且 make 成功,但 Setup.exe 签名状态为 ${sigStatus}。`);
      console.error('       外部签名命令疑似 no-op 或签名后文件被改动,请检查 CINDY_WIN_SIGN_CMD 配置与构建流程。');
      process.exit(1);
    }
    // 再全量扫一遍 packaged 目录:internalExesSigned 不能只凭签名命令在手就记
    // true——forge 的固定清单/递归范围若漏了某个包内 exe(热更 ZIP 正是从这个
    // 目录打的),这里兜底抓出来 fail closed,漏签 exe 在严格策略机器上会被拦。
    const badExes = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Get-ChildItem -Path '${psq(packagedDir)}' -Recurse -Filter *.exe | Get-AuthenticodeSignature | Where-Object { $_.Status -eq 'NotSigned' -or $_.Status -eq 'HashMismatch' } | ForEach-Object { $_.Status.ToString() + ' ' + $_.Path }`,
      ],
      { encoding: 'utf8' },
    ).trim();
    if (badExes) {
      console.error('ERROR: packaged 目录内以下 exe 签名不可用(未签 / 签名后被改动;forge 签名清单可能有遗漏):');
      console.error(badExes);
      process.exit(1);
    }
    installerSigned = true;
  } else if (!versionless && !allowUnsigned) {
    console.error('ERROR: 有版本的 Windows 打包要求 CINDY_WIN_SIGN_CMD(安装包 / 卸载器 / 内部 exe 均在 forge make 阶段签名)。');
    console.error('       缺签名的包在严格策略 Windows 机器上热更/启动/卸载会被拦。');
    console.error('       确要产出未签名包时加 --allow-unsigned。');
    process.exit(1);
  } else {
    console.log('==> CINDY_WIN_SIGN_CMD not set — installer / uninstaller / internal exes are UNSIGNED');
  }

  const installerPath = path.join(artifactDir, `${baseName}-Setup.exe`);
  fs.copyFileSync(setupExe, installerPath);

  const files = [fileEntry('installer', installerPath)];

  // 热更 ZIP 只对有版本的包有意义(版本无关包不参与热更新)。
  if (!versionless) {
    const hotfixZipPath = path.join(artifactDir, `${baseName}-hotfix.zip`);
    console.log('==> Creating hotfix ZIP from packaged app...');
    if (fs.existsSync(hotfixZipPath)) fs.unlinkSync(hotfixZipPath);
    execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${psq(packagedDir)}\\*' -DestinationPath '${psq(hotfixZipPath)}'`,
      ],
      { stdio: 'inherit' },
    );
    files.push(fileEntry('hotfix', hotfixZipPath));
  }

  return { files, signing: { installerSigned, internalExesSigned: Boolean(winSignCmd) } };
}

// Electron 在 Debian 系上的运行时依赖(与 electron-installer-debian 的默认清单一致)。
const LINUX_DEB_DEPENDS = [
  'libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils',
  'libatspi2.0-0', 'libuuid1', 'libsecret-1-0', 'libgbm1', 'libasound2', 'libdrm2',
];

function finishLinux({ artifactDir, baseName, version, region }) {
  const appName = packagedAppName(region);
  const packagedDir = path.join(DESKTOP_ROOT, 'out', `${appName}-${TARGET_PLATFORM_KEY}`);
  const files = [];

  // Packager may move a private temporary directory into out/ with mode 0700.
  fs.chmodSync(packagedDir, 0o755);

  console.log('==> Creating tar.gz from packaged app...');
  const tarPath = path.join(artifactDir, `${baseName}-${TARGET_PLATFORM_KEY}.tar.gz`);
  execFileSync('tar', [
    'czf', tarPath, '--owner=0', '--group=0',
    '-C', path.dirname(packagedDir), path.basename(packagedDir),
  ], { stdio: 'inherit' });
  files.push(fileEntry('archive', tarPath));

  console.log('==> Creating deb...');
  const pkgName = appName.toLowerCase();
  const installDir = `/opt/${appName}`;
  const stage = path.join(DESKTOP_ROOT, 'out', 'deb-stage');
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, 'DEBIAN'), { recursive: true });
  fs.cpSync(packagedDir, path.join(stage, installDir.slice(1)), { recursive: true, verbatimSymlinks: true });
  fs.mkdirSync(path.join(stage, 'usr', 'bin'), { recursive: true });
  fs.symlinkSync(`${installDir}/${appName}`, path.join(stage, 'usr', 'bin', pkgName));
  const iconDir = path.join(stage, 'usr', 'share', 'icons', 'hicolor', '512x512', 'apps');
  fs.mkdirSync(iconDir, { recursive: true });
  fs.copyFileSync(path.join(DESKTOP_ROOT, 'resources', 'icon.png'), path.join(iconDir, `${pkgName}.png`));
  const appsDir = path.join(stage, 'usr', 'share', 'applications');
  fs.mkdirSync(appsDir, { recursive: true });
  fs.writeFileSync(path.join(appsDir, `${pkgName}.desktop`), [
    '[Desktop Entry]',
    `Name=${appName}`,
    `Exec=${installDir}/${appName} %U`,
    `Icon=${pkgName}`,
    'Type=Application',
    'Terminal=false',
    'Categories=Development;',
    `StartupWMClass=${appName}`,
    'MimeType=x-scheme-handler/kwork;x-scheme-handler/cindy;x-scheme-handler/xdt-maker;',
    '',
  ].join('\n'));
  const installedKb = Number(execFileSync('du', ['-sk', stage], { encoding: 'utf8' }).split('\t')[0]);
  fs.writeFileSync(path.join(stage, 'DEBIAN', 'control'), [
    `Package: ${pkgName}`,
    `Version: ${version}`,
    'Architecture: amd64',
    'Maintainer: XD Inc.',
    `Installed-Size: ${installedKb}`,
    `Depends: ${LINUX_DEB_DEPENDS.join(', ')}`,
    'Section: devel',
    'Priority: optional',
    `Description: ${appName} desktop client`,
    '',
  ].join('\n'));
  // chrome-sandbox 必须 root 拥有 + setuid,否则内核禁用非特权 userns 时 Electron 起不来。
  fs.writeFileSync(path.join(stage, 'DEBIAN', 'postinst'), [
    '#!/bin/sh',
    'set -e',
    `chown root:root '${installDir}/chrome-sandbox'`,
    `chmod 4755 '${installDir}/chrome-sandbox'`,
    'command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true',
    'command -v gtk-update-icon-cache >/dev/null 2>&1 && gtk-update-icon-cache -q /usr/share/icons/hicolor || true',
    '',
  ].join('\n'), { mode: 0o755 });
  fs.writeFileSync(path.join(stage, 'DEBIAN', 'postrm'), [
    '#!/bin/sh',
    'command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database -q /usr/share/applications || true',
    '',
  ].join('\n'), { mode: 0o755 });
  const debPath = path.join(artifactDir, `${baseName}-amd64.deb`);
  execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', stage, debPath], { stdio: 'inherit' });
  fs.rmSync(stage, { recursive: true, force: true });
  files.push(fileEntry('installer', debPath));

  return { files, signing: { installerSigned: false, internalExesSigned: false } };
}

// ── Main ────────────────────────────────────────────────────────────────────

async function main() {
  // 打包本身不发布；只读通用构建 env，不要求 OSS 发布四件套。
  loadDotenv(undefined, { refreshReleaseConfig: false });
  let args;
  try {
    args = parsePackageArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  const { region, versionSpec, skipSmoke, allowUnsigned, noSign, purpose } = args;
  if (purpose === 'release' && execFileSync('git', ['status', '--porcelain'], { cwd: DESKTOP_ROOT, encoding: 'utf8' }).trim()) {
    throw new Error('正式包需要干净的工作区，以便将产物对应到提交');
  }
  // ensureBinary 的 CDN fallback 按此 region 选择清单基址；必须早于二进制准备。
  process.env.CINDY_AUTH_REGION = region;

  const isMac = TARGET_PLATFORM === 'darwin';
  if (!['win32', 'linux', 'darwin'].includes(TARGET_PLATFORM) || (isMac && process.arch !== TARGET_ARCH)) {
    throw new Error(`不支持在 ${process.platform}-${process.arch} 上打包。`);
  }
  if (isMac && (!versionSpec || !/^\d+\.\d+\.\d+$/.test(versionSpec) || skipSmoke)) {
    throw new Error('macOS 打包要求显式版本和成品启动校验。');
  }
  const { version, versionless } = await resolvePackageVersion(versionSpec, () =>
    fetchCdnBaselineVersion(TARGET_PLATFORM_KEY, region),
  );

  console.log('='.repeat(60));
  console.log(`==> Package Cindy desktop`);
  console.log(`    platform: ${TARGET_PLATFORM_KEY}`);
  console.log(`    region:   ${region}`);
  console.log(`    version:  ${versionless ? `(版本无关,占位 ${version},不参与热更新)` : version}`);
  console.log('='.repeat(60));

  // Claude/Codex/Pi 都不进安装包(forge extraResource 不含它们),由 packaged
  // runtime 首启时复用系统 CLI 或从 CDN 安装到 userData,打包阶段无需预下载。
  // ripgrep 是唯一进包的 agent 二进制,这里按 pin 预 ensure(缓存命中即跳过),
  // 在昂贵的 forge make 之前尽早失败;forge prePackage 的 stageRipgrep 仍会兜底校验。
  await ensureBinary('ripgrep', TARGET_PLATFORM_KEY);

  runDbValidate();

  // 版本号临时写入 package.json(asar 内 app.getVersion() 的来源),退出自动恢复。
  writePackageVersion(version);

  // 产物基名:磁盘文件名统一 kwork-*(与用户看到的产品名一致)。
  const baseName = artifactBaseName({ version, versionless });
  const meta = collectBuildMeta();

  // 本轮目标产物目录构建前先清:构建失败时不能给同一路径留上一轮的旧
  // build-info.json / 安装包(看起来像可发布结果,易被人工分发或发布侧误取)。
  const artifactDir = path.join(
    REPO_RELEASE_DIR,
    ...artifactRelDir({ version, versionless, platformKey: TARGET_PLATFORM_KEY }).split('/'),
  );
  fs.rmSync(artifactDir, { recursive: true, force: true });

  cleanOutDir();
  runForgeMake({ region, version, noSign });

  const packagedDir = path.join(
    DESKTOP_ROOT,
    'out',
    `${packagedAppName(region)}-${TARGET_PLATFORM_KEY}`,
  );
  const appName = packagedAppName(region);
  const resourcesDir = isMac
    ? path.join(packagedDir, `${appName}.app`, 'Contents', 'Resources')
    : path.join(packagedDir, 'resources');
  verifyPackagedSourceMetadata({ resourcesDir, expectedCommit: meta.commitSha });
  verifyPackagedDrizzle(path.join(resourcesDir, 'drizzle'));

  if (!isMac) {
    if (skipSmoke) {
      console.log('==> Skipping packaged smoke test (--skip-smoke)');
    } else {
      runSmokeTest(TARGET_PLATFORM, TARGET_ARCH, region);
    }
  }

  // 产物目录(本轮开始前已清空)
  fs.mkdirSync(artifactDir, { recursive: true });

  // 归集途中(如 hotfix ZIP 制作)失败时清掉本轮产物目录:安装器已拷入
  // 而 build-info.json 未写的半成品目录看起来像可发布结果,不能留。
  let files, signing, buildInfoPath;
  try {
    if (isMac) {
      const { archivePath, hotfixPath } = finishMacPackage({
        packagedDir, artifactDir, baseName, appName, arch: TARGET_ARCH,
      });
      files = [fileEntry('installer', archivePath), fileEntry('hotfix', hotfixPath)];
      signing = { mode: 'adhoc' };
    } else if (TARGET_PLATFORM === 'linux') {
      ({ files, signing } = finishLinux({ artifactDir, baseName, version, region }));
    } else {
      ({ files, signing } = await finishWindows({
        artifactDir,
        baseName,
        versionless,
        allowUnsigned,
        noSign,
        region,
      }));
    }

    const buildInfo = buildBuildInfo({
      version,
      versionless,
      region,
      platform: TARGET_PLATFORM,
      arch: TARGET_ARCH,
      commitSha: meta.commitSha,
      electronVersion: meta.electronVersion,
      schemaVersionMax: meta.schemaVersionMax,
      migrationFiles: meta.migrationFiles,
      files,
      signing,
    });
    buildInfoPath = path.join(artifactDir, 'build-info.json');
    fs.writeFileSync(buildInfoPath, JSON.stringify(buildInfo, null, 2) + '\n');

    // 发布配套:把 docs 里的发版公告随产物一起带出(版本化包才有公告)。
    // 有则拷进产物目录,没有不阻塞打包(公告可后补,再单独手动放)。
    if (!versionless) {
      const repoRoot = path.resolve(DESKTOP_ROOT, '..', '..', '..');
      const noticeSrc = path.join(repoRoot, 'docs', 'release', `发版公告-${version}.json`);
      if (fs.existsSync(noticeSrc)) {
        fs.copyFileSync(noticeSrc, path.join(artifactDir, path.basename(noticeSrc)));
        console.log(`==> Copied release notice → ${path.join(artifactDir, path.basename(noticeSrc))}`);
      }
    }
  } catch (err) {
    fs.rmSync(artifactDir, { recursive: true, force: true });
    throw err;
  }

  console.log('');
  console.log('=== Package complete ===');
  console.log(`Artifacts:  ${artifactDir}`);
  for (const f of files) {
    console.log(`  [${f.role}] ${f.name}  ${(f.size / 1024 / 1024).toFixed(1)} MB  sha256=${f.sha256.slice(0, 12)}…`);
  }
  console.log(`Build info: ${buildInfoPath}`);
  if (purpose === 'release') {
    await packageReady(artifactDir, { component: 'client', platform: TARGET_PLATFORM_KEY,
      version, commit: meta.commitSha, files });
  }
  if (versionless) {
    console.log('注意: 版本无关包(0.0.0)不参与热更新,仅供本地/社区使用,不能作为发布产物。');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
