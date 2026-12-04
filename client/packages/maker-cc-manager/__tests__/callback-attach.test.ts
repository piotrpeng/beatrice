/**
 * `callback/attach` —— 给「agent 不跑在本 daemon 上」的会话补回连路由。
 *
 * 这条路只服务 codex:它的 thread 在官方 app-server 里,本 daemon 名下没有对应
 * 的 SDK 会话,`session/attach` 会直接 SESSION_NOT_FOUND。但节点上那些回连型
 * bundle 只认 `CC_MGR_SOCK`,连的仍是本 socket,daemon 还是要能按 sessionId 找
 * 到桌面。
 *
 * 断言口径是**真的把一次 bundle 调用送到桌面并把结果送回来**,不是"某个 map 被
 * set 过了"。这条链断掉的失败方式是静默的:bundle 拿到 HOST_NOT_READY,模型看到
 * 一个恒失败的工具面。
 */

import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { RpcClient } from '../src/client.js';
import { ManagerServer } from '../src/server.js';
import { SessionRegistry, type SdkQueryFactory, type SdkQueryLike } from '../src/session-registry.js';
import { wireSdkHandlers } from '../src/sdk-handlers.js';
import {
  KWORK_HELPER_SESSION_ENV,
  KWORK_HELPER_SOCK_ENV,
  METHODS,
  SERVER_METHODS,
  type CallbackAttachResult,
  type McpProxyResult,
} from '../src/protocol.js';

