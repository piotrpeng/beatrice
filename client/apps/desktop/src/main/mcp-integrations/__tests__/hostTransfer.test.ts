import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir() } }));

const fakeClient = {
  fsOperatorPut: vi.fn(),
  fsOperatorGet: vi.fn(),
};
vi.mock('../../awb/fsBridge.js', async (importActual) => ({
  ...(await importActual<typeof import('../../awb/fsBridge.js')>()),
  captureBoundAwbFsContext: () => ({ generation: 0, client: fakeClient }),
  assertBoundAwbFsContextCurrent: () => undefined,
  getAwbUploadMaxBytes: async () => 1000,
}));

import { awbAttachmentWorkdir, sshScratchWorkspaceName } from '../../../shared/awbProfile.js';
import { AwbHttpError } from '../../awb/httpClient.js';
import { copyHostFileToServer, copyServerFileToHost, readHostFile, type SeenHostFiles } from '../host-exec.js';
import { createAwbServerFiles, serverTarget, type HostServerFiles } from '../host-transfer.js';

function fakeServer(data: Uint8Array, opts: { failAfterFirstChunk?: boolean } = {}): HostServerFiles {
  return {
    maxUploadBytes: async () => 10,
    put: vi.fn(async (_local, size, serverPath) => ({ path: serverPath, size })),
    get: async (_serverPath, onChunk) => {
      await onChunk(data.subarray(0, 2));
      if (opts.failAfterFirstChunk) throw new Error('connection reset');
      await onChunk(data.subarray(2));
    },
  };
}

const tmp = () => mkdtemp(path.join(tmpdir(), 'host-transfer-'));

describe('serverTarget', () => {
  it('keeps absolute paths and anchors relative ones in the session workspace', () => {
    expect(serverTarget('/data/operators/a/home/x.png', null)).toEqual({
      workspace: null,
      path: '/data/operators/a/home/x.png',
    });
    expect(serverTarget('out\\a.png', 'awb://proj')).toEqual({ workspace: 'proj', path: 'out/a.png' });
    expect(serverTarget('a.png', 'awb://proj/.kwork-worktrees/fix')).toEqual({
      workspace: 'proj',
      path: '.kwork-worktrees/fix/a.png',
    });
  });

  it('anchors ssh:// projects in their scratch workspace', () => {
    const workdir = awbAttachmentWorkdir('ssh://box/srv/app', 'box');
    expect(serverTarget('a.png', workdir)).toEqual({
      workspace: sshScratchWorkspaceName('ssh://box/srv/app'),
      path: 'a.png',
    });
  });

  it('refuses a relative path without a workspace', () => {
    expect(() => serverTarget('a.png', null)).toThrow(/绝对路径/);
  });
});

describe('createAwbServerFiles', () => {
  it('passes the Server error through', async () => {
    fakeClient.fsOperatorGet.mockRejectedValueOnce(new AwbHttpError('not found', 'fs_not_found', 404));
    await expect(createAwbServerFiles(() => 'awb://proj').get('a', async () => undefined)).rejects.toThrow(
      'not found',
    );
  });

  it('aborts a transfer that runs past the deadline and says why', async () => {
    fakeClient.fsOperatorGet.mockImplementationOnce(
      (_ws: unknown, _path: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    await expect(createAwbServerFiles(() => 'awb://proj', 20).get('a', async () => undefined)).rejects.toThrow(
      /超过 0 秒被中断/,
    );
    // 响应已经开始、流却卡住:到时限同样中断,而不是把半截当成传完。
    fakeClient.fsOperatorGet.mockResolvedValueOnce(
      new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array([1])) })),
    );
    const got: number[] = [];
    await expect(
      createAwbServerFiles(() => 'awb://proj', 20).get('a', async (chunk) => void got.push(...chunk)),
    ).rejects.toThrow(/被中断/);
    expect(got).toEqual([1]);
    const dir = await tmp();
    const local = path.join(dir, 'a.bin');
    await writeFile(local, 'abc');
    fakeClient.fsOperatorPut.mockImplementationOnce(
      (_ws: unknown, _path: unknown, _src: unknown, _ow: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
    );
    await expect(createAwbServerFiles(() => 'awb://proj', 20).put(local, 3, 'a.bin', false)).rejects.toThrow(
      /被中断/,
    );
  });

  it('refuses sessions that are not on the Server', async () => {
    await expect(createAwbServerFiles(() => null).get('/x', async () => undefined)).rejects.toThrow(/不在 Kwork Server/);
  });

  it('sends relative paths with the workspace and absolute ones without', async () => {
    fakeClient.fsOperatorPut.mockClear();
    const dir = await tmp();
    const local = path.join(dir, 'a.bin');
    await writeFile(local, 'abc');
    fakeClient.fsOperatorPut.mockResolvedValue({ path: 'p', size: 3, written: true });
    const files = createAwbServerFiles(() => 'awb://proj');
    await files.put(local, 3, 'out/a.bin', false);
    await files.put(local, 3, '/data/operators/a/home/a.bin', true);
    expect(fakeClient.fsOperatorPut.mock.calls.map((c) => [c[0], c[1], c[3]])).toEqual([
      ['proj', 'out/a.bin', false],
      [null, '/data/operators/a/home/a.bin', true],
    ]);
  });
});

