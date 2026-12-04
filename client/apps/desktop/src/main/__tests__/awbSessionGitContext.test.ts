import { describe, expect, it, vi } from 'vitest';

vi.mock('../worktree/worktreeStore', () => ({}));
vi.mock('../awb/store', () => ({ readAwbSessionCredentials: () => null }));
vi.mock('../awb/httpClient', () => ({
  AwbHttpClient: class {},
  AwbHttpError: class extends Error {},
}));

import { awbSessionGitContext } from '../awb/worktree';

type Scope = Awaited<ReturnType<NonNullable<Parameters<typeof awbSessionGitContext>[2]>>>;

function scope(over: Partial<Scope>): () => Promise<Scope> {
  return async () => ({
    repoRoot: '/data/operators/bob/workspaces/app/.cindy-worktrees/pensive',
    branch: null,
    headOid: 'abcdef1234567890',
    isDetached: false,
    disabledReason: null,
    ...over,
  });
}

describe('awbSessionGitContext', () => {
  it('reports the branch of the session directory, not the workspace root', async () => {
    const readScope = vi.fn(scope({ branch: 'kwork/pensive' }));
    await expect(
      awbSessionGitContext('s1', 'awb://app/.cindy-worktrees/pensive', readScope),
    ).resolves.toEqual({
      workdir: 'awb://app/.cindy-worktrees/pensive',
      head: { kind: 'branch', branch: 'kwork/pensive', shortSha: null },
      source: 'remote',
    });
    expect(readScope).toHaveBeenCalledWith('s1');
  });

  it('shows a short sha for a detached HEAD', async () => {
    await expect(
      awbSessionGitContext('s1', 'awb://app', scope({ isDetached: true })),
    ).resolves.toMatchObject({ head: { kind: 'detached', branch: null, shortSha: 'abcdef12' } });
  });

  it('keeps the logical workdir when the workspace is not a git repo', async () => {
    await expect(
      awbSessionGitContext('s1', 'awb://plain', scope({ repoRoot: null, disabledReason: 'non-git' })),
    ).resolves.toEqual({ workdir: 'awb://plain', head: null, source: 'remote' });
  });

  it('shows no branch for SSH projects without probing', async () => {
    const readScope = vi.fn(scope({ branch: 'main' }));
    await expect(
      awbSessionGitContext('s1', 'ssh://devbox/srv/app', readScope),
    ).resolves.toEqual({ workdir: 'ssh://devbox/srv/app', head: null, source: 'remote' });
    expect(readScope).not.toHaveBeenCalled();
  });

  it('fails closed when the scope read throws', async () => {
    const readScope = vi.fn(async () => {
      throw new Error('offline');
    });
    await expect(awbSessionGitContext('s1', 'awb://app', readScope)).resolves.toEqual({
      workdir: null,
      head: null,
      source: null,
    });
  });
});
