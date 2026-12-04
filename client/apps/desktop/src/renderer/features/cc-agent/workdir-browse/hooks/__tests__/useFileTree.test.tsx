// @vitest-environment jsdom
// Modified by the Kwork project.

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

type FileTreeEvent = { workdir: string; relPath: string; type?: string };
type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

const mocks = vi.hoisted(() => {
  const eventCallbacks: Array<(event: FileTreeEvent) => void> = [];
  return {
    eventCallbacks,
    fileBrowserApiFor: vi.fn(),
    isDeviceTooOldError: vi.fn(() => false),
    listDir: vi.fn(),
    readFile: vi.fn(),
    loadExpandedSet: vi.fn(() => new Set<string>()),
    onFileTreeEventFor: vi.fn(
      (_deviceId: string | null | undefined, cb: (event: FileTreeEvent) => void) => {
        eventCallbacks.push(cb);
        return () => {
          const index = eventCallbacks.indexOf(cb);
          if (index >= 0) eventCallbacks.splice(index, 1);
        };
      },
    ),
    saveExpandedSet: vi.fn(),
    startWatchFor: vi.fn(async () => undefined),
    stopWatchFor: vi.fn(async () => undefined),
  };
});

vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: mocks.fileBrowserApiFor,
  isDeviceTooOldError: mocks.isDeviceTooOldError,
  onFileTreeEventFor: mocks.onFileTreeEventFor,
  startWatchFor: mocks.startWatchFor,
  stopWatchFor: mocks.stopWatchFor,
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../lib/expandedStore', () => ({
  loadExpandedSet: mocks.loadExpandedSet,
  saveExpandedSet: mocks.saveExpandedSet,
}));

import { RESTORE_EXPANDED_CONCURRENCY, useFileTree, type DirEntry } from '../useFileTree';

