/**
 * 远程文件缓存的版本命名与并发落地:两个真正不同的版本(size/mtimeMs 有一项
 * 不同)必须各自保留内容,不能互相覆盖或提前删除对方——旧实现在新版本落地时
 * 会连带清掉同路径下"看起来是旧版本"的其它目录,只要另一个并发取回正在往
 * 那个目录写内容,就会被这次清理打断(接入 62cd2bfda)。
 */
// Modified by the Kwork project.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const userDataDir = path.join(os.tmpdir(), `remote-file-cache-versions-${randomUUID()}`);

vi.mock('electron', () => ({ app: { getPath: () => userDataDir } }));
vi.mock('../../appSessionState.js', () => ({ dataOwnerStorageKey: (id: string) => id }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const { fetchRemoteFileToCache, putCachedContent, findStaleCached, __cacheTesting } = await import(
  '../remote-file-cache'
);

const baseId = {
  transport: 'device' as const,
  endpointId: 'device',
  workdir: '/repo',
  relPath: 'a.txt',
  size: 3,
  mtimeMs: 1000.1,
};

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true });
});

describe('remote file cache versions', () => {
  it.each([true, false])('retains both returned versions when old finishes last: %s', async (oldLast) => {
    const older = baseId;
    const newer = { ...baseId, mtimeMs: 2000 };
    const oldPath = __cacheTesting.cachePathFor(older);
    const newPath = __cacheTesting.cachePathFor(newer);
    const started = barrier();
    const release = barrier();
    // 慢的那次先开始、后完成;先完成的那次不得清掉另一次仍在写的目录。
    const slow = fetchRemoteFileToCache(
      oldLast ? older : newer,
      async (dest) => {
        started.resolve();
        await release.promise;
        await fs.writeFile(dest, oldLast ? 'old' : 'new');
      },
      vi.fn(),
    );
    await started.promise;
    try {
      await fetchRemoteFileToCache(
        oldLast ? newer : older,
        (dest) => fs.writeFile(dest, oldLast ? 'new' : 'old'),
        vi.fn(),
      );
    } finally {
      release.resolve();
    }
    await slow;
    await expect(fs.readFile(oldPath, 'utf8')).resolves.toBe('old');
    await expect(fs.readFile(newPath, 'utf8')).resolves.toBe('new');
  });

  it.each(['文'.repeat(70), '😀'.repeat(60)])('bounds multibyte cache components: %s', async (stem) => {
    const file = { ...baseId, relPath: `${stem}.txt` };
    const result = await fetchRemoteFileToCache(file, (dest) => fs.writeFile(dest, 'new'), vi.fn());
    await expect(fs.readFile(result, 'utf8')).resolves.toBe('new');
    expect(Buffer.byteLength(path.basename(result), 'utf8')).toBeLessThanOrEqual(80);
    expect(path.extname(result)).toBe('.txt');
    const inline = { ...file, mtimeMs: 2000 };
    await putCachedContent(inline, 'end');
    await expect(fs.readFile(__cacheTesting.cachePathFor(inline), 'utf8')).resolves.toBe('end');
  });

  it('distinguishes same-size sub-millisecond versions in downloads and write-through', async () => {
    await putCachedContent(baseId, 'old');
    const changed = { ...baseId, mtimeMs: 1000.2 };
    const executor = vi.fn((dest: string) => fs.writeFile(dest, 'new'));
    const newPath = await fetchRemoteFileToCache(changed, executor, vi.fn());
    expect(executor).toHaveBeenCalledOnce();
    await expect(fs.readFile(newPath, 'utf8')).resolves.toBe('new');
    const hit = vi.fn();
    expect(await fetchRemoteFileToCache(changed, hit, vi.fn())).toBe(newPath);
    expect(hit).not.toHaveBeenCalled();
    await putCachedContent({ ...baseId, mtimeMs: 1000.3 }, 'end');
    await expect(
      fs.readFile(__cacheTesting.cachePathFor({ ...baseId, mtimeMs: 1000.3 }), 'utf8'),
    ).resolves.toBe('end');
  });

  it('keeps a legacy rounded-mtime version directory available offline without treating it as an exact hit', async () => {
    // 旧版目录名是 `<prefixHash>-<size>-<Math.round(mtimeMs)>`(无 v2 段);
    // 新计算方式改用精确哈希,两者目录名不再重合,新代码不会误把旧目录当
    // 精确命中,但 findStaleCached 的前缀扫描仍要能找到它离线展示。
    const exact = { ...baseId, mtimeMs: 1000 };
    const currentPath = __cacheTesting.cachePathFor(exact);
    const cacheRoot = path.dirname(path.dirname(currentPath));
    const legacyPrefix = path.basename(path.dirname(currentPath)).split('-v2-')[0];
    const legacyDir = path.join(cacheRoot, `${legacyPrefix}-3-1000`);
    const legacyFile = path.join(legacyDir, 'a.txt');
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(legacyFile, 'old');

    await expect(findStaleCached(exact)).resolves.toBe(legacyFile);

    const executor = vi.fn((dest: string) => fs.writeFile(dest, 'new'));
    await expect(fetchRemoteFileToCache(exact, executor, vi.fn())).resolves.toBe(currentPath);
    expect(executor).toHaveBeenCalledOnce();
    await expect(fs.readFile(currentPath, 'utf8')).resolves.toBe('new');
  });
});

