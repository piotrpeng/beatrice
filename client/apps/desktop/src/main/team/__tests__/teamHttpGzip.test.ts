// @vitest-environment node
// Team JSON 请求声明接受 gzip，控制面压缩过的响应在 main 里解压后照常解析
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ acceptEncoding: '' as string | undefined, base: '' }));
vi.mock('../../awb/controlPlane.js', () => ({ captureAwbAccount: () => () => ({}), getAwbControlPlaneUrl: () => seen.base, refreshAwbSession: vi.fn() }));
vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({ nodeAccessToken: 't' }),
  resolveAwbControlPlaneUrl: () => seen.base,
}));

import { requestRaw, teamRequest } from '../teamHttp.js';

const rows = Array.from({ length: 300 }, (_, i) => ({ id: i, description: '任务描述 '.repeat(30) }));
let server: http.Server;
let slowRead: (() => void) | undefined;
let slowSocketClosed: (() => void) | undefined;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    seen.acceptEncoding = req.headers['accept-encoding'];
    const body = Buffer.from(JSON.stringify({ result: rows }));
    if (req.url === '/team/v1/slow-read') {
      res.once('close', () => slowSocketClosed?.());
      slowRead?.();
      return;
    }
    if (req.url === '/team/v1/broken') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' });
      res.end(Buffer.from('not gzip'));
      return;
    }
    const gz = req.headers['accept-encoding']?.includes('gzip');
    res.writeHead(200, { 'Content-Type': 'application/json', ...(gz ? { 'Content-Encoding': 'gzip' } : {}) });
    res.end(gz ? gzipSync(body) : body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  seen.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe('teamRequest gzip', () => {
  it('asks for gzip and returns the decompressed JSON result', async () => {
    await expect(teamRequest('GET', '/team/v1/spaces/s/issues')).resolves.toEqual(rows);
    expect(seen.acceptEncoding).toBe('gzip');
  });

  it('leaves uncompressed responses alone', async () => {
    const res = await requestRaw(`${seen.base}/team/v1/x`, { method: 'GET' });
    expect(JSON.parse(res.body.toString('utf8')).result).toEqual(rows);
  });

  it('reports a corrupt compressed body as a network error', async () => {
    await expect(teamRequest('GET', '/team/v1/broken')).rejects.toMatchObject({ code: 'network' });
  });

  it('aborts an in-flight HTTP read and classifies it separately from network failure', async () => {
    const started = new Promise<void>((resolve) => { slowRead = resolve; });
    const closed = new Promise<void>((resolve) => { slowSocketClosed = resolve; });
    const controller = new AbortController();
    const pending = teamRequest('GET', '/team/v1/slow-read', undefined, controller.signal);
    const observed = expect(pending).rejects.toMatchObject({ code: 'request_canceled', status: 499 });
    await started;
    controller.abort();
    await observed;
    await closed;
    await expect(teamRequest('GET', '/team/v1/spaces/s/issues')).resolves.toEqual(rows);
  });
});
