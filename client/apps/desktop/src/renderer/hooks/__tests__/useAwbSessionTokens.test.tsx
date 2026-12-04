// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAwbSessionTokens } from '../useAwbSessionTokens';

vi.mock('../awbUsageIdentity', () => ({
  getAwbUsageGeneration: () => 0,
  isAwbUsageConfigured: () => true,
  useAwbUsageGeneration: () => 0,
}));

const rpc = vi.fn();
let notifyUsage = (_event: unknown) => {};
const fullUsage = (totals: Record<string, number>) => ({ result: { totals, errors: [] } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 19, 12));
  rpc.mockReset();
  vi.stubGlobal('electronAPI', { awb: { rpc }, team: { startEvents: vi.fn(async () => true),
    onEvent: (callback: typeof notifyUsage) => { notifyUsage = callback; return () => { notifyUsage = () => {}; }; },
  } });
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('useAwbSessionTokens', () => {
  it('coalesces footer and task rows in the 30-day range and stops without subscribers', async () => {
    rpc.mockResolvedValueOnce(fullUsage({ a: 368_300_000, b: 7 }))
      .mockResolvedValueOnce(fullUsage({ a: 953_700_000, b: 7 }));
    const { result, unmount } = renderHook(() => ({
      footer: useAwbSessionTokens('a'),
      activeRow: useAwbSessionTokens('a'),
      otherRow: useAwbSessionTokens('b'),
    }));
    await act(() => vi.advanceTimersByTimeAsync(25));
    expect(rpc).toHaveBeenCalledExactlyOnceWith('personal_usage_task_totals', {
      session_ids: ['a', 'b'], start_date: '2026-10-21', end_date: '2026-11-19',
    });
    expect(result.current.footer?.tokens).toBe(368_300_000);
    expect(result.current.activeRow?.tokens).toBe(368_300_000);
    expect(result.current.otherRow?.tokens).toBe(7);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(rpc).toHaveBeenCalledTimes(1);
    notifyUsage({ type: 'personal_usage:changed' });
    await act(() => vi.advanceTimersByTimeAsync(75));
    expect(result.current.footer?.tokens).toBe(953_700_000);
    expect(result.current.activeRow?.tokens).toBe(953_700_000);
    unmount();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it('hides partial counts and ignores a late response from the previously open task', async () => {
    let finishOld: (response: ReturnType<typeof fullUsage>) => void = () => {};
    rpc.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
      .mockResolvedValueOnce({ result: { totals: { b: 368_300_000 }, errors: [{ node_id: 'old' }] } })
      .mockResolvedValueOnce(fullUsage({ b: 953_700_000 }));
    const { result, rerender } = renderHook(({ id }) => useAwbSessionTokens(id), {
      initialProps: { id: 'a' },
    });
    await act(() => vi.advanceTimersByTimeAsync(25));
    rerender({ id: 'b' });
    await act(async () => { finishOld(fullUsage({ a: 10 })); });
    await act(() => vi.advanceTimersByTimeAsync(25));
    expect(result.current).toMatchObject({ sessionId: 'b', failed: true, tokens: null });
    window.dispatchEvent(new Event('online'));
    await act(() => vi.advanceTimersByTimeAsync(25));
    expect(result.current).toMatchObject({ sessionId: 'b', failed: false, tokens: 953_700_000 });
  });
});
