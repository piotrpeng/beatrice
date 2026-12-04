#!/usr/bin/env node
/**
 * bun install 的统一入口。
 *
 * 两项契约由本脚本坐实，bun 自己不读配置文件：
 *   - 安装目标按宿主机定：Windows 只装 win32/x64（客户端只发 win32-x64，bun 没有
 *     supportedArchitectures 这类配置项，只能补 --os / --cpu 旗标）；Linux 开发工作区
 *     装本机平台、跳过依赖的 install 脚本，装完补 better-sqlite3 预编译包
 *   - 默认 frozen lockfile：bun 只有 --frozen-lockfile 命令行旗标
 *
 * 用法：
 *   bun run install:deps                              # 默认 frozen lockfile
 *   bun run install:deps -- --no-frozen-lockfile      # 改依赖声明后刷新 lock
 *
 * 传参透传给 bun install，本脚本只负责补默认旗标。
 */
import { spawnSync } from 'node:child_process';

import { resolveBunInvocation, usableBunExecPath } from './shared/bun-invocation.mjs';
import { ensureRootNodeNativeBinding } from './ensure-deps.mjs';
import { installTargetArgs } from './shared/windows-install-target.mjs';

const passthrough = process.argv.slice(2);
const args = ['install', ...installTargetArgs(), ...passthrough];
const hasFrozenFlag = args.some(
  (arg) => arg === '--frozen-lockfile' || arg === '--no-frozen-lockfile',
);
if (!hasFrozenFlag) args.push('--frozen-lockfile');

const invocation = resolveBunInvocation(args, {
  bunExecPath: usableBunExecPath(process.env.npm_execpath, () => true),
});
console.log(`\x1b[36m[bun-install]\x1b[0m bun ${args.join(' ')}`);

const result = spawnSync(invocation.command, invocation.args, {
  stdio: 'inherit',
  shell: invocation.shell,
  windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  env: {
    ...process.env,
    SHARP_IGNORE_GLOBAL_LIBVIPS: process.env.SHARP_IGNORE_GLOBAL_LIBVIPS ?? '1',
    ...(invocation.env ?? {}),
  },
});

if (result.error) {
  console.error(`\x1b[31m[bun-install]\x1b[0m ${result.error.message}`);
  process.exit(1);
}
if (result.status !== 0) {
  console.error('\x1b[31m[bun-install]\x1b[0m bun install 失败');
  console.error(
    '\x1b[33m[bun-install]\x1b[0m 若你刚改过 package.json 的依赖声明，lock 不会自动更新：',
  );
  console.error('   请改用 bun add <pkg> / bun remove <pkg>，或加 --no-frozen-lockfile 重试。');
  process.exit(result.status ?? 1);
}

// --ignore-scripts 连 better-sqlite3 的预编译下载也跳过了，单测要它，单独补
if (process.platform !== 'win32') ensureRootNodeNativeBinding();
