// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  listDir: vi.fn(),
  startWatch: vi.fn(),
  stopWatch: vi.fn(),
  eventHandler: { current: null as ((event: unknown) => void) | null },
}));

vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: () => ({ listDir: mocks.listDir }),
  onFileTreeEventFor: (_deviceId: unknown, cb: (event: unknown) => void) => {
    mocks.eventHandler.current = cb;
    return () => {
      mocks.eventHandler.current = null;
    };
  },
  startWatchFor: mocks.startWatch,
  stopWatchFor: mocks.stopWatch,
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));

import { EVENT_REFRESH_COALESCE_MS, useFileTree } from '../useFileTree';

function directory(name: string): { name: string; relPath: string; type: 'directory'; size: number; mtimeMs: number } {
  return { name, relPath: name, type: 'directory', size: 0, mtimeMs: 1 };
}

function fire(workdir: string, type: string, relPath: string): void {
  mocks.eventHandler.current?.({ workdir, type, relPath });
}

describe('useFileTree event coalescing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mocks.startWatch.mockResolvedValue(undefined);
    mocks.stopWatch.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /**
   * listDir 返回单对象参数 {relPath}。root 返回若干顶层目录,子目录返回空。
   * 挂载后返回 hook 句柄,便于测试里展开目录、制造已缓存父目录。
   */
  async function mount(
    workdir: string,
    topLevelDirs: string[],
    docMode = false,
  ) {
    mocks.listDir.mockImplementation(async ({ relPath }: { relPath?: string }) => {
      if (relPath === '') return topLevelDirs.map(directory);
      return [];
    });
    const rendered = renderHook(() => useFileTree({ workdir, docMode }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mocks.eventHandler.current).not.toBeNull();
    return rendered;
  }

  function listDirCallsFor(relPath: string): number {
    return mocks.listDir.mock.calls.filter(
      ([args]) => (args as { relPath?: string })?.relPath === relPath,
    ).length;
  }

  it('coalesces a same-directory burst into one listDir after the window', async () => {
    const rendered = await mount('awb://coalesce-1', ['src']);
    await act(async () => {
      void rendered.result.current.toggleFolder('src');
      await Promise.resolve();
    });
    const before = listDirCallsFor('src');

    act(() => {
      for (let i = 0; i < 500; i += 1) {
        fire('awb://coalesce-1', 'add', `src/file-${i}.ts`);
      }
    });
    expect(listDirCallsFor('src')).toBe(before);

    await act(async () => {
      vi.advanceTimersByTime(EVENT_REFRESH_COALESCE_MS + 1);
      await Promise.resolve();
    });
    expect(listDirCallsFor('src')).toBe(before + 1);
  });

  it('refreshes each affected parent once per window', async () => {
    const rendered = await mount('awb://coalesce-2', ['a', 'b']);
    await act(async () => {
      rendered.result.current.toggleFolder('a');
      rendered.result.current.toggleFolder('b');
      await Promise.resolve();
    });
    const beforeA = listDirCallsFor('a');
    const beforeB = listDirCallsFor('b');

    act(() => {
      for (let i = 0; i < 100; i += 1) fire('awb://coalesce-2', 'add', `a/x-${i}.ts`);
      for (let i = 0; i < 100; i += 1) fire('awb://coalesce-2', 'unlink', `b/y-${i}.ts`);
    });
    await act(async () => {
      vi.advanceTimersByTime(EVENT_REFRESH_COALESCE_MS + 1);
      await Promise.resolve();
    });
    expect(listDirCallsFor('a')).toBe(beforeA + 1);
    expect(listDirCallsFor('b')).toBe(beforeB + 1);
  });

  it('a single event still refreshes its parent after one window', async () => {
    const rendered = await mount('awb://coalesce-3', ['src']);
    await act(async () => {
      void rendered.result.current.toggleFolder('src');
      await Promise.resolve();
    });
    const before = listDirCallsFor('src');

    act(() => fire('awb://coalesce-3', 'change', 'src/app.ts'));
    await act(async () => {
      vi.advanceTimersByTime(EVENT_REFRESH_COALESCE_MS + 1);
      await Promise.resolve();
    });
    expect(listDirCallsFor('src')).toBe(before + 1);
  });

  it('does not fetch uncached parents (matches previous behavior)', async () => {
    await mount('awb://coalesce-4', []);
    act(() => fire('awb://coalesce-4', 'add', 'never-expanded/new.ts'));
    await act(async () => {
      vi.advanceTimersByTime(EVENT_REFRESH_COALESCE_MS + 1);
      await Promise.resolve();
    });
    expect(listDirCallsFor('never-expanded')).toBe(0);
  });

  it('doc mode refetches the cached ancestor chain for a deep path', async () => {
    const rendered = await mount('awb://coalesce-5', [], true);
    const rootBefore = listDirCallsFor('');
    act(() => fire('awb://coalesce-5', 'add', 'docs/guides/new.md'));
    await act(async () => {
      vi.advanceTimersByTime(EVENT_REFRESH_COALESCE_MS + 1);
      await Promise.resolve();
    });
    // 'docs' 未缓存,祖先链向上只命中已缓存的 root —— 与旧 handler 语义一致。
    expect(listDirCallsFor('')).toBeGreaterThanOrEqual(rootBefore + 1);
  });

  it('unmount clears the pending coalesce timer', async () => {
    const rendered = await mount('awb://coalesce-6', ['src']);
    await act(async () => {
      void rendered.result.current.toggleFolder('src');
      await Promise.resolve();
    });
    const before = listDirCallsFor('src');
    act(() => fire('awb://coalesce-6', 'add', 'src/new.ts'));
    rendered.unmount();
    await act(async () => {
      vi.advanceTimersByTime(EVENT_REFRESH_COALESCE_MS * 3);
      await Promise.resolve();
    });
    expect(listDirCallsFor('src')).toBe(before);
  });
});