import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
}));
vi.mock('../../awb/fsBridge.js', () => ({
  awbStat: vi.fn(),
  awbDownloadFile: vi.fn(),
  isAwbOutOfScopeError: (e: { code?: string }) => e?.code === 'FS_PATH_ESCAPE',
  isAwbNotFoundError: (e: { code?: string }) => e?.code === 'FS_NOT_FOUND',
}));
vi.mock('../../awb/sshFsBridge.js', () => ({ sshStatAbs: vi.fn(), sshDownloadFileAbs: vi.fn() }));
vi.mock('../remote-deps.js', () => ({ getRemoteFileBrowser: vi.fn() }));
const logInfo = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: logInfo }),
}));

const open = vi.hoisted(() => vi.fn());
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, promises: { ...actual.promises, open } };
});

import { serveAwbRemoteMedia, serveAwbSshProjectMedia, type AwbMediaDeps } from '../awb-media';

function makeDeps(overrides: Partial<AwbMediaDeps> = {}): AwbMediaDeps {
  return {
    stat: vi.fn().mockResolvedValue({ relPath: 'media/a.png', type: 'file', size: 4, mtimeMs: 123 }),
    downloadFile: vi.fn(async (_workdir, _relPath, onChunk) => {
      await onChunk(new Uint8Array([1, 2, 3, 4]));
    }),
    fetchToCache: vi.fn(async (_id, executor) => {
      await executor('/cache/a.png', () => undefined);
      return '/cache/a.png';
    }) as unknown as AwbMediaDeps['fetchToCache'],
    personalStat: vi.fn().mockResolvedValue({ type: 'file', size: 4, mtimeMs: 456 }),
    personalDownload: vi.fn(async (_absPath, onChunk) => {
      await onChunk(new Uint8Array([1, 2, 3, 4]));
    }),
    sshStat: vi.fn().mockResolvedValue({ type: 'file', size: 4, mtimeMs: 789 }),
    sshDownload: vi.fn(async (_workdir, _absPath, onChunk) => {
      await onChunk(new Uint8Array([1, 2, 3, 4]));
    }),
    openRange: vi.fn(
      async () =>
        new Response(new Uint8Array([2, 3]), {
          status: 206,
          headers: { 'content-range': 'bytes 2-3/10', 'content-length': '2' },
        }),
    ),
    cacheEndpointId: vi.fn(() => 'awb:profile-a'),
    isContextCurrent: vi.fn(() => true),
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  open.mockResolvedValue({
    write: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  });
});

