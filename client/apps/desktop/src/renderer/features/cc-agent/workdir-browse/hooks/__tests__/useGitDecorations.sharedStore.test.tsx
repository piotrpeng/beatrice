// @vitest-environment jsdom

/**
 * E6 文件树 git 装饰共享 store 判据:
 *   - 双 consumer(同 workdir/host)只发一组 status/ignore RPC、只挂一次 watch 订阅
 *   - watch 事件风暴合并为一次 status 刷新
 *   - 路径集合不变时零 check-ignore 查询(轮询 / 手动刷新也不重查)
 *   - status 结果不变时快照引用稳定(下游 useMemo 不失效)
 *   - 最后一个 consumer 卸载后清理订阅与定时器
 */

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  gitStatus: vi.fn(),
  gitCheckIgnore: vi.fn(),
  eventHandler: { current: null as ((event: unknown) => void) | null },
  onEventSubscribeCount: { current: 0 },
}));

// hook 经 window.electronAPI.fileBrowser 直发 gitStatus / gitCheckIgnore。
Object.defineProperty(window, 'electronAPI', {
  value: { fileBrowser: { gitStatus: mocks.gitStatus, gitCheckIgnore: mocks.gitCheckIgnore } },
  writable: true,
  configurable: true,
});

vi.mock('@/lib/fileBrowserTransport', () => ({
  onFileTreeEventFor: (_deviceId: unknown, cb: (event: unknown) => void) => {
    mocks.eventHandler.current = cb;
    mocks.onEventSubscribeCount.current += 1;
    return () => {
      mocks.onEventSubscribeCount.current -= 1;
      if (mocks.eventHandler.current === cb) mocks.eventHandler.current = null;
    };
  },
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { useGitDecorations } from '../useGitDecorations';
import type { DirEntry } from '../useFileTree';

function fileEntry(relPath: string): DirEntry {
  const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  return { name, relPath, type: 'file', size: 1, mtimeMs: 1 };
}

function entriesOf(...relPaths: string[]): ReadonlyMap<string, readonly DirEntry[]> {
  return new Map([['', relPaths.map(fileEntry)]]);
}

function fireWatchEvent(workdir: string, relPath: string): void {
  mocks.eventHandler.current?.({ workdir, type: 'add', relPath });
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  });
}

function statusCalls(): number {
  return mocks.gitStatus.mock.calls.length;
}

function ignoreCalls(): number {
  return mocks.gitCheckIgnore.mock.calls.length;
}

describe('useGitDecorations shared store', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.onEventSubscribeCount.current = 0;
    mocks.eventHandler.current = null;
    mocks.gitStatus.mockResolvedValue({
      isGitRepo: true,
      truncated: false,
      files: [{ path: 'a.ts', kind: 'modified' }],
    });
    mocks.gitCheckIgnore.mockResolvedValue({ paths: ['build/'], truncated: false });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('switches from reconciliation to Git events once the watcher covers repository metadata', async () => {
    const workdir = 'awb://git-watch-status';
    const hook = renderHook(() => useGitDecorations({ workdir, remoteHostId: 'awb', entries: entriesOf('a.ts') }));
    await flushMicrotasks();
    mocks.eventHandler.current?.({ workdir, type: 'resync', relPath: '', gitStatusWatched: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    const readyCalls = statusCalls();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(statusCalls()).toBe(readyCalls);

    mocks.eventHandler.current?.({ workdir, type: 'git-status', relPath: '' });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(statusCalls()).toBe(readyCalls + 1);

    mocks.eventHandler.current?.({ workdir, type: 'git-status', relPath: '', gitStatusWatched: false });
    await act(async () => { await vi.advanceTimersByTimeAsync(16_000); });
    expect(statusCalls()).toBeGreaterThan(readyCalls + 2);
    hook.unmount();
  });

  it('双 consumer 挂同一 workdir 只发一组 status/ignore RPC 并共享一次 watch 订阅', async () => {
    // 'build' 必须在 listed 路径里才会被查询到、进而按响应判定为 ignored——
    // check-ignore 只对本轮实际查过的路径做增删对账(不再无条件信任整份响应)。
    const entries = entriesOf('a.ts', 'build');
    const first = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-1', remoteHostId: 'awb', entries }),
    );
    const second = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-1', remoteHostId: 'awb', entries }),
    );
    await flushMicrotasks();

    expect(mocks.gitStatus).toHaveBeenCalledTimes(1);
    expect(mocks.gitCheckIgnore).toHaveBeenCalledTimes(1);
    expect(mocks.onEventSubscribeCount.current).toBe(1);

    expect(first.result.current.statusByPath.get('a.ts')).toBe('modified');
    expect(second.result.current.statusByPath.get('a.ts')).toBe('modified');
    expect(first.result.current.ignoredPathSet.has('build')).toBe(true);
    expect(second.result.current.ignoredPathSet.has('build')).toBe(true);
    expect(first.result.current.folderKinds.get('')).toBe('modified');

    first.unmount();
    second.unmount();
  });

  it('watch 事件风暴在双 consumer 下只触发一次 status 刷新', async () => {
    const entries = entriesOf('a.ts');
    const first = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-2', remoteHostId: 'awb', entries }),
    );
    const second = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-2', remoteHostId: 'awb', entries }),
    );
    await flushMicrotasks();
    const before = statusCalls();

    act(() => {
      for (let i = 0; i < 100; i += 1) fireWatchEvent('awb://git-store-2', `src/f${i}.ts`);
    });
    await act(async () => {
      vi.advanceTimersByTime(600);
      await flushMicrotasks();
    });

    expect(statusCalls()).toBe(before + 1);

    first.unmount();
    second.unmount();
  });

  it('路径集合不变时零 check-ignore 查询;新增路径只查增量', async () => {
    const { result, rerender } = renderHook(
      ({ entries }: { entries: ReadonlyMap<string, readonly DirEntry[]> }) =>
        useGitDecorations({ workdir: 'awb://git-store-3', remoteHostId: 'awb', entries }),
      { initialProps: { entries: entriesOf('a.ts') } },
    );
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(1);

    // 树刷新产生新的 entries 对象,但路径集合不变 → 不重查
    rerender({ entries: entriesOf('a.ts') });
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(1);

    // 手动刷新(轮询/focus 同一条路径):status 重查,ignore 不重查
    await act(async () => {
      await result.current.refresh();
    });
    expect(statusCalls()).toBe(2);
    expect(ignoreCalls()).toBe(1);

    // 路径集合变化 → 只查新增路径
    rerender({ entries: entriesOf('a.ts', 'b.ts') });
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(2);
    const lastCall = mocks.gitCheckIgnore.mock.calls.at(-1)?.[0] as { paths: string[] };
    expect(lastCall.paths).toEqual(['b.ts']);
  });

  it('轮询 tick 只刷新 status,不重查 ignore', async () => {
    renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-4',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    const beforeStatus = statusCalls();
    const beforeIgnore = ignoreCalls();

    await act(async () => {
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();
    });

    expect(statusCalls()).toBe(beforeStatus + 1);
    expect(ignoreCalls()).toBe(beforeIgnore);
  });

  it('status 结果不变时复用同一快照引用,下游 useMemo 不失效', async () => {
    const { result } = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-5',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    const statusRef = result.current.statusByPath;
    const folderRef = result.current.folderKinds;
    const ignoredRef = result.current.ignoredPathSet;

    await act(async () => {
      await result.current.refresh();
    });

    expect(mocks.gitStatus).toHaveBeenCalledTimes(2);
    expect(result.current.statusByPath).toBe(statusRef);
    expect(result.current.folderKinds).toBe(folderRef);
    expect(result.current.ignoredPathSet).toBe(ignoredRef);
  });

  it('status 结果变化时快照更新且 folderKinds 重算', async () => {
    const { result } = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-6',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    const statusRef = result.current.statusByPath;

    mocks.gitStatus.mockResolvedValue({
      isGitRepo: true,
      truncated: false,
      files: [{ path: 'src/deep/mod.ts', kind: 'untracked' }],
    });
    await act(async () => {
      await result.current.refresh();
    });

    expect(result.current.statusByPath).not.toBe(statusRef);
    expect(result.current.statusByPath.get('src/deep/mod.ts')).toBe('untracked');
    expect(result.current.folderKinds.get('src')).toBe('untracked');
  });

  it('gitCheckIgnore 在途时新增的 listed 路径不丢,resolve 后自动补查', async () => {
    let resolveFirst: (value: { paths: string[]; truncated: boolean }) => void = () => {};
    mocks.gitCheckIgnore.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const { rerender } = renderHook(
      ({ entries }: { entries: ReadonlyMap<string, readonly DirEntry[]> }) =>
        useGitDecorations({ workdir: 'awb://git-store-8', remoteHostId: 'awb', entries }),
      { initialProps: { entries: entriesOf('a.ts') } },
    );
    await flushMicrotasks();
    expect(ignoreCalls()).toBe(1);
    expect((mocks.gitCheckIgnore.mock.calls[0]?.[0] as { paths: string[] }).paths).toEqual(['a.ts']);

    // 第一次 gitCheckIgnore 还没 resolve 时,展开另一个目录喂入新路径 b.ts。
    rerender({ entries: entriesOf('a.ts', 'b.ts') });
    await flushMicrotasks();
    // 仍是同一次 in-flight,不并发重发。
    expect(ignoreCalls()).toBe(1);

    mocks.gitCheckIgnore.mockResolvedValue({ paths: [], truncated: false });
    resolveFirst({ paths: [], truncated: false });
    await flushMicrotasks();

    // 飞行期间被短路的 b.ts 不会丢:resolve 后自动补跑一轮。
    expect(ignoreCalls()).toBe(2);
    const lastCall = mocks.gitCheckIgnore.mock.calls.at(-1)?.[0] as { paths: string[] };
    expect(lastCall.paths).toEqual(['b.ts']);
  });

  it('porcelain 变化重查后,不再被忽略的路径会从 ignoredPathSet 里移除', async () => {
    const entries = entriesOf('build');
    mocks.gitCheckIgnore.mockResolvedValueOnce({ paths: ['build/'], truncated: false });
    const { result } = renderHook(() =>
      useGitDecorations({ workdir: 'awb://git-store-9', remoteHostId: 'awb', entries }),
    );
    await flushMicrotasks();
    expect(result.current.ignoredPathSet.has('build')).toBe(true);

    // porcelain 真变化 → 缓存整体失效一次,随后全量重查;这轮 build 不再被忽略。
    mocks.gitStatus.mockResolvedValueOnce({
      isGitRepo: true,
      truncated: false,
      files: [{ path: 'other.ts', kind: 'modified' }],
    });
    mocks.gitCheckIgnore.mockResolvedValueOnce({ paths: [], truncated: false });
    await act(async () => {
      await result.current.refresh();
    });
    await flushMicrotasks();

    expect(result.current.ignoredPathSet.has('build')).toBe(false);
  });

  it('非 AWB host(SSH/device-link)不建 store、不发 RPC、不订阅', async () => {
    renderHook(() =>
      useGitDecorations({
        workdir: 'ssh://web-1/srv/app',
        remoteHostId: 'web-1',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();

    expect(mocks.gitStatus).not.toHaveBeenCalled();
    expect(mocks.gitCheckIgnore).not.toHaveBeenCalled();
    expect(mocks.onEventSubscribeCount.current).toBe(0);
  });

  it('最后一个 consumer 卸载后清理 watch 订阅与轮询定时器', async () => {
    const first = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-7',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    const second = renderHook(() =>
      useGitDecorations({
        workdir: 'awb://git-store-7',
        remoteHostId: 'awb',
        entries: entriesOf('a.ts'),
      }),
    );
    await flushMicrotasks();
    expect(mocks.onEventSubscribeCount.current).toBe(1);

    first.unmount();
    expect(mocks.onEventSubscribeCount.current).toBe(1);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    second.unmount();
    expect(mocks.onEventSubscribeCount.current).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
