// @vitest-environment node
// 「另存为」覆盖已有文件：下载中途失败 / 超过上限时原文件原样保留，成功才换上新内容，不留半截临时文件
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const seen = vi.hoisted(() => ({ base: '' }));
vi.mock('../../awb/controlPlane.js', () => ({ captureAwbAccount: () => () => ({}), getAwbControlPlaneUrl: () => seen.base, refreshAwbSession: vi.fn() }));
vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({ nodeAccessToken: 't' }),
  resolveAwbControlPlaneUrl: () => seen.base,
}));

import { teamDownloadToFile } from '../teamHttp.js';

let server: http.Server;
let dir = '';

beforeAll(async () => {
  server = http.createServer((req, res) => {
    if (req.url === '/team/v1/ok') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      res.end(Buffer.from('NEW CONTENT'));
      return;
    }
    if (req.url === '/team/v1/cut') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '100000' });
      res.write(Buffer.alloc(1000, 1));
      setTimeout(() => res.destroy(), 10); // 传到一半断开
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    res.end(Buffer.alloc(64, 2)); // /team/v1/big：比测试给的上限大
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  seen.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = mkdtempSync(path.join(tmpdir(), 'team-dl-'));
});

describe('teamDownloadToFile', () => {
  it('keeps the existing file when the download breaks off', async () => {
    const dest = path.join(dir, 'report.xlsx');
    writeFileSync(dest, 'ORIGINAL');
    await expect(teamDownloadToFile('/team/v1/cut', dest)).rejects.toBeTruthy();
    expect(readFileSync(dest, 'utf8')).toBe('ORIGINAL');
    expect(readdirSync(dir)).toEqual(['report.xlsx']);
  });

  it('keeps the existing file when the body turns out too large', async () => {
    const dest = path.join(dir, 'a.bin');
    writeFileSync(dest, 'ORIGINAL');
    await expect(teamDownloadToFile('/team/v1/big', dest, { maxBytes: 10 })).rejects.toMatchObject({
      code: 'team_blob_too_large',
    });
    expect(readFileSync(dest, 'utf8')).toBe('ORIGINAL');
    expect(readdirSync(dir)).toEqual(['a.bin']);
  });

  it('replaces the file only once the whole body arrived', async () => {
    const dest = path.join(dir, 'a.txt');
    writeFileSync(dest, 'ORIGINAL');
    await expect(teamDownloadToFile('/team/v1/ok', dest)).resolves.toBe(11);
    expect(readFileSync(dest, 'utf8')).toBe('NEW CONTENT');
    expect(readdirSync(dir)).toEqual(['a.txt']);
  });
});