describe('copyHostFileToServer', () => {
  it('uploads a regular file and reports the Server path', async () => {
    const dir = await tmp();
    const local = path.join(dir, 'a.bin');
    await writeFile(local, Buffer.from([0, 1, 2]));
    const server = fakeServer(new Uint8Array());
    await expect(copyHostFileToServer(local, 'out/a.bin', true, server)).resolves.toEqual({
      hostPath: local,
      serverPath: 'out/a.bin',
      bytes: 3,
    });
    expect(server.put).toHaveBeenCalledWith(local, 3, 'out/a.bin', true);
  });

  it('refuses directories and files over the upload limit', async () => {
    const dir = await tmp();
    await expect(copyHostFileToServer(dir, 'x', false, fakeServer(new Uint8Array()))).rejects.toThrow(
      /not a regular file/,
    );
    const big = path.join(dir, 'big');
    await writeFile(big, Buffer.alloc(11));
    await expect(copyHostFileToServer(big, 'x', false, fakeServer(new Uint8Array()))).rejects.toThrow(/too large/);
  });
});

describe('copyServerFileToHost', () => {
  const data = new Uint8Array([0, 255, 1, 2, 3]);

  it('writes binary bytes into new parent directories', async () => {
    const dir = await tmp();
    const target = path.join(dir, 'new', 'a.bin');
    const res = await copyServerFileToHost('/srv/a.bin', target, false, fakeServer(data), new Map());
    expect(res).toEqual({ serverPath: '/srv/a.bin', hostPath: target, bytes: 5 });
    expect(new Uint8Array(await readFile(target))).toEqual(data);
  });

  it('guards existing files unless read this session or overwrite is set', async () => {
    const dir = await tmp();
    const target = path.join(dir, 'a.txt');
    await writeFile(target, 'old');
    const seen: SeenHostFiles = new Map();
    await expect(copyServerFileToHost('a', target, false, fakeServer(data), seen)).rejects.toThrow(/overwrite: true/);
    expect(await readFile(target, 'utf8')).toBe('old');
    await readHostFile(target, undefined, {}, seen);
    await copyServerFileToHost('a', target, false, fakeServer(data), seen);
    await copyServerFileToHost('a', target, true, fakeServer(new Uint8Array([9, 9, 9])), new Map());
    expect([...(await readFile(target))]).toEqual([9, 9, 9]);
  });

  it('keeps the original and leaves no temp file when the transfer breaks', async () => {
    const dir = await tmp();
    const target = path.join(dir, 'a.txt');
    await writeFile(target, 'old');
    await expect(
      copyServerFileToHost('a', target, true, fakeServer(data, { failAfterFirstChunk: true }), new Map()),
    ).rejects.toThrow('connection reset');
    expect(await readFile(target, 'utf8')).toBe('old');
    expect(await readdir(dir)).toEqual(['a.txt']);
  });
});
