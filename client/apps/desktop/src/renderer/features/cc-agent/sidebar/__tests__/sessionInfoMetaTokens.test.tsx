// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { buildSessionInfoPieces, useSessionInfoTokens } from '../SessionInfoMeta';

const readUsage = vi.hoisted(() => vi.fn());
vi.mock('@/hooks/useAwbSessionTokens', () => ({ useAwbSessionTokens: readUsage }));

function task(workingDir: string): Session {
  return { id: 'task', workingDir, totalTokenUsage: 368_300_000 } as Session;
}

describe('task info token counter', () => {
  it.each(['awb://workspace', 'ssh://lab/workspace'])('reads the server ledger for %s', workingDir => {
    const session = task(workingDir);
    readUsage.mockReturnValue({ tokens: 953_700_000 });
    const { result } = renderHook(() => useSessionInfoTokens(session, true));
    expect(readUsage).toHaveBeenLastCalledWith('task');
    expect(buildSessionInfoPieces(session, ['tokens'], undefined, key => key, false, false, result.current))
      .toEqual([{ key: 'tokens', text: '953.7M', title: 'todaySpend.codex.taskTokensCoverage' }]);
  });

  it('leaves the server number blank until the ledger is read and skips requests when hidden', () => {
    const session = task('awb://workspace');
    readUsage.mockReturnValue(null);
    const { result, rerender } = renderHook(({ enabled }) => useSessionInfoTokens(session, enabled), {
      initialProps: { enabled: true },
    });
    expect(result.current.total).toBe(0);
    rerender({ enabled: false });
    expect(readUsage).toHaveBeenLastCalledWith(undefined);
  });
});
