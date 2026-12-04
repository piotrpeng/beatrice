// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  MIN_REFRESH_FEEDBACK_MS,
  useManualRefreshFeedback,
} from '../useManualRefreshFeedback';

describe('useManualRefreshFeedback', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('RPC 很快结束也至少转满最短时间', async () => {
    const { result } = renderHook(() => useManualRefreshFeedback());
    const work = vi.fn().mockResolvedValue(undefined);

    await act(async () => {
      void result.current.run(work);
    });
    expect(result.current.isRefreshing).toBe(true);
    expect(work).toHaveBeenCalledTimes(1);

    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.isRefreshing).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(MIN_REFRESH_FEEDBACK_MS);
    });
    expect(result.current.isRefreshing).toBe(false);
  });

  it('转圈期间忽略连点', async () => {
    const { result } = renderHook(() => useManualRefreshFeedback());
    let resolveWork: () => void = () => {};
    const work = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveWork = resolve;
        }),
    );

    await act(async () => {
      void result.current.run(work);
    });
    await act(async () => {
      void result.current.run(work);
    });
    expect(work).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveWork();
    });
    await act(async () => {
      vi.advanceTimersByTime(MIN_REFRESH_FEEDBACK_MS);
    });
    expect(result.current.isRefreshing).toBe(false);
  });
});
