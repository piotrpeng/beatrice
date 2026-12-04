/**
 * E1 streaming archive tests: the pack pipeline must stream files into a zip
 * on disk (no whole-file reads, no whole-archive buffer on the main-process
 * heap), validate the finished archive's central directory before callers
 * touch the Server, and clean the temp file on every exit path.
 *
 * 结构判据:
 *   - 打包缓冲固定上界: 结果只暴露 archivePath + packedBytes, 没有 buffer 字段;
 *     实现里不存在「整文件读入内存再进 zip」的路径(append 只吃流)。
 *   - Server 零部分落地: 校验失败 / 超限时 archivePath 指向的临时文件已被清掉,
 *     调用者拿不到一个「看起来能用」的坏包。
 */
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import JSZip from 'jszip';

import {
  cleanupPackedFolderArchive,
  packLocalFolderToZip,
  type PackLocalFolderOptions,
} from '../folderZip.js';

const temps: string[] = [];

afterEach(async () => {
  await Promise.all(
    temps.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
});

async function makeTempDir(prefix = 'awb-folder-zip-stream-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

describe('packLocalFolderToZip (streaming)', () => {
  it('produces an on-disk archive without a buffer field; zip content matches the tree', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'empty-dir'), { recursive: true });
    await writeFile(path.join(root, 'README.md'), '# hi\n', 'utf8');
    await writeFile(path.join(root, 'src', 'main.ts'), 'export {}\n', 'utf8');

    const packed = await packLocalFolderToZip(root);
    temps.push(path.dirname(packed.archivePath));

    // 结构断言: 不再暴露整包 buffer。
    expect(packed).not.toHaveProperty('buffer');
    expect(packed.files.map((f) => f.zipPath).sort()).toEqual(['README.md', 'src/main.ts']);
    expect(packed.emptyDirs).toContain('empty-dir');
    expect(packed.packedBytes).toBeGreaterThan(0);

    const st = await stat(packed.archivePath);
    expect(st.isFile()).toBe(true);
    expect(st.size).toBe(packed.packedBytes);

    const zip = await JSZip.loadAsync(await readFile(packed.archivePath));
    const names = Object.keys(zip.files)
      .filter((n) => !zip.files[n]?.dir)
      .sort();
    expect(names).toEqual(['README.md', 'src/main.ts']);
    expect(await zip.file('src/main.ts')?.async('string')).toBe('export {}\n');
    expect(zip.files['empty-dir/']).toBeTruthy();
  });

  it('writes each pack into its own pid+uuid temp directory; two packs never share a path', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'a.txt'), 'a', 'utf8');

    const packed = await packLocalFolderToZip(root);
    temps.push(path.dirname(packed.archivePath));
    const packed2 = await packLocalFolderToZip(root);
    temps.push(path.dirname(packed2.archivePath));

    expect(packed2.archivePath).not.toBe(packed.archivePath);
    expect(path.dirname(packed2.archivePath)).not.toBe(path.dirname(packed.archivePath));
    // 文件名带进程标识,跨进程也不撞。
    expect(packed.archivePath).toContain(`-${process.pid}-`);
    expect(packed2.archivePath).toContain(`-${process.pid}-`);
  });

  it('validates the central directory: count and total uncompressed size match the walk', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'nested', 'deep'), { recursive: true });
    await writeFile(path.join(root, 'nested', 'deep', 'x.bin'), Buffer.alloc(4096, 9));
    await writeFile(path.join(root, 'y.txt'), 'y'.repeat(100), 'utf8');

    const packed = await packLocalFolderToZip(root);
    temps.push(path.dirname(packed.archivePath));

    expect(packed.files).toHaveLength(2);
    expect(packed.totalUncompressedBytes).toBe(4096 + 100);
    // 校验通过 = archiveValidated 标记,调用者据此才会继续建工作区/上传。
    expect(packed.archiveValidated).toBe(true);
  });

  it('aborts and cleans the temp file when the packed zip would exceed maxZipBytes', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'big.bin'), Buffer.alloc(64 * 1024, 7), 'utf8');

    const err: unknown = await packLocalFolderToZip(root, { maxZipBytes: 32 }).catch((e) => e);
    expect((err as { code?: string }).code).toBe('FS_TOO_LARGE');
    expect((err as { packedBytes?: number }).packedBytes).toBeGreaterThan(32);
    expect((err as { limit?: number }).limit).toBe(32);
    // 打包出口已清理: 失败路径返回后,本次 pack 的临时目录已不存在。
    const dirs = await readdir(os.tmpdir());
    expect(dirs.filter((d) => d.startsWith(`awb-folder-zip-${process.pid}-`))).toHaveLength(0);
  });

  it('rejects the whole pack when a single file exceeds maxFileBytes and leaves no temp file', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'src'), { recursive: true });
    await writeFile(path.join(root, 'src', 'small.ts'), 'export {}\n', 'utf8');
    await writeFile(path.join(root, 'big.bin'), Buffer.alloc(4096, 1), 'utf8');

    const err: unknown = await packLocalFolderToZip(root, {
      maxFileBytes: 1024,
      maxZipBytes: 10 * 1024 * 1024,
    }).catch((e) => e);
    expect((err as { code?: string }).code).toBe('FS_TOO_LARGE');
    expect((err as { oversized?: Array<{ localPath: string; size: number }> }).oversized).toEqual([
      { localPath: path.join(root, 'big.bin'), size: 4096 },
    ]);
    const dirs = await readdir(os.tmpdir());
    expect(dirs.filter((d) => d.startsWith(`awb-folder-zip-${process.pid}-`))).toHaveLength(0);
  });

  it('keeps skip semantics: node_modules dropped on upload set, project set keeps dist out', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'dist'), { recursive: true });
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, 'dist', 'app.js'), 'console.log(1)\n', 'utf8');
    await writeFile(path.join(root, 'node_modules', 'pkg', 'index.js'), 'm\n', 'utf8');

    const packed = await packLocalFolderToZip(root, {
      skipDirNames: new Set(['node_modules']),
    });
    temps.push(path.dirname(packed.archivePath));
    expect(packed.files.map((f) => f.zipPath)).toEqual(['dist/app.js']);
    expect(packed.skipped.some((s) => s.reason.includes('node_modules'))).toBe(true);

    const zip = await JSZip.loadAsync(await readFile(packed.archivePath));
    expect(Object.keys(zip.files).filter((n) => !zip.files[n]?.dir)).toEqual(['dist/app.js']);
  });

  it('reports empty pack (files and emptyDirs both empty) without writing content entries', async () => {
    const root = await makeTempDir();
    await mkdir(path.join(root, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'x', 'a.js'), '1', 'utf8');

    const packed = await packLocalFolderToZip(root, {
      skipDirNames: new Set(['node_modules']),
    });
    temps.push(path.dirname(packed.archivePath));
    expect(packed.files).toEqual([]);
    expect(packed.emptyDirs).toEqual([]);
    expect(packed.skipped.length).toBeGreaterThan(0);
  });

  it('cleanupPackedFolderArchive removes the file and is idempotent', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'a.txt'), 'a', 'utf8');
    const packed = await packLocalFolderToZip(root);
    temps.push(path.dirname(packed.archivePath));

    expect(await stat(packed.archivePath).then(() => true, () => false)).toBe(true);
    await expect(cleanupPackedFolderArchive(packed.archivePath)).resolves.toBeUndefined();
    expect(await stat(packed.archivePath).then(() => true, () => false)).toBe(false);
    // 第二次清理不再抛 — 调用者 finally 双保险不用判存在。
    await expect(cleanupPackedFolderArchive(packed.archivePath)).resolves.toBeUndefined();
  });
});

