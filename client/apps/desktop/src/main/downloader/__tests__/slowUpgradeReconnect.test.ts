import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const electron = vi.hoisted(() => ({
  request: vi.fn(),
  closeAllConnections: vi.fn(async () => {}),
}));
vi.mock('electron', () => ({
  net: { request: electron.request },
  session: { fromPartition: () => ({ closeAllConnections: electron.closeAllConnections }) },
}));

import { Scheduler } from '../scheduler';
import { partPath } from '../resume';
import type { DownloadOptions } from '../types';

const content = Buffer.from('the signed upgrade fixture');
const hash = createHash('sha256').update(content).digest('hex');
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'kwork-upgrade-'));
  electron.request.mockReset();
  electron.closeAllConnections.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(async () => {
  vi.useRealTimers();
  await rm(dir, { recursive: true, force: true });
});

function installResponses(acceptRanges: boolean, slowAttempts: number) {
  const ranges: (string | undefined)[] = [];
  electron.request.mockImplementation(() => {
    const request = new EventEmitter();
    const headers = new Map<string, string>();
    return Object.assign(request, {
      setHeader: (name: string, value: string) => headers.set(name, value),
      abort: () => request.emit('abort'),
      end() {
        queueMicrotask(() => {
          const range = headers.get('Range');
          ranges.push(range);
          const offset = range ? Number(range.slice(6, -1)) : 0;
          const response = Object.assign(new EventEmitter(), {
            statusCode: range ? 206 : 200,
            headers: {
              'content-length': String(content.length - offset),
              etag: '"fixture"',
              ...(acceptRanges ? { 'accept-ranges': 'bytes' } : {}),
              ...(range ? { 'content-range': `bytes ${offset}-${content.length - 1}/${content.length}` } : {}),
            },
          });
          request.emit('response', response);
          if (ranges.length <= slowAttempts) {
            vi.setSystemTime(Date.now() + 500);
            response.emit('data', content.subarray(offset, offset + 1));
            vi.setSystemTime(Date.now() + 500);
            response.emit('data', content.subarray(offset + 1));
          } else {
            response.emit('data', content.subarray(offset));
          }
          response.emit('end');
        });
      },
    });
  });
  return ranges;
}

function enqueue(targetPath: string, overrides: Partial<DownloadOptions> = {}) {
  return new Scheduler({ maxConcurrent: 1 }).enqueue({
    url: 'https://upgrade.example.test/setup',
    targetPath,
    sha256: hash,
    expectedSize: content.length,
    reconnectOnSlow: true,
    timeout: { slowWindowMs: 25, slowBytesPerSecond: 4096 },
    retry: { maxAttempts: 1 },
    logger: {},
    ...overrides,
  });
}

describe('upgrade download recovery', () => {
  it('opens a fresh connection and resumes from exactly the persisted prefix', async () => {
    const ranges = installResponses(true, 1);
    const targetPath = path.join(dir, 'setup');
    await expect(enqueue(targetPath)).resolves.toMatchObject({ resumedFromBytes: 1, sha256: hash });
    expect(ranges).toEqual([undefined, 'bytes=1-']);
    expect(electron.closeAllConnections).toHaveBeenCalledOnce();
    expect(await readFile(targetPath)).toEqual(content);
  });

  it('continues even if the connection stays slow after the three resumable reconnects', async () => {
    const ranges = installResponses(true, 4);
    const targetPath = path.join(dir, 'setup');
    await expect(enqueue(targetPath)).resolves.toMatchObject({ resumedFromBytes: 3 });
    expect(ranges).toEqual([undefined, 'bytes=1-', 'bytes=2-', 'bytes=3-']);
    expect(electron.closeAllConnections).toHaveBeenCalledTimes(3);
    expect(await readFile(targetPath)).toEqual(content);
  });

  it('keeps a slow request alive when the server has not advertised resume', async () => {
    const ranges = installResponses(false, 1);
    const targetPath = path.join(dir, 'setup');
    await expect(enqueue(targetPath)).resolves.toMatchObject({ resumedFromBytes: 0 });
    expect(ranges).toEqual([undefined]);
    expect(electron.closeAllConnections).not.toHaveBeenCalled();
  });

  it('finishes writing the partial file on cancellation from a progress update', async () => {
    installResponses(true, 1);
    const targetPath = path.join(dir, 'setup');
    const controller = new AbortController();
    await expect(enqueue(targetPath, {
      signal: controller.signal,
      onProgress: ({ loaded }) => { if (loaded === 1) controller.abort(); },
    })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(await readFile(partPath(targetPath))).toEqual(content.subarray(0, 1));
    const ranges = installResponses(true, 0);
    await expect(enqueue(targetPath)).resolves.toMatchObject({ resumedFromBytes: 1 });
    expect(ranges).toEqual(['bytes=1-']);
    expect(await readFile(targetPath)).toEqual(content);
  });

  it('verifies a complete part locally when the last progress update cancelled', async () => {
    installResponses(false, 1);
    const targetPath = path.join(dir, 'setup');
    const controller = new AbortController();
    await expect(enqueue(targetPath, {
      signal: controller.signal,
      onProgress: ({ loaded }) => { if (loaded === content.length) controller.abort(); },
    })).rejects.toMatchObject({ code: 'ABORTED' });
    expect(await readFile(partPath(targetPath))).toEqual(content);
    electron.request.mockClear();
    await expect(enqueue(targetPath)).resolves.toMatchObject({
      resumedFromBytes: content.length, sha256: hash,
    });
    expect(electron.request).not.toHaveBeenCalled();
    expect(await readFile(targetPath)).toEqual(content);
  });
});
