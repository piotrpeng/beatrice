/**
 * 远程文件缓存副本的命名:内部标识只能出现在目录名上。
 * 副本会被「定位 / 复制 / 用默认程序打开」直接端到用户面前,文件名一旦掺进
 * hash / size / mtime,用户在资源管理器里看到的就是一串乱码前缀。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

const userDataDir = path.join(os.tmpdir(), `remote-file-cache-naming-${randomUUID()}`);

vi.mock('electron', () => ({
  app: { getPath: () => userDataDir },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

const { fetchRemoteFileToCache, findStaleCached, getRemoteFileCacheRoot, sweepCacheOnStartup } =
  await import('../remote-file-cache');

const noProgress = () => undefined;

function identity(relPath: string, size: number) {
  return {
    transport: 'ssh' as const,
    endpointId: 'host-a',
    workdir: '/srv/work',
    relPath,
    size,
    mtimeMs: 1_700_000_000_123.4,
  };
}

afterEach(async () => {
  await fs.rm(userDataDir, { recursive: true, force: true });
});

describe('remote file cache naming', () => {
  it('keeps the remote basename as the filename and puts the version key on the directory', async () => {
    const bytes = 'hello';
    const id = identity('docs/发版说明.md', bytes.length);

    const dest = await fetchRemoteFileToCache(
      id,
      (partPath) => fs.writeFile(partPath, bytes),
      noProgress,
    );

    expect(path.basename(dest)).toBe('发版说明.md');
    expect(path.dirname(path.dirname(dest))).toBe(getRemoteFileCacheRoot());
    // 版本目录承载内部标识,文件名不再带它。v2 段是 size+mtimeMs 的精确哈希,
    // 不再是取整拼接——避免亚毫秒差异被 Math.round 抹平导致版本误命中。
    expect(path.basename(path.dirname(dest))).toMatch(/^[0-9a-f]{20}-v2-[0-9a-f]{20}$/);
    await expect(fs.readFile(dest, 'utf8')).resolves.toBe(bytes);

    await expect(findStaleCached(id)).resolves.toBe(dest);
  });

  it('rewrites names that cannot stand alone as a Windows filename', async () => {
    const dest = await fetchRemoteFileToCache(
      identity('logs/NUL.txt', 2),
      (partPath) => fs.writeFile(partPath, 'ok'),
      noProgress,
    );

    expect(path.basename(dest)).toBe('_NUL.txt');
  });

  it('startup sweep drops flat leftovers from the previous naming and in-flight .part files', async () => {
    const root = getRemoteFileCacheRoot();
    const versionDir = path.join(root, 'a'.repeat(20) + '-5-1700000000123');
    await fs.mkdir(versionDir, { recursive: true });
    const legacyFlat = path.join(root, `${'b'.repeat(20)}-5-1700000000123-notes.md`);
    const keep = path.join(versionDir, 'notes.md');
    const orphanPart = path.join(versionDir, 'notes.md.part');
    await Promise.all([
      fs.writeFile(legacyFlat, 'stale'),
      fs.writeFile(keep, 'hello'),
      fs.writeFile(orphanPart, 'part'),
    ]);

    await sweepCacheOnStartup();

    await expect(fs.stat(legacyFlat)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(orphanPart)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.readFile(keep, 'utf8')).resolves.toBe('hello');
  });
});
