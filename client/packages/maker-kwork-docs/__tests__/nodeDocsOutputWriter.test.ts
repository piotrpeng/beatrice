import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { writeDocsOutputOnNode } from '../src/nodeDocsOutputWriter';

let base: string;
let root: string;
let outside: string;

const data = (text: string) => new TextEncoder().encode(text);
const read = (file: string) => fs.readFile(file, 'utf8');

async function codeOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return (error as { code?: string }).code;
  }
}

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), 'kwork-docs-'));
  root = path.join(base, 'workspace');
  outside = path.join(base, 'outside');
  await fs.mkdir(root);
  await fs.mkdir(outside);
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

describe('writeDocsOutputOnNode', () => {
  it('creates missing parent folders inside the workdir and writes the file', async () => {
    const target = path.join(root, 'documents', 'deep', 'report.docx');
    await writeDocsOutputOnNode({ root, path: target, data: data('hello'), overwrite: false });
    expect(await read(target)).toBe('hello');
  });

  it('refuses to overwrite an existing file unless overwrite is true', async () => {
    const target = path.join(root, 'report.docx');
    await fs.writeFile(target, 'original');
    expect(await codeOf(writeDocsOutputOnNode({ root, path: target, data: data('new'), overwrite: false })))
      .toBe('FILE_EXISTS');
    expect(await read(target)).toBe('original');

    await writeDocsOutputOnNode({ root, path: target, data: data('new'), overwrite: true });
    expect(await read(target)).toBe('new');
  });

  it('refuses a parent folder that is a symlink pointing outside the workdir', async () => {
    await fs.symlink(outside, path.join(root, 'documents'));
    const target = path.join(root, 'documents', 'report.docx');
    expect(await codeOf(writeDocsOutputOnNode({ root, path: target, data: data('x'), overwrite: true })))
      .toBe('PATH_NOT_ALLOWED');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('replaces a target symlink itself instead of writing through it', async () => {
    const victim = path.join(outside, 'victim.txt');
    await fs.writeFile(victim, 'keep me');
    const target = path.join(root, 'report.docx');
    await fs.symlink(victim, target);
    await writeDocsOutputOnNode({ root, path: target, data: data('new'), overwrite: true });
    expect(await read(victim)).toBe('keep me');
    expect(await read(target)).toBe('new');
  });

  it('refuses paths outside the workdir and any outside-authorization', async () => {
    const escaped = path.join(outside, 'x.docx');
    expect(await codeOf(writeDocsOutputOnNode({ root, path: escaped, data: data('x'), overwrite: true })))
      .toBe('PATH_NOT_ALLOWED');
    const inside = path.join(root, 'x.docx');
    expect(await codeOf(writeDocsOutputOnNode({
      root, path: inside, data: data('x'), overwrite: true, authorizedOutsideWorkdir: true,
    }))).toBe('PATH_NOT_ALLOWED');
    await expect(fs.access(inside)).rejects.toThrow();
  });
});
