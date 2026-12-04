// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import { quiesceSessionBeforeWorktreeRecycle } from '../sessionRemovalOperations';

// 回收判定必须在**每个** await 之后重新确认：close 是异步的，用户完全可能在它
// 落定期间把任务恢复回来。丢掉任何一次复查都会把已恢复的任务连带工作区一起回收。
describe('quiesceSessionBeforeWorktreeRecycle', () => {
  it('revalidates removal around closing the Agent session', async () => {
    const order: string[] = [];
    const isSessionStillRemovable = vi.fn(async () => {
      order.push('check');
      return true;
    });
    const closeSession = vi.fn(async () => {
      order.push('close');
    });

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(true);
    // close 之前复查一次确认可以关；close 之后再复查两次（关的过程中可能被恢复，
    // 且最终返回值必须来自最新一次判定）。
    expect(order).toEqual(['check', 'close', 'check', 'check']);
  });

  it('does not recycle when the task is restored before the close', async () => {
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable: vi.fn(async () => false),
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).not.toHaveBeenCalled();
  });

  it('does not recycle a task restored while Agent close settles', async () => {
    const isSessionStillRemovable = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).toHaveBeenCalledWith('session-a');
  });

  it('returns the final eligibility verdict, not an earlier one', async () => {
    const isSessionStillRemovable = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).toHaveBeenCalledWith('session-a');
  });

  it('does not recycle when Agent close fails', async () => {
    const closeError = new Error('agent session is still alive');
    const closeSession = vi.fn(async () => {
      throw closeError;
    });

    await expect(
      quiesceSessionBeforeWorktreeRecycle('session-a', {
        isOwnerCurrent: () => true,
        isSessionStillRemovable: vi.fn(async () => true),
        closeSession,
      }),
    ).rejects.toBe(closeError);
    expect(closeSession).toHaveBeenCalledWith('session-a');
  });

  it('stops before each side effect when the captured owner changes', async () => {
    let current = true;
    const isSessionStillRemovable = vi.fn(async () => {
      current = false;
      return true;
    });
    const closeSession = vi.fn(async () => undefined);

    await expect(
      quiesceSessionBeforeWorktreeRecycle('shared-session-id', {
        isOwnerCurrent: () => current,
        isSessionStillRemovable,
        closeSession,
      }),
    ).resolves.toBe(false);
    expect(closeSession).not.toHaveBeenCalled();
  });
});
