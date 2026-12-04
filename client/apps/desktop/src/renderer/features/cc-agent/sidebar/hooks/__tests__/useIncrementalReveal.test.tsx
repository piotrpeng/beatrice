// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SECTION_COLLAPSE_DURATION_MS } from '../../SectionCollapse';
import { useIncrementalReveal } from '../useIncrementalReveal';

function renderReveal(initialCollapsed = false) {
  const rendered = renderHook(
    ({ sectionCollapsed }) => {
      const [extraCount, setExtraCount] = useIncrementalReveal(sectionCollapsed);
      return { extraCount, setExtraCount };
    },
    { initialProps: { sectionCollapsed: initialCollapsed } },
  );
  // 模拟用户点过两次「显示更多」——复位逻辑只在 extraCount>0 时有意义。
  act(() => {
    rendered.result.current.setExtraCount((n) => n + 5);
  });
  act(() => {
    rendered.result.current.setExtraCount((n) => n + 5);
  });
  return rendered;
}

describe('useIncrementalReveal', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it('starts at zero and accumulates by the caller-provided step', () => {
    const { result } = renderHook(() => useIncrementalReveal(false));

    expect(result.current[0]).toBe(0);
    act(() => {
      result.current[1]((n) => n + 5);
    });
    expect(result.current[0]).toBe(5);
    act(() => {
      result.current[1]((n) => n + 5);
    });
    expect(result.current[0]).toBe(10);
  });

  it('keeps extraCount during the collapse animation and resets after it ends', () => {
    const { result, rerender } = renderReveal();

    expect(result.current.extraCount).toBe(10);

    rerender({ sectionCollapsed: true });
    expect(result.current.extraCount).toBe(10);

    act(() => {
      vi.advanceTimersByTime(SECTION_COLLAPSE_DURATION_MS - 1);
    });
    expect(result.current.extraCount).toBe(10);

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(result.current.extraCount).toBe(0);
  });

  it('cancels the pending reset if the section reopens before the animation ends', () => {
    const { result, rerender } = renderReveal();

    rerender({ sectionCollapsed: true });
    act(() => {
      vi.advanceTimersByTime(SECTION_COLLAPSE_DURATION_MS / 2);
    });
    rerender({ sectionCollapsed: false });
    act(() => {
      vi.advanceTimersByTime(SECTION_COLLAPSE_DURATION_MS);
    });

    expect(result.current.extraCount).toBe(10);
  });

  it('does not reset while the section itself never collapses', () => {
    const { result } = renderReveal();

    act(() => {
      vi.advanceTimersByTime(SECTION_COLLAPSE_DURATION_MS * 2);
    });

    expect(result.current.extraCount).toBe(10);
  });
});
