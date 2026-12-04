import { describe, expect, it } from 'vitest';

import {
  isSameTerminalWorkspace,
  resolveTerminalWorkspace,
} from '../terminalWorkspace';

/**
 * 终端归属判据。这些用例钉住的是「跨对话共享、跨工作区隔离」那条不变量：
 * 同一台机器同一项目 → 同一个 key（于是同一组终端），否则必须分开。
 */
describe('resolveTerminalWorkspace', () => {
  it('maps an AWB workspace to a stable key', () => {
    expect(resolveTerminalWorkspace('awb://default')).toEqual({
      key: 'awb://default',
      kind: 'awb',
      name: 'default',
      dir: '',
    });
  });

  it('keeps an AWB worktree inside its parent workspace', () => {
    // worktree 只是同一工作区的一棵子树 —— 拆成两组会让同机器的终端互相看不见。
    const plain = resolveTerminalWorkspace('awb://default');
    const worktree = resolveTerminalWorkspace('awb://default/.cindy-worktrees/fix-login');
    expect(worktree?.key).toBe(plain?.key);
  });

  it('treats a bare workspace name as an AWB workspace', () => {
    // 会话行里的 workdir 可能是裸名（无 scheme），ptyManager 也这么认。
    expect(resolveTerminalWorkspace('default')?.key).toBe('awb://default');
  });

  it('scopes an SSH project by host AND directory', () => {
    expect(resolveTerminalWorkspace('ssh://web-1/srv/app')).toEqual({
      key: 'ssh://web-1/srv/app',
      kind: 'ssh',
      name: 'web-1',
      dir: '/srv/app',
    });
    // 同一台机器上的另一个项目是另一个工作区。
    expect(resolveTerminalWorkspace('ssh://web-1/srv/other')?.key).not.toBe(
      resolveTerminalWorkspace('ssh://web-1/srv/app')?.key,
    );
    // 不同机器上的同名目录也不是同一个工作区。
    expect(resolveTerminalWorkspace('ssh://web-2/srv/app')?.key).not.toBe(
      resolveTerminalWorkspace('ssh://web-1/srv/app')?.key,
    );
  });

  it('normalizes a trailing slash on SSH dirs so one project stays one key', () => {
    expect(resolveTerminalWorkspace('ssh://web-1/srv/app/')?.key).toBe(
      resolveTerminalWorkspace('ssh://web-1/srv/app')?.key,
    );
  });

  it('returns null for local paths and empty input', () => {
    // 本机路径不构成工作区：产品模式下没有「本机项目」，调用方据此降级。
    expect(resolveTerminalWorkspace('/Users/alice/code')).toBeNull();
    expect(resolveTerminalWorkspace('C:\\Users\\alice\\code')).toBeNull();
    expect(resolveTerminalWorkspace('')).toBeNull();
    expect(resolveTerminalWorkspace(null)).toBeNull();
    expect(resolveTerminalWorkspace(undefined)).toBeNull();
  });
});

describe('isSameTerminalWorkspace', () => {
  it('shares one terminal group across chats on the same workspace', () => {
    expect(isSameTerminalWorkspace('awb://default', 'awb://default/.cindy-worktrees/x')).toBe(
      true,
    );
  });

  it('does not share across workspaces or unresolvable dirs', () => {
    expect(isSameTerminalWorkspace('awb://a', 'awb://b')).toBe(false);
    expect(isSameTerminalWorkspace('ssh://h/a', 'ssh://h/b')).toBe(false);
    expect(isSameTerminalWorkspace('/tmp/x', '/tmp/x')).toBe(false);
  });
});
