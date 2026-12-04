import { beforeEach, describe, expect, it, vi } from 'vitest';

const awbGitExec = vi.fn();
const awbGitExecBatch = vi.fn(async (_workspace: string, requests: Array<{ argv: readonly string[] }>) =>
  Promise.all(requests.map((request) => awbGitExec(request))),
);
const awbStat = vi.fn();
const awbDownloadFile = vi.fn();

vi.mock('../../awb/gitExec.js', () => ({
  AWB_GIT_EXEC_BATCH_LIMIT: 32,
  awbGitExec: (...args: unknown[]) => awbGitExec(...args),
  awbGitExecBatch: (workspace: string, requests: Array<{ argv: readonly string[] }>) =>
    awbGitExecBatch(workspace, requests),
}));
vi.mock('../../awb/fsBridge.js', () => ({
  awbDownloadFile: (...args: unknown[]) => awbDownloadFile(...args),
  awbStat: (...args: unknown[]) => awbStat(...args),
  awbWorkdirScope: (workdir: string) => {
    const rest = String(workdir).replace('awb://', '').replace(/^\/+/, '');
    const [workspace, ...segments] = rest.split('/').filter(Boolean);
    return { workspace: workspace ?? 'default', rel: segments.join('/') };
  },
  getAwbClientOrThrow: () => ({ rpc: async () => ({ path: '/data/operators/o1/workspaces/proj' }) }),
  isAwbRemoteHostId: (id: string | null) => id === 'awb',
}));

const { assertAllowedAwbGitArgs, buildAwbReviewContext, withAwbReviewExecution } = await import(
  '../awbReviewBackend.js'
);
const { runGit } = await import('../gitRunner.js');
const {
  readReviewWorktreeFile,
  readReviewWorktreePrefix,
  removeReviewWorktreePath,
  reviewWorktreePathExists,
} = await import('../reviewFileRunner.js');
const { resolveReviewScope } = await import('../scopeResolver.js');

const ROOT = '/data/operators/o1/workspaces/proj';

function row(workingDir = 'awb://proj') {
  return { id: 's1', workingDir, worktreePath: null, remoteHostId: 'awb' };
}

function execResult(stdout = '', patch: Record<string, unknown> = {}) {
  return {
    exitCode: 0,
    stdout: Buffer.from(stdout, 'utf8'),
    stderr: '',
    truncated: false,
    timedOut: false,
    workspaceRoot: ROOT,
    ...patch,
  };
}

beforeEach(() => {
  awbGitExec.mockReset();
  awbGitExecBatch.mockClear();
  awbStat.mockReset();
  awbDownloadFile.mockReset();
});