import { useFileContent } from '../useFileContent';

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe('useFileTree refresh scheduling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir, readFile: mocks.readFile });
    // clearAllMocks 不重置实现：用例自设的 loadExpandedSet 行为要在每个用例前复位。
    mocks.loadExpandedSet.mockImplementation(() => new Set<string>());
  });

  // PR #11392: two tabs can browse the same tree. Collapse must keep their listings
  // available without rescanning every previously opened directory (unit, real shared store).
  it('collapses the shared tree while retaining only directories used by open panes', async () => {
    const workdir = '/shared-directory-panes';
    const root = ['docs', 'src', 'other'].map(name => ({
      name, relPath: name, type: 'directory' as const, size: 0, mtimeMs: 1,
    }));
    mocks.listDir.mockImplementation(async ({ relPath }) => relPath
      ? [{ name: 'a.txt', relPath: relPath + '/a.txt', type: 'file', size: 1, mtimeMs: 1 }]
      : root);
    const docs = renderHook(() => useFileTree({ workdir, displayedDirectory: 'docs' }));
    const src = renderHook(() => useFileTree({ workdir, displayedDirectory: 'src' }));
    await waitFor(() => expect(docs.result.current.initialLoading).toBe(false));
    await act(async () => {
      for (const { relPath } of root) await docs.result.current.expandToPath(relPath, 'directory');
    });
    mocks.listDir.mockClear();
    act(() => src.result.current.collapseAll());
    expect([...docs.result.current.expanded]).toEqual(['']);
    expect(docs.result.current.entries.get('docs')?.[0].name).toBe('a.txt');
    expect(src.result.current.entries.get('src')?.[0].name).toBe('a.txt');
    expect(src.result.current.entries.has('other')).toBe(false);
    expect(mocks.listDir).not.toHaveBeenCalled();
    docs.unmount();
    act(() => src.result.current.collapseAll());
    expect(src.result.current.entries.has('docs')).toBe(false);
    src.unmount();
  });

  // PR #11392, unit: releasing a hidden consumer must not stop a visible
  // sibling. The final release must also cancel any queued trailing read.
  it('lets only visible tabs own a shared remote directory read', async () => {
    const pending = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementationOnce(() => pending.promise).mockResolvedValue([]);
    const opts = { workdir: '/shared-visible', remoteHostId: 'ssh' };
    const first = renderHook(({ enabled }) => useFileTree({ ...opts, enabled }), { initialProps: { enabled: true } });
    const second = renderHook(({ enabled }) => useFileTree({ ...opts, enabled }), { initialProps: { enabled: true } });
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    first.rerender({ enabled: false });
    expect(mocks.stopWatchFor).not.toHaveBeenCalled();
    let refresh!: Promise<void>;
    act(() => { refresh = second.result.current.refresh(); });
    second.rerender({ enabled: false });
    expect(mocks.stopWatchFor).toHaveBeenCalledTimes(1);
    await act(async () => { pending.resolve([]); await refresh; });
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    first.rerender({ enabled: true });
    await waitFor(() => expect(first.result.current.initialLoading).toBe(false));
    second.rerender({ enabled: true });
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
    first.unmount();
    second.unmount();
  });

  // #11392, unit: two retained tabs swap in the same React commit while the root
  // is loading. Sequential mounts miss the outgoing cleanup disposing the incoming reader.
  it('hands a pending directory read to the next visible tab in the same commit', async () => {
    const pending = deferred<readonly DirEntry[]>();
    const fresh: DirEntry[] = [{ name: 'new.md', relPath: 'new.md', type: 'file', size: 1, mtimeMs: 2 }];
    mocks.listDir.mockImplementationOnce(() => pending.promise).mockResolvedValue(fresh);
    const options = { workdir: '/tab-handoff', remoteHostId: 'ssh' };
    const view = renderHook(({ tab, extra }: { tab: string | null; extra: boolean }) => {
      useFileTree({ ...options, enabled: tab === 'first' });
      const second = useFileTree({ ...options, enabled: tab === 'second' });
      useFileTree({ ...options, enabled: extra });
      return second;
    }, { initialProps: { tab: 'first' as string | null, extra: false } });
    view.rerender({ tab: 'second', extra: false });
    view.rerender({ tab: 'second', extra: true });
    expect(mocks.startWatchFor).toHaveBeenCalledTimes(1);
    expect(mocks.stopWatchFor).not.toHaveBeenCalled();
    expect(mocks.listDir).toHaveBeenCalledTimes(1);

    view.rerender({ tab: null, extra: false });
    expect(mocks.stopWatchFor).toHaveBeenCalledTimes(1);
    view.rerender({ tab: 'second', extra: false });
    await waitFor(() => expect(view.result.current.entries.get('')).toEqual(fresh));
    await act(async () => { pending.resolve([]); });
    expect(view.result.current.entries.get('')).toEqual(fresh);
    expect(mocks.listDir).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  // #11392, unit: the old content cache survived the last directory watcher.
  // No event is delivered for edits made after the last watcher stops.
  it('revalidates text and sibling cache entries after a gap in workdir watching', async () => {
    const workdir = '/watch-gap';
    let version = 'old';
    mocks.listDir.mockResolvedValue([]);
    mocks.readFile.mockImplementation(async ({ relPath }) => ({ ok: true,
      data: { relPath, content: version, size: 3, mtimeMs: 1, truncated: false } }));
    const view = renderHook(({ file, visible }) => {
      useFileTree({ workdir, enabled: visible });
      return useFileContent(workdir, file, null, null, visible);
    }, { initialProps: { file: 'other.txt', visible: true } });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'old' }));
    view.rerender({ file: 'open.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'open.txt', content: 'old' }));
    const otherWatcher = renderHook(() => useFileTree({ workdir }));
    mocks.readFile.mockClear();
    view.rerender({ file: 'open.txt', visible: false });
    view.rerender({ file: 'open.txt', visible: true });
    expect(mocks.readFile).not.toHaveBeenCalled();
    otherWatcher.unmount();
    view.rerender({ file: 'open.txt', visible: false });
    version = 'new';
    view.rerender({ file: 'open.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'new' }));
    expect(mocks.readFile).toHaveBeenCalledTimes(1);
    view.rerender({ file: 'other.txt', visible: true });
    await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.txt', content: 'new' }));
    view.unmount();
  });

  // #11392, unit: a renamed ancestor or a missing-path read must invalidate the
  // visible directory, including previously cached nested entries.
  it.each(['parent event', 'missing path'])('drops stale directory listings after a %s', async (signal) => {
    const workdir = '/directory-removal-' + signal;
    const folder: DirEntry = { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 };
    const nested: DirEntry = { ...folder, name: 'draft', relPath: 'docs/draft' };
    const item: DirEntry = { ...folder, type: 'file', name: 'a.txt', relPath: 'docs/draft/a.txt' };
    let deleted = false;
    mocks.listDir.mockImplementation(async ({ relPath }) => {
      if (!relPath) return deleted && signal === 'parent event' ? [] : [folder];
      if (deleted && signal === 'missing path') throw Object.assign(new Error('directory gone'), { code: 'ENOENT' });
      return relPath === 'docs' ? [nested] : [item];
    });
    const view = renderHook(() => useFileTree({ workdir, displayedDirectory: 'docs/draft' }));
    await waitFor(() => expect(view.result.current.entries.get('docs/draft')).toEqual([item]));
    deleted = true;
    if (signal === 'parent event') {
      act(() => { for (const cb of mocks.eventCallbacks) cb({ workdir, relPath: 'docs', type: 'unlinkDir' }); });
    } else {
      await act(async () => { await view.result.current.refresh(); });
    }
    await waitFor(() => expect(view.result.current.entries.has('docs/draft')).toBe(false));
    expect(view.result.current.loadError).toBeNull();
    view.unmount();
  });

  // PR #11392: a cached child can finish refreshing after its root failed. Only
  // a successful root read should clear the error. Existing tests use the opposite order.
  it('keeps a root error after a child succeeds and reloads both on retry', async () => {
    const folder: DirEntry = { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 };
    const file: DirEntry = { name: 'readme.md', relPath: 'docs/readme.md', type: 'file', size: 1, mtimeMs: 1 };
    mocks.listDir.mockImplementation(async ({ relPath }) => relPath ? [file] : [folder]);
    const view = renderHook(() => useFileTree({ workdir: '/retry-visible-folder', displayedDirectory: 'docs' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    await act(async () => { await view.result.current.expandToPath('docs', 'directory'); });

    const child = deferred<readonly DirEntry[]>();
    mocks.listDir.mockImplementation(({ relPath }) => relPath ? child.promise : Promise.reject(new Error('offline')));
    let refresh!: Promise<void>;
    act(() => { refresh = view.result.current.refresh(); });
    await waitFor(() => expect(view.result.current.loadError).toBe('load-failed'));
    await act(async () => { child.resolve([file]); await refresh; });
    expect(view.result.current.loadError).toBe('load-failed');

    mocks.listDir.mockClear().mockImplementation(async ({ relPath }) =>
      relPath ? [{ ...file, size: 2 }] : [folder]);
    await act(async () => { await view.result.current.refresh(); });
    expect(mocks.listDir.mock.calls.map(([args]) => args.relPath).sort()).toEqual(['', 'docs']);
    expect(view.result.current.loadError).toBeNull();
    expect(view.result.current.entries.get('docs')?.[0].size).toBe(2);
    view.unmount();
  });

  // #8422: restored folders previously started all directory IPCs at once.
  // Unit through the real hook: bounded outstanding reads, complete final tree,
  // and no queued reads after leaving. Existing tests restore only a few folders.
  // Assert the eight-read budget and single-slot refill, not merely < all 13 reads.
  it.each([false, true])('bounds restored reads and cancels pending restore on unmount=%s', async (leave) => {
    const folders: DirEntry[] = Array.from({ length: 12 }, (_, i) => ({
      name: `pkg${i}`, relPath: `pkg${i}`, type: 'directory', size: 0, mtimeMs: 1,
    }));
    mocks.loadExpandedSet.mockReturnValue(new Set(folders.map((e) => e.relPath)));
    const pending: Array<{ path: string; request: Deferred<readonly DirEntry[]> }> = [];
    let active = 0;
    let peak = 0;
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      const request = deferred<readonly DirEntry[]>();
      pending.push({ path: relPath, request });
      peak = Math.max(peak, ++active);
      return request.promise.finally(() => { active--; });
    });
    const view = renderHook(() => useFileTree({ workdir: `/restore-budget-${leave}` }));
    expect(pending[0].path).toBe('');
    expect(pending).toHaveLength(8);
    const startedBeforeLeaving = pending.length;
    if (leave) view.unmount();
    await act(async () => {
      pending[0].request.resolve(folders);
    });
    expect(pending).toHaveLength(leave ? startedBeforeLeaving : startedBeforeLeaving + 1);
    expect(active).toBe(leave ? 7 : 8);
    for (let i = 1; i < pending.length; i++) {
      await act(async () => {
        const { path: relPath, request } = pending[i];
        request.resolve(relPath === '' ? folders : []);
      });
    }
    expect(peak).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
    if (leave) {
      expect(pending).toHaveLength(startedBeforeLeaving);
    } else {
      expect(view.result.current.entries.size).toBe(folders.length + 1);
      expect(view.result.current.loadingPaths.size).toBe(0);
      expect(view.result.current.initialLoading).toBe(false);
      view.unmount();
    }
  });

  // Focus recovery calls the public refresh while remote reads are outstanding.
  // Unit gap: queued restores must not start twice, while reads begun before
  // focus still need fresh data. Nine folders leave one queued after root settles.
  // Once a slot is free, the root retry must precede that untouched backlog.
  it.each([false, true])('shares the restore budget with focus refresh and unmount=%s', async (leave) => {
    const folders: DirEntry[] = Array.from({ length: 9 }, (_, i) => ({
      name: `pkg${i}`, relPath: `pkg${i}`, type: 'directory', size: 0, mtimeMs: 1,
    }));
    mocks.loadExpandedSet.mockReturnValue(new Set(folders.map((e) => e.relPath)));
    const pending: Array<{ path: string; phase: number; request: Deferred<readonly DirEntry[]> }> = [];
    let phase = 0;
    let active = 0;
    let peak = 0;
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      const request = deferred<readonly DirEntry[]>();
      pending.push({ path: relPath, phase, request });
      peak = Math.max(peak, ++active);
      return request.promise.finally(() => { active--; });
    });
    const view = renderHook(() => useFileTree({ workdir: `/focus-restore-${leave}`, remoteHostId: 'test-remote' }));
    await act(async () => { pending[0].request.resolve(folders); });
    expect(pending).toHaveLength(9);
    phase = 1;
    let refreshed!: Promise<void[]>;
    act(() => {
      refreshed = Promise.all([view.result.current.refresh(), view.result.current.refresh()]);
    });
    expect(peak).toBeLessThanOrEqual(8);
    expect(pending).toHaveLength(9);
    if (leave) view.unmount();
    for (let i = 1; i < pending.length; i++) {
      await act(async () => {
        const item = pending[i];
        const entry: DirEntry = {
          name: `phase-${item.phase}.md`, relPath: `${item.path ? item.path + '/' : ''}phase-${item.phase}.md`,
          type: 'file', size: 1, mtimeMs: item.phase,
        };
        item.request.resolve(item.path === '' ? [...folders, entry] : [entry]);
      });
      if (!leave && pending[i].path === 'pkg0' && pending[i].phase === 1) {
        expect(pending.at(-1)?.path).toBe('');
        expect(pending.some((item) => item.path === 'pkg8')).toBe(false);
      }
    }
    await act(async () => { await refreshed; });
    expect(peak).toBeLessThanOrEqual(8);
    expect(active).toBe(0);
    expect(pending.filter((p) => p.path === '')).toHaveLength(leave ? 1 : 2);
    expect(pending.filter((p) => p.path === 'pkg8')).toHaveLength(leave ? 0 : 1);
    if (!leave) {
      expect(pending).toHaveLength(19);
      expect(view.result.current.entries.size).toBe(10);
      for (const folder of folders) {
        expect(view.result.current.entries.get(folder.relPath)?.[0].name).toBe('phase-1.md');
      }
      expect(view.result.current.entries.get('')?.at(-1)?.name).toBe('phase-1.md');
      expect(view.result.current.loadingPaths.size).toBe(0);
      expect(view.result.current.initialLoading).toBe(false);
      view.unmount();
    }
  });

  it('limits a directory refresh to one trailing scan during a watcher storm', async () => {
    const entries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const pending: Array<Deferred<readonly DirEntry[]>> = [];
    mocks.listDir.mockImplementation(() => {
      if (mocks.listDir.mock.calls.length === 1) return Promise.resolve(entries);
      const request = deferred<readonly DirEntry[]>();
      pending.push(request);
      return request.promise;
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    expect(mocks.listDir).toHaveBeenCalledTimes(1);
    const emitEvent = mocks.eventCallbacks[0];
    expect(emitEvent).toBeDefined();

    await act(async () => {
      emitEvent({ workdir: '/workdir', relPath: 'first.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    expect(mocks.listDir).toHaveBeenCalledTimes(2);

    await act(async () => {
      emitEvent({ workdir: '/workdir', relPath: 'second.md' });
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    pending[0].resolve(entries);
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledTimes(3));

    await act(async () => {
      for (let i = 0; i < 10; i += 1) {
        emitEvent({ workdir: '/workdir', relPath: `storm-${i}.md` });
      }
      await new Promise((resolve) => setTimeout(resolve, 70));
    });
    expect(mocks.listDir).toHaveBeenCalledTimes(3);

    await act(async () => {
      pending[1].resolve(entries);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.loadingPaths.size).toBe(0));
    expect(mocks.listDir).toHaveBeenCalledTimes(3);

    view.unmount();
  });

  // #10863: a native watcher reports the physical target, leaving an expanded
  // alias stale. Unit tier through the real hook, with POSIX wire paths and a
  // synthetic event batch; verify visible content and no unrelated IPC reads.
  it('refreshes cached aliases on target changes and retargets without scanning unrelated folders', async () => {
    const root: DirEntry[] = [
      { name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: 'documents' },
      { name: 'other', relPath: 'other', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    mocks.loadExpandedSet.mockReturnValue(new Set(['alias', 'other']));
    let updated = false;
    mocks.listDir.mockImplementation(async ({ relPath }: { relPath: string }) => {
      if (relPath === '') return root;
      return updated && relPath === 'alias'
        ? [{ name: 'new.md', relPath: 'alias/new.md', type: 'file', size: 1, mtimeMs: 2 }]
        : [];
    });
    const view = renderHook(() => useFileTree({ workdir: '/alias-events' }));
    await waitFor(() => expect(view.result.current.entries.has('other')).toBe(true));
    const emit = mocks.eventCallbacks[0];
    vi.useFakeTimers();
    try {
      mocks.listDir.mockClear();
      updated = true;
      await act(async () => {
        emit({ workdir: '/alias-events', relPath: 'unrelated/file.md' });
        emit({ workdir: '/alias-events', relPath: 'documents/new.md' });
        emit({ workdir: '/alias-events', relPath: 'documents/new.md' });
        await vi.advanceTimersByTimeAsync(70);
      });
      expect(mocks.listDir.mock.calls.map(([p]) => p.relPath)).toEqual(['alias']);
      expect(view.result.current.entries.get('alias')?.[0]?.relPath).toBe('alias/new.md');
      mocks.listDir.mockClear();
      await act(async () => {
        emit({ workdir: '/alias-events', relPath: 'alias' });
        await vi.advanceTimersByTimeAsync(70);
      });
      expect(mocks.listDir.mock.calls.map(([p]) => p.relPath).sort()).toEqual(['', 'alias']);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  // #10882 review; unit through production hooks. Existing alias tests only
  // change target contents, never the link identity with identical entry names.
  it.each(['watcher', 'manual refresh', 'root event after collapse'])('replaces alias mappings and descendant content after retarget via %s', async (source) => {
    const workdir = '/alias-retarget';
    const collapsed = source === 'root event after collapse';
    let target = 'a';
    let added = false;
    mocks.loadExpandedSet.mockReturnValue(new Set(['alias']));
    mocks.listDir.mockImplementation(async ({ relPath }: { relPath: string }) => relPath === ''
      ? [{ name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: target }]
      : added ? [{ name: 'added.md', relPath: 'alias/added.md', type: 'file', size: 1, mtimeMs: 1 }] : []);
    mocks.readFile.mockImplementation(async ({ relPath }: { relPath: string }) => ({
      ok: true, data: { relPath, content: target, size: 1, mtimeMs: 1, truncated: false },
    }));
    const view = renderHook(({ file }) => ({
      tree: useFileTree({ workdir, displayedDirectory: collapsed ? 'alias' : undefined }),
      content: useFileContent(workdir, file).content,
    }), { initialProps: { file: 'alias/note.md' } });
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'a' }));
      view.rerender({ file: 'alias/second.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'alias/second.md' }));
      if (collapsed) act(() => view.result.current.tree.collapseAll());
      target = 'b';
      await act(async () => {
        if (source === 'manual refresh') await view.result.current.tree.refresh();
        else for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: collapsed ? 'sibling.md' : 'alias', type: 'change' });
      });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'b' }));
      expect(view.result.current.tree.entries.has('alias')).toBe(true);
      view.rerender({ file: 'alias/note.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'b' }));
      await act(async () => { await view.result.current.tree.refresh(); });
      expect(view.result.current.tree.entries.get('')?.[0].symlinkTarget).toBe('b');
      vi.useFakeTimers();
      added = true;
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'b/added.md', type: 'add' });
        await vi.advanceTimersByTimeAsync(70);
      });
      expect(view.result.current.tree.entries.get('alias')?.[0].relPath).toBe('alias/added.md');
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  // Same retarget bug, distinct race: a pre-retarget read completing late must
  // not overwrite the fresh preview or reinsert its old bytes into the LRU.
  it('discards a stale initial read after an ancestor changes target', async () => {
    const workdir = '/alias-retarget-race';
    mocks.listDir.mockResolvedValue([]);
    const old = deferred<unknown>();
    const response = (content: string, relPath = 'alias/note.md') => ({
      ok: true, data: { content, relPath, size: 1, mtimeMs: 1, truncated: false },
    });
    mocks.readFile.mockImplementation(async ({ relPath }: { relPath: string }) => response('B', relPath));
    mocks.readFile.mockImplementationOnce(() => old.promise);
    const view = renderHook(({ file }) => useFileContent(workdir, file),
      { initialProps: { file: 'alias/note.md' } });
    try {
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'alias', type: 'change' });
      });
      expect(view.result.current.content).toMatchObject({ content: 'B' });
      await act(async () => { old.resolve(response('A')); });
      expect(view.result.current.content).toMatchObject({ content: 'B' });
      view.rerender({ file: 'other.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.md' }));
      view.rerender({ file: 'alias/note.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'B' }));
    } finally { view.unmount(); }
  });

  // #11392, unit: a watch event supersedes the new file's first read while the
  // previous video's replacement is still downloading, including on a return visit.
  it('reads the selected file independently of a previous video transfer', async () => {
    const workdir = '/remote-file-handoff';
    const video = 'clip.mp4';
    const note = 'notes.md';
    const copy = (revision: number) => ({ ok: true, cachePath: `/cache/clip-${revision}.mp4` });
    const noteResult = (content: string) => ({
      ok: true, data: { relPath: note, content, size: content.length, mtimeMs: 1, truncated: false },
    });
    const previousTransfer = deferred<ReturnType<typeof copy>>();
    const firstNoteRead = deferred<ReturnType<typeof noteResult>>();
    const readNote = vi.fn().mockReturnValueOnce(firstNoteRead.promise).mockResolvedValue(noteResult('latest note'));
    let videoRevision = 1;
    const fetchRemote = vi.fn(({ mtimeMs }: { mtimeMs: number }) =>
      mtimeMs === 2 ? previousTransfer.promise : Promise.resolve(copy(mtimeMs)));
    vi.stubGlobal('electronAPI', { fileBrowser: { fetchRemote, onTransferProgress: () => () => {}, cachePut: vi.fn() } });
    mocks.readFile.mockImplementation(({ relPath }) => relPath === video ? { ok: false, code: 'BINARY_FILE' } : readNote());
    mocks.fileBrowserApiFor.mockReturnValue({
      readFile: mocks.readFile,
      stat: async () => ({ relPath: video, type: 'file', size: 4096, mtimeMs: videoRevision }),
    });
    const notify = (relPath: string) => {
      for (const cb of mocks.eventCallbacks) cb({ workdir, relPath, type: 'change' });
    };
    const view = renderHook(({ file }) => useFileContent(workdir, file, 'ssh'), { initialProps: { file: video } });
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ cachePath: copy(1).cachePath }));
      videoRevision = 2;
      await act(async () => { notify(video); });
      expect(view.result.current.content).toMatchObject({ cachePath: copy(1).cachePath, progress: { kind: 'fetching' } });
      await act(async () => { notify(video); });

      view.rerender({ file: note });
      expect(readNote).toHaveBeenCalledTimes(1);
      await act(async () => { notify(note); notify(note); });
      expect(view.result.current.content).toMatchObject({ kind: 'text', relPath: note, content: 'latest note' });
      expect(readNote).toHaveBeenCalledTimes(2);
      await act(async () => { firstNoteRead.resolve(noteResult('obsolete note')); });
      expect(view.result.current.content).toMatchObject({ content: 'latest note' });

      videoRevision = 3;
      view.rerender({ file: video });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ cachePath: copy(3).cachePath }));
      videoRevision = 4;
      await act(async () => { notify(video); });
      expect(view.result.current.content).toMatchObject({ cachePath: copy(4).cachePath });
      const reads = mocks.readFile.mock.calls.length;
      await act(async () => { previousTransfer.resolve(copy(2)); });
      expect(view.result.current.content).toMatchObject({ cachePath: copy(4).cachePath });
      expect(mocks.readFile).toHaveBeenCalledTimes(reads);
      expect(mocks.onFileTreeEventFor).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      vi.unstubAllGlobals();
    }
  });

  // #10882 review follow-up: superseding an initial binary/error read used to
  // discard both results without reaching the normal stat/error terminal state.
  it.each(['BINARY_FILE', 'READ_FAILED'])('finishes initial %s loading after a directory event', async (code) => {
    const workdir = `/alias-initial-${code}`;
    const initial = deferred<unknown>();
    mocks.readFile.mockResolvedValue({ ok: false, code, message: 'read failed' });
    mocks.readFile.mockImplementationOnce(() => initial.promise);
    const stat = vi.fn(async () => ({ relPath: 'alias/image.png', type: 'file', size: 1, mtimeMs: 1 }));
    mocks.fileBrowserApiFor.mockReturnValue({ readFile: mocks.readFile, stat });
    const view = renderHook(() => useFileContent(workdir, 'alias/image.png'));
    try {
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'alias', type: 'change' });
        initial.resolve({ ok: false, code });
      });
      await waitFor(() => expect(view.result.current.content.kind).toBe(code === 'BINARY_FILE' ? 'binary' : 'error'));
      if (code === 'BINARY_FILE') expect(view.result.current.content).toMatchObject({ stat: { relPath: 'alias/image.png' } });
    } finally { view.unmount(); }
  });

  // Same #10863 event chain: tree refresh alone cannot invalidate preview LRU.
  // Unit through both real hooks; target-path changes must refresh the current
  // alias and evict a previously opened alias while another file is selected.
  it('refreshes alias previews and invalidates alias content cached while another file is open', async () => {
    const workdir = '/alias-content-events';
    mocks.listDir.mockResolvedValue([
      { name: 'alias', relPath: 'alias', type: 'directory', size: 0, mtimeMs: 1, symlinkTarget: 'documents' },
    ]);
    let text = 'initial';
    mocks.readFile.mockImplementation(async ({ relPath }: { relPath: string }) => ({
      ok: true, data: { relPath, content: text, size: text.length, mtimeMs: 1, truncated: false },
    }));
    const view = renderHook(({ file }) => {
      useFileTree({ workdir });
      return useFileContent(workdir, file);
    }, { initialProps: { file: 'alias/note.md' } });
    try {
      await waitFor(() => expect(view.result.current.content).toMatchObject({ kind: 'text', content: 'initial' }));
      text = 'live';
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'documents/note.md', type: 'change' });
      });
      expect(view.result.current.content).toMatchObject({ kind: 'text', content: 'live', relPath: 'alias/note.md' });
      view.rerender({ file: 'other.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ relPath: 'other.md' }));
      text = 'while-away';
      await act(async () => {
        for (const cb of [...mocks.eventCallbacks]) cb({ workdir, relPath: 'documents/note.md', type: 'change' });
      });
      view.rerender({ file: 'alias/note.md' });
      await waitFor(() => expect(view.result.current.content).toMatchObject({ content: 'while-away' }));
    } finally {
      view.unmount();
    }
  });
});

