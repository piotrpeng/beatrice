// @vitest-environment jsdom

/**
 * useBackgroundBashTasks 定时对账:只要有 running 的 local_bash 条目就每 30 秒拉一次
 * 主进程快照收口 stale running;没有 running 条目不发请求;条目清空或卸载即停。
 */

import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentTaskUpdate } from '@/lib/makerChatStore';

const mocks = vi.hoisted(() => ({
  captureRunningClaudeTaskIds: vi.fn((): ReadonlySet<string> => new Set<string>()),
  seedBackgroundTaskSnapshots: vi.fn(),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    captureRunningClaudeTaskIds: mocks.captureRunningClaudeTaskIds,
    seedBackgroundTaskSnapshots: mocks.seedBackgroundTaskSnapshots,
  },
}));

vi.mock('@/lib/makerTransport', () => ({
  isRemoteSession: () => false,
  isRemoteSessionSticky: () => false,
}));

import {
  BACKGROUND_BASH_RECONCILE_INTERVAL_MS,
  useBackgroundBashTasks,
} from '@/hooks/useBackgroundBashTasks';

function runningBash(taskId: string): ReadonlyMap<string, AgentTaskUpdate> {
  const update = {
    provider: 'claude-code',
    taskType: 'local_bash',
    status: 'running',
    taskId,
  } as unknown as AgentTaskUpdate;
  return new Map([[taskId, update]]);
}

describe('useBackgroundBashTasks 定时对账', () => {
  let listTasks: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.captureRunningClaudeTaskIds.mockReturnValue(new Set<string>());
    listTasks = vi.fn(async () => ({ tasks: [] }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: { listSessionBackgroundTasks: listTasks },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
    vi.clearAllMocks();
  });

  it('有 running 的后台 Bash 时,每 30 秒对账一次', async () => {
    renderHook(() => useBackgroundBashTasks('s1', runningBash('b1'), true));
    // 挂载时的一次水合
    expect(listTasks).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BACKGROUND_BASH_RECONCILE_INTERVAL_MS);
    expect(listTasks).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(BACKGROUND_BASH_RECONCILE_INTERVAL_MS);
    expect(listTasks).toHaveBeenCalledTimes(3);
  });

  it('没有 running 条目时不起定时器,不发定时请求', async () => {
    renderHook(() => useBackgroundBashTasks('s2', new Map(), true));
    expect(listTasks).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(BACKGROUND_BASH_RECONCILE_INTERVAL_MS * 3);
    expect(listTasks).toHaveBeenCalledTimes(1);
  });

  it('running 条目清空后停止对账', async () => {
    const { rerender } = renderHook(
      ({ updates }: { updates: ReadonlyMap<string, AgentTaskUpdate> }) =>
        useBackgroundBashTasks('s3', updates, true),
      { initialProps: { updates: runningBash('b3') } },
    );
    await vi.advanceTimersByTimeAsync(BACKGROUND_BASH_RECONCILE_INTERVAL_MS);
    const before = listTasks.mock.calls.length;

    rerender({ updates: new Map() });
    await vi.advanceTimersByTimeAsync(BACKGROUND_BASH_RECONCILE_INTERVAL_MS * 3);
    expect(listTasks).toHaveBeenCalledTimes(before);
  });

  it('卸载后停止对账', async () => {
    const { unmount } = renderHook(() => useBackgroundBashTasks('s4', runningBash('b4'), true));
    unmount();
    const before = listTasks.mock.calls.length;

    await vi.advanceTimersByTimeAsync(BACKGROUND_BASH_RECONCILE_INTERVAL_MS * 3);
    expect(listTasks).toHaveBeenCalledTimes(before);
  });
});
