// 全包 tsc 峰值约 6GB，同账号多个 worktree 一起跑会把节点内存和磁盘压垮，所有会话跟着断。
// Linux 上用 flock 排队：锁在账号 HOME 下，跨 worktree、跨沙箱都有效，进程死了内核自动释放。
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const LOCK_BUSY_EXIT = 75;

export function runQueued(command, args, { lockPath, env = process.env, log = console.error }) {
  const run = (bin, argv) => spawnSync(bin, argv, { stdio: 'inherit', env });
  if (process.platform !== 'linux') return run(command, args).status ?? 1;

  mkdirSync(dirname(lockPath), { recursive: true });
  const tryLock = run('flock', [
    '--nonblock',
    '--conflict-exit-code',
    String(LOCK_BUSY_EXIT),
    lockPath,
    command,
    ...args,
  ]);
  if (tryLock.error?.code === 'ENOENT') return run(command, args).status ?? 1;
  if (tryLock.status !== LOCK_BUSY_EXIT) return tryLock.status ?? 1;

  log('另一个 desktop typecheck 正在跑，排队等待…');
  return run('flock', [lockPath, command, ...args]).status ?? 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const coverage = spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'check-typecheck-shards.mjs')], {
    stdio: 'inherit',
  });
  if (coverage.status !== 0) process.exit(coverage.status ?? 1);
  const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const options = {
    lockPath: join(homedir(), '.cache', 'kwork', 'desktop-typecheck.lock'),
    env: { ...process.env, NODE_OPTIONS: '--max-old-space-size=4608' },
  };
  for (const project of ['tsconfig.main.json', 'tsconfig.renderer.json']) {
    const status = runQueued(process.execPath, [tsc, '--noEmit', '-p', project], options);
    if (status !== 0) process.exitCode ||= status;
  }
}
