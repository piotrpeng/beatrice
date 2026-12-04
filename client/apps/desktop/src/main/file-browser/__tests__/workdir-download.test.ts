import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, describe, expect, it } from 'vitest';

import {
  atomicWrite,
  executeWorkdirDownload,
  planWorkdirDownload,
  writeWorkdirZip,
} from '../workdir-download.js';

const roots: string[] = [];
afterEach(async () =>
  Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))),
);

function fixture() {
  const entries = new Map([
    [
      'folder',
      [
        { name: 'a.txt', relPath: 'folder/a.txt', type: 'file' as const, size: 3 },
        { name: 'empty', relPath: 'folder/empty', type: 'directory' as const, size: 0 },
        { name: 'nested', relPath: 'folder/nested', type: 'directory' as const, size: 0 },
      ],
    ],
    ['folder/empty', []],
    [
      'folder/nested',
      [{ name: 'b.bin', relPath: 'folder/nested/b.bin', type: 'file' as const, size: 2 }],
    ],
  ]);
  return {
    stat: async (relPath: string) => ({
      type: relPath === 'folder' ? ('directory' as const) : ('file' as const),
      size: 0,
    }),
    listDir: async (relPath: string) => entries.get(relPath) ?? [],
  };
}

describe('workdir download planning', () => {
  it('recursively plans files, aggregate bytes, and empty directories', async () => {
    const plan = await planWorkdirDownload('folder', fixture());
    expect(plan.files).toEqual([
      { relPath: 'folder/a.txt', outputRel: 'a.txt', size: 3 },
      { relPath: 'folder/nested/b.bin', outputRel: 'nested/b.bin', size: 2 },
    ]);
    expect(plan.emptyDirs).toEqual(['empty']);
    expect(plan.totalBytes).toBe(5);
  });

  it('plans the workdir root when relPath is empty', async () => {
    const rootFixture = {
      stat: async () => ({ type: 'directory' as const, size: 0 }),
      listDir: async (relPath: string) =>
        relPath === ''
          ? [
              { name: 'a.txt', relPath: 'a.txt', type: 'file' as const, size: 3 },
              { name: 'empty', relPath: 'empty', type: 'directory' as const, size: 0 },
            ]
          : [],
    };

    const plan = await planWorkdirDownload('', rootFixture);
    expect(plan.files).toEqual([{ relPath: 'a.txt', outputRel: 'a.txt', size: 3 }]);
    expect(plan.emptyDirs).toEqual(['empty']);
  });

  it('creates a zip with the requested top-level directory and empty folders', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'awb-download-'));
    roots.push(root);
    const staged = path.join(root, 'staged');
    const destination = path.join(root, 'kwork.zip');
    await writeFile(path.join(root, 'placeholder'), '');
    await import('node:fs/promises').then(({ mkdir }) =>
      mkdir(path.join(staged, 'nested'), { recursive: true }),
    );
    await writeFile(path.join(staged, 'a.txt'), 'abc');
    await writeFile(path.join(staged, 'nested', 'b.bin'), Buffer.from([1, 2]));

    const plan = {
      files: [
        { relPath: 'a.txt', outputRel: 'a.txt', size: 3 },
        { relPath: 'nested/b.bin', outputRel: 'nested/b.bin', size: 2 },
      ],
      emptyDirs: ['empty'],
      totalBytes: 5,
    };
    await writeWorkdirZip(plan, staged, destination, 'kwork', () => undefined);

    const zip = await JSZip.loadAsync(await readFile(destination));
    expect(Object.keys(zip.files).sort()).toEqual([
      'kwork/',
      'kwork/a.txt',
      'kwork/empty/',
      'kwork/nested/b.bin',
    ]);
    expect(await zip.file('kwork/a.txt')?.async('string')).toBe('abc');
  });

  it('enforces the file cap', async () => {
    await expect(planWorkdirDownload('folder', fixture(), 1)).rejects.toMatchObject({
      code: 'TOO_MANY_FILES',
    });
  });

  it('writes files atomically and preserves empty directories', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'awb-download-'));
    roots.push(root);
    const plan = await planWorkdirDownload('folder', fixture());
    const progress: number[] = [];
    await executeWorkdirDownload(
      plan,
      root,
      true,
      {
        writeFile: async (relPath, partPath, onBytes) => {
          const data = relPath.endsWith('a.txt') ? Buffer.from('abc') : Buffer.from([1, 2]);
          await atomicWrite(partPath, async () => {
            throw new Error('nested atomic write forbidden');
          }).catch(() => undefined);
          await import('node:fs/promises').then(({ writeFile }) => writeFile(partPath, data));
          onBytes(data.length);
        },
      },
      (event) => progress.push(event.completedBytes),
    );
    expect(await readFile(path.join(root, 'a.txt'), 'utf8')).toBe('abc');
    expect(await readdir(path.join(root, 'empty'))).toEqual([]);
    expect(progress.at(-1)).toBe(5);
  });

  it('cleans sibling part files after writer failure', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'awb-download-'));
    roots.push(root);
    const destination = path.join(root, 'out.txt');
    await expect(
      atomicWrite(destination, async (part) => {
        await import('node:fs/promises').then(({ writeFile }) => writeFile(part, 'partial'));
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await readdir(root)).filter((name) => name.endsWith('.part'))).toEqual([]);
  });
});
