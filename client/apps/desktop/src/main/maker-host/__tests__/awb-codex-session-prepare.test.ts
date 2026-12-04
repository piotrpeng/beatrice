/**
 * `prepareRemoteCodexSession` 的老会话行归一(源码契约 + 判据行为)。
 *
 * 老的 SSH 项目会话行把远端路径存成裸的 `/srv/app` 加真实 ssh host id，没有 `ssh://`
 * 前缀。Claude 侧在 `remoteCcQueryFactory` 里把它重建回 `ssh://host/dir`；codex 侧
 * 一直没有这一步，裸路径会被当成桌面本机路径：ssh_target 绑不上、scratch 工作区名
 * 按路径最后一段解析，两台机器上的同名目录还会撞成同一个工作区。失败方式是静默的。
 *
 * prepareRemoteCodexSession 是 maker-host/index.ts 里的内联闭包，测试拿不到它本身，
 * 所以按本仓既有做法读源码断言归一发生在守卫之前，再单测归一函数本身的判据。
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  isAwbBackedSession,
  reconstructSshProjectWorkingDir,
} from '../../../shared/awbProfile';

const source = readFileSync(resolve(__dirname, '..', 'index.ts'), 'utf8').replace(/\r\n?/g, '\n');

function prepareBlock(): string {
  const start = source.indexOf('prepareRemoteCodexSession: async ({');
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf('openAwbCodexSession({', start);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 200);
}

describe('prepareRemoteCodexSession 的裸路径归一', () => {
  it('先重建 ssh://，再过 AWB-backed 守卫，并把归一后的值交给 openAwbCodexSession', () => {
    const block = prepareBlock();
    const rebuild = block.indexOf('reconstructSshProjectWorkingDir(workingDir, remoteHostId)');
    const guard = block.indexOf('isAwbBackedSession(cwd, remoteHostId)');
    const handoff = block.indexOf('workingDir: cwd');
    expect(rebuild).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(rebuild);
    expect(handoff).toBeGreaterThan(guard);
  });

  it('Claude 侧同一次重建仍在(两个引擎都要有,不能只修一边)', () => {
    expect(source).toContain('const sshCwd = reconstructSshProjectWorkingDir(');
  });
});

describe('归一判据本身', () => {
  it('裸路径 + 真实 ssh host id → 重建成 ssh://host/dir', () => {
    expect(reconstructSshProjectWorkingDir('/srv/app', 'web-1')).toBe('ssh://web-1/srv/app');
    expect(reconstructSshProjectWorkingDir('/srv/app/', 'web-1')).toBe('ssh://web-1/srv/app');
  });

  it('两种已经规范的前缀原样通过,不被改写成别的工作区', () => {
    // ssh:// 已规范 → 归一回自身
    expect(reconstructSshProjectWorkingDir('ssh://web-1/srv/app', 'web-1')).toBe(
      'ssh://web-1/srv/app',
    );
    // awb:// 工作区不是 SSH 项目 → 不重建,守卫仍按 awb:// 判成 AWB-backed
    expect(reconstructSshProjectWorkingDir('awb://myws', 'awb')).toBeNull();
    expect(isAwbBackedSession('awb://myws', 'awb')).toBe(true);
    expect(isAwbBackedSession('ssh://web-1/srv/app', 'web-1')).toBe(true);
  });

  it('桌面本机会话不被误重建', () => {
    expect(reconstructSshProjectWorkingDir('/home/dev/repo', null)).toBeNull();
    expect(reconstructSshProjectWorkingDir('C:\\Work\\repo', 'web-1')).toBeNull();
    // device-link 一票否决
    expect(reconstructSshProjectWorkingDir('/srv/app', 'web-1', 'device-1')).toBeNull();
  });
});