describe('AWB git-review backend', () => {
  it('maps the logical awb:// workdir to the absolute Server path', async () => {
    const context = await buildAwbReviewContext(row('awb://proj/.cindy-worktrees/feature'));
    expect(context).toMatchObject({
      workspace: 'proj',
      relBase: '.cindy-worktrees/feature',
      rootAbs: ROOT,
      workdirAbs: `${ROOT}/.cindy-worktrees/feature`,
    });
  });

  it('sends argv with a workspace-relative cwd and decodes stdout', async () => {
    awbGitExec.mockResolvedValue(execResult('on branch main\n'));
    const out = await withAwbReviewExecution(row(), () =>
      runGit(['status', '--porcelain=v2'], { cwd: `${ROOT}/pkg` }),
    );
    expect(out.stdout).toBe('on branch main\n');
    expect(awbGitExec).toHaveBeenCalledWith(
      expect.objectContaining({ workspace: 'proj', cwd: 'pkg', argv: ['status', '--porcelain=v2'] }),
    );
  });

  it('passes stdin and a long timeout through for writes', async () => {
    awbGitExec.mockResolvedValue(execResult(''));
    await withAwbReviewExecution(row(), () =>
      runGit(['apply', '--cached', '-'], { cwd: ROOT, stdin: 'patch', timeoutMs: 120_000 }),
    );
    expect(awbGitExec).toHaveBeenCalledWith(
      expect.objectContaining({ stdin: 'patch', timeoutMs: 120_000 }),
    );
  });

  it('fails a non-zero exit code that the caller did not allow', async () => {
    awbGitExec.mockResolvedValue(execResult('', { exitCode: 1, stderr: 'nope' }));
    await expect(
      withAwbReviewExecution(row(), () => runGit(['status'], { cwd: ROOT })),
    ).rejects.toThrow(/exit code 1/);

    awbGitExec.mockResolvedValue(execResult('', { exitCode: 1 }));
    await expect(
      withAwbReviewExecution(row(), () => runGit(['status'], { cwd: ROOT, allowedExitCodes: [0, 1] })),
    ).resolves.toMatchObject({ exitCode: 1 });
  });

  it('surfaces truncation and timeouts instead of returning partial output', async () => {
    awbGitExec.mockResolvedValue(execResult('half', { truncated: true }));
    await expect(
      withAwbReviewExecution(row(), () => runGit(['diff'], { cwd: ROOT })),
    ).rejects.toThrow(/review limit/);

    awbGitExec.mockResolvedValue(execResult('', { timedOut: true }));
    await expect(
      withAwbReviewExecution(row(), () => runGit(['push'], { cwd: ROOT })),
    ).rejects.toThrow(/timed out/);
  });

  it('refuses a cwd outside the workspace', async () => {
    awbGitExec.mockResolvedValue(execResult(''));
    await expect(
      withAwbReviewExecution(row(), () => runGit(['status'], { cwd: '/etc' })),
    ).rejects.toThrow(/outside the workspace/);
    expect(awbGitExec).not.toHaveBeenCalled();
    expect(awbGitExecBatch).not.toHaveBeenCalled();
  });

  it('rejects denied subcommands and side-effect options before the round trip', () => {
    expect(() => assertAllowedAwbGitArgs(['status'])).not.toThrow();
    expect(() => assertAllowedAwbGitArgs(['commit', '-F', '-'])).not.toThrow();
    expect(() => assertAllowedAwbGitArgs(['clone', 'x'])).toThrow(/does not allow/);
    expect(() => assertAllowedAwbGitArgs(['checkout', 'main'])).toThrow(/does not allow/);
    expect(() => assertAllowedAwbGitArgs(['switch', '--no-guess', '--', 'main'])).not.toThrow();
    expect(() => assertAllowedAwbGitArgs(['switch', '--no-guess', '-c', 'feat/x'])).not.toThrow();
    expect(() => assertAllowedAwbGitArgs(['switch', '--detach', 'main'])).toThrow(/does not allow|only allows git switch/);
    expect(() => assertAllowedAwbGitArgs(['switch', '--no-guess', '--orphan', 'x'])).toThrow(/only allows git switch|local branch name/);
    expect(() => assertAllowedAwbGitArgs(['config', 'user.email', 'x'])).toThrow(/read-only/);
    expect(() => assertAllowedAwbGitArgs(['diff', '--ext-diff'])).toThrow(/side effects/);
    expect(() => assertAllowedAwbGitArgs(['status'], { extraEnv: { GIT_DIR: '/x' } })).toThrow(
      /environment variables/,
    );
  });

  it('discards an untracked entry with git clean, never a controller fs delete', async () => {
    awbGitExec.mockResolvedValue(execResult(''));
    const localDelete = vi.fn();
    await withAwbReviewExecution(row(), () =>
      removeReviewWorktreePath(ROOT, 'src/new.ts', localDelete),
    );
    expect(localDelete).not.toHaveBeenCalled();
    expect(awbGitExec).toHaveBeenCalledWith(
      expect.objectContaining({ argv: ['clean', '-fdq', '--', ':(literal)src/new.ts'] }),
    );
  });

  it('coalesces concurrent runGit calls into one Server batch', async () => {
    awbGitExec.mockImplementation(async (request: { argv: string[] }) => execResult(request.argv[0]));
    const out = await withAwbReviewExecution(row(), async () => {
      const [status, diff] = await Promise.all([
        runGit(['status'], { cwd: ROOT }),
        runGit(['diff', '--numstat'], { cwd: ROOT }),
      ]);
      return [status.stdout, diff.stdout];
    });
    expect(out).toEqual(['status', 'diff']);
    expect(awbGitExecBatch).toHaveBeenCalledTimes(1);
    expect(awbGitExecBatch.mock.calls[0][1]).toEqual([
      expect.objectContaining({ argv: ['status'] }),
      expect.objectContaining({ argv: ['diff', '--numstat'] }),
    ]);
  });

  it('answers git metadata existence probes over the fs RPC', async () => {
    awbStat.mockResolvedValueOnce({ type: 'file', size: 41, mtimeMs: 0 });
    await expect(
      withAwbReviewExecution(row(), () => reviewWorktreePathExists(`${ROOT}/.git/MERGE_HEAD`)),
    ).resolves.toBe(true);
    expect(awbStat).toHaveBeenCalledWith('awb://proj', '.git/MERGE_HEAD');

    awbStat.mockRejectedValueOnce(new Error('not found'));
    await expect(
      withAwbReviewExecution(row(), () => reviewWorktreePathExists(`${ROOT}/.git/MERGE_HEAD`)),
    ).resolves.toBe(false);
  });

  it('reads worktree bytes through the fs download stream and honours the cap', async () => {
    awbDownloadFile.mockImplementation(
      async (_workdir: string, _rel: string, onChunk: (c: Uint8Array) => Promise<void>) => {
        await onChunk(new Uint8Array([104, 105]));
      },
    );
    const buffer = await withAwbReviewExecution(row(), () =>
      readReviewWorktreeFile(ROOT, 'a.txt', 1024),
    );
    expect(buffer.toString('utf8')).toBe('hi');

    await expect(
      withAwbReviewExecution(row(), () => readReviewWorktreeFile(ROOT, 'a.txt', 1)),
    ).rejects.toThrow(/read limit/);
  });

  it('returns a prefix for a file bigger than the sniff window instead of failing', async () => {
    awbDownloadFile.mockImplementation(
      async (_workdir: string, _rel: string, onChunk: (c: Uint8Array) => Promise<void>) => {
        await onChunk(new Uint8Array([1, 2, 3, 4]));
        await onChunk(new Uint8Array([5, 6, 7, 8]));
      },
    );
    const prefix = await withAwbReviewExecution(row(), () =>
      readReviewWorktreePrefix(ROOT, 'big.bin', 2),
    );
    expect([...prefix]).toEqual([1, 2]);
  });
});

