// Modified by the Kwork project.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { resolveBunInstallInvocation, resolveSystemTar } from '../ensure-deps.mjs';

test('on Windows installs the win32-x64 release target with frozen lockfile', () => {
  // bun 无 supportedArchitectures 配置项，发行目标只能靠 --os / --cpu 旗标。
  const invocation = resolveBunInstallInvocation([], { npm_execpath: 'C:/bun/bun.exe' }, () => true, {
    platform: 'win32',
    comSpec: 'C:/Windows/System32/cmd.exe',
  });
  assert.equal(invocation.displayCommand, 'bun install --os=win32 --cpu=x64 --frozen-lockfile');
});

test('on Linux dev workspaces installs host-platform packages without dependency scripts', () => {
  // 开发工作区没有编译工具链、也不起 Electron：装宿主平台的 optional 包，跳过
  // node-pty 编译 / electron 下载这类依赖脚本。
  const bunPath = '/home/dev/.local/bin/bun';
  assert.deepEqual(
    resolveBunInstallInvocation([], { npm_execpath: bunPath }, () => true, { platform: 'linux' }),
    {
      command: bunPath,
      args: ['install', '--ignore-scripts', '--frozen-lockfile'],
      shell: false,
      displayCommand: 'bun install --ignore-scripts --frozen-lockfile',
    },
  );
});

test('does not add --frozen-lockfile twice when the caller passes it', () => {
  const args = resolveBunInstallInvocation(
    ['--no-frozen-lockfile'],
    {},
    () => true,
    { platform: 'darwin' },
  ).args;
  assert.equal(args.filter((arg) => arg.includes('frozen-lockfile')).length, 1);
  assert.ok(args.includes('--no-frozen-lockfile'));
});

test('falls back to PATH when npm_execpath is missing or stale', () => {
  assert.deepEqual(
    resolveBunInstallInvocation([], {}, () => true, { platform: 'darwin' }).command,
    'bun',
  );
  // Windows 的 restart 管线新开 cmd.exe：残留路径不可用时必须让 cmd 走 PATH。
  const invocation = resolveBunInstallInvocation(
    [],
    { npm_execpath: 'C:/stale/bun.exe' },
    () => false,
    { platform: 'win32', comSpec: 'C:/Windows/System32/cmd.exe' },
  );
  assert.equal(invocation.command, 'C:/Windows/System32/cmd.exe');
  assert.equal(invocation.shell, false);
  assert.equal(invocation.windowsVerbatimArguments, true);
  assert.equal(invocation.env.CINDY_BUN_CMD_ARG_0, 'bun');
  assert.equal(invocation.env.CINDY_BUN_CMD_ARG_1, 'install');
});

test('does not derive platform from environment variables', () => {
  assert.deepEqual(
    resolveBunInstallInvocation([], { platform: 'win32', Platform: 'x64' }, () => true, {
      platform: 'darwin',
    }).command,
    'bun',
  );
});

test('Windows 解压 Electron zip 用系统自带的 tar，不用 Git Bash 排在前面的 GNU tar', () => {
  const systemTar = 'C:\\Windows\\System32\\tar.exe';
  assert.equal(resolveSystemTar({ SystemRoot: 'C:\\Windows' }, (p) => p === systemTar), systemTar);
  assert.equal(resolveSystemTar({ SystemRoot: 'C:\\Windows' }, () => false), 'tar');
  assert.equal(resolveSystemTar({}, () => true), 'tar');
});
