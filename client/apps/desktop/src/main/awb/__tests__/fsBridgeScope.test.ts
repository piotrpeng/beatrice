/**
 * fsBridge workdir-scope helpers — AWB worktree 会话的 fs 路径前缀语义。
 *
 * AWB worktree 会话的 logical workdir 是 `awb://<ws>/.cindy-worktrees/<name>`；
 * Server fs_* RPC 的 path 相对 workspace 根,所以每个相对路径都要前缀 worktree
 * 子路径；返回给调用方的路径则剥掉前缀(相对 worktree 根)。
 */
import { describe, expect, it } from 'vitest';

import {
  awbDisplayPath,
  awbRpcPath,
  awbWorkdirScope,
} from '../fsBridge';

describe('fsBridge workdir scope', () => {
  const wt = 'awb://ws/.cindy-worktrees/pensive-lederberg';

  it('splits workspace root vs worktree rel', () => {
    expect(awbWorkdirScope(wt)).toEqual({
      workspace: 'ws',
      rel: '.cindy-worktrees/pensive-lederberg',
    });
    expect(awbWorkdirScope('awb://ws')).toEqual({ workspace: 'ws', rel: '' });
  });

  it('prefixes caller-relative paths for the Server RPC', () => {
    const scope = awbWorkdirScope(wt);
    expect(awbRpcPath(scope, 'src/main.ts')).toBe(
      '.cindy-worktrees/pensive-lederberg/src/main.ts',
    );
    expect(awbRpcPath(scope, '')).toBe('.cindy-worktrees/pensive-lederberg');
    expect(awbRpcPath(scope, '/leading/slash.ts')).toBe(
      '.cindy-worktrees/pensive-lederberg/leading/slash.ts',
    );
  });

  it('keeps plain workspaces unprefixed', () => {
    const scope = awbWorkdirScope('awb://ws');
    expect(awbRpcPath(scope, 'src/main.ts')).toBe('src/main.ts');
    expect(awbRpcPath(scope, '')).toBe('');
  });

  it('strips the worktree prefix from Server-returned paths', () => {
    const scope = awbWorkdirScope(wt);
    expect(awbDisplayPath(scope, '.cindy-worktrees/pensive-lederberg/src/main.ts')).toBe(
      'src/main.ts',
    );
    expect(awbDisplayPath(scope, '.cindy-worktrees/pensive-lederberg')).toBe('');
    // 不以前缀开头的路径(异常)原样返回,不吞数据。
    expect(awbDisplayPath(scope, 'other/file.ts')).toBe('other/file.ts');
  });

  it('plain workspace display path is identity', () => {
    const scope = awbWorkdirScope('awb://ws');
    expect(awbDisplayPath(scope, 'src/main.ts')).toBe('src/main.ts');
  });
});