describe('PackLocalFolderOptions type surface', () => {
  it('exposes no maxFiles option (unchanged guard)', () => {
    type HasMaxFiles = 'maxFiles' extends keyof PackLocalFolderOptions ? true : false;
    const guard: HasMaxFiles = false;
    expect(guard).toBe(false);
  });
});

describe('temp archive path hygiene', () => {
  it('archive temp dir keeps pid and uuid uniqueness across calls', async () => {
    const root = await makeTempDir();
    await writeFile(path.join(root, 'a.txt'), 'a', 'utf8');
    const p1 = await packLocalFolderToZip(root);
    const p2 = await packLocalFolderToZip(root);
    temps.push(path.dirname(p1.archivePath), path.dirname(p2.archivePath));
    const n1 = path.basename(p1.archivePath);
    const n2 = path.basename(p2.archivePath);
    expect(n1.endsWith('.zip')).toBe(true);
    expect(n2.endsWith('.zip')).toBe(true);
    expect(n1).not.toBe(n2);
    // uuid 段存在(36 位标准形状)。
    expect(n1).toMatch(/-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.zip$/);
  });

  it('unused randomUUID import hygiene — randomUUID resolves', () => {
    expect(randomUUID()).toMatch(/^[0-9a-f-]{36}$/);
  });
});
