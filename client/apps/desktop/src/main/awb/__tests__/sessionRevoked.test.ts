/**
 * 登录态被 Server 作废时，节点请求 → 换票 → expireAwbSession 这条链什么时候触发。
 * 真起两个本地 HTTP 服务当节点和控制面，走生产入口 createAwbNodeClient()。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  credentials: null as Record<string, unknown> | null,
  expireAwbSession: vi.fn(async () => {}),
}));

vi.mock('../store.js', () => ({
  awbDataOwnerId: ({ controlPlaneUrl, user }: { controlPlaneUrl?: string; user?: string }) => JSON.stringify([controlPlaneUrl, user]),
  readAwbSessionCredentials: () => H.credentials,
  readAwbState: () => ({ profile: H.credentials, lastControlPlaneUrl: null }),
  resolveAwbControlPlaneUrl: (c: { controlPlaneUrl?: string } | null) => c?.controlPlaneUrl ?? '',
  saveAwbSessionCredentials: (c: Record<string, unknown>) => {
    H.credentials = c;
  },
}));

vi.mock('../ipc.js', () => ({ expireAwbSession: H.expireAwbSession }));

import { __testing, createAwbNodeClient } from '../controlPlane.js';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse) => void;
const servers: http.Server[] = [];

async function listen(handler: Handler): Promise<string> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** 节点：只认 `fresh` 票，其余按 `rejectCode` 回 401。 */
async function node(rejectCode: string): Promise<{ url: string; calls: () => number }> {
  let calls = 0;
  const url = await listen((req, res) => {
    calls += 1;
    if (req.headers.authorization === 'Bearer fresh') return json(res, 200, { result: { ok: true } });
    json(res, 401, { error: 'rejected', code: rejectCode });
  });
  return { url, calls: () => calls };
}

function sessionResponse(nodeUrl: string) {
  return {
    result: {
      user: { id: 'u1', username: 'alice', display_name: 'Alice' },
      node: { id: 'node-1', url: nodeUrl },
      node_token: 'fresh',
      node_token_expires_at: '2099-01-01T00:00:00Z',
    },
  };
}

function signIn(nodeUrl: string, controlPlaneUrl: string): void {
  H.credentials = {
    user: 'u1',
    operator: 'alice',
    displayName: 'Alice',
    nodeId: 'node-1',
    nodeUrl,
    nodeAccessToken: 'stale',
    nodeExpiresAt: Date.now() + 60_000,
    controlPlaneUrl,
  };
}

beforeEach(() => {
  H.credentials = null;
  H.expireAwbSession.mockClear();
  __testing.resetRefreshFlight();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

describe('节点拒票后是否让本机登录态失效', () => {
  it.each([
    ['auth_user_disabled', 'account-unavailable'],
    ['auth_session_revoked', 'session-revoked'],
    // 旧版控制面对所有换票失败只回 auth_invalid：按过期说，不猜原因。
    ['auth_invalid', 'expired'],
  ])('节点 auth_session_revoked + 控制面换票回 401 %s → 失效，原因 %s', async (cpCode, reason) => {
    const n = await node('auth_session_revoked');
    const cp = await listen((_req, res) => json(res, 401, { error: 'no', code: cpCode }));
    signIn(n.url, cp);

    await expect(createAwbNodeClient().rpc('whoami')).rejects.toMatchObject({ code: cpCode });
    expect(H.expireAwbSession).toHaveBeenCalledTimes(1);
    expect(H.expireAwbSession).toHaveBeenCalledWith(reason, 'stale');
    // 换票失败不再拿旧票重试节点。
    expect(n.calls()).toBe(1);
  });

  it('普通 401（票过期）换票成功 → 用新票重试，不失效', async () => {
    const n = await node('auth_invalid');
    let cpCalls = 0;
    const cp = await listen((_req, res) => {
      cpCalls += 1;
      json(res, 200, sessionResponse(n.url));
    });
    signIn(n.url, cp);

    await expect(createAwbNodeClient().rpc('whoami')).resolves.toEqual({ ok: true });
    expect(cpCalls).toBe(1);
    expect(n.calls()).toBe(2);
    expect(H.expireAwbSession).not.toHaveBeenCalled();
  });

  it('节点报吊销但控制面照常换出新票（节点投影缺失）→ 重试成功，不失效', async () => {
    const n = await node('auth_session_revoked');
    const cp = await listen((_req, res) => json(res, 200, sessionResponse(n.url)));
    signIn(n.url, cp);

    await expect(createAwbNodeClient().rpc('whoami')).resolves.toEqual({ ok: true });
    expect(H.expireAwbSession).not.toHaveBeenCalled();
  });

  it('控制面 5xx 不失效', async () => {
    const n = await node('auth_session_revoked');
    const cp = await listen((_req, res) => json(res, 503, { error: 'down', code: 'unavailable' }));
    signIn(n.url, cp);

    await expect(createAwbNodeClient().rpc('whoami')).rejects.toMatchObject({ status: 503 });
    expect(H.expireAwbSession).not.toHaveBeenCalled();
  });

  it('控制面连不上（网络错误）不失效', async () => {
    const n = await node('auth_session_revoked');
    const cp = await listen(() => {});
    await new Promise((r) => servers.pop()!.close(r));
    signIn(n.url, cp);

    await expect(createAwbNodeClient().rpc('whoami')).rejects.toThrow();
    expect(H.expireAwbSession).not.toHaveBeenCalled();
  });

  it('节点连不上（网络错误）不换票也不失效', async () => {
    const dead = await listen(() => {});
    await new Promise((r) => servers.pop()!.close(r));
    let cpCalls = 0;
    const cp = await listen((_req, res) => {
      cpCalls += 1;
      json(res, 401, { error: 'no', code: 'auth_session_revoked' });
    });
    signIn(dead, cp);

    await expect(createAwbNodeClient().rpc('whoami')).rejects.toThrow();
    expect(cpCalls).toBe(0);
    expect(H.expireAwbSession).not.toHaveBeenCalled();
  });
});
