/**
 * AWB worktree 适配层里 handoff 预建 worktree 用到的几条路径:
 * 读 dispatcher worktree 自己的分支、按 Server 返回的 rel 拼逻辑路径、删除时带上
 * 托管目录(含改名前的旧目录)、新任务基底在 Server 上 fetch。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { rpcMock, gitExecMock, storeSetMock } = vi.hoisted(() => ({
  rpcMock: vi.fn(),
  gitExecMock: vi.fn(),
  storeSetMock: vi.fn(async () => undefined),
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

vi.mock('../awb/gitExec', () => ({ awbGitExec: gitExecMock }));

vi.mock('../worktree/worktreeStore', () => ({ set: storeSetMock }));

import {
  awbCreateWorktree,
  awbDetectCwd,
  awbResolveBaseRepo,
  awbListBranches,
  awbRemoveWorktree,
  awbResolveFreshSource,
  awbRevParseCommit,
} from '../awb/worktree';

function gitResult(exitCode: number, stdout = '') {
  return {
    exitCode,
    stdout: Buffer.from(stdout, 'utf8'),
    stderr: exitCode === 0 ? '' : 'fatal',
    truncated: false,
    timedOut: false,
    workspaceRoot: '/data/operators/bob/workspaces/proj',
  };
}

beforeEach(() => {
  rpcMock.mockReset();
  gitExecMock.mockReset();
  storeSetMock.mockClear();
});

describe('AWB checkout detection', () => {
  it('passes the target subdirectory and maps the returned checkout root to an AWB URI', async () => {
    rpcMock.mockResolvedValue({
      is_git_repo: true,
      is_inside_worktree: true,
      repo_rel: 'repo/.kwork-worktrees/lead',
      base_repo_rel: 'repo',
      current_branch: 'feature',
    });
    await expect(
      awbDetectCwd('awb://proj/repo/.kwork-worktrees/lead/sub'),
    ).resolves.toMatchObject({
      repoRoot: 'awb://proj/repo/.kwork-worktrees/lead',
      currentBranch: 'feature',
      isInsideWorktree: true,
    });
    await expect(awbResolveBaseRepo('awb://proj/repo/.kwork-worktrees/lead/sub')).resolves.toBe(
      'awb://proj/repo',
    );
    expect(rpcMock).toHaveBeenCalledWith('worktree_detect', {
      workspace: 'proj',
      cwd: 'repo/.kwork-worktrees/lead/sub',
    });
  });
});

describe('awbListBranches', () => {
  it('worktree 路径带上 cwd,拿到的是那个 worktree 自己检出的分支', async () => {
    rpcMock.mockResolvedValue({ branches: ['main'], current: 'kwork/x' });
    await awbListBranches('awb://proj/.kwork-worktrees/x');
    expect(rpcMock).toHaveBeenCalledWith('worktree_branches', {
      workspace: 'proj',
      cwd: '.kwork-worktrees/x',
    });
  });
});

describe('awbCreateWorktree', () => {
  it('逻辑路径按 Server 返回的 rel 拼', async () => {
    rpcMock.mockResolvedValue({
      name: 'calm-turing',
      branch: 'kwork/calm-turing',
      path: '/data/operators/bob/workspaces/proj/.kwork-worktrees/calm-turing',
      rel: '.kwork-worktrees/calm-turing',
    });
    const res = await awbCreateWorktree({
      sessionId: 's1',
      baseRepo: 'awb://proj',
      name: 'calm-turing',
      sourceBranch: 'refs/remotes/origin/main',
    });
    expect(res).toMatchObject({
      ok: true,
      meta: { path: 'awb://proj/.kwork-worktrees/calm-turing', baseRepo: 'awb://proj' },
    });
    expect(storeSetMock).toHaveBeenCalledWith('s1', expect.objectContaining({ sessionId: 's1' }));
  });

  it('preserves a nested repository when creating and removing its managed worktree', async () => {
    rpcMock.mockResolvedValue({
      name: 'nested',
      branch: 'kwork/nested',
      rel: 'repo/.kwork-worktrees/nested',
    });
    await expect(
      awbCreateWorktree({
        sessionId: 's1',
        baseRepo: 'awb://proj/repo',
        name: 'nested',
        sourceBranch: 'feature',
      }),
    ).resolves.toMatchObject({
      ok: true,
      meta: { baseRepo: 'awb://proj/repo', path: 'awb://proj/repo/.kwork-worktrees/nested' },
    });
    expect(rpcMock).toHaveBeenCalledWith('worktree_create', {
      workspace: 'proj',
      cwd: 'repo',
      name: 'nested',
      source_branch: 'feature',
    });
    await awbRemoveWorktree({ path: 'awb://proj/repo/.kwork-worktrees/nested' });
    expect(rpcMock).toHaveBeenCalledWith('worktree_remove', {
      workspace: 'proj',
      cwd: 'repo',
      dir: '.kwork-worktrees',
      name: 'nested',
    });
  });

  it('Server 没返回 rel → 失败,不登记', async () => {
    rpcMock.mockResolvedValue({ name: 'calm-turing', branch: 'kwork/calm-turing' });
    const res = await awbCreateWorktree({
      sessionId: 's1',
      baseRepo: 'awb://proj',
      name: 'calm-turing',
      sourceBranch: 'HEAD',
    });
    expect(res.ok).toBe(false);
    expect(storeSetMock).not.toHaveBeenCalled();
  });
});

describe('awbRemoveWorktree', () => {
  it.each([
    ['新目录', '.kwork-worktrees'],
    ['改名前的旧目录', '.cindy-worktrees'],
  ])('%s:删除时带上所在的托管目录', async (_label, dir) => {
    rpcMock.mockResolvedValue({ removed: true });
    await awbRemoveWorktree({ path: `awb://proj/${dir}/wt1` });
    expect(rpcMock).toHaveBeenCalledWith('worktree_remove', {
      workspace: 'proj',
      dir,
      name: 'wt1',
    });
  });

  it('不在托管目录下 → 不发 RPC', async () => {
    await awbRemoveWorktree({ path: 'awb://proj/.worktrees/wt1' });
    expect(rpcMock).not.toHaveBeenCalled();
  });
});

describe('awbRevParseCommit', () => {
  it('在 worktree 里解析 ref;失败返回 null', async () => {
    gitExecMock.mockResolvedValueOnce(gitResult(0, 'abc123\n'));
    await expect(awbRevParseCommit('awb://proj/.kwork-worktrees/x', 'HEAD')).resolves.toBe(
      'abc123',
    );
    expect(gitExecMock).toHaveBeenCalledWith({
      workspace: 'proj',
      cwd: '.kwork-worktrees/x',
      argv: ['rev-parse', '--verify', 'HEAD^{commit}'],
    });

    gitExecMock.mockResolvedValueOnce(gitResult(128));
    await expect(awbRevParseCommit('awb://proj', 'HEAD')).resolves.toBeNull();
  });
});

describe('awbResolveFreshSource', () => {
  it('在 Server 上 fetch 远端默认分支,用远端跟踪引用作基底', async () => {
    gitExecMock.mockImplementation(async ({ argv }: { argv: string[] }) => {
      const cmd = argv.join(' ');
      if (cmd === 'remote get-url upstream') return gitResult(2);
      if (cmd === 'remote get-url origin') return gitResult(0, 'git@example.com:a/b.git\n');
      if (cmd === 'ls-remote --symref origin HEAD') {
        return gitResult(0, 'ref: refs/heads/main\tHEAD\nabc\tHEAD\n');
      }
      if (argv[0] === 'fetch') return gitResult(0);
      if (cmd === 'rev-parse --verify refs/remotes/origin/main') return gitResult(0, 'abc\n');
      return gitResult(1);
    });
    await expect(awbResolveFreshSource('awb://proj', 'main')).resolves.toEqual({
      sourceBranch: 'refs/remotes/origin/main',
      fetched: true,
    });
    expect(gitExecMock).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: 'proj',
        cwd: '',
        argv: ['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'],
      }),
    );
  });

  it('没有 remote → 回退 fallback', async () => {
    gitExecMock.mockResolvedValue(gitResult(2));
    await expect(awbResolveFreshSource('awb://proj', 'main')).resolves.toMatchObject({
      sourceBranch: 'main',
      fetched: false,
    });
  });
});