describe('useFileTree deleted expanded folders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir, readFile: mocks.readFile });
  });

  it.each([
    "Error invoking remote method 'maker:file-browser:list-dir': Error: [REMOTE_FS_UNAVAILABLE] path not found",
    "Error invoking remote method 'maker:file-browser:list-dir': Error: [REMOTE_FS_UNAVAILABLE] remote directory not found: /srv/x/gone",
  ])('collapses a restored folder that no longer exists: %s', async (message) => {
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(['gone', 'kept']));
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) =>
      relPath === 'gone' ? Promise.reject(new Error(message)) : Promise.resolve([]),
    );
    const view = renderHook(() => useFileTree({ workdir: `/workdir-gone-${message.length}` }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    // 恢复展开目录在首绘之后后台跑：等 gone 落定（失败 → 收起）再断言。
    await waitFor(() => expect(view.result.current.expanded.has('gone')).toBe(false));
    expect(view.result.current.expanded.has('kept')).toBe(true);
    expect(mocks.saveExpandedSet).toHaveBeenLastCalledWith(
      expect.any(String),
      new Set(['', 'kept']),
    );
    view.unmount();
  });

  it('keeps a folder expanded when listing fails for another reason', async () => {
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(['flaky']));
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) =>
      relPath === 'flaky' ? Promise.reject(new Error('[REMOTE_FS_UNAVAILABLE] network down')) : Promise.resolve([]),
    );
    const view = renderHook(() => useFileTree({ workdir: '/workdir-flaky' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));
    // 后台那次 flaky 请求发出后把微任务跑完，确认失败没有把它从展开集合里摘掉。
    await waitFor(() =>
      expect(mocks.listDir.mock.calls.some(([args]) => args.relPath === 'flaky')).toBe(true),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(view.result.current.expanded.has('flaky')).toBe(true);
    expect(mocks.saveExpandedSet).not.toHaveBeenCalled();
    view.unmount();
  });
});

