#!/usr/bin/env node
/**
 * run-bash — Windows 上定位 Git Bash 的 bash 启动器
 *
 * 背景：Windows 上 `bash xxx.sh` 会按 PATH 命中 C:\Windows\System32\bash.exe
 * （WSL 入口）。未安装 WSL 发行版的机器上直接报「适用于 Linux 的 Windows 子系统
 * 没有已安装的分发」。本脚本绕开 PATH 查找，在 Windows 上定位 Git Bash
 * （git for windows 必装，仓库 clone 即依赖它），让仓内 .sh 脚本在 Windows 上跑
 * 得起来。
 *
 * 用法：node scripts/run-bash.mjs <script.sh> [args...]（cwd 即脚本所在包目录）
 */
// Modified by the Kwork project.
import { spawnSync } from 'node:child_process';
import { resolvePosixShell } from './lib/posix-shell.mjs';

const err = (msg) => console.error(`\x1b[31m[run-bash]\x1b[0m ${msg}`);

const [, , script, ...args] = process.argv;
if (!script) {
  err('usage: node scripts/run-bash.mjs <script.sh> [args...]');
  process.exit(1);
}

const bash = resolvePosixShell('bash');
if (!bash) {
  err('未找到 Git Bash（bin\\bash.exe）。请安装 Git for Windows: https://git-scm.com/download/win');
  process.exit(1);
}

const result = spawnSync(bash, [script, ...args], { stdio: 'inherit' });
process.exit(result.status ?? 1);
