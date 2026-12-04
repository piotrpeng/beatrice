/**
 * awbLearn 适配层单测 —— Server 路径构造与纯逻辑部分。
 */
import { describe, expect, it } from 'vitest';

import {
  AWB_LEARN_WORKSPACE_PREFIX,
  awbLearnServerDir,
  awbLearnTarget,
  awbLearnWorkdir,
  awbLearnWorkspaceName,
} from '../awbLearn.js';

describe('awbLearnTarget', () => {
  it('parses plain workspace', () => {
    expect(awbLearnTarget('awb://demo')).toEqual({ workspace: 'demo', rel: '' });
  });
  it('parses worktree workdir', () => {
    expect(awbLearnTarget('awb://demo/.cindy-worktrees/alpha')).toEqual({
      workspace: 'demo',
      rel: '.cindy-worktrees/alpha',
    });
  });
});

describe('awbLearnWorkspaceName', () => {
  it('compresses uuid into a legal workspace name', () => {
    const name = awbLearnWorkspaceName('a1b2c3d4-e5f6-7890-abcd-ef1234567890');
    expect(name.startsWith(AWB_LEARN_WORKSPACE_PREFIX)).toBe(true);
    expect(name).toBe('learn-a1b2c3d4e5f6');
    expect(name.length).toBeLessThanOrEqual(20);
  });
});

describe('awbLearnServerDir / awbLearnWorkdir', () => {
  it('uses an isolated top-level workspace, not the user project', () => {
    const target = awbLearnTarget('awb://demo');
    expect(awbLearnServerDir(target, 'run-1')).toBe('');
    expect(awbLearnWorkdir(target, 'run-1')).toBe(`awb://${awbLearnWorkspaceName('run-1')}`);
    expect(awbLearnWorkdir(target, 'run-1')).not.toContain('demo');
  });
  it('does not hang under a worktree', () => {
    const target = awbLearnTarget('awb://demo/.cindy-worktrees/alpha');
    expect(awbLearnWorkdir(target, 'run-1')).toBe(`awb://${awbLearnWorkspaceName('run-1')}`);
  });
});
