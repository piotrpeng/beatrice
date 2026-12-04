/**
 * worktree IPC 的分流判据与 SSH 项目门禁。
 *
 * 只判 `awb://` 会把 `ssh://host/dir` 交给本机 WorktreeManager,拿桌面上根本不存在的
 * 路径去跑 git。两种前缀都必须走到 Server 侧这一支,SSH 项目在入口被明确拒绝 ——
 * 它的仓库在远程机器上,scratch 工作区里的 git 状态跟用户的仓库不是一回事。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
}));

vi.mock('../awb/httpClient', () => ({
  AwbHttpClient: class {
    rpc = rpcMock;
  },
  AwbHttpError: class AwbHttpError extends Error {
    code: string;
    constructor(message: string, code = 'unknown') {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock('../awb/store', () => ({
  awbDataOwnerId: () => 'awb-test-owner',
  readAwbSessionCredentials: () => ({
    serverUrl: 'http://127.0.0.1:8788',
    accessToken: 'tok',
    operator: 'bob',
    displayName: 'Bob',
  }),
}));

import {
  awbCreateWorktree,
  awbDetectCwd,
  awbListBranches,
  awbSuggestName,
  isAwbWorktreeInput,
} from '../awb/worktree';

describe('isAwbWorktreeInput', () => {
  it('awb:// 与 ssh:// 都归 Server 侧,桌面本机路径不归', () => {
    expect(isAwbWorktreeInput('awb://default')).toBe(true);
    expect(isAwbWorktreeInput('awb://proj/.kwork-worktrees/x')).toBe(true);
    expect(isAwbWorktreeInput('ssh://web-1/srv/app')).toBe(true);

    expect(isAwbWorktreeInput('/home/dev/proj')).toBe(false);
    expect(isAwbWorktreeInput('C:\\Users\\dev\\proj')).toBe(false);
    expect(isAwbWorktreeInput('')).toBe(false);
    expect(isAwbWorktreeInput(null)).toBe(false);
  });
});

describe('SSH 项目的 worktree 入口', () => {
  beforeEach(() => {
    rpcMock.mockReset();
  });

  it('detect 报「不是 git 仓库」,不去探 scratch 工作区', async () => {
    await expect(awbDetectCwd('ssh://web-1/srv/app')).resolves.toEqual({
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: false,
    });
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('create / suggest / list-branches 明确拒绝,不发 RPC', async () => {
    await expect(
      awbCreateWorktree({
        sessionId: 's1',
        baseRepo: 'ssh://web-1/srv/app',
        name: 'feature',
        sourceBranch: 'HEAD',
      }),
    ).resolves.toMatchObject({ ok: false, error: { kind: 'unknown' } });
    await expect(awbSuggestName('ssh://web-1/srv/app')).rejects.toThrow(/SSH 项目/);
    await expect(awbListBranches('ssh://web-1/srv/app')).rejects.toThrow(/SSH 项目/);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  it('awb:// 工作区照旧转发到 Server RPC', async () => {
    rpcMock.mockResolvedValue({ branches: ['main'], current: 'main' });
    await expect(awbListBranches('awb://proj-a')).resolves.toEqual({
      branches: ['main'],
      current: 'main',
    });
    expect(rpcMock).toHaveBeenCalledWith('worktree_branches', { workspace: 'proj-a' });
  });
});