describe('useFileTree lazy restore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.eventCallbacks.length = 0;
    mocks.fileBrowserApiFor.mockReturnValue({ listDir: mocks.listDir, readFile: mocks.readFile });
  });

  it('releases the first paint after the root listing and restores expanded folders in the background', async () => {
    const rootEntries: readonly DirEntry[] = [
      { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 1 },
      { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 },
    ];
    const pending: Record<string, Deferred<readonly DirEntry[]>> = {};
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(['src', 'docs']));
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      if (relPath === '') return Promise.resolve(rootEntries);
      const request = deferred<readonly DirEntry[]>();
      pending[relPath] = request;
      return request.promise;
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir-lazy-restore' }));
    await waitFor(() => expect(view.result.current.initialLoading).toBe(false));

    // 根目录已经画出来，两个已展开目录还在后台请求中，不挡首绘。
    expect(view.result.current.entries.get('')).toEqual(rootEntries);
    expect(view.result.current.entries.has('src')).toBe(false);
    expect(view.result.current.entries.has('docs')).toBe(false);
    expect(mocks.listDir.mock.calls.map(([args]) => args.relPath).sort()).toEqual(['', 'docs', 'src']);

    await act(async () => {
      pending.src.resolve([]);
      pending.docs.resolve([]);
      await Promise.resolve();
    });
    await waitFor(() => expect(view.result.current.entries.has('src')).toBe(true));
    expect(view.result.current.entries.has('docs')).toBe(true);
    expect(view.result.current.loadingPaths.size).toBe(0);
    view.unmount();
  });

  it('restores expanded folders with bounded concurrency', async () => {
    const dirs = Array.from({ length: RESTORE_EXPANDED_CONCURRENCY * 2 }, (_, i) => `d${i}`);
    mocks.loadExpandedSet.mockReturnValueOnce(new Set(dirs));
    let inFlight = 0;
    let peak = 0;
    mocks.listDir.mockImplementation(({ relPath }: { relPath: string }) => {
      if (relPath === '') return Promise.resolve([]);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      return new Promise<readonly DirEntry[]>((resolve) => {
        setTimeout(() => {
          inFlight -= 1;
          resolve([]);
        }, 0);
      });
    });

    const view = renderHook(() => useFileTree({ workdir: '/workdir-bounded-restore' }));
    await waitFor(() => expect(view.result.current.entries.size).toBe(dirs.length + 1));
    expect(peak).toBeLessThanOrEqual(RESTORE_EXPANDED_CONCURRENCY);
    view.unmount();
  });
});