describe('remote file cache shared progress', () => {
  it('replays the latest progress to a joined reader and feeds both until done', async () => {
    const id = { ...baseId, relPath: 'shared.txt' };
    const started = barrier();
    const release = barrier();
    const firstProgress = vi.fn();
    const joinedProgress = vi.fn();
    let report!: import('../remote-file-cache').FetchProgressFn;
    const executor = vi.fn(async (dest: string, progress: typeof report) => {
      report = progress;
      report(1, 3, 'upload');
      started.resolve();
      await release.promise;
      await fs.writeFile(dest, 'new');
      report(3, 3, 'download');
    });
    const first = fetchRemoteFileToCache(id, executor, firstProgress);
    await started.promise;
    const joined = fetchRemoteFileToCache(id, executor, joinedProgress);
    expect(joinedProgress).toHaveBeenCalledWith(1, 3, 'upload');
    report(2, 3, 'download');
    expect(firstProgress).toHaveBeenLastCalledWith(2, 3, 'download');
    expect(joinedProgress).toHaveBeenLastCalledWith(2, 3, 'download');
    release.resolve();
    await expect(Promise.all([first, joined])).resolves.toEqual([
      __cacheTesting.cachePathFor(id),
      __cacheTesting.cachePathFor(id),
    ]);
    expect(executor).toHaveBeenCalledOnce();
    expect(firstProgress).toHaveBeenLastCalledWith(3, 3, 'download');
    expect(joinedProgress).toHaveBeenLastCalledWith(3, 3, 'download');
  });

  it('does not let a failing progress observer break another reader or the transfer', async () => {
    const id = { ...baseId, relPath: 'observer.txt' };
    const started = barrier();
    const release = barrier();
    const observer = vi.fn(() => {
      throw new Error('window closed');
    });
    const executor = vi.fn(
      async (dest: string, report: import('../remote-file-cache').FetchProgressFn) => {
        report(1, 3);
        started.resolve();
        await release.promise;
        await fs.writeFile(dest, 'new');
        report(3, 3);
      },
    );
    const first = fetchRemoteFileToCache(id, executor, observer);
    await started.promise;
    const progress = vi.fn();
    const joined = fetchRemoteFileToCache(id, executor, progress);
    release.resolve();
    const [a, b] = await Promise.all([first, joined]);
    expect(a).toBe(b);
    expect(executor).toHaveBeenCalledOnce();
    expect(progress).toHaveBeenLastCalledWith(3, 3);
  });
});

describe('remote file cache cancellation', () => {
  it('cancels one waiter without stopping the transfer for another', async () => {
    const id = { ...baseId, relPath: 'cancel-one.txt' };
    const started = barrier();
    const release = barrier();
    let transferSignal: AbortSignal | undefined;
    const executor = vi.fn(
      async (
        dest: string,
        _report: import('../remote-file-cache').FetchProgressFn,
        signal: AbortSignal,
      ) => {
        transferSignal = signal;
        started.resolve();
        await release.promise;
        await fs.writeFile(dest, 'new');
      },
    );
    const abort = new AbortController();
    const cancelled = fetchRemoteFileToCache(id, executor, vi.fn(), abort.signal);
    await started.promise;
    const kept = fetchRemoteFileToCache(id, executor, vi.fn());
    abort.abort();
    await expect(cancelled).rejects.toThrow('FETCH_CANCELLED');
    expect(transferSignal?.aborted).toBe(false);
    release.resolve();
    await expect(kept).resolves.toBe(__cacheTesting.cachePathFor(id));
    expect(executor).toHaveBeenCalledOnce();
  });

  it('aborts the transfer and publishes nothing once the last waiter cancels', async () => {
    const id = { ...baseId, relPath: 'cancel-all.txt' };
    const started = barrier();
    const release = barrier();
    let transferSignal: AbortSignal | undefined;
    const executor = async (
      dest: string,
      _report: import('../remote-file-cache').FetchProgressFn,
      signal: AbortSignal,
    ) => {
      transferSignal = signal;
      started.resolve();
      await release.promise;
      await fs.writeFile(dest, 'new');
    };
    const abort = new AbortController();
    const pending = fetchRemoteFileToCache(id, executor, vi.fn(), abort.signal);
    await started.promise;
    abort.abort();
    await expect(pending).rejects.toThrow('FETCH_CANCELLED');
    expect(transferSignal?.aborted).toBe(true);
    release.resolve();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(fs.stat(__cacheTesting.cachePathFor(id))).rejects.toThrow();
    // A later reader starts a fresh transfer instead of joining the abandoned one.
    const retry = vi.fn(async (dest: string) => fs.writeFile(dest, 'new'));
    await expect(fetchRemoteFileToCache(id, retry, vi.fn())).resolves.toBe(
      __cacheTesting.cachePathFor(id),
    );
    expect(retry).toHaveBeenCalledOnce();
  });
});
