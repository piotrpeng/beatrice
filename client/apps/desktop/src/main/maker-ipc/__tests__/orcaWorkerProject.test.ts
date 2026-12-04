// Modified by the Kwork project.
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { git, remoteGit, stat, realpath, remoteStat, create, awaitCheckout } = vi.hoisted(() => ({
  git: vi.fn(),
  remoteGit: vi.fn(),
  stat: vi.fn(),
  realpath: vi.fn(),
  remoteStat: vi.fn(),
  create: vi.fn(),
  awaitCheckout: vi.fn(),
}));
vi.mock('node:fs/promises', () => ({ default: { stat, realpath } }));
vi.mock('../../worktree/gitExec', () => ({ gitExec: git }));
vi.mock('../../awb/gitExec', () => ({ awbGitExec: remoteGit }));
vi.mock('../../awb/worktree', () => ({ awbResolveBaseRepo: async () => 'awb://project/repo' }));
vi.mock('../../awb/fsBridge', () => ({ awbStat: remoteStat }));
vi.mock('../../maker-host/newMakerWorktreeBranchPreferenceCache', () => ({
  getNewMakerWorktreeBranchPreference: vi.fn(),
}));
vi.mock('../../worktree/index', () => ({
  WorktreeManager: { createWorktree: create, awaitBackgroundCheckout: awaitCheckout },
  routedWorktree: { createWorktree: create },
}));

import {
  createWorkerWorktree,
  probeWorkerProject,
  resolveWorkerWorktreeSourceSelection,
  type WorkerProjectProbe,
} from '../orcaWorkerProject';

const ROOT = path.resolve('/repo');
function info(directory = ROOT, extra: Partial<WorkerProjectProbe> = {}): WorkerProjectProbe {
  return {
    directory,
    baseRepo: ROOT,
    branch: 'feature/target',
    exists: true,
    dirty: false,
    isWorktree: false,
    commonDir: path.join(ROOT, '.git'),
    checkoutRoot: ROOT,
    realDirectory: directory,
    headState: 'branch',
    ...extra,
  };
}
function memory(sourceBranch: string) {
  return { baseRepo: ROOT, sourceBranch, revision: 1 };
}

beforeEach(() => {
  vi.clearAllMocks();
  stat.mockResolvedValue({ isDirectory: () => true });
  realpath.mockImplementation(async (value: string) => value);
  git.mockResolvedValue({ stdout: 'abcdef012345\n' });
  remoteStat.mockResolvedValue({ type: 'directory' });
  remoteGit.mockResolvedValue({
    exitCode: 0,
    stdout: Buffer.from('abcdef012345\n'),
    stderr: '',
    workspaceRoot: '/workspace',
  });
});

