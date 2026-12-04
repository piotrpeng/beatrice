// Modified by the Kwork project.
import { execFileSync, execSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { FuseV1Options, FuseVersion } from '@electron/fuses';
import { rebuild as electronRebuild } from '@electron/rebuild';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { VitePlugin } from '@electron-forge/plugin-vite';
import type { ForgeConfig } from '@electron-forge/shared-types';
import {
  BRAND_IDENTITY,
  allDeepLinkSchemes,
  brandAppId,
  brandBundleIdPrefix,
  brandExecutableName,
  resolveCindyRegion,
} from '@cindy/maker-shared/brand-identity';
import {
  pruneNodePtyPrebuilds,
  prunePackagedMigrationSnapshots,
  prunePackagedRuntime,
} from './forge-prune-runtime';
import { copyRuntimeDependencyTrees as copyRuntimeTrees } from './forge-runtime-deps';
import { packagedResourcesPath, stagePackagedThirdPartyNotices } from './forge-third-party-notices';
import { verifyViteReleaseBundle } from './scripts/ci/vite-release-bundle.mjs';
import { READ_SHEET_RUNTIME_PACKAGES } from '../../packages/lizi-mcps/src/cindy-docs/readSheetRuntimeDeps';
import { reviewPdfRuntimePackages } from './src/main/reviewer/reviewPdfRuntimeDeps';
import {
  validateBundledWindowsUpdaterRuntime,
  WINDOWS_UPDATER_RUNTIME_DIRECTORY,
} from './src/main/windowsUpdaterPrerequisites';

const _require = createRequire(__filename);

// Windows 与 Linux 使用 x64，macOS 验收包使用 Apple Silicon。
const targetPlatform = process.platform;
const isWindowsTarget = targetPlatform === 'win32';
const isLinuxTarget = targetPlatform === 'linux';
const isMacTarget = targetPlatform === 'darwin';
const targetArch = isMacTarget ? 'arm64' : 'x64';
const TARGET_KEY = `${targetPlatform}-${targetArch}`;

function assertPackageTarget(platform: string, arch: string): void {
  if (platform !== targetPlatform || arch !== targetArch) {
    throw new Error(
      `[forge] 本仓桌面端只支持 ${TARGET_KEY} 打包,收到 ${platform}-${arch}。` +
        '打包目标跟随宿主平台,不支持交叉打包。',
    );
  }
}

const CINDY_SOURCE_METADATA_PATH = path.join(__dirname, 'resources', 'cindy-source.json');

function resolveSourceCommit(): string {
  return execSync('git rev-parse HEAD', { cwd: __dirname, encoding: 'utf8' }).trim();
}

function formatLocalBuildTime(date = new Date()): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const absoluteOffset = Math.abs(offsetMinutes);
  const offsetHours = Math.floor(absoluteOffset / 60);
  const offsetRemainder = absoluteOffset % 60;
  return [
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`,
    `${sign}${pad(offsetHours)}:${pad(offsetRemainder)}`,
  ].join('');
}

/**
 * Stage the source identity file before electron-packager copies extraResource
 * files into the application. It is generated at build time so installed
 * Kwork can identify the exact source checkout that produced it, even when
 * package.json still contains the 0.0.0 placeholder.
 */
function stageCindySourceMetadata(): void {
  const sourceCommit = resolveSourceCommit();
  const builtAt = formatLocalBuildTime();
  fs.writeFileSync(
    CINDY_SOURCE_METADATA_PATH,
    `${JSON.stringify({ sourceCommit, builtAt }, null, 2)}\n`,
    'utf8',
  );
  console.log(`[forge:prePackage] staged source metadata (${sourceCommit})`);
}

function removeCindySourceMetadata(): void {
  fs.rmSync(CINDY_SOURCE_METADATA_PATH, { force: true });
}

// ── 构建期身份(2026-07-17 Cindy 渠道分叉) ─────────────────────────────────────
// 区域默认 global;中国大陆包由发布脚本显式注入 CINDY_AUTH_REGION=cn。appId 随区域
// 派生(com.xd.cindycn / com.xd.cindy),必须与运行时 shared/brandRegion
// (经 vite.main.config 的 VITE_CINDY_AUTH_REGION define 烘焙)同源——AUMID
// 三位一体:NSIS appId = 运行时 setAppUserModelId = 快捷方式 AUMID。
const CINDY_REGION = resolveCindyRegion(
  process.env.CINDY_AUTH_REGION?.trim() || process.env.VITE_CINDY_AUTH_REGION,
);
// 把归一化后的区域回写给 vite 构建(plugin-vite 与 forge 同进程,loadEnv 读
// process.env):防止「只设 CINDY_AUTH_REGION 直跑 forge」时 NSIS appId 用
// global 而 main 烘焙的 CURRENT_APP_ID 落回 cn——AUMID 漂移 = toast 静默丢失。
process.env.VITE_CINDY_AUTH_REGION = CINDY_REGION;
const CINDY_APP_ID = brandAppId(CINDY_REGION);
/**
 * 可执行文件基名,按区域派生(cn/global 同值 'Cindy',dev 'CindyDev';
 * 2026-07-26 显示名统一决策,cn/global 文件层双装隔离随之放弃,见
 * brandIdentity.ts executableNameByRegion doc)。运行时 userData 目录由 main
 * 入口按同一区域切换(src/main/regionUserData.ts),两端从 brand-identity
 * 同源派生,cn/global 数据仍分库。
 */
const CINDY_EXE = brandExecutableName(CINDY_REGION);
/** 更新器二进制文件名(cindy-updater.exe)。 */
const UPDATER_EXE = `${BRAND_IDENTITY.updaterName}.exe`;

// discord.js is externalized from the main Vite bundle because its circular
// CommonJS graph crashes when Rollup reorders it. Its dependency tree contains
// version conflicts, so it is copied with parent-relative node_modules layout
// instead of being flattened into the generic runtime dep list below.
const DISCORD_RUNTIME_DEPS = [
  'discord.js',
];

// Workspace 用 bun 的 `linker = "hoisted"`（bunfig.toml），所有依赖都只在根 node_modules/ 下，
// apps/desktop/node_modules/ 里连 symlink 都没建。electron-packager 只扫
// apps/desktop/node_modules/，会漏掉 better-sqlite3 这类原生模块。
// 这里把 better-sqlite3 及其运行时依赖物理拷贝进 packaged app 的 node_modules/,
// 之后针对 packaged buildPath 显式触发 @electron/rebuild —— forge 默认的 rebuild
// 是针对 apps/desktop/node_modules 扫描的，那里是空的，所以我们必须自己来一遍。
// rebuild 完成后 AutoUnpackNativesPlugin 才能在 asar 阶段识别 .node 并 unpack 到
// app.asar.unpacked/ 下。
// `@larksuiteoapi/node-sdk` itself is bundled inline by Vite, but its compiled
// lib does `require("protobufjs/minimal")` which rollup-commonjs can't inline,
// so it survives into the runtime bundle and must be resolvable from the
// packaged app's node_modules. Ship the full protobufjs runtime closure
// (9 `@protobufjs/*` helpers + `long`). protobufjs >=7.6 dropped
// `@protobufjs/inquire` (the eval-based dynamic require was removed in its
// 2026 security fixes) — don't re-add it, resolvePackageDir would throw.
const NATIVE_RUNTIME_DEPS = [
  'better-sqlite3',
  'bindings',
  'file-uri-to-path',
  'protobufjs',
  '@protobufjs/aspromise',
  '@protobufjs/base64',
  '@protobufjs/codegen',
  '@protobufjs/eventemitter',
  '@protobufjs/fetch',
  '@protobufjs/float',
  '@protobufjs/path',
  '@protobufjs/pool',
  '@protobufjs/utf8',
  'long',
  // turndown (浏览器配方 HTML→Markdown) 被 vite 内联，但它的 cjs 入口运行时 require domino，
  // 解析不到时会在启动时报 Cannot find module。
  '@mixmark-io/domino',
  // @parcel/watcher: file-browser 用的 OS 原生 watcher。N-API 模块, 无需
  // electron-rebuild, 但平台特定子包 @parcel/watcher-win32-x64 必须跟主包一起
  // 进包, 否则运行时 require('@parcel/watcher') 找不到 .node。
  // 子包常量在 bundleNativeDeps 里拼进依赖列表。
  // wrapper.js 还运行时 require: picomatch / is-glob / detect-libc。
  '@parcel/watcher',
  'detect-libc',
  'picomatch',
  'is-glob',
  'is-extglob', // is-glob 的运行时依赖
  // sharp (maker-core image-resizer 用): 主包 + @img/sharp-win32-x64 子包
  // (子包常量在 bundleNativeDeps 里拼进依赖列表)。sharp 走 prebuilt 二进制路线,
  // 不需要 electron-rebuild — 它通过 N-API 兼容多 ABI, 直接 require 就能用。
  // sharp 0.34+ 的 runtime 闭包: @img/colour (替代老的 color 链) + semver
  // (上面 protobufjs 那块没用到, 这里 sharp/lib/libvips.js 显式 require) +
  // detect-libc (已经在 @parcel/watcher 那块声明过,这里不重复)。
  'sharp',
  '@img/colour',
  'semver',
  // ssh2 (remote-ssh): 主体纯 JS, vite externalizes 整包 + 可选 native dep
  // cpu-features (cpu-features 的 postinstall 默认被包管理器忽略, 缺 .node 时
  // ssh2 走纯 JS fallback)。packaged app 需要带 ssh2 主体 + 私钥/认证用的
  // 运行时闭包 (asn1 解 RSA, bcrypt-pbkdf 解加密私钥, 各自的 dep)。
  // cpu-features 故意不带 — 缺它 ssh2 自动 fallback, 带了反而要单独 build .node, 不值。
  'ssh2',
  'asn1',
  'safer-buffer',
  'bcrypt-pbkdf',
  'tweetnacl',
  // ssh-config (remote-ssh): 解析 ~/.ssh/config。纯 JS 但 vite 不 bundle,
  // 必须随包带运行时 require。
  'ssh-config',
  // ws (codex remote transport, P2): SshDaemonTransport 用 ws/lib/receiver
  // + ws/lib/sender 给 SSH-bridged codex daemon 通道做 WebSocket frame 编解码。
  // 跟 ssh2 / ssh-config 同模式: 纯 JS 主体 vite externalize 后必须随 packaged
  // app 带。bufferutil / utf-8-validate 是可选 native 加速依赖, 缺失自动 fallback
  // 纯 JS, 故不强带。
  'ws',
  // playwright-core (@cindy/browser-control-runtime 的运行时依赖): vendored 浏览器
  // runtime 通过 `require('playwright-core')` 加载它来驱动 act / snapshot / 截图 /
  // 交互等 Playwright 路径。vite externalize 后, packaged app 的 node_modules 只含
  // 本表的包 —— 不带它则打包版任何 Playwright 路径 `Cannot find module 'playwright-core'`
  // (dev 靠 workspace hoist 不暴露)。同 ssh2 纯 JS 模式; 其 dependencies 为空,
  // 无需带运行时闭包。注意: 该 runtime 用 CDP 接管用户已装 Chrome, 不需要
  // playwright 自带的浏览器二进制, 故只带 JS 模块即可。
  'playwright-core',
  // node-pty (RSB 终端 tab 的 PTY 后端): .node 原生模块, 跟 better-sqlite3 同款 ——
  // 必须 electron-rebuild (Node ABI ≠ Electron ABI), 必须随 packaged app 带,
  // AutoUnpackNativesPlugin 会把 .node 提取到 app.asar.unpacked/。main 进程通过
  // createRequire 在运行时 require, 不让 vite bundle (见 vite.main.config.ts external)。
  'node-pty',
  // node-addon-api: node-pty 的构建期依赖 (其 dependencies 里唯一一项)。hoisted 布局
  // 下 apps/desktop/node_modules 为空, 若不显式随包带上, electron-rebuild 在 packaged
  // buildPath 里对 node-pty 跑 node-gyp 时, binding.gyp 的 `require('node-addon-api')`
  // 会 Cannot find module 直接炸 (better-sqlite3 不踩是因为它用 bindings 而非 node-addon-api)。
  // header-only, rebuild 后即无用但体积极小, 随包带无妨。
  'node-addon-api',
  // undici (同 @cindy/browser-control-runtime 运行时依赖): vendored runtime 的
  // CDP 网络层 (_generated/leaf/src/infra/net/undici-runtime.ts) 通过
  // `createRequire(...).require('undici')` 懒加载它建 pinned dispatcher —— 任何
  // CDP 路径 (navigate/snapshot/act 等托管 Chrome 起来后) 都会用到。和
  // playwright-core 同因: vite externalize 懒 require、不在本表则 packaged app
  // `Cannot find module 'undici'`(dev 靠 hoist 不暴露)。undici dependencies 为空,
  // 无需带闭包。注: 这是 vendored runtime 里仅有的两个运行时外部 require 之一
  // (另一个是 playwright-core),已全覆盖。
  'undici',
  // loudness (录音时静音): Windows 后端是个捆绑的 .exe, 必须运行时按 __dirname
  // 找 — 所以随包带, 不让 vite bundle。它只在 Windows 上有实现, 而本仓只发
  // Windows x64, 故无条件带。
  'loudness',
];

/**
 * @parcel/watcher 的 prebuilt 二进制按 platform-arch 拆进独立子包, 主包运行时按
 * process.platform/arch 动态 require。只带当前目标对应的子包。
 */
const PARCEL_WATCHER_PLATFORM_PKG = isLinuxTarget
  ? '@parcel/watcher-linux-x64-glibc'
  : `@parcel/watcher-${TARGET_KEY}`;

/**
 * sharp 的 prebuilt 二进制按 platform-arch 拆进 @img/sharp-{platform}-{arch}。
 *
 * Windows 上没有独立的 libvips 包 — libvips-42.dll / libvips-cpp-*.dll 直接和 .node
 * 一起塞在 @img/sharp-win32-x64/lib/ 里, 所以只带主包这一个就够了。
 * (asar.unpack 规则需要单独覆盖这个 dir, 见 packagerConfig.asar 注释。)
 */
const SHARP_PLATFORM_PKGS = [
  `@img/sharp-${TARGET_KEY}`,
  ...(isWindowsTarget ? [] : [`@img/sharp-libvips-${TARGET_KEY}`]),
];

// Locate a package's directory on disk. Some packages ship a strict `exports`
// map that hides the obvious resolve targets:
//   - `long` blocks `./package.json` but exposes a main entry → walk up from
//     the bare specifier resolve.
//   - `@img/sharp-win32-x64` blocks BOTH `./package.json` AND the bare
//     specifier (no main), but exposes `./package` → resolve that, it points
//     at package.json directly.
// Final fallback: locate via the workspace root's hoisted node_modules path
// (we use bun linker=hoisted, so every dep lives under root node_modules).
function resolvePackageDir(dep: string, fromDirs?: string[]): string {
  // fromDirs: 从这些目录的视角解析(require.resolve 的 paths 选项)。用于消歧
  // 多版本依赖 —— hoisted 布局下 root node_modules 只留一个版本, 若被别的包的
  // 版本占了, 直接 resolve 会拿错版本, node-pty 的 binding.gyp
  // `require('node-addon-api').targets` 会因 undefined 而炸。传 node-pty 目录当
  // fromDirs 就能锁定它实际用的那一版 (nested 或 hoisted 都覆盖)。
  if (fromDirs && fromDirs.length > 0) {
    try {
      return path.dirname(_require.resolve(`${dep}/package.json`, { paths: fromDirs }));
    } catch {
      // ignore, fall through to default resolution
    }
  }
  try {
    return path.dirname(_require.resolve(`${dep}/package.json`, resolveOptions(fromDirs)));
  } catch {
    // ignore, try next strategy
  }
  try {
    // sharp-style: `./package` exports map entry → resolves to package.json
    const pkgJson = _require.resolve(`${dep}/package`, resolveOptions(fromDirs));
    if (pkgJson.endsWith('package.json')) return path.dirname(pkgJson);
  } catch {
    // ignore, try next strategy
  }
  try {
    let dir = path.dirname(_require.resolve(dep, resolveOptions(fromDirs)));
    while (dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) {
        const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
        if (pkg.name === dep) return dir;
      }
      dir = path.dirname(dir);
    }
  } catch {
    // ignore, try final filesystem fallback
  }
  // Final fallback: bun hoisted layout — every dep is at <repo>/node_modules/<dep>.
  // __dirname is apps/desktop, so repo root is two levels up.
  const hoisted = path.join(__dirname, '..', '..', 'node_modules', dep);
  if (fs.existsSync(path.join(hoisted, 'package.json'))) return hoisted;
  throw new Error(`[forge] cannot locate package dir for "${dep}"`);
}

function resolveOptions(fromDirs?: string[]): { paths: string[] } | undefined {
  return fromDirs && fromDirs.length > 0 ? { paths: fromDirs } : undefined;
}

function copyDiscordRuntimeDeps(destModules: string): void {
  copyRuntimeDependencyTrees(DISCORD_RUNTIME_DEPS, destModules);
}

function copyRuntimeDependencyTrees(deps: readonly string[], destModules: string): void {
  copyRuntimeTrees(deps, destModules, resolvePackageDir);
}

function resolveCachedElectronZipDir(version: string, arch: string): string | undefined {
  // Linux 由 @electron/get 自己读写 ~/.cache/electron。
  if (!isWindowsTarget) return undefined;
  // 只在 Windows 上查 electron 的 zip 缓存(路径是 Windows 的 AppData 布局,
  // 目标平台就是 win32,没有别的分支)。
  const fileName = `electron-v${version}-win32-${arch}.zip`;
  const cacheRoot = path.join(os.homedir(), 'AppData', 'Local', 'electron', 'Cache');
  if (!fs.existsSync(cacheRoot)) return undefined;
  for (const entry of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const zipPath = path.join(cacheRoot, entry.name, fileName);
    if (fs.existsSync(zipPath) && fs.statSync(zipPath).size > 1_000_000) {
      return path.dirname(zipPath);
    }
  }
  return undefined;
}

function copyAgentIslandSounds(buildPath: string): void {
  const src = path.join(__dirname, 'native', 'agent-island', 'sounds');
  const dst = path.join(buildPath, 'native', 'agent-island', 'sounds');
  if (!fs.existsSync(src)) {
    throw new Error(`[forge:afterCopy] agent-island sounds missing at ${src}`);
  }
  fs.mkdirSync(dst, { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
  const doneSound = path.join(dst, 'gem-collect.mp3');
  if (!fs.existsSync(doneSound)) {
    throw new Error(`[forge:afterCopy] gem-collect.mp3 missing after copy at ${doneSound}`);
  }
  console.log(`[forge:afterCopy] agent-island sounds -> ${dst}`);
}

/**
 * 将当前目标的 sqlite-vec 动态库放入 app.asar.unpacked/native/sqlite-vec/。
 */
function copySqliteVecBinary(buildPath: string): void {
  const file = isMacTarget ? 'vec0.dylib' : isLinuxTarget ? 'vec0.so' : 'vec0.dll';
  const src = path.join(__dirname, 'native', 'sqlite-vec', TARGET_KEY, file);
  if (!fs.existsSync(src)) {
    throw new Error(`[forge:afterCopy] sqlite-vec binary not found at ${src}`);
  }
  const dst = path.join(buildPath, 'native', 'sqlite-vec', TARGET_KEY);
  fs.mkdirSync(dst, { recursive: true });
  fs.copyFileSync(src, path.join(dst, file));
  console.log(`[forge:afterCopy] sqlite-vec ${TARGET_KEY}/${file} -> ${dst}`);
}

function bundleNativeDeps(buildPath: string): void {
  const destModules = path.join(buildPath, 'node_modules');
  fs.mkdirSync(destModules, { recursive: true });
  // 静态列表 + Windows x64 的 @parcel/watcher 子包 + Windows x64 的 sharp 子包。
  const deps = [
    ...NATIVE_RUNTIME_DEPS,
    PARCEL_WATCHER_PLATFORM_PKG,
    ...SHARP_PLATFORM_PKGS,
    // Reviewer PDF utility 的 canvas wrapper 由 Vite externalize；正式包必须
    // 同时带 wrapper 与目标平台的预编译 binding，不能依赖 workspace hoist。
    ...reviewPdfRuntimePackages(targetPlatform, targetArch),
  ];
  // node-addon-api 必须解析成 node-pty 实际依赖的那一版 (7.x, 有 `.targets`),
  // 不能让它退化到 root 可能 hoist 的 1.7.2。以 node-pty 目录为解析起点。
  const nodePtyDir = resolvePackageDir('node-pty');
  for (const dep of deps) {
    const src = dep === 'node-addon-api'
      ? resolvePackageDir(dep, [nodePtyDir])
      : resolvePackageDir(dep);
    const dst = path.join(destModules, dep);
    // Scoped packages (`@protobufjs/aspromise`) need their `@scope` parent
    // dir created before cpSync — cpSync only mkdir's the leaf.
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.rmSync(dst, { recursive: true, force: true });
    fs.cpSync(src, dst, { recursive: true, dereference: true });
    console.log(`[forge:afterCopy] bundled native dep: ${dep} <- ${src}`);
  }
  copyDiscordRuntimeDeps(destModules);
  copyRuntimeDependencyTrees(READ_SHEET_RUNTIME_PACKAGES, destModules);
}

// 针对 packaged buildPath 的 node_modules 强制重建 better-sqlite3 —— force:true 确保
// 即使根 node_modules 里的 .node 是 Node ABI（install 默认），也会被 Electron ABI
// 覆盖重编。编完的 .node 落在 build/Release/better_sqlite3.node,下游
// AutoUnpackNativesPlugin 会在 asar 打包时把它提取到 app.asar.unpacked/。
async function rebuildNativeDepsInPackage(
  buildPath: string,
  electronVersion: string,
  arch: string,
): Promise<void> {
  console.log(
    `[forge:afterCopy] rebuilding native modules (better-sqlite3, node-pty) for Electron ${electronVersion} (${arch})...`,
  );
  // Linux 打包机没有 C/C++ 工具链,改用入库的预编译件:
  //   - better_sqlite3.node:官方 better-sqlite3-v12.11.1-electron-v146-linux-x64
  //   - pty.node:N-API 模块(与 Electron ABI 无关),Debian 12 容器里编译
  // 两者 glibc 要求均 <= 2.34。换 Electron 大版本或这两个包的版本要重新取。
  if (isLinuxTarget) {
    for (const [mod, file] of [['better-sqlite3', 'better_sqlite3.node'], ['node-pty', 'pty.node']]) {
      const releaseDir = path.join(buildPath, 'node_modules', mod, 'build', 'Release');
      fs.mkdirSync(releaseDir, { recursive: true });
      fs.copyFileSync(path.join(__dirname, 'native', 'linux-x64', mod, file), path.join(releaseDir, file));
    }
  } else {
    await electronRebuild({
      buildPath,
      electronVersion,
      arch,
      force: true,
      onlyModules: ['better-sqlite3', 'node-pty'],
    });
  }
  const sqliteNative = path.join(
    buildPath,
    'node_modules',
    'better-sqlite3',
    'build',
    'Release',
    'better_sqlite3.node',
  );
  if (!fs.existsSync(sqliteNative)) {
    throw new Error(
      `[forge:afterCopy] rebuild reported success but ${sqliteNative} is missing`,
    );
  }
  // node-pty 的 .node 在 build/Release/pty.node。跟 better-sqlite3 一样,缺了直接
  // 抛出,避免发出无法启动 PTY 的包。
  const ptyNative = path.join(
    buildPath,
    'node_modules',
    'node-pty',
    'build',
    'Release',
    'pty.node',
  );
  if (!fs.existsSync(ptyNative)) {
    throw new Error(
      `[forge:afterCopy] rebuild reported success but ${ptyNative} is missing`,
    );
  }

  console.log(`[forge:afterCopy] rebuild ok: ${sqliteNative}, ${ptyNative}`);
  // Rebuild is done: drop build-only sources and other platforms' node-pty prebuilds.
  // The target's own prebuild dir stays as a fallback behind build/Release.
  prunePackagedRuntime(buildPath);
  pruneNodePtyPrebuilds(buildPath, `${targetPlatform}-${arch}`);
}

const isDev = process.env.NODE_ENV !== 'production' && !process.argv.includes('make') && !process.argv.includes('package');
const prebuiltViteDir = !isDev && isWindowsTarget && process.env.KWORK_RELEASE_VITE_DIR
  ? verifyViteReleaseBundle(process.env.KWORK_RELEASE_VITE_DIR, __dirname)
  : undefined;
if (!(isWindowsTarget || isLinuxTarget || isMacTarget) || (isMacTarget && process.arch !== targetArch)) {
  throw new Error(`[forge] 不支持当前构建环境 ${process.platform}-${process.arch}。`);
}

function reuseReleasedUpdater(destExe: string): boolean {
  const archive = process.env.KWORK_UPDATER_RELEASE_ZIP;
  const expectedHash = process.env.KWORK_UPDATER_RELEASE_SHA256;
  if (!archive && !expectedHash) return false;
  if (!archive || !path.isAbsolute(archive) || !expectedHash || !/^[a-f0-9]{64}$/i.test(expectedHash)) {
    throw new Error('[forge] updater reuse requires an absolute release ZIP path and its recorded SHA256');
  }

  const hash = createHash('sha256');
  const fd = fs.openSync(archive, 'r');
  try {
    const buffer = Buffer.alloc(1024 * 1024);
    let bytesRead: number;
    while ((bytesRead = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  if (hash.digest('hex') !== expectedHash.toLowerCase()) {
    throw new Error('[forge] updater release ZIP SHA256 mismatch');
  }

  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const metadata = JSON.parse(execFileSync(tar, ['-xOf', archive, 'resources/cindy-source.json'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024,
  }));
  const sourceCommit = metadata?.sourceCommit;
  if (typeof sourceCommit !== 'string' || !/^[a-f0-9]{40}$/i.test(sourceCommit)) {
    throw new Error('[forge] updater release ZIP has no valid source commit');
  }

  const sourcePath = 'client/apps/desktop/cindy-updater';
  const git = (args: string[]) => execFileSync('git', args, { cwd: __dirname, encoding: 'utf8' }).trim();
  if (git(['rev-parse', `${sourceCommit}:${sourcePath}`]) !== git(['rev-parse', `HEAD:${sourcePath}`])
    || git(['status', '--porcelain', '--untracked-files=normal', '--', 'cindy-updater'])) {
    throw new Error(`[forge] current updater source differs from the release at ${sourceCommit}`);
  }

  const binary = execFileSync(tar, ['-xOf', archive, `resources/${UPDATER_EXE}`], { maxBuffer: 16 * 1024 * 1024 });
  if (binary.subarray(0, 2).toString('ascii') !== 'MZ') {
    throw new Error('[forge] updater release ZIP has no valid Windows executable');
  }
  fs.writeFileSync(destExe, binary);
  console.log(`[forge:prePackage] Reused ${UPDATER_EXE} from verified release ${sourceCommit}`);
  return true;
}

/** Stage the Windows updater from Cargo, or from a verified release with identical source. */
function buildCindyUpdater(): void {
  const destExe = path.join(__dirname, 'resources', UPDATER_EXE);
  if (reuseReleasedUpdater(destExe)) return;

  console.log(`[forge:prePackage] Building ${UPDATER_EXE} (Rust + Tauri)...`);

  const updaterRoot = path.join(__dirname, 'cindy-updater', 'src-tauri');
  if (!fs.existsSync(updaterRoot)) {
    throw new Error(`[forge] cindy-updater source missing at ${updaterRoot}`);
  }

  // winget-installed Rust may not be on PATH in this shell session, fall
  // back to the well-known per-user install location.
  const cargoBin = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, '.cargo', 'bin', 'cargo.exe')
    : 'cargo';
  const cargo = fs.existsSync(cargoBin) ? cargoBin : 'cargo';

  const t0 = Date.now();
  const r = spawnSync(
    cargo,
    ['build', '--release', '--manifest-path', path.join(updaterRoot, 'Cargo.toml')],
    { stdio: 'inherit' },
  );
  if (r.error) {
    throw new Error(`[forge] failed to invoke cargo (${cargo}): ${r.error.message}`);
  }
  if (r.status !== 0) {
    throw new Error(`[forge] cargo build --release failed with exit code ${r.status}`);
  }

  const builtExe = path.join(updaterRoot, 'target', 'release', UPDATER_EXE);
  if (!fs.existsSync(builtExe)) {
    throw new Error(`[forge] cargo build succeeded but ${builtExe} is missing`);
  }

  // 替换 exe 内嵌 manifest, 声明 SupportedOS=Vista+ 让 Windows 跳过 PCA
  // (程序兼容性助手) 启发式——否则 exe 名带 "update" 会被 PCA 误判为
  // "安装失败的安装程序", 弹"可能未正确安装此程序"对话框。
  // 走 mt.exe 后处理而不是 build.rs 嵌资源, 是因为 tauri-build 自己已经
  // 在 ID 1 嵌了一个 manifest, 第二个 manifest 会触发 CVT1100。mt.exe
  // -outputresource:xxx;#1 直接覆盖 ID 1 那个, 不冲突。
  patchUpdaterManifest(builtExe);

  fs.copyFileSync(builtExe, destExe);
  const sizeMb = (fs.statSync(destExe).size / (1024 * 1024)).toFixed(2);
  console.log(`[forge:prePackage] ${UPDATER_EXE} → ${destExe} (${sizeMb} MB, ${Date.now() - t0}ms)`);
}

/**
 * 在 Windows SDK 安装目录里找 mt.exe (manifest tool)。优先用最新版 SDK 的
 * x64 版本; 找不到时给清晰的错(让构建机至少装一次 Win10 SDK)。
 */
function findMtExe(): string {
  const candidates = [
    'C:\\Program Files (x86)\\Windows Kits\\10\\bin',
    'C:\\Program Files\\Windows Kits\\10\\bin',
  ];
  for (const base of candidates) {
    if (!fs.existsSync(base)) continue;
    // 子目录形如 10.0.22621.0, 取版本号最大的
    const versions = fs.readdirSync(base)
      .filter((d) => /^10\.\d+\.\d+\.\d+$/.test(d))
      .sort()
      .reverse();
    for (const v of versions) {
      const mt = path.join(base, v, 'x64', 'mt.exe');
      if (fs.existsSync(mt)) return mt;
    }
    // 老 SDK 直接放 bin\x64 下没版本号子目录
    const flat = path.join(base, 'x64', 'mt.exe');
    if (fs.existsSync(flat)) return flat;
  }
  throw new Error(
    '[forge] mt.exe not found. Install Windows 10/11 SDK and ensure ' +
    '"C:\\Program Files (x86)\\Windows Kits\\10\\bin\\<ver>\\x64\\mt.exe" exists.',
  );
}

function patchUpdaterManifest(exePath: string): void {
  const manifestPath = path.join(__dirname, 'cindy-updater', 'src-tauri', 'cindy-updater.manifest');
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`[forge] manifest missing at ${manifestPath}`);
  }
  const mt = findMtExe();
  // -outputresource:<exe>;#1 — 替换 exe 里资源 ID 1 (RT_MANIFEST), 不新增。
  // tauri-build 已经塞过一个默认 manifest 在 ID 1, 这步把它换成我们的版本。
  const r = spawnSync(mt, [
    '-nologo',
    '-manifest', manifestPath,
    `-outputresource:${exePath};#1`,
  ], { stdio: 'inherit' });
  if (r.error) throw new Error(`[forge] mt.exe spawn failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`[forge] mt.exe exited ${r.status} when patching manifest`);
  console.log(`[forge:prePackage] manifest patched into ${UPDATER_EXE} (PCA bypass)`);
}

/**
 * 递归收集目录下所有 .exe 的绝对路径（目录不存在返回空数组）。用于给 node-pty
 * 这类内部布局随重编 / 版本变化的原生依赖做"按需签名"，不硬编码易漂的子路径。
 */
function collectExeFilesRecursively(dir: string): string[] {
  const out: string[] = [];
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...collectExeFilesRecursively(full));
      else if (entry.isFile() && entry.name.toLowerCase().endsWith('.exe')) out.push(full);
    }
  } catch {
    // 目录不存在（非 Windows 包 / node-pty 未解包）——返回空
  }
  return out;
}

/**
 * 用外部签名命令签单个 exe。命令模板来自 CINDY_WIN_SIGN_CMD 环境变量,其中的
 * `{file}` 占位符会被替换为目标 exe 的绝对路径(发布方在自己的构建环境注入,
 * 例如接 signtool 或自建签名服务;仓库本身不绑定任何签名实现)。
 * postPackage 的包内 exe 循环 与 NSIS maker 的 customSign
 * (installer + uninstaller) 共用这一处,签名逻辑单点、不 fork。
 * 失败即抛（调用方 postPackage / customSign 会让整个 make 失败,避免发出漏签包）。
 */
function signOneExeWithExternalCommand(exePath: string, commandTemplate: string): void {
  const command = commandTemplate.replaceAll('{file}', `"${exePath}"`);
  console.log(`[forge:sign] signing ${path.basename(exePath)}...`);
  const r = spawnSync(command, { stdio: 'inherit', shell: true });
  if (r.error) throw new Error(`[forge:sign] sign command spawn failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`[forge:sign] sign command exited ${r.status} for ${exePath}`);
}

/**
 * 把 packaged 目录内的所有 .exe 都用外部签名命令签一遍。
 * 触发时机：electron-forge 的 postPackage（package 完、makers 跑前），所以
 * NSIS Setup.exe 拿到的、以及 publish 阶段从 packagedDir 打的热更 ZIP 拿到的，
 * 都是已签名版本——彻底解决 hot-update 后 spawn updater EACCES 的问题
 * (Win 严格策略机器拒绝从 %TEMP% 启动未签名 exe)。
 *
 * NSIS 安装器自身(Setup.exe)与卸载器(Uninstall <App>.exe)不在这里签——它们由
 * makers 阶段生成,由 getAppBuilderConfig 的 win.sign(customSign)统一签,同样走
 * signOneExeWithExternalCommand。见 makers 定义处注释。
 *
 * 没有 CINDY_WIN_SIGN_CMD 时静默跳过，不影响本地 dev / 无签名环境的 packaging。
 */
function signPackagedExes(buildPath: string): void {
  const signCmd = process.env.CINDY_WIN_SIGN_CMD;
  if (!signCmd) {
    console.log('[forge:postPackage] CINDY_WIN_SIGN_CMD not set — skipping exe signing');
    return;
  }

  // 路径写死：跟 forge 的 packagerConfig.extraResource + Electron 输出布局对齐。
  // 新增第三方 exe 时往这里加一行即可。
  //
  // postPackage 时 buildPath 是 packaged 后的最终目录(asar 已经打完),所以
  // 第三方 exe 通过 asar.unpack 释放的路径前缀是 resources/app.asar.unpacked/...
  // 跟 extraResource 注入的(resources/...)不一样,别搞混。
  // loudness 自带的 .exe 也在这里签:不签的话企业 EDR / Smart App Control 可能
  // 把它当未知未签名第三方进程拦下,影响"录音时静音"功能。
  const exes = [
    path.join(buildPath, `${CINDY_EXE}.exe`),
    path.join(buildPath, 'resources', UPDATER_EXE),
    path.join(
      buildPath,
      'resources',
      'app.asar.unpacked',
      'node_modules',
      'loudness',
      'impl',
      'windows',
      'adjust_get_current_system_volume_vista_plus.exe',
    ),
  ];

  // node-pty 在 Windows 上通过 spawn winpty-agent.exe / conpty/OpenConsole.exe 驱动
  // PTY。自本次把 node-pty 纳入 asar.unpack 后，这些非 .node 的 PE 可执行文件会被释放
  // 到 app.asar.unpacked，但和上面的 loudness.exe 一样需要签名——否则企业 EDR / Smart
  // App Control 会把未签名第三方进程拦下，导致终端启动失败。node-pty 内部布局
  // （build/Release vs prebuilds、conpty 子目录）随重编 / 版本变化，这里递归扫描按需
  // 签，避免硬编码易漂的子路径。
  exes.push(
    ...collectExeFilesRecursively(
      path.join(buildPath, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty'),
    ),
    // 递归整个 resources/tools（extraResource 注入的第三方 CLI）：覆盖
    // ripgrep/rg.exe + 未来新增的 tool exe。rg 是未签名第三方 exe,会被运行时
    // spawn(项目内 grep/search),未签会被严格策略 / EDR 拦。递归整个 tools/
    // 一次覆盖,新增工具免维护。
    ...collectExeFilesRecursively(path.join(buildPath, 'resources', 'tools')),
  );

  for (const exe of exes) {
    if (!fs.existsSync(exe)) {
      console.warn(`[forge:postPackage] skip (missing): ${exe}`);
      continue;
    }
    signOneExeWithExternalCommand(exe, signCmd);
  }
}

/**
 * stage 打包用的 ripgrep:应用内 grep/search 依赖它。二进制按 pin 版本经 ensure
 * 脚本保证就位(`apps/ripgrep-bin/` 被 gitignore,会跨 pin 升级残留在本地)。
 *
 * ripgrep 不再进 git/LFS,只判 fs.existsSync 会把陈旧 rg 直接打进包,因此无条件
 * 过一遍 ensure:标记命中则快速跳过,缺失/不匹配/仍是旧二进制或 LFS pointer 则刷新。
 */
function stageRipgrep(): void {
  const file = isWindowsTarget ? 'rg.exe' : 'rg';
  const src = path.join(__dirname, '..', 'ripgrep-bin', TARGET_KEY, file);
  const destDir = path.join(__dirname, 'resources', 'tools', 'ripgrep');
  const dest = path.join(destDir, file);

  const ensureScript = path.join(__dirname, '..', '..', 'scripts', 'ensure-agent-binaries.mjs');
  console.log(`[forge:prePackage] ensuring pinned ripgrep ${TARGET_KEY} via ${ensureScript}...`);
  const r = spawnSync(process.execPath, [ensureScript, '--kinds=ripgrep', `--platform=${TARGET_KEY}`], {
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    throw new Error(`[forge] failed to ensure pinned ripgrep ${TARGET_KEY}; run "bun run update:ripgrep" before packaging`);
  }
  if (!fs.existsSync(src)) {
    throw new Error(`[forge] ripgrep still missing at ${src} after ensure`);
  }

  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(src, dest);

  const sizeMb = (fs.statSync(dest).size / (1024 * 1024)).toFixed(2);
  console.log(`[forge:prePackage] ripgrep ${TARGET_KEY} -> ${dest} (${sizeMb} MB)`);
}

function extraResourcesForTarget(): string[] {
  return [
    // cindy-updater.exe:Rust + Tauri 产出,由 buildCindyUpdater 在 prePackage 阶段
    // 构建并写入 resources/。更新器的 app-local VC++ Runtime(vcruntime140*.dll +
    // manifest/NOTICE),prePackage 先按 manifest 校验 sha256 再打包。Linux 包没有热更新。
    ...(isWindowsTarget
      ? [`resources/${UPDATER_EXE}`, `resources/${WINDOWS_UPDATER_RUNTIME_DIRECTORY}`]
      : []),
    'resources/icon.png',
    ...(isMacTarget ? ['resources/cli', 'resources/icon-dock.png'] : []),
    'resources/chibi',
    'resources/cindy-source.json',
    'resources/tools',
    'drizzle',
    'resources/cc-manager',
    'resources/anthropic-compat-proxy',
    'resources/remote-file-service',
    // .cindy 发布者/审核 Ed25519 公钥信任表(私钥永不进客户端)。
    'resources/ghost-trust.json',
    // 第三方开源声明,由 scripts/generate-third-party-notices.mjs 生成
    // (bun run licenses:generate),随安装包分发以满足各开源协议的署名义务。
    'resources/THIRD-PARTY-NOTICES.txt',
    // 非开源 / source-available / 商业条款组件单列,避免与开源包数量混淆。
    'resources/THIRD-PARTY-RESTRICTED.txt',
  ];
}

// 唯一 maker:NSIS 安装器(Windows-only 的原生依赖,故 require 而非顶层 import)。
// Linux 和 macOS 在 release:package 中归档 Forge 生成的应用目录。
// eslint-disable-next-line @typescript-eslint/no-require-imports
const MakerNSIS = isWindowsTarget ? require('@felixrieseberg/electron-forge-maker-nsis').default : undefined;
const makers: ForgeConfig['makers'] = MakerNSIS ? [
  new MakerNSIS({
    getAppBuilderConfig: async () => ({
      directories: {
        buildResources: path.join(__dirname, 'resources'),
      },
      // NSIS installer(Setup.exe)与 uninstaller(Uninstall <App>.exe)的签名。
      // 这是签卸载器的唯一入口(Issue #998):uninstaller 由 NSIS 编译期两遍生成后
      // 嵌入 installer,postPackage 阶段还不存在、也没有独立成品文件可事后补签,
      // 只能让 electron-builder 在生成时对 installer + uninstaller 都回调 win.sign。
      // 复用包内 exe 同一条外部签名通道(signOneExeWithExternalCommand),逻辑单点;
      // 无 CINDY_WIN_SIGN_CMD(dev / 无签名环境)时跳过,与 postPackage 一致。
      win: {
        // 只用 sha256:不设时 electron-builder 默认 ['sha1','sha256'],会对 installer +
        // uninstaller 各回调 customSign 两趟(sha1 一趟 + sha256 一趟)= 每个文件两次
        // 签名往返,sha1 那趟纯浪费(Windows 早已弃信 sha1 Authenticode)。收敛到单
        // sha256:一趟往返、少一半瞬时失败面。customSign 忽略 hash 参数,签名实现用
        // 自身证书签,与此列表无关——只影响回调次数。
        signingHashAlgorithms: ['sha256'],
        sign: async (cfg: { path: string }) => {
          const signCmd = process.env.CINDY_WIN_SIGN_CMD;
          if (!signCmd) {
            console.log(`[forge:nsis:sign] CINDY_WIN_SIGN_CMD not set — skipping ${path.basename(cfg.path)}`);
            return;
          }
          signOneExeWithExternalCommand(cfg.path, signCmd);
        },
      },
      // appId 决定 NSIS 写到 Start Menu 快捷方式上的 System.AppUserModel.ID 属性。
      // Electron 主进程必须用 app.setAppUserModelId() 设同一个值，Windows 通知中枢
      // 才会接收 toast；否则原生 Notification 被静默丢弃。
      // 值按构建区域派生(shared/brandRegion 运行时同源),见文件头身份块。
      appId: CINDY_APP_ID,
      // 安装目录名跟随区域 exe 名(默认装到 …\Programs\<productName>):
      // cn/global 'Cindy'(2026-07-26 显示名统一,双装同目录互抢已被 owner
      // 接受)/ dev 'CindyDev'(仍与正式包隔离)。显式设值防 app-builder
      // 回落 package.json productName 造成 dev 与正式包同目录。
      productName: CINDY_EXE,
      // Setup.exe 与 Uninstall <App>.exe 的 FileDescription 版本资源。
      // app-builder-lib 只从 metadata(= apps/desktop/package.json)取
      // description,没有顶层 config 字段;extraMetadata 是唯一的覆盖通道
      // (packager.ts 在读完 package.json 后 deepAssign 进 metadata)。
      // 不设时回落 package.json 的 description 字段,UAC 提权弹窗、文件属性、
      // 快捷方式悬停提示上就会显示那段面向开发者的文本。
      //
      // ⚠️ 取 displayName 而非 CINDY_EXE:展示名两区(含 dev)共用 'Cindy',
      // 而 exe 名 dev 派生为 'CindyDev'。用后者会让 dev 包的安装器显示
      // CindyDev、装完的主 exe 却显示 Cindy(win32metadata 同样取
      // displayName)——安装前后自相矛盾,正是本次要消除的那类不一致。
      // 文件名层的区分由 productName / shortcutName 承担,与展示层解耦。
      //
      // prepackaged 模式下 doPack 直接 return,extraMetadata 不会重写
      // 已由 electron-forge 打好的 app.asar 内 package.json。
      extraMetadata: { description: BRAND_IDENTITY.displayName },
      nsis: {
        oneClick: false,
        allowElevation: true,
        // installer-directory.nsh supplies the directory page with a write-access
        // check before installation. The stock page only elevates for all-users.
        allowToChangeInstallationDirectory: false,
        installerIcon: 'resources/icon.ico',
        uninstallerIcon: 'resources/icon.ico',
        createDesktopShortcut: 'always',
        createStartMenuShortcut: true,
        // 快捷方式显示名,跟随区域 exe 名(cn/global 'Cindy'——同名 .lnk
        // 双装互抢已被 owner 接受 / dev 'CindyDev')。installer.nsh 只清理/
        // 重建自家 .lnk——同机可能并存老 XDMaker 安装,它的 xdt-maker.lnk /
        // XDMaker.lnk 属于老 app,绝不能删(共存红线,见 installer.nsh
        // customInit 注释)。
        shortcutName: CINDY_EXE,
        runAfterFinish: true,
        include: 'resources/installer.nsh',
      },
    }),
  }),
] : [];

const config: ForgeConfig = {
  packagerConfig: {
    // sharp 的 libvips 共享库在 Windows 上直接和 sharp.node 一起塞在
    // @img/sharp-win32-x64/lib/(libvips-42.dll / libvips-cpp-*.dll)。
    // AutoUnpackNativesPlugin 只 unpack .node 文件本身, 兄弟 .dll 不跟着出来,
    // dlopen 找不到依赖 DLL 报错 "The specified module could not be found"。
    //
    // loudness 自带一个 adjust_get_current_system_volume_vista_plus.exe,
    // node-pty 带 winpty-agent.exe / DLL 等非 .node 二进制;这些都必须 unpack
    // 到 asar 外才能被 spawn / 动态加载。AutoUnpackNativesPlugin 只 unpack .node,
    // 所以这里显式覆盖 sharp / loudness / node-pty 整个目录。
    // AutoUnpackNativesPlugin 的 .node 规则会以 ',' 拼接到这条后面。
    asar: { unpack: `**/{${SHARP_PLATFORM_PKGS.join(',')},loudness,native/sqlite-vec,node-pty}/**` },
    // 打包名(out 目录 / exe / 安装目录名 / 显示名基名)按区域派生:cn/global
    // 'Cindy'(2026-07-26 显示名统一)/ dev 'CindyDev'(显式设值防 packager 回落
    // package.json productName 让 dev 与正式包撞名)。
    name: CINDY_EXE,
    executableName: CINDY_EXE,
    // exe 资源元数据(任务管理器进程名、文件右键属性的显示层)。只影响展示,
    // 与 exe 文件名 / AUMID / userData 等标识符解耦;显示层两区共用 Cindy。
    // FileDescription 走 BRAND_IDENTITY.displayName,
    // 与 NSIS maker 的 extraMetadata.description 同一表达式——安装器/卸载器
    // 与主 exe 的「说明」字段必须同值,否则 dev 包会安装前后显示两个名字。
    win32metadata: {
      CompanyName: '',
      ProductName: 'Kwork',
      FileDescription: BRAND_IDENTITY.displayName,
    },
    icon: 'resources/icon',
    ...(isMacTarget ? {
      appBundleId: brandBundleIdPrefix(CINDY_REGION),
      extendInfo: {
        CFBundleDisplayName: 'Kwork',
        NSMicrophoneUsageDescription: 'Kwork uses your microphone for voice input.',
        NSLocalNetworkUsageDescription:
          'Kwork connects to your company server to sign in and check for updates.',
        CFBundleDocumentTypes: [{
          CFBundleTypeName: 'Folder',
          CFBundleTypeRole: 'Editor',
          LSHandlerRank: 'Alternate',
          LSItemContentTypes: ['public.folder'],
        }],
      },
    } : {}),
    // 自定义 URL scheme: kwork://session/<id> | kwork://project/<encoded-workingDir>。
    // Windows 不读这个字段(走 app.setAsDefaultProtocolClient 写注册表), 见
    // main/deepLink.ts registerDeepLinkProtocol()。保留声明是为了与运行时的 scheme
    // 清单同源(allDeepLinkSchemes)。
    protocols: [
      // 多 scheme 注册:kwork:// 主 + cindy:// / xdt-maker:// 永久兼容(存量分享链接不死)。
      { name: 'Kwork Deep Link', schemes: [...allDeepLinkSchemes()] },
    ],
    // chat-data-localization F1：drizzle SQL migration 文件需要随包发出，
    // main 通过 process.resourcesPath/drizzle 读取。dev 模式 main 走源码路径，
    // packaged 模式由 process.resourcesPath 拼出。
    // cc-manager/ + anthropic-compat-proxy/ 这两个目录由 scripts/build-remote-bundles.mjs
    // 在 prepackage / prebuild hook 阶段填充 (bundle + stage)。它们 gitignore,
    // 不入仓 — 详见 build-remote-bundles.mjs 与 .gitignore 注释。两个目录里各放一个
    // self-contained ESM bundle (cc-mgr.mjs / proxy.mjs), 通过 SSH stdin pipe 部署
    // 到远端机器, desktop main 通过 process.resourcesPath 解析路径。
    extraResource: extraResourcesForTarget(),
    ...(() => {
      // 复用 electron 已下载到本地缓存里的 win32-x64 zip:打包机上缓存通常已有
      // 一份,直接指过去可省一次几十分钟的下载。
      const electronVersion = String((_require('electron/package.json') as { version: string }).version);
      const electronZipDir = resolveCachedElectronZipDir(electronVersion, targetArch);
      if (electronZipDir) {
        console.log(`[forge] using cached Electron zip dir ${electronZipDir}`);
        return { electronZipDir };
      }
      return {};
    })(),
    // 注意：不要在这里手动设 `ignore`。@electron-forge/plugin-vite 会自动把
    // `ignore` 设成「除了 .vite/ 之外全部排除」——因为 Vite 打包产物都在
    // .vite/build 下。手动覆盖会让大量源码 / node_modules 误打进 release。
    // Version 由 release 脚本通过 APP_VERSION 环境变量注入,
    // 避免发版都回写 package.json 引发 git 冲突。
    // 未设置时由 electron-packager 回落到 package.json 里的占位版本(仅 dev 用)。
    ...(process.env.APP_VERSION ? { appVersion: process.env.APP_VERSION } : {}),
    afterCopyExtraResources: [
      (buildPath, _electronVersion, platform, arch, callback) => {
        try {
          assertPackageTarget(platform, arch);
          prunePackagedMigrationSnapshots(packagedResourcesPath(buildPath, isMacTarget ? CINDY_EXE : undefined));
          callback();
        } catch (err) {
          callback(err as Error);
        }
      },
    ],
    afterCopy: [
      (buildPath, electronVersion, platform, arch, callback) => {
        (async () => {
          try {
            assertPackageTarget(platform, arch);
            bundleNativeDeps(buildPath);
            await rebuildNativeDepsInPackage(buildPath, electronVersion, arch);
            copySqliteVecBinary(buildPath);
            copyAgentIslandSounds(buildPath);
            callback();
          } catch (err) {
            callback(err as Error);
          }
        })();
      },
    ],
  },
  rebuildConfig: {},
  hooks: {
    generateAssets: async (_config, platform, arch) => {
      if (process.platform !== 'win32' || platform !== 'win32') return;
      const source = path.join(__dirname, 'native', 'file-preview');
      const result = spawnSync(process.execPath, [
        _require.resolve('node-gyp/bin/node-gyp.js'), 'rebuild', '--release', '--arch=' + arch,
      ], { cwd: source, stdio: 'inherit' });
      if (result.status !== 0) throw new Error('Windows Shell preview helper build failed');
      const dest = path.join(__dirname, 'resources', 'tools', 'file-preview');
      fs.mkdirSync(dest, { recursive: true });
      fs.copyFileSync(path.join(source, 'build', 'Release', 'cindy-file-preview.exe'), path.join(dest, 'cindy-file-preview.exe'));
    },
    // Builds cindy-updater.exe before electron-packager copies resources/ into
    // the package — guarantees the shipped updater matches HEAD.
    prePackage: async (_forgeConfig, platform, arch) => {
      assertPackageTarget(platform, arch);
      stageCindySourceMetadata();
      if (isWindowsTarget) {
        const runtimeManifest = validateBundledWindowsUpdaterRuntime(
          path.join(__dirname, 'resources'),
        );
        console.log(
          `[forge:prePackage] verified Windows updater app-local Runtime ${runtimeManifest.version} x64`,
        );
        buildCindyUpdater();
      }
      if (isMacTarget) {
        for (const [component, minimumVersion] of [
          ['agent-island', '14.0'],
          ['computer-permission-guide', '13.0'],
          ['session-drag-release', '12.0'],
          ['region-gif', '12.0'],
        ]) {
          const name = `macos-${component}-helper`;
          const destination = path.join(__dirname, 'resources/tools', component);
          const binaryOut = path.join(destination, `xdt-${name}`);
          fs.mkdirSync(destination, { recursive: true });
          if (process.env.KWORK_PREBUILT_MACOS_HELPERS === '1' && fs.existsSync(binaryOut)) {
            console.log(`[forge:prePackage] using prebuilt ${binaryOut}`);
          } else {
            execFileSync('xcrun', [
              'swiftc', '-target', `${arch}-apple-macos${minimumVersion}`, '-O',
              path.join(__dirname, 'native', component, `${name}.swift`),
              '-o', binaryOut,
            ], { stdio: 'inherit' });
          }
          if (component === 'agent-island') {
            for (const asset of ['mascots', 'sounds', 'running-agent.gif']) {
              fs.cpSync(path.join(__dirname, 'native', component, asset),
                path.join(destination, asset), { recursive: true });
            }
          }
        }
        execFileSync(process.execPath, [
          path.join(__dirname, 'native/login-item/build.mjs'),
          path.join(__dirname, 'resources/tools/login-item/cindy-login-item.node'),
          arch,
        ], { stdio: 'inherit' });
      }
      stageRipgrep();
    },
    // packaged dir 产出后、makers 跑之前签内部 .exe。这样 NSIS 包出来的
    // Setup.exe 内嵌的、和 publish 阶段从同一 packagedDir 打的热更 ZIP 内嵌的，
    // 都是已签名版本。详见 signPackagedExes() 注释。
    postPackage: async (_forgeConfig, opts) => {
      try {
        for (const buildPath of opts.outputPaths) {
          assertPackageTarget(opts.platform, opts.arch);
          if (!isMacTarget) {
            const noticeName = stagePackagedThirdPartyNotices(buildPath);
            console.log(`[forge:postPackage] staged ${noticeName} + restricted component disclosure`);
          }
          if (isWindowsTarget) signPackagedExes(buildPath);
        }
      } finally {
        removeCindySourceMetadata();
      }
    },
  },
  makers,
  plugins: [
    // chat-data-localization F1：自动 unpack 任何 *.node 原生模块（better-sqlite3）
    // 使其在 packaged 应用中可以被 require()——asar 会阻止原生模块的 dlopen 调用。
    new AutoUnpackNativesPlugin({}),
    new VitePlugin({
      // 串行启动开发环境的 watcher，低内存打包也按目标依次构建。
      concurrent: !isDev && process.env.XDT_DESKTOP_LOW_MEMORY_BUILD !== '1',
      prebuiltDir: prebuiltViteDir,
      build: [
        {
          entry: 'src/main/index.ts',
          config: 'vite.main.config.ts',
          target: 'main',
        },
        {
          entry: 'src/main/localDb/worker/dbWorker.ts',
          config: 'vite.db-worker.config.ts',
          // 借用 preload target 的 CJS 单文件输出；这里运行时是 Node worker_threads，
          // 不是 Electron preload。
          target: 'preload',
        },
        {
          entry: 'src/main/awb/legacyConversationMigrationWorker.ts',
          config: 'vite.legacy-migration-worker.config.ts',
          target: 'preload',
        },
        {
          entry: 'src/main/localDb/dbSlimmingMaintenanceProcess.ts',
          config: 'vite.db-slimming-worker.config.ts',
          // DELETE / VACUUM can run for minutes on a large database. An OS-killable
          // utility process keeps Main responsive and lets users cancel before swap.
          target: 'preload',
        },
        {
          entry: 'src/main/im/wechat/silkWorker.ts',
          config: 'vite.silk-worker.config.ts',
          // SILK/WASM 解码隔离在线程中，避免阻塞 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/contacts-sync/contactsSyncCodecWorker.ts',
          config: 'vite.contacts-sync-codec-worker.config.ts',
          // 大通讯录 JSON/gzip/crypto 隔离在线程中，避免阻塞 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/process-monitor/windowsProcessScanWorker.ts',
          config: 'vite.process-scan-worker.config.ts',
          // Windows PowerShell 的进程管道偶发 ENOTCONN；一次性 worker 隔离后
          // 只降级资源用量快照，不能再变成 Electron main 的 uncaughtException。
          target: 'preload',
        },
        {
          entry: 'src/main/mcp-integrations/forgeIconConversionProcess.ts',
          config: 'vite.forge-icon-conversion-process.config.ts',
          // Sharp/libvips 转换在一次性 utility process 中执行；超时可 kill，
          // 不把不可取消的 native 任务留在 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/reviewer/reviewPdfUtilityProcess.ts',
          config: 'vite.review-pdf-process.config.ts',
          // 正式包关闭 RunAsNode；PDF.js 在一次性 utility process 中执行，
          // 超时直接 kill，不阻塞 Electron main。
          target: 'preload',
        },
        {
          entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts',
          config: 'vite.preload.config.ts',
          // 最终文档落盘绑定到已验证父目录的 cwd capability，避免 main 侧
          // realpath 与 write/rename 之间被 symlink 替换。
          target: 'preload',
        },
        {
          entry: 'src/main/watcher-host/watcherHostProcess.ts',
          config: 'vite.watcher-host.config.ts',
          // 同 dbWorker:借 preload target 出 CJS 单文件；运行时是 Electron
          // utilityProcess（@parcel/watcher 的 native 崩溃隔离，见 watcher-host/）。
          target: 'preload',
        },
        {
          entry: 'src/main/workdir-probe-host/workdirProbeHostProcess.ts',
          config: 'vite.preload.config.ts',
          // UNC/SMB stat 不可取消；独立 utility process 超时后可直接终止，
          // 避免把挂死 I/O 留在 Electron main 的 libuv 线程池。
          target: 'preload',
        },
        {
          entry: 'src/main/kwork-brain/nodeRuntimeWorkerProcess.ts',
          config: 'vite.preload.config.ts',
          // 正式包关闭 RunAsNode fuse；随包插件改由 Electron utilityProcess
          // 承载。独立 CJS entry 与 main bundle 同目录，dev / packaged 同路径。
          target: 'preload',
        },
        {
          entry: 'src/preload/preload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // 资源用量独立窗不加载主应用的通用 bridge 与模块级同步初始化。
          entry: 'src/preload/resourceUsagePreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // RSB 内置浏览器 webview 的 guest 注入层(页面评论 overlay)。由
          // main 的 webview hardener 在 will-attach-webview 时按
          // `path.join(__dirname, 'browserCommentPreload.js')` 强制注入,
          // renderer 端 `<webview preload>` 写什么都不认。
          entry: 'src/preload/browserCommentPreload.ts',
          config: 'vite.preload.config.ts',
          target: 'preload',
        },
        {
          // 意识电子脑管子桥(离屏沙箱逻辑页专用;面板 webview 无 preload,
          // hardener 亦强制 delete。见 brain/runtime/electronSandboxAdapter)。
          entry: 'src/preload/ghostPreload.ts',
          config: 'vite.ghost-preload.config.ts',
          target: 'preload',
        },
      ],
      renderer: [
        {
          name: 'main_window',
          config: 'vite.renderer.config.ts',
        },
      ],
    }),
    // FusesPlugin conflicts with VitePlugin on `start` command — only load for package/make
    ...(isDev ? [] : [
      new FusesPlugin({
        version: FuseVersion.V1,
        [FuseV1Options.RunAsNode]: false,
        [FuseV1Options.EnableCookieEncryption]: true,
        [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
        [FuseV1Options.EnableNodeCliInspectArguments]: false,
        [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
        [FuseV1Options.OnlyLoadAppFromAsar]: true,
      }),
    ]),
  ],
};

export default config;
