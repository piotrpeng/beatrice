/** AWB workspace scan cache for ChatInput `@` / `+` palette. */
import { describe, expect, it, vi } from 'vitest';

import { clearAwbScanResultCache, scanResourcesWithCache } from '../fsBridge.js';

describe('scanResourcesWithCache', () => {
  const tree = {
    items: [
      { type: 'dir' as const, name: 'src', relPath: 'src' },
      { type: 'file' as const, name: 'index.ts', relPath: 'src/index.ts' },
      { type: 'file' as const, name: 'README.md', relPath: 'README.md' },
    ],
    truncated: false,
  };

  it('fetches the tree once per workdir and filters each query locally', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);
    const workdir = 'ssh://web-1/srv/app';

    const first = await scanResourcesWithCache(workdir, 2000, { query: 'index' }, fetchFullTree);
    expect(first.items.map((i) => i.relPath)).toEqual(['src/index.ts']);

    // `src/` lists that directory's children; still no second round trip.
    const scoped = await scanResourcesWithCache(workdir, 2000, { query: 'src/' }, fetchFullTree);
    expect(scoped.items.map((i) => i.relPath)).toEqual(['src', 'src/index.ts']);
    expect(fetchFullTree).toHaveBeenCalledTimes(1);
  });

  it('walks the full tree whatever the caller cap, so @ and the finder share one snapshot', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);
    const workdir = 'awb://demo';

    const small = await scanResourcesWithCache(workdir, 1, { query: 'i' }, fetchFullTree);
    expect(small.items).toHaveLength(1);
    expect(small.truncated).toBe(true);
    expect(fetchFullTree).toHaveBeenCalledWith(20_000);

    const all = await scanResourcesWithCache(workdir, undefined, undefined, fetchFullTree);
    expect(all.items).toHaveLength(3);
    expect(fetchFullTree).toHaveBeenCalledTimes(1);
  });

  it('keystrokes during the first walk share one fetch', async () => {
    clearAwbScanResultCache();
    let release!: (v: typeof tree) => void;
    const fetchFullTree = vi.fn(() => new Promise<typeof tree>((r) => { release = r; }));
    const workdir = 'awb://demo';

    const a = scanResourcesWithCache(workdir, 2000, { query: 'i' }, fetchFullTree);
    const b = scanResourcesWithCache(workdir, 2000, { query: 'in' }, fetchFullTree);
    release(tree);
    expect((await a).items.map((i) => i.relPath)).toEqual(['src/index.ts']);
    expect((await b).items.map((i) => i.relPath)).toEqual(['src/index.ts']);
    expect(fetchFullTree).toHaveBeenCalledTimes(1);
  });

  it('serves a stale snapshot at once and refreshes it in the background', async () => {
    clearAwbScanResultCache();
    vi.useFakeTimers();
    try {
      const workdir = 'awb://demo';
      const fresh = {
        items: [...tree.items, { type: 'file' as const, name: 'new.ts', relPath: 'new.ts' }],
        truncated: false,
      };
      let release!: (v: typeof tree) => void;
      const fetchFullTree = vi
        .fn<(max: number) => Promise<typeof tree>>()
        .mockResolvedValueOnce(tree)
        .mockImplementationOnce(() => new Promise((r) => { release = r; }));

      await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      vi.advanceTimersByTime(31_000);

      // Past the TTL: answered from the old snapshot while the re-walk is pending.
      const stale = await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      expect(stale.items).toHaveLength(3);
      expect(fetchFullTree).toHaveBeenCalledTimes(2);

      release(fresh);
      await vi.waitFor(async () => {
        const next = await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
        expect(next.items).toHaveLength(4);
      });
      expect(fetchFullTree).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('drops an expired snapshot before the background refresh', async () => {
    clearAwbScanResultCache();
    vi.useFakeTimers();
    try {
      const workdir = 'awb://demo';
      const fresh = {
        items: [...tree.items, { type: 'file' as const, name: 'new.ts', relPath: 'new.ts' }],
        truncated: false,
      };
      const fetchFullTree = vi
        .fn<(max: number) => Promise<typeof tree>>()
        .mockResolvedValueOnce(tree)
        .mockRejectedValueOnce(new Error('background refresh failed'))
        .mockResolvedValueOnce(fresh);

      await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      vi.advanceTimersByTime(31_000);

      // Expired: served from the old snapshot once, and the entry is removed.
      const stale = await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      expect(stale.items).toHaveLength(3);
      await Promise.resolve();
      await Promise.resolve();

      // The failed background refresh must not resurrect/serve the stale snapshot;
      // this call waits for the new walk and returns its result.
      const next = await scanResourcesWithCache(workdir, 2000, undefined, fetchFullTree);
      expect(next.items).toHaveLength(4);
      expect(fetchFullTree).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps at most 8 workdirs and evicts the least recently used', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);

    for (let index = 0; index < 9; index += 1) {
      await scanResourcesWithCache(`awb://ws-${index}`, 2000, undefined, fetchFullTree);
    }
    expect(fetchFullTree).toHaveBeenCalledTimes(9);

    // A recently cached workdir is still a hit.
    await scanResourcesWithCache('awb://ws-1', 2000, undefined, fetchFullTree);
    expect(fetchFullTree).toHaveBeenCalledTimes(9);

    // ws-0 was the oldest and got evicted when ws-8 was inserted.
    await scanResourcesWithCache('awb://ws-0', 2000, undefined, fetchFullTree);
    expect(fetchFullTree).toHaveBeenCalledTimes(10);

    // ws-1 was touched, so ws-2 is now the LRU victim.
    await scanResourcesWithCache('awb://ws-9', 2000, undefined, fetchFullTree);
    await scanResourcesWithCache('awb://ws-2', 2000, undefined, fetchFullTree);
    expect(fetchFullTree).toHaveBeenCalledTimes(12);
  });

  it('cap 0 skips the network (empty-@ fast path)', async () => {
    clearAwbScanResultCache();
    const fetchFullTree = vi.fn(async () => tree);
    const result = await scanResourcesWithCache('ssh://web-1/srv/app', 0, undefined, fetchFullTree);
    expect(result).toEqual({ items: [], truncated: false });
    expect(fetchFullTree).not.toHaveBeenCalled();
  });
});
