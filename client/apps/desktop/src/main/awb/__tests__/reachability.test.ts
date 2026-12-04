/**
 * D-2214：离线横幅靠主进程判连通。真起一个本机 HTTP 服务，再连一个没人监听的端口，
 * 看底层请求能把状态翻成离线、再翻回在线，而且只在翻转时通知。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { AwbHttpClient, AwbHttpError } from '../httpClient.js';
import {
  isAwbNetworkError,
  isAwbOffline,
  noteAwbReachable,
  noteAwbRequestError,
  onAwbReachabilityChange,
} from '../reachability.js';

const err = (code: string) => Object.assign(new Error(code), { code });

afterEach(() => noteAwbReachable());

describe('reachability', () => {
  it('counts unreachable-network codes, not keep-alive resets or HTTP errors', () => {
    for (const code of ['ECONNREFUSED', 'ETIMEDOUT', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN']) {
      expect(isAwbNetworkError(err(code))).toBe(true);
    }
    for (const e of [err('ECONNRESET'), new Error('socket hang up'), new AwbHttpError('boom', 'rpc_error', 500), null]) {
      expect(isAwbNetworkError(e)).toBe(false);
    }
  });

  it('notifies only when the state flips', () => {
    const seen: boolean[] = [];
    const off = onAwbReachabilityChange((offline) => seen.push(offline));
    try {
      noteAwbReachable();
      noteAwbRequestError(err('ENETUNREACH'));
      noteAwbRequestError(err('ECONNREFUSED'));
      noteAwbRequestError(err('ECONNRESET'));
      expect(isAwbOffline()).toBe(true);
      noteAwbReachable();
      noteAwbReachable();
      expect(seen).toEqual([true, false]);
    } finally {
      off();
    }
  });

  it('real requests flip it: refused port → offline, any HTTP response (even 500) → online', async () => {
    const dead = http.createServer();
    await new Promise<void>((r) => dead.listen(0, '127.0.0.1', () => r()));
    const deadPort = (dead.address() as AddressInfo).port;
    await new Promise<void>((r) => dead.close(() => r()));

    const live = http.createServer((_req, res) => {
      res.statusCode = 500;
      res.end('{}');
    });
    await new Promise<void>((r) => live.listen(0, '127.0.0.1', () => r()));
    const livePort = (live.address() as AddressInfo).port;
    try {
      await expect(new AwbHttpClient(`http://127.0.0.1:${deadPort}`, 't').health()).rejects.toThrow();
      expect(isAwbOffline()).toBe(true);
      await expect(new AwbHttpClient(`http://127.0.0.1:${livePort}`, 't').health()).rejects.toThrow('health 500');
      expect(isAwbOffline()).toBe(false);
    } finally {
      await new Promise<void>((r) => live.close(() => r()));
    }
  });
});