function makeIpcPath(): string {
  const uniq = `cb-attach-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (process.platform === 'win32') return `\\\\.\\pipe\\${uniq}`;
  return path.join(os.tmpdir(), `${uniq}.sock`);
}

const noopFactory: SdkQueryFactory = (): SdkQueryLike => {
  async function* gen(): AsyncGenerator<unknown> {
    /* never yields */
  }
  return { [Symbol.asyncIterator]: () => gen() } as unknown as SdkQueryLike;
};

const silent = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface Harness {
  socketPath: string;
  server: ManagerServer;
  connect: () => Promise<{ client: RpcClient; socket: net.Socket }>;
  sockets: net.Socket[];
}

let harness: Harness | null = null;

async function setup(): Promise<Harness> {
  const socketPath = makeIpcPath();
  const registry = new SessionRegistry({
    sdkQueryFactory: noopFactory,
    ccMgrSocketPath: socketPath,
    logger: silent,
  });
  const server = new ManagerServer({ socketPath, managerVersion: 'test-0.0.0', logger: silent });
  wireSdkHandlers(server, registry);
  await server.start();
  const sockets: net.Socket[] = [];
  const connect = async (): Promise<{ client: RpcClient; socket: net.Socket }> => {
    const socket = net.connect(socketPath);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    const client = new RpcClient(socket, { onNotification: () => undefined });
    await client.hello();
    return { client, socket };
  };
  harness = { socketPath, server, connect, sockets };
  return harness;
}

afterEach(async () => {
  if (!harness) return;
  for (const s of harness.sockets) s.destroy();
  await harness.server.stop();
  harness = null;
});

describe('callback/attach', () => {
  it('返回 bundle 需要的回连 env —— socket 路径就是本 daemon listen 的那个', async () => {
    const h = await setup();
    const { client } = await h.connect();
    const res = await client.request<CallbackAttachResult>(METHODS.CALLBACK_ATTACH, {
      sessionId: 'codex-1',
    });
    expect(res.env[KWORK_HELPER_SOCK_ENV]).toBe(h.socketPath);
    expect(res.env[KWORK_HELPER_SESSION_ENV]).toBe('codex-1');
    // 子进程拿不到 daemon 的环境, command 又是裸 node —— PATH 丢了就 spawn 不到。
    expect(typeof res.env.PATH).toBe('string');
  });

  it('不需要 registry 里存在会话 —— 这正是它与 session/attach 的分界', async () => {
    const h = await setup();
    const { client } = await h.connect();
    await expect(
      client.request(METHODS.SESSION_ATTACH, { sessionId: 'codex-2' }),
    ).rejects.toThrow();
    await expect(
      client.request<CallbackAttachResult>(METHODS.CALLBACK_ATTACH, { sessionId: 'codex-2' }),
    ).resolves.toMatchObject({ env: expect.any(Object) });
  });

  it('attach 之后 bundle 的 mcpProxy/call 真的走到桌面并把结果带回来', async () => {
    const h = await setup();
    // 桌面:开回连桥 + 注册 reverse handler。
    const desktop = await h.connect();
    const seen: unknown[] = [];
    desktop.client.setRequestHandler(SERVER_METHODS.MCP_PROXY, async (params) => {
      seen.push(params);
      return {
        ok: true,
        payload: { tools: [{ name: 'browser_open' }] },
      } satisfies McpProxyResult as unknown as Record<string, unknown>;
    });
    await desktop.client.request(METHODS.CALLBACK_ATTACH, { sessionId: 'codex-3' });

    // 节点上的 bundle:另一条连到同一 socket 的连接。
    const bundle = await h.connect();
    const out = await bundle.client.request<McpProxyResult>(METHODS.MCP_PROXY, {
      sessionId: 'codex-3',
      server: 'kwork_browser',
      op: 'listTools',
    });

    expect(out).toMatchObject({ ok: true, payload: { tools: [{ name: 'browser_open' }] } });
    expect(seen).toEqual([
      { sessionId: 'codex-3', server: 'kwork_browser', op: 'listTools', params: undefined },
    ]);
  });

  it('桌面没 attach 时给结构化失败, 不把 bundle 挂在那里等', async () => {
    const h = await setup();
    const bundle = await h.connect();
    const out = await bundle.client.request<McpProxyResult>(METHODS.MCP_PROXY, {
      sessionId: 'nobody-home',
      server: 'kwork_browser',
      op: 'listTools',
    });
    expect(out).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });

  it('桌面掉线后路由跟着失效 —— 不会把请求发给一条死连接', async () => {
    const h = await setup();
    const desktop = await h.connect();
    desktop.client.setRequestHandler(SERVER_METHODS.MCP_PROXY, async () => ({ ok: true }));
    await desktop.client.request(METHODS.CALLBACK_ATTACH, { sessionId: 'codex-4' });
    desktop.socket.destroy();
    await new Promise((r) => setTimeout(r, 50));

    const bundle = await h.connect();
    const out = await bundle.client.request<McpProxyResult>(METHODS.MCP_PROXY, {
      sessionId: 'codex-4',
      server: 'kwork_memory',
      op: 'callTool',
    });
    expect(out).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });

  it('issue/submit 走同一条路由', async () => {
    const h = await setup();
    const desktop = await h.connect();
    desktop.client.setRequestHandler(SERVER_METHODS.ISSUE_SUBMIT, async (params) => ({
      ok: true,
      echo: params,
    }));
    await desktop.client.request(METHODS.CALLBACK_ATTACH, { sessionId: 'codex-5' });

    const bundle = await h.connect();
    const out = await bundle.client.request<{ ok: boolean; echo: Record<string, unknown> }>(
      METHODS.ISSUE_SUBMIT,
      { sessionId: 'codex-5', title: 't', body: 'b', type: 'bug' },
    );
    expect(out.ok).toBe(true);
    expect(out.echo).toMatchObject({ sessionId: 'codex-5', title: 't', body: 'b', type: 'bug' });
  });

  it('没有 socket 路径时明确失败 —— 不能交出一份错的回连坐标', async () => {
    const socketPath = makeIpcPath();
    const registry = new SessionRegistry({ sdkQueryFactory: noopFactory, logger: silent });
    const server = new ManagerServer({ socketPath, managerVersion: 'test-0.0.0', logger: silent });
    wireSdkHandlers(server, registry);
    await server.start();
    const socket = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', () => resolve());
      socket.once('error', reject);
    });
    const client = new RpcClient(socket, { onNotification: () => undefined });
    await client.hello();
    try {
      await expect(
        client.request(METHODS.CALLBACK_ATTACH, { sessionId: 'codex-6' }),
      ).rejects.toThrow();
    } finally {
      socket.destroy();
      await server.stop();
    }
  });
});