describe('resolveWorkerWorktreeSourceSelection', () => {
  it('explicit revision overrides same-repository checkout and another repository preference', async () => {
    const read = vi.fn(() => memory('remembered'));
    await expect(
      resolveWorkerWorktreeSourceSelection(ROOT, 'release', async () => info(), '/other', read),
    ).resolves.toEqual({ sourceBranch: 'release', source: 'explicit' });
    expect(read).not.toHaveBeenCalled();
    expect(git).toHaveBeenCalledWith(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', 'release^{commit}'],
      ROOT,
      { timeoutMs: 5000 },
    );
  });

  it.each(['', '-other', 'bad\nref', 'a'.repeat(1025)])(
    'rejects unsafe explicit revision %j before probing',
    async (source) => {
      const probe = vi.fn(async () => info());
      await expect(resolveWorkerWorktreeSourceSelection(ROOT, source, probe)).rejects.toThrow(
        /valid branch/,
      );
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it('pins explicit HEAD to the target checkout commit before creating from the main repository', async () => {
    await expect(
      resolveWorkerWorktreeSourceSelection('/linked', 'HEAD', async () => info('/linked')),
    ).resolves.toEqual({ sourceBranch: 'abcdef012345', source: 'explicit' });
  });

  it('does not silently fall back from a missing explicit revision', async () => {
    git.mockRejectedValue(new Error('missing'));
    await expect(
      resolveWorkerWorktreeSourceSelection(ROOT, 'deleted', async () => info()),
    ).rejects.toThrow(/existing commit/);
  });

  it.each(['main checkout', 'subdirectory', 'linked worktree', 'detached checkout'])(
    'uses the target %s in the same repository, ignoring memory',
    async (kind) => {
      const target = kind === 'main checkout' ? ROOT : path.join(ROOT, kind);
      const detached = kind === 'detached checkout';
      const probe = vi.fn(async (directory: string) =>
        info(directory, {
          branch:
            directory === target ? (detached ? 'deadbeef012345' : 'feature/target') : 'lead-branch',
          headState: detached ? 'detached' : 'branch',
        }),
      );
      const read = vi.fn(() => memory('remembered'));
      await expect(
        resolveWorkerWorktreeSourceSelection(target, undefined, probe, '/lead-checkout', read),
      ).resolves.toEqual({
        sourceBranch: detached ? 'deadbeef012345' : 'feature/target',
        source: 'current',
      });
      expect(read).not.toHaveBeenCalled();
      expect(git).not.toHaveBeenCalled();
    },
  );

  it('compares canonical paths when the lead is a symlink alias', async () => {
    realpath.mockResolvedValue(ROOT);
    const probe = vi.fn(async (directory: string) => info(directory));
    const read = vi.fn(() => memory('remembered'));
    await resolveWorkerWorktreeSourceSelection(ROOT, undefined, probe, '/alias', read);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('uses the existing New Maker repository memory only for another repository', async () => {
    const probe = async (directory: string) =>
      info(directory, directory === '/lead' ? { baseRepo: '/lead', commonDir: '/lead/.git' } : {});
    const read = vi.fn(() => memory('remembered'));
    await expect(
      resolveWorkerWorktreeSourceSelection(ROOT, undefined, probe, '/lead', read),
    ).resolves.toEqual({ sourceBranch: 'remembered', source: 'memory' });
    expect(read).toHaveBeenCalledWith(ROOT);
  });

  it.each(['missing', 'unsafe', 'read-error', 'empty'])(
    'safely falls back from %s memory to the target checkout',
    async (failure) => {
      const read = vi.fn(() => {
        if (failure === 'read-error') throw new Error('store unavailable');
        return failure === 'empty' ? null : memory(failure === 'unsafe' ? '-bad' : 'deleted');
      });
      git.mockRejectedValue(new Error('missing'));
      await expect(
        resolveWorkerWorktreeSourceSelection(ROOT, undefined, async () => info(), null, read),
      ).resolves.toMatchObject({
        sourceBranch: 'feature/target',
        source: 'current',
        fallbackReason: expect.any(String),
      });
    },
  );

  it('rejects an unborn repository instead of creating a fake checkout', async () => {
    await expect(
      resolveWorkerWorktreeSourceSelection(ROOT, undefined, async () =>
        info(ROOT, { branch: null, headState: 'unborn' }),
      ),
    ).rejects.toThrow(/with a commit/);
  });

  it('verifies AWB explicit revisions on the execution node, never through local Git', async () => {
    const target = 'awb://project/.kwork-worktrees/lead/sub';
    await expect(
      resolveWorkerWorktreeSourceSelection(target, 'release', async () =>
        info(target, { baseRepo: 'awb://project' }),
      ),
    ).resolves.toMatchObject({ source: 'explicit' });
    expect(remoteGit).toHaveBeenCalledWith(
      expect.objectContaining({
        workspace: 'project',
        cwd: '.kwork-worktrees/lead/sub',
        argv: expect.arrayContaining(['release^{commit}']),
      }),
    );
    expect(git).not.toHaveBeenCalled();
  });

  it('clearly rejects SSH projects before any repository probe', async () => {
    const probe = vi.fn(async () => info());
    await expect(
      resolveWorkerWorktreeSourceSelection('ssh://host/srv/app', undefined, probe),
    ).rejects.toThrow(/SSH.*不支持/);
    expect(probe).not.toHaveBeenCalled();
    expect(remoteGit).not.toHaveBeenCalled();
  });
});

describe('probeWorkerProject and worktree creation', () => {
  it('reads linked worktree identity and detached HEAD from local Git', async () => {
    git.mockImplementation(async (argv: string[]) => {
      if (argv[0] === 'rev-parse')
        return { stdout: `${ROOT}\n${ROOT}/.git\n${ROOT}/.git/worktrees/linked\n` };
      if (argv[0] === 'worktree') return { stdout: `worktree ${ROOT}\0HEAD abc\0\0` };
      return { stdout: '# branch.oid abcdef\n# branch.head (detached)\n? file.txt\n' };
    });
    await expect(probeWorkerProject(ROOT)).resolves.toMatchObject({
      baseRepo: ROOT,
      branch: 'abcdef',
      headState: 'detached',
      isWorktree: true,
      dirty: true,
    });
  });

  it('maps AWB physical paths back into the same workspace and preserves subproject cwd', async () => {
    remoteGit.mockImplementation(async ({ argv }: { argv: string[] }) => {
      const stdout =
        argv[0] === 'rev-parse'
          ? '/workspace/repo\n/workspace/repo/.git\n/workspace/repo/.git\nsub/\n'
          : argv[0] === 'worktree'
            ? 'worktree /workspace/repo\0HEAD abc\0\0'
            : '# branch.oid abc\n# branch.head feature\n';
      return { exitCode: 0, stdout: Buffer.from(stdout), stderr: '', workspaceRoot: '/workspace' };
    });
    create.mockResolvedValue({
      ok: true,
      meta: { path: 'awb://project/repo/.kwork-worktrees/new' },
    });
    await expect(probeWorkerProject('awb://project/repo/alias/../sub')).resolves.toMatchObject({
      checkoutRoot: 'awb://project/repo',
      realDirectory: 'awb://project/repo/sub',
    });
    await expect(createWorkerWorktree('s1', 'awb://project/repo/sub', 'feature')).resolves.toBe(
      'awb://project/repo/.kwork-worktrees/new/sub',
    );
    expect(create).toHaveBeenCalledWith({
      sessionId: 's1',
      baseRepo: 'awb://project/repo',
      name: '',
      sourceBranch: 'feature',
    });
    expect(git).not.toHaveBeenCalled();
    expect(awaitCheckout).not.toHaveBeenCalled();
  });

  it('rejects AWB repository paths outside the workspace', async () => {
    remoteGit.mockResolvedValue({
      exitCode: 0,
      stdout: Buffer.from('/outside\n/outside/.git\n/outside/.git\n'),
      workspaceRoot: '/workspace',
    });
    await expect(probeWorkerProject('awb://project/sub')).resolves.toMatchObject({
      baseRepo: null,
    });
  });
});
