import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeMeta } from '../../worktree/types';

const { rpc, getForSession, discard, del } = vi.hoisted(() => ({
  rpc: vi.fn(),
  getForSession: vi.fn(),
  discard: vi.fn(),
  del: vi.fn(),
}));
vi.mock('../../worktree/index', () => ({
  WorktreeManager: { getForSession, discardPrecreatedWorktree: discard },
}));
vi.mock('../../worktree/worktreeStore', () => ({ del }));
vi.mock('../../awb/httpClient', () => ({
  AwbHttpClient: class {
    rpc = rpc;
  },
  AwbHttpError: class extends Error {},
}));
vi.mock('../../awb/controlPlane', () => ({ createAwbNodeClient: () => ({ rpc }) }));
vi.mock('../../awb/store', () => ({ readAwbSessionCredentials: () => ({ accessToken: 'test' }) }));
vi.mock('../../maker-host/newMakerWorktreeBranchPreferenceCache', () => ({
  getNewMakerWorktreeBranchPreference: vi.fn(),
}));

import { discardUnownedWorkerWorktree } from '../orcaWorkerProject';
import { awbRemoveWorktree } from '../../awb/worktree';

function meta(workdir = 'awb://project/repo/.kwork-worktrees/worker'): WorktreeMeta {
  return {
    sessionId: 'worker',
    path: workdir,
    baseRepo: 'awb://project/repo',
    name: 'worker',
    branch: 'kwork/worker',
    sourceBranch: 'main',
    createdAt: '2026-10-30T00:00:00.000Z',
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  getForSession.mockReturnValue(meta());
  rpc.mockResolvedValue({ removed: true });
  discard.mockResolvedValue({ status: 'discarded', branchDeleted: true });
});

describe('discardUnownedWorkerWorktree', () => {
  it('ignores sessions without registered worktree metadata', async () => {
    getForSession.mockReturnValue(null);
    const canRemove = vi.fn(async () => true);
    await discardUnownedWorkerWorktree('worker', canRemove);
    expect(canRemove).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('preserves a worktree whose session is already stored or has a live owner', async () => {
    await discardUnownedWorkerWorktree('worker', async () => false);
    expect(rpc).not.toHaveBeenCalled();
    expect(discard).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('delegates local removal to the guarded existing precreation compensation', async () => {
    const local = meta(path.resolve('/repo/.kwork-worktrees/worker'));
    getForSession.mockReturnValue(local);
    const canRemove = vi.fn(async () => true);
    await discardUnownedWorkerWorktree('worker', canRemove);
    expect(discard).toHaveBeenCalledWith('worker', local.path, { canRemove: expect.any(Function) });
    expect(rpc).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('passes the repeated owner check into local compensation and preserves a newly stored session', async () => {
    getForSession.mockReturnValue(meta(path.resolve('/repo/.kwork-worktrees/worker')));
    const canRemove = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    discard.mockImplementation(async (_sessionId, _path, options) => {
      expect(await options.canRemove()).toBe(false);
      return { status: 'preserved' };
    });
    await discardUnownedWorkerWorktree('worker', canRemove);
    expect(del).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('propagates failed ownership reads without deleting the checkout or metadata', async () => {
    await expect(
      discardUnownedWorkerWorktree('worker', async () => {
        throw new Error('owner lookup unavailable');
      }),
    ).rejects.toThrow('owner lookup unavailable');
    expect(rpc).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('does not report a preserved local checkout as successfully discarded', async () => {
    getForSession.mockReturnValue(meta(path.resolve('/repo/.kwork-worktrees/worker')));
    discard.mockResolvedValue({ status: 'preserved' });
    await expect(discardUnownedWorkerWorktree('worker', async () => true)).rejects.toThrow(
      /preserved|保留/,
    );
  });

  it('rechecks ownership immediately before the real AWB RPC', async () => {
    const canRemove = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    await discardUnownedWorkerWorktree('worker', canRemove);
    expect(canRemove.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(rpc).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('preserves a registration replaced while ownership is being checked', async () => {
    const original = meta();
    getForSession.mockReturnValue(original);
    const canRemove = vi.fn(async () => {
      getForSession.mockReturnValue({
        ...original,
        path: 'awb://project/repo/.kwork-worktrees/replacement',
      });
      return true;
    });
    await discardUnownedWorkerWorktree('worker', canRemove);
    expect(rpc).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it.each([false, undefined, 'true'])(
    'keeps metadata and throws when the actual RPC response is not removed:true (%j)',
    async (removed) => {
      rpc.mockResolvedValue({ removed });
      await expect(discardUnownedWorkerWorktree('worker', async () => true)).rejects.toThrow(
        /确认|confirm|remove/,
      );
      expect(del).not.toHaveBeenCalled();
    },
  );

  it('propagates AWB RPC failures and leaves registration available for retry', async () => {
    rpc.mockRejectedValue(new Error('execution node unavailable'));
    await expect(discardUnownedWorkerWorktree('worker', async () => true)).rejects.toThrow(
      'execution node unavailable',
    );
    expect(del).not.toHaveBeenCalled();
  });

  it('deletes registration only after confirmed server removal and a final ownership check', async () => {
    const canRemove = vi.fn(async () => true);
    await discardUnownedWorkerWorktree('worker', canRemove);
    expect(rpc).toHaveBeenCalledWith('worktree_remove', {
      workspace: 'project',
      cwd: 'repo',
      dir: '.kwork-worktrees',
      name: 'worker',
    });
    expect(canRemove.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(del).toHaveBeenCalledWith('worker');
    expect(rpc.mock.invocationCallOrder[0]).toBeLessThan(del.mock.invocationCallOrder[0]);
  });

  it('retains metadata if ownership changes while the AWB RPC is in flight', async () => {
    let owned = false;
    rpc.mockImplementation(async () => {
      owned = true;
      return { removed: true };
    });
    await discardUnownedWorkerWorktree('worker', async () => !owned);
    expect(rpc).toHaveBeenCalledOnce();
    expect(del).not.toHaveBeenCalled();
  });

  it('does not erase metadata replaced while the RPC is in flight', async () => {
    const original = meta();
    getForSession.mockReturnValue(original);
    rpc.mockImplementation(async () => {
      getForSession.mockReturnValue({ ...original, branch: 'kwork/replacement' });
      return { removed: true };
    });
    await discardUnownedWorkerWorktree('worker', async () => true);
    expect(del).not.toHaveBeenCalled();
  });

  it('does not remove an invalid registered AWB path or erase its metadata', async () => {
    getForSession.mockReturnValue(meta('awb://project/repo/unmanaged/worker'));
    await expect(discardUnownedWorkerWorktree('worker', async () => true)).rejects.toThrow(
      /managed|托管/,
    );
    expect(rpc).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  it('keeps ordinary AWB removal behavior for an unconfirmed response', async () => {
    rpc.mockResolvedValue({ removed: false });
    await expect(awbRemoveWorktree(meta())).resolves.toBeUndefined();
    expect(del).not.toHaveBeenCalled();
  });
});
