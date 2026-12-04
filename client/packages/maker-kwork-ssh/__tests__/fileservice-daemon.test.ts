/**
 * FileServiceClient ↔ runFileService over in-memory PassThrough streams,
 * with a temp directory standing in for the remote disk.
 */

import { PassThrough } from 'node:stream';
import {
  mkdtemp,
  mkdir,
  rm,
  symlink,
  writeFile as fsWriteFile,
  readFile as fsReadFile,
  stat as fsStat,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FileServiceClient, type FileServiceStream } from '../src/fileservice/client.js';
import { runFileService } from '../src/fileservice/daemon.js';
import {
  FILE_SERVICE_BUNDLE_VERSION,
  FILE_SERVICE_SCHEMA_VERSION,
} from '../src/fileservice/protocol.js';

function memoryStream(toServer: PassThrough, fromServer: PassThrough): FileServiceStream {
  return {
    write: (data) => void toServer.write(data),
    onStdout: (cb) => {
      const handler = (chunk: Buffer | string): void =>
        cb(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      fromServer.on('data', handler);
      return () => fromServer.off('data', handler);
    },
    onStdoutBytes: (cb) => {
      const handler = (chunk: Buffer | string): void =>
        cb(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      fromServer.on('data', handler);
      return () => fromServer.off('data', handler);
    },
    onStderr: () => () => {},
    onClose: (cb) => {
      const handler = (): void => cb({ code: 0, signal: null });
      fromServer.on('end', handler);
      return () => fromServer.off('end', handler);
    },
    onError: () => () => {},
    kill: () => {
      toServer.end();
    },
  };
}

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** Poll until `cond` holds; watch events are delivered on the fs.watch timing
 * (coalesced over 50ms), so they are not synchronous with the write. */
async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('waitFor timed out');
}

describe('file-service daemon', () => {
  let root: string;
  let toServer: PassThrough;
  let fromServer: PassThrough;
  let serverDone: Promise<void>;
  let client: FileServiceClient;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'be-fs-'));
    await mkdir(path.join(root, 'src'));
    await fsWriteFile(path.join(root, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
    await fsWriteFile(path.join(root, 'README.md'), '# hi\n', 'utf8');
    await fsWriteFile(path.join(root, 'Zed.txt'), 'z\n', 'utf8');
    await fsWriteFile(path.join(root, 'blob.bin'), Buffer.from([0x89, 0x50, 0x00, 0x0a]));

    toServer = new PassThrough();
    fromServer = new PassThrough();
    serverDone = runFileService(toServer, fromServer, { logger: silent, rgAvailable: false });
    client = new FileServiceClient({
      stream: memoryStream(toServer, fromServer),
      requestTimeoutMs: 3000,
    });
  });

  afterEach(async () => {
    client.dispose();
    await serverDone;
    await rm(root, { recursive: true, force: true });
  });

  it('handshake reports matching schema and bundle versions', async () => {
    const info = await client.connect();
    expect(info.schemaVersion).toBe(FILE_SERVICE_SCHEMA_VERSION);
    expect(info.bundleVersion).toBe(FILE_SERVICE_BUNDLE_VERSION);
    expect(info.pid).toBe(process.pid);
    expect(info.platform).toBe(process.platform);
    expect(typeof info.rgAvailable).toBe('boolean');
    expect(info.rgAvailable).toBe(false);
  });

  it('listDir returns absolute path, lstat types, and case-insensitive name order', async () => {
    await client.connect();
    const listed = await client.request('listDir', { path: root });
    expect(listed.path).toBe(root);
    const names = listed.entries.map((e) => e.name);
    expect(names).toEqual([...names].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase())));
    expect(names).toContain('src');
    expect(names).toContain('README.md');
    expect(names).toContain('Zed.txt');
    expect(listed.entries.find((e) => e.name === 'src')?.type).toBe('dir');
    expect(listed.entries.find((e) => e.name === 'README.md')?.type).toBe('file');
  });

  it('reports a symlinked directory as a dir, not a link', async () => {
    // The desktop panel collapses `link` to a file, so a linked directory was
    // downloaded as a single file and the remote read failed ("not a file").
    if (process.platform === 'win32' && !process.env.CI) return;
    await client.connect();
    const linkDir = path.join(root, 'linked-src');
    const linkFile = path.join(root, 'linked-readme');
    try {
      await symlink(path.join(root, 'src'), linkDir, 'dir');
      await symlink(path.join(root, 'README.md'), linkFile, 'file');
    } catch {
      return; // Symlink creation needs privileges on some hosts.
    }

    const listed = await client.request('listDir', { path: root });

    expect(listed.entries.find((e) => e.name === 'linked-src')?.type).toBe('dir');
    expect(listed.entries.find((e) => e.name === 'linked-readme')?.type).toBe('file');
    const stat = await client.request('stat', { path: linkDir });
    expect(stat.type).toBe('dir');
  });

  it('readFile returns text, line slices, and BINARY_FILE for NUL content', async () => {
    await client.connect();
    const file = await client.request('readFile', { path: path.join(root, 'src', 'a.ts') });
    expect(file.content).toBe('export const a = 1;\n');
    expect(file.truncated).toBe(false);
    expect(file.size).toBe(Buffer.byteLength('export const a = 1;\n'));
    expect(file.startLine).toBeUndefined();

    const sliced = await client.request('readFile', {
      path: path.join(root, 'src', 'a.ts'),
      offset: 1,
      limit: 1,
    });
    expect(sliced.content).toBe('export const a = 1;');
    expect(sliced.startLine).toBe(1);
    expect(sliced.totalLines).toBe(1);

    await expect(client.request('readFile', { path: path.join(root, 'src') })).rejects.toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringMatching(/path is a directory/),
    });
  });

  it('readFile returns BINARY_FILE when the file contains NUL', async () => {
    await client.connect();
    await expect(client.request('readFile', { path: path.join(root, 'blob.bin') })).rejects.toMatchObject({
      code: 'BINARY_FILE',
    });
  });

  it('readFile does not end a capped read in mojibake when the cut splits a character', async () => {
    await client.connect();
    // Four 3-byte characters; maxBytes 7 cuts the third one a byte short.
    const target = path.join(root, 'capped-utf8.txt');
    await fsWriteFile(target, Buffer.from('中文数据', 'utf8'));

    const capped = await client.request('readFile', { path: target, maxBytes: 7 });

    expect(capped.truncated).toBe(true);
    expect(capped.content).toBe('中文');
    expect(capped.content).not.toContain('\uFFFD');

    // A whole-file read is untouched by the trimming.
    const whole = await client.request('readFile', { path: target });
    expect(whole.truncated).toBe(false);
    expect(whole.content).toBe('中文数据');
  });

  it('writeFile conflict policy matches remotefs.writeFile', async () => {
    await client.connect();
    const target = path.join(root, 'README.md');
    const before = await fsStat(target);
    const expected = { expectedMtime: Math.floor(before.mtimeMs / 1000), expectedSize: Number(before.size) };

    const unseen = await client.request('writeFile', {
      path: target,
      content: '# unseen\n',
      checkConflict: true,
    });
    expect(unseen).toMatchObject({ conflict: true, reason: 'exists-unseen' });
    expect(await fsReadFile(target, 'utf8')).toBe('# hi\n');

    const changed = await client.request('writeFile', {
      path: target,
      content: '# changed\n',
      checkConflict: true,
      expectedMtime: expected.expectedMtime,
      expectedSize: expected.expectedSize + 99,
    });
    expect(changed).toMatchObject({ conflict: true, reason: 'changed' });
    expect(await fsReadFile(target, 'utf8')).toBe('# hi\n');

    const matched = await client.request('writeFile', {
      path: target,
      content: '# matched\n',
      checkConflict: true,
      ...expected,
    });
    expect(matched).toMatchObject({ conflict: false, path: target });
    expect(await fsReadFile(target, 'utf8')).toBe('# matched\n');

    const unconditional = await client.request('writeFile', {
      path: target,
      content: '# editor\n',
    });
    expect(unconditional).toMatchObject({ conflict: false });
    expect(await fsReadFile(target, 'utf8')).toBe('# editor\n');

    const created = path.join(root, 'nested', 'new.txt');
    const fresh = await client.request('writeFile', {
      path: created,
      content: 'hello\n',
      checkConflict: true,
    });
    expect(fresh).toMatchObject({ conflict: false, path: created });
    expect(await fsReadFile(created, 'utf8')).toBe('hello\n');
  });

  it('watchStart streams fileTree events for real fs changes', async () => {
    await client.connect();
    const events: Array<{ path: string; type: string; relPath: string }> = [];
    const off = client.onEvent((evt) => {
      if (evt.event === 'fileTree') events.push(evt.data as never);
    });
    try {
      await expect(client.request('watchStart', { path: root })).resolves.toMatchObject({ ok: true });

      const target = path.join(root, 'watched.txt');
      await fsWriteFile(target, 'hello\n', 'utf8');
      await waitFor(() => events.some((e) => e.relPath === 'watched.txt'));
      // Windows reports a create as 'change' before (or instead of) 'rename',
      // so the exact type for a new file is platform-dependent; the durable
      // contract is that a change under the root is delivered and routed.
      const reported = events.find((e) => e.relPath === 'watched.txt');
      expect(['add', 'change']).toContain(reported?.type);
      expect(reported?.path).toBe(root);

      // The unlink side of the rename→add/unlink mapping is deterministic: the
      // path is gone, so lstat fails and the event must be 'unlink'.
      events.length = 0;
      await rm(target, { force: true });
      await waitFor(() => events.some((e) => e.relPath === 'watched.txt' && e.type === 'unlink'));

      await expect(client.request('watchStop', { path: root })).resolves.toMatchObject({ ok: true });
    } finally {
      off();
    }
  });

  it('reports only a Git invalidation for index changes in a linked checkout', async () => {
    const common = path.join(root, 'original', '.git');
    const gitDir = path.join(common, 'worktrees', 'linked');
    const checkout = path.join(root, 'linked');
    await mkdir(gitDir, { recursive: true });
    await mkdir(checkout);
    await fsWriteFile(path.join(checkout, '.git'), `gitdir: ${gitDir}\n`);
    await fsWriteFile(path.join(gitDir, 'commondir'), '../..\n');
    await client.connect();
    const events: Array<{ type: string; relPath: string; gitStatusWatched?: boolean }> = [];
    const off = client.onEvent((evt) => {
      if (evt.event === 'fileTree') events.push(evt.data as never);
    });
    try {
      await client.request('watchStart', { path: checkout });
      await waitFor(() => events.some((event) => event.gitStatusWatched === true));
      events.length = 0;
      await fsWriteFile(path.join(gitDir, 'index'), 'changed');
      await waitFor(() => events.some((event) => event.type === 'git-status'));
      expect(events.every((event) => event.type === 'git-status' && event.relPath === '')).toBe(true);
      await client.request('watchStop', { path: checkout });
    } finally {
      off();
    }
  });

  it('watchStart on a missing directory fails without arming a watcher', async () => {
    await client.connect();
    await expect(
      client.request('watchStart', { path: path.join(root, 'nope') }),
    ).rejects.toMatchObject({ code: 'OPERATION_FAILED' });
  });

  it('searchStart answers RG_UNAVAILABLE when the host has no ripgrep', async () => {
    // rgAvailable:false is injected by the harness, standing in for a host
    // without ripgrep — streaming search is rg-only, so it must refuse loudly
    // rather than start a search that can only fail.
    await client.connect();
    const searchId = await client.request('searchStart', { path: root, query: 'a' }).then(
      () => null,
      (err: { code?: string }) => err.code,
    );
    expect(searchId).toBe('RG_UNAVAILABLE');
  });

  it('grep skips node_modules and build dirs even outside a git repo', async () => {
    // The temp root has no .git/.gitignore, so rg would walk node_modules on
    // its own; the explicit excludes must keep both tools' results the same.
    await mkdir(path.join(root, 'node_modules', 'dep'), { recursive: true });
    await mkdir(path.join(root, 'dist'));
    await fsWriteFile(path.join(root, 'node_modules', 'dep', 'i.js'), 'needle\n', 'utf8');
    await fsWriteFile(path.join(root, 'dist', 'o.js'), 'needle\n', 'utf8');
    await fsWriteFile(path.join(root, 'src', 'n.ts'), 'needle\n', 'utf8');
    await client.connect();
    const result = await client.request('grep', {
      path: root,
      pattern: 'needle',
      outputMode: 'files_with_matches',
    });
    expect(result.matches.map((m) => m.replace(/^\.\//, ''))).toEqual(['src/n.ts']);
  });

  it('grep honors maxDepth with rg and with the find + grep fallback', async () => {
    await mkdir(path.join(root, 'src', 'deep'));
    await fsWriteFile(path.join(root, 'top.ts'), 'needle\n', 'utf8');
    await fsWriteFile(path.join(root, 'src', 'deep', 'd.ts'), 'needle\n', 'utf8');
    await client.connect();
    const search = async () =>
      (
        await client.request('grep', {
          path: root,
          pattern: 'needle',
          outputMode: 'files_with_matches',
          maxDepth: 1,
        })
      ).matches.map((m) => m.replace(/^\.\//, ''));
    expect(await search()).toEqual(['top.ts']);
    // A PATH without rg: the daemon falls back to find + xargs + grep.
    const bin = await mkdtemp(path.join(os.tmpdir(), 'be-fs-bin-'));
    for (const tool of ['sh', 'find', 'xargs', 'grep']) {
      await symlink(tool === 'sh' ? '/bin/sh' : `/usr/bin/${tool}`, path.join(bin, tool));
    }
    const savedPath = process.env.PATH;
    process.env.PATH = bin;
    try {
      expect(await search()).toEqual(['top.ts']);
    } finally {
      process.env.PATH = savedPath;
      await rm(bin, { recursive: true, force: true });
    }
  });

  it('rejects a relative path with BAD_REQUEST', async () => {
    await client.connect();
    await expect(client.request('stat', { path: 'relative/path' })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  it('writeFile rejects NUL content with OPERATION_FAILED', async () => {
    await client.connect();
    await expect(
      client.request('writeFile', { path: path.join(root, 'nul.txt'), content: 'a\0b' }),
    ).rejects.toMatchObject({
      code: 'OPERATION_FAILED',
      message: expect.stringMatching(/NUL/),
    });
  });
});
