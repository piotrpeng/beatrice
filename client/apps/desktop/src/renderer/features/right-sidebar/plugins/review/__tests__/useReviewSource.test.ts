// @vitest-environment jsdom
// Modified by the Kwork project.

import { renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FileDiff } from '@/lib/gitReview.types';

const mocks = vi.hoisted(() => ({
  useReviewGitState: vi.fn(),
  useReviewCommitDiff: vi.fn(),
  useReviewBranchDiff: vi.fn(),
  useReviewFileDiffs: vi.fn(),
  useLastTurnFilter: vi.fn(),
  getTurnChangeSets: vi.fn(),
}));

vi.mock('../useReviewGitState', () => ({
  useReviewGitState: mocks.useReviewGitState,
  useReviewCommitDiff: mocks.useReviewCommitDiff,
  useReviewBranchDiff: mocks.useReviewBranchDiff,
  useReviewFileDiffs: mocks.useReviewFileDiffs,
}));

vi.mock('../useLastTurnFilter', () => ({
  useLastTurnFilter: mocks.useLastTurnFilter,
}));

import { REVIEW_TURN_LOCAL_ONLY_ERROR, useReviewSource } from '../useReviewSource';

function loadState<T>(data: T | null = null) {
  return {
    data,
    loading: false,
    error: null,
    errorCode: null,
    refresh: vi.fn(),
    setData: vi.fn(),
  };
}

function diff(path: string): FileDiff {
  return {
    id: `unstaged:${path}`,
    source: 'unstaged',
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 10,
    additions: 1,
    deletions: 0,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks: [],
    error: null,
  };
}

describe('useReviewSource', () => {
  beforeEach(() => {
    mocks.useReviewGitState.mockReturnValue(loadState());
    mocks.useReviewCommitDiff.mockReturnValue(loadState());
    mocks.useReviewBranchDiff.mockReturnValue(loadState());
    mocks.useReviewFileDiffs.mockReturnValue(loadState([]));
    mocks.useLastTurnFilter.mockReturnValue(new Set<string>());
    mocks.getTurnChangeSets.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { maker: { getTurnChangeSets: mocks.getTurnChangeSets } },
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('renders and refreshes memory turn diffs without any maker or git session IO', () => {
    const recordedDiff = diff('src/team.ts');
    const detail = { id: 'team-set', state: 'partial', diffs: [recordedDiff] };
    const { result, rerender } = renderHook(({ snapshots }) => useReviewSource(
      { kind: 'turn-set', targetSessionId: 'native-session', changeSetIds: ['team-set'] },
      'cp-chat',
      { memoryTurnChangeSets: snapshots, hideWhitespace: false, deviceLinkDeviceId: null, remoteHostId: null, workingDir: '' },
    ), { initialProps: { snapshots: [detail] as never } });
    expect(result.current.diffs).toEqual([recordedDiff]);
    expect(result.current.loading).toBe(false);
    expect(result.current.isPartial).toBe(true);
    result.current.refresh();
    expect(mocks.getTurnChangeSets).not.toHaveBeenCalled();
    expect(mocks.useReviewGitState).toHaveBeenCalledWith(null, false, null);
    expect(mocks.useReviewCommitDiff).toHaveBeenCalledWith(null, null, false, null);
    expect(mocks.useReviewBranchDiff).toHaveBeenCalledWith(null, null, false, false, null);
    expect(mocks.useReviewFileDiffs).toHaveBeenCalledWith(null, [], null);
    rerender({ snapshots: [] as never });
    expect(result.current.diffs).toEqual([]);
    expect(result.current.loading).toBe(false);
  });

  it('loads a turn-set through the historical source and skips every git source hook', async () => {
    const recordedDiff = diff('src/a.ts');
    mocks.getTurnChangeSets.mockResolvedValue([
      {
        id: 'set-1',
        state: 'partial',
        diffs: [recordedDiff],
      },
    ]);

    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: 'worker-session', changeSetIds: ['set-1'] },
        'host-session',
        {
          hideWhitespace: false,
          deviceLinkDeviceId: null,
          remoteHostId: null,
          workingDir: 'C:/repo',
        },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(mocks.getTurnChangeSets).toHaveBeenCalledWith('worker-session', ['set-1']);
    expect(result.current.diffs).toEqual([recordedDiff]);
    expect(result.current.isPartial).toBe(true);
    expect(mocks.useReviewGitState).toHaveBeenCalledWith(null, false, null);
    expect(mocks.useReviewCommitDiff).toHaveBeenCalledWith(null, null, false, null);
    expect(mocks.useReviewBranchDiff).toHaveBeenCalledWith(null, null, false, false, null);
  });

  it('fails closed for a genuinely remote host without calling the local IPC', async () => {
    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: null, changeSetIds: ['set-1'] },
        'host-session',
        {
          hideWhitespace: false,
          deviceLinkDeviceId: null,
          remoteHostId: 'ssh-host',
          workingDir: null,
        },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe(REVIEW_TURN_LOCAL_ONLY_ERROR);
    expect(mocks.getTurnChangeSets).not.toHaveBeenCalled();
  });

  // 采集侧按 isAwbBackedSession 记录改动摘要,展示侧窄一档就会「录了看不到」：
  // 改动卡片点进来是一张永远刷不出内容的报错页。两种 Server 工作目录都要覆盖。
  it.each([
    ['awb://ws', 'awb'],
    ['ssh://web-1/srv/app', 'web-1'],
  ])('loads turn change sets for a Server-backed session (%s)', async (workingDir, remoteHostId) => {
    mocks.getTurnChangeSets.mockResolvedValue([{ id: 'set-1', state: 'complete', diffs: [] }]);
    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: null, changeSetIds: ['set-1'] },
        'host-session',
        { hideWhitespace: false, deviceLinkDeviceId: null, remoteHostId, workingDir },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBeNull();
    expect(mocks.getTurnChangeSets).toHaveBeenCalledWith('host-session', ['set-1']);
  });

  it('fails closed while device-link ownership is unresolved', async () => {
    const { result } = renderHook(() =>
      useReviewSource(
        { kind: 'turn-set', targetSessionId: null, changeSetIds: ['set-1'] },
        'host-session',
        {
          hideWhitespace: false,
          deviceLinkDeviceId: undefined,
          remoteHostId: null,
          workingDir: 'C:/repo',
        },
      ),
    );

    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.error).toBe(REVIEW_TURN_LOCAL_ONLY_ERROR);
    expect(mocks.getTurnChangeSets).not.toHaveBeenCalled();
  });
});
