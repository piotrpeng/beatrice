// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { useAutoSave } from '../useAutoSave';

it('saves a revert to the prior value when the first write is still in flight', async () => {
  vi.useFakeTimers();
  let settle!: () => void;
  const first = new Promise<void>((resolve) => { settle = resolve; });
  const save = vi.fn<(_: string) => Promise<void>>().mockResolvedValue(undefined).mockReturnValueOnce(first);
  try {
    const { rerender } = renderHook(({ value }) => useAutoSave({ value, savedValue: '', onSave: save, delay: 20 }), {
      initialProps: { value: 'temporary' },
    });
    act(() => vi.advanceTimersByTime(20));
    rerender({ value: '' });
    act(() => vi.advanceTimersByTime(20));
    await act(async () => settle());
    expect(save.mock.calls).toEqual([['temporary'], ['']]);
  } finally {
    vi.useRealTimers();
  }
});