describe('AWB review scope', () => {
  it('resolves a read-write remote scope inside the execution context', async () => {
    awbGitExec.mockImplementation(async ({ argv }: { argv: string[] }) => {
      if (argv[0] === 'rev-parse' && argv[1] === '--show-toplevel') return execResult(`${ROOT}\n`);
      if (argv[0] === 'rev-parse') return execResult('abc123\n');
      if (argv[0] === 'symbolic-ref') return execResult('main\n');
      return execResult('');
    });
    const scope = await withAwbReviewExecution(row(), () =>
      resolveReviewScope('s1', {
        getSessionRow: async () => row(),
        getManagedWorktreePath: () => null,
        resolveSessionDir: (async () => ({ workdir: null, source: 'workingDir' })) as never,
        git: runGit,
      }),
    );
    expect(scope).toMatchObject({
      source: 'remote',
      remoteKind: 'awb',
      repoRoot: ROOT,
      branch: 'main',
      disabledReason: null,
    });
  });

  it('disables review when no AWB execution context is installed', async () => {
    const scope = await resolveReviewScope('s1', {
      getSessionRow: async () => row(),
      getManagedWorktreePath: () => null,
      resolveSessionDir: (async () => ({ workdir: null, source: 'workingDir' })) as never,
      git: runGit,
    });
    expect(scope).toMatchObject({ disabledReason: 'remote-session' });
    expect(scope.disabledMessage).toMatch(/context is unavailable/);
  });
});
