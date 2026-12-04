/**
 * AwbHttpClient.rpc must fail loud on empty/null result so callers never NPE
 * on `.entries` (the @ file scan regression). Uses a real local HTTP server.
 */
import http from 'node:http';
import { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import { AwbHttpClient, AwbHttpError } from '../httpClient.js';

function listen(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('AwbHttpClient.rpc (node direct)', () => {
  let server: http.Server | null = null;

  afterEach(async () => {
    if (server) {
      await new Promise<void>((r) => server!.close(() => r()));
      server = null;
    }
  });

  it('returns result payload on success', async () => {
    const started = await listen((req, res) => {
      expect(req.headers.authorization).toBe('Bearer token');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          result: { path: '', entries: [{ name: 'a.ts', type: 'file', size: 1, mtime: 1 }] },
        }),
      );
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const res = await client.rpc<{ entries: unknown[] }>('fs_list', {
      workspace: 'default',
      path: '',
    });
    expect(res.entries).toHaveLength(1);
  });

  it('throws empty_result when result is null', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: null }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('fs_list', { workspace: 'default' })).rejects.toMatchObject({
      name: 'AwbHttpError',
      code: 'empty_result',
    } satisfies Partial<AwbHttpError>);
  });

  it('throws empty_result when result is missing', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({}));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('fs_list')).rejects.toMatchObject({ code: 'empty_result' });
  });

  it('single-flights node refresh and retries concurrent 401 responses once', async () => {
    let token = 'expired-node-token';
    let refreshCalls = 0;
    let requestCalls = 0;
    const started = await listen((req, res) => {
      requestCalls += 1;
      if (req.headers.authorization === 'Bearer expired-node-token') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'expired', code: 'auth_invalid' }));
        return;
      }
      expect(req.headers.authorization).toBe('Bearer fresh-node-token');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true } }));
    });
    server = started.server;
    let refreshFlight: Promise<void> | null = null;
    const refresh = () => {
      if (!refreshFlight) {
        refreshCalls += 1;
        refreshFlight = Promise.resolve().then(() => {
          token = 'fresh-node-token';
        });
      }
      return refreshFlight;
    };
    const client = new AwbHttpClient(
      () => ({ baseUrl: started.baseUrl, accessToken: token }),
      refresh,
    );

    await expect(Promise.all([client.rpc('one'), client.rpc('two')])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(refreshCalls).toBe(1);
    expect(requestCalls).toBe(4);
  });

  it('maps a fired deadline to rpc_timeout and names the method', async () => {
    const started = await listen(() => {
      // Accept the request but never respond: the client's own deadline must fire.
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const error = await client
      .rpc('ssh_fs_tree', {}, { timeoutMs: 50 })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AwbHttpError);
    const awbError = error as AwbHttpError;
    expect(awbError.name).toBe('AwbHttpError');
    expect(awbError.code).toBe('rpc_timeout');
    expect(awbError.message).toContain('ssh_fs_tree');
    expect(awbError.message).toContain('50ms');
  });

  it('enforces a caller-supplied timeoutMs instead of awaiting a slow response', async () => {
    const started = await listen((_req, res) => {
      setTimeout(() => {
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { matches: [] } }));
      }, 200);
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    const error = await client
      .rpc('ssh_fs_tree', {}, { timeoutMs: 30 })
      .then(() => null)
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AwbHttpError);
    expect((error as AwbHttpError).code).toBe('rpc_timeout');
  });

  it('resolves a successful call that carries a timeoutMs budget', async () => {
    const started = await listen((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true } }));
    });
    server = started.server;
    const client = new AwbHttpClient(started.baseUrl, 'token');
    await expect(client.rpc('whoami', {}, { timeoutMs: 1000 })).resolves.toEqual({ ok: true });
  });

  it('renews on auth_assignment_stale (migration moved the user to another node)', async () => {
    let calls = 0;
    const started = await listen((_req, res) => {
      calls += 1;
      res.writeHead(calls === 1 ? 401 : 200, { 'Content-Type': 'application/json' });
      res.end(
        calls === 1
          ? JSON.stringify({ error: 'user assignment changed', code: 'auth_assignment_stale' })
          : JSON.stringify({ result: { ok: true } }),
      );
    });
    server = started.server;
    let refreshes = 0;
    const client = new AwbHttpClient(started.baseUrl, async () => {
      refreshes += 1;
      return {};
    });
    await expect(client.rpc('session_list', {})).resolves.toEqual({ ok: true });
    expect(refreshes).toBe(1);
  });

  it('revoked sessions go through refresh too, and a rejected refresh is not retried', async () => {
    let calls = 0;
    const started = await listen((_req, res) => {
      calls += 1;
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'session was revoked', code: 'auth_session_revoked' }));
    });
    server = started.server;
    let refreshes = 0;
    const client = new AwbHttpClient(started.baseUrl, async () => {
      refreshes += 1;
      // 控制面才分得清停用还是在别处退出；换票被拒就是终局。
      throw new AwbHttpError('session user is inactive', 'auth_user_disabled', 401);
    });
    const error = await client.rpc('session_list', {}).then(() => null).catch((e: unknown) => e);
    expect((error as AwbHttpError).code).toBe('auth_user_disabled');
    expect(refreshes).toBe(1);
    expect(calls).toBe(1);
  });
});

describe('authenticated JSON requests', () => {
  it('refreshes an expired ticket once and retries the same control-plane URL with the new token', async () => {
    const seen: Array<{ path?: string; token?: string }> = [];
    const started = await listen((req, res) => {
      seen.push({ path: req.url, token: req.headers.authorization });
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.authorization === 'Bearer old') {
        res.writeHead(401);
        res.end(JSON.stringify({ error: 'expired', code: 'auth_invalid' }));
      } else res.end(JSON.stringify({ result: { errors: [] } }));
    });
    let token = 'old';
    let refreshes = 0;
    const client = new AwbHttpClient(() => ({ baseUrl: started.baseUrl, accessToken: token }), async () => {
      refreshes++;
      token = 'new';
    });
    try {
      expect(await client.requestJson('/me/usage-history', {
        method: 'POST', authenticated: true, body: { days: 280 }, timeoutMs: 1000,
      })).toEqual({ result: { errors: [] } });
      expect(refreshes).toBe(1);
      expect(seen).toEqual([{ path: '/me/usage-history', token: 'Bearer old' }, { path: '/me/usage-history', token: 'Bearer new' }]);
    } finally {
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
    }
  });

  it('aborts a stalled JSON request at its deadline', async () => {
    const started = await listen(() => {});
    try {
      const client = new AwbHttpClient(started.baseUrl, 'token');
      await expect(client.requestJson('/me/usage-history', { authenticated: true, timeoutMs: 30 }))
        .rejects.toMatchObject({ code: 'rpc_timeout' });
    } finally {
      started.server.closeAllConnections();
      await new Promise<void>((resolve) => started.server.close(() => resolve()));
    }
  });
});