describe('serveAwbRemoteMedia', () => {
  const origin = { workdir: 'awb://default' };
  const url = 'xdt-file://local/?path=%2Fdata%2Foperators%2Falice%2Fworkspaces%2Fdefault%2Fmedia%2Fa.png';

  it('uses AWB HTTP fs adapter and the existing remote-file cache identity', async () => {
    const deps = makeDeps();
    const response = await serveAwbRemoteMedia(origin, url, null, deps);

    expect(deps.stat).toHaveBeenCalledWith('awb://default', 'media/a.png');
    expect(deps.fetchToCache).toHaveBeenCalledWith(
      {
        transport: 'ssh',
        endpointId: 'awb:profile-a',
        workdir: 'awb://default',
        relPath: 'media/a.png',
        size: 4,
        mtimeMs: 123,
      },
      expect.any(Function),
      expect.any(Function),
    );
    expect(deps.downloadFile).toHaveBeenCalledWith('awb://default', 'media/a.png', expect.any(Function));
    expect(response.status).toBe(200);
    expect(response.headers.get('accept-ranges')).toBe('bytes');
  });

  it('preserves cached-file range behavior', async () => {
    const deps = makeDeps({
      fetchToCache: vi.fn().mockResolvedValue('/cache/a.png') as AwbMediaDeps['fetchToCache'],
    });
    const response = await serveAwbRemoteMedia(origin, url, 'bytes=1-2', deps);
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 1-2/4');
    expect(response.headers.get('content-length')).toBe('2');
  });

  it('serves a Server path outside the workspace through the personal-root channel', async () => {
    const deps = makeDeps();
    const scratch = '/data/operators/alice/home/tmp/claude-1/s/scratchpad/a.png';
    const response = await serveAwbRemoteMedia(origin, `xdt-file://local/?path=${encodeURIComponent(scratch)}`, null, deps);

    expect(response.status).toBe(200);
    expect(deps.personalStat).toHaveBeenCalledWith(scratch);
    expect(deps.personalDownload).toHaveBeenCalledWith(scratch, expect.any(Function));
    expect(deps.stat).not.toHaveBeenCalled();
    expect(deps.fetchToCache).toHaveBeenCalledWith(
      { transport: 'ssh', endpointId: 'awb:profile-a', workdir: '', relPath: scratch, size: 4, mtimeMs: 456 },
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('returns 403 without downloading when the Server refuses a path outside the personal root', async () => {
    const deps = makeDeps({
      personalStat: vi.fn().mockRejectedValue(Object.assign(new Error('escape'), { code: 'FS_PATH_ESCAPE' })),
    });
    const response = await serveAwbRemoteMedia(origin, 'xdt-file://local/?path=%2Fetc%2Fa.png', null, deps);
    expect(response.status).toBe(403);
    expect(deps.personalDownload).not.toHaveBeenCalled();
    expect(deps.fetchToCache).not.toHaveBeenCalled();
  });

  it('streams a workspace video by range without caching the whole file', async () => {
    const deps = makeDeps();
    const video = 'xdt-file://local/?path=%2Fdata%2Foperators%2Falice%2Fworkspaces%2Fdefault%2Fvideo%2Fa.mp4';
    const response = await serveAwbRemoteMedia(origin, video, 'bytes=2-3', deps);

    expect(deps.openRange).toHaveBeenCalledWith('awb://default', 'video/a.mp4', 'bytes=2-3', undefined);
    expect(deps.fetchToCache).not.toHaveBeenCalled();
    expect(deps.downloadFile).not.toHaveBeenCalled();
    expect(response.status).toBe(206);
    expect(response.headers.get('content-type')).toBe('video/mp4');
    expect(response.headers.get('content-range')).toBe('bytes 2-3/10');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([2, 3]));
  });

  it('streams audio outside the workspace through the personal-root channel', async () => {
    const deps = makeDeps();
    const scratch = '/data/operators/alice/home/tmp/s/a.mp3';
    await serveAwbRemoteMedia(origin, `xdt-file://local/?path=${encodeURIComponent(scratch)}`, null, deps);
    expect(deps.openRange).toHaveBeenCalledWith(null, scratch, null, undefined);
    expect(deps.personalDownload).not.toHaveBeenCalled();
  });

  it('maps a missing streamed video to 404', async () => {
    const deps = makeDeps({
      openRange: vi.fn().mockRejectedValue(Object.assign(new Error('nope'), { code: 'FS_NOT_FOUND' })),
    });
    const video = 'xdt-file://local/?path=%2Fdata%2Foperators%2Falice%2Fworkspaces%2Fdefault%2Fgone.mp4';
    const response = await serveAwbRemoteMedia(origin, video, null, deps);
    expect(response.status).toBe(404);
  });

  it('rejects a Windows path, which is never on the Server', async () => {
    const deps = makeDeps();
    const response = await serveAwbRemoteMedia(origin, 'xdt-file://local/?path=C%3A%5CTemp%5Ca.png', null, deps);
    expect(response.status).toBe(403);
    expect(deps.personalStat).not.toHaveBeenCalled();
    expect(deps.stat).not.toHaveBeenCalled();
  });
});

describe('serveAwbSshProjectMedia', () => {
  const origin = { remoteHostId: 'box', workdir: 'ssh://box/srv/app' };
  const urlOf = (p: string) => `xdt-file://local/?path=${encodeURIComponent(p)}`;

  it('serves from the SSH machine first, cached under the SSH host identity', async () => {
    const deps = makeDeps();
    const response = await serveAwbSshProjectMedia(origin, urlOf('/srv/app/out/a.png'), null, deps);
    expect(response.status).toBe(200);
    expect(deps.sshStat).toHaveBeenCalledWith('ssh://box/srv/app', '/srv/app/out/a.png');
    expect(deps.personalStat).not.toHaveBeenCalled();
    expect(deps.fetchToCache).toHaveBeenCalledWith(
      { transport: 'ssh', endpointId: 'box', workdir: '', relPath: '/srv/app/out/a.png', size: 4, mtimeMs: 789 },
      expect.any(Function),
      expect.any(Function),
    );
  });

  it('falls back to the Server personal root when the SSH machine does not have it', async () => {
    const scratch = '/data/operators/alice/home/tmp/s/scratchpad/a.png';
    const deps = makeDeps({ sshStat: vi.fn().mockRejectedValue(new Error('No such file')) });
    const response = await serveAwbSshProjectMedia(origin, urlOf(scratch), null, deps);
    expect(response.status).toBe(200);
    expect(deps.personalStat).toHaveBeenCalledWith(scratch);
    expect(deps.personalDownload).toHaveBeenCalledWith(scratch, expect.any(Function));
  });

  it('returns 403 when neither the SSH machine nor the personal root has it', async () => {
    const deps = makeDeps({
      sshStat: vi.fn().mockRejectedValue(new Error('No such file')),
      personalStat: vi.fn().mockRejectedValue(Object.assign(new Error('escape'), { code: 'FS_PATH_ESCAPE' })),
    });
    const response = await serveAwbSshProjectMedia(origin, urlOf('/etc/a.png'), null, deps);
    expect(response.status).toBe(403);
    expect(deps.fetchToCache).not.toHaveBeenCalled();
  });
});

describe('images already shown once', () => {
  const origin = { workdir: 'awb://default' };
  const scratchUrl = (name: string) =>
    `xdt-file://local/?path=${encodeURIComponent(`/data/operators/alice/home/tmp/s/scratchpad/${name}`)}`;
  const never = () => new Promise<never>(() => undefined);

  /** fetchToCache 落一份真实的本机副本,第二次显示才有东西可直接出。 */
  function cachedDeps(name: string, overrides: Partial<AwbMediaDeps> = {}): AwbMediaDeps {
    const cachePath = path.join(mkdtempSync(path.join(os.tmpdir(), 'awb-media-')), name);
    writeFileSync(cachePath, Buffer.from([1, 2, 3, 4]));
    return makeDeps({
      fetchToCache: vi.fn().mockResolvedValue(cachePath) as unknown as AwbMediaDeps['fetchToCache'],
      ...overrides,
    });
  }

  it('shows the local copy without waiting for the Server check', async () => {
    const deps = cachedDeps('fast.png');
    expect((await serveAwbRemoteMedia(origin, scratchUrl('fast.png'), null, deps)).status).toBe(200);

    const personalStat = vi.fn(never);
    const response = await serveAwbRemoteMedia(origin, scratchUrl('fast.png'), null, { ...deps, personalStat });
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(personalStat).toHaveBeenCalledTimes(1);
  });

  it('a file deleted on the Server is missing on the next display', async () => {
    const deps = cachedDeps('gone.png');
    await serveAwbRemoteMedia(origin, scratchUrl('gone.png'), null, deps);
    const notFound = Object.assign(new Error('nope'), { code: 'FS_NOT_FOUND' });
    const goneDeps = { ...deps, personalStat: vi.fn().mockRejectedValue(notFound) };

    expect((await serveAwbRemoteMedia(origin, scratchUrl('gone.png'), null, goneDeps)).status).toBe(200);
    await vi.waitFor(() => expect(goneDeps.personalStat).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect((await serveAwbRemoteMedia(origin, scratchUrl('gone.png'), null, goneDeps)).status).toBe(404);
  });

  it('a file changed on the Server is fetched again on the next display', async () => {
    const deps = cachedDeps('changed.png');
    await serveAwbRemoteMedia(origin, scratchUrl('changed.png'), null, deps);
    const newer = cachedDeps('changed.png', {
      personalStat: vi.fn().mockResolvedValue({ type: 'file', size: 4, mtimeMs: 999 }),
    });
    await serveAwbRemoteMedia(origin, scratchUrl('changed.png'), null, newer);
    await vi.waitFor(() => expect(newer.fetchToCache).toHaveBeenCalledWith(
      expect.objectContaining({ mtimeMs: 999 }),
      expect.any(Function),
      expect.any(Function),
    ));
  });

  it('does not use the local copy after switching accounts', async () => {
    const deps = cachedDeps('account.png');
    await serveAwbRemoteMedia(origin, scratchUrl('account.png'), null, deps);
    const switched = { ...deps, isContextCurrent: vi.fn(() => false) };
    expect((await serveAwbRemoteMedia(origin, scratchUrl('account.png'), null, switched)).status).toBe(502);
  });

  it('logs where the time went when an image is slow', async () => {
    let now = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => (now += 200));
    try {
      await serveAwbRemoteMedia(origin, scratchUrl('slow.png'), null, cachedDeps('slow.png'));
    } finally {
      clock.mockRestore();
    }
    expect(logInfo).toHaveBeenCalledWith('awb media slow', {
      relPath: '/data/operators/alice/home/tmp/s/scratchpad/slow.png',
      statMs: 200,
      fetchMs: 200,
      totalMs: 1000,
    });
  });

  it('an SSH project image found on the Server last time skips the SSH machine', async () => {
    const sshOrigin = { remoteHostId: 'box', workdir: 'ssh://box/srv/app' };
    const scratch = '/data/operators/alice/home/tmp/s/scratchpad/ssh-fast.png';
    const deps = cachedDeps('ssh-fast.png', { sshStat: vi.fn().mockRejectedValue(new Error('No such file')) });
    await serveAwbSshProjectMedia(sshOrigin, `xdt-file://local/?path=${encodeURIComponent(scratch)}`, null, deps);

    const sshStat = vi.fn(never);
    const response = await serveAwbSshProjectMedia(
      sshOrigin,
      `xdt-file://local/?path=${encodeURIComponent(scratch)}`,
      null,
      { ...deps, sshStat, personalStat: vi.fn(never) },
    );
    expect(response.status).toBe(200);
    expect(sshStat).not.toHaveBeenCalled();
  });
});
