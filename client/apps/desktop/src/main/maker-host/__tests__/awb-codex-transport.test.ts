/**
 * AwbCodexTransport — 只测通用 transport 骨架 (state 三态机 / pendingWrites
 * 队列 / fan-out / 幂等 close / 4401 刷 token 重连), 不依赖真实 codex app-server。
 * 参照 awb/__tests__/termBridge.test.ts 对 `ws` 的 mock 手法。
 *
 * connect() 内部先 `readAwbSessionCredentials()` 再 `await import('ws')`,
 * 经 vite-node 的动态 import 链条实际要跨几个 microtask 不是常数——用
 * `vi.waitFor` 轮询断言,而不是猜一个固定的 `await Promise.resolve()` 次数
 * (猜错的后果是"本地偶尔绿、CI 偶尔红"这种测不出根因的 flaky)。
 */

import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../awb/chatTransport.js', () => ({
  ensureAwbServerSession: async (sid: string) => 'server-' + sid,
}));

import { createAwbCodexTransport } from '../awb-codex-transport.js';

class FakeWebSocket extends EventEmitter {
  static instances: FakeWebSocket[] = [];

  sent: string[] = [];
  terminate = vi.fn();

  constructor(public readonly url: string, public readonly opts: { headers?: Record<string, string> }) {
    super();
    FakeWebSocket.instances.push(this);
  }

  send(data: string, cb?: (err?: Error) => void): void {
    this.sent.push(data);
    cb?.();
  }

  /** Test helper: simulate the server accepting the handshake. */
  open(): void {
    this.emit('open');
  }
}

vi.mock('ws', () => ({ WebSocket: FakeWebSocket, default: FakeWebSocket }));

vi.mock('../../awb/store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token-1',
    nodeId: 'node-1',
    operator: 'op-1',
  }),
}));

const refreshAwbSession = vi.fn(async () => {});
vi.mock('../../awb/controlPlane.js', () => ({
  refreshAwbSession: () => refreshAwbSession(),
}));

// 桌面口径 → Server 真实路径。`awb://` 与 `ssh://` 两种项目都要能翻:只判 awb://
// 会把 SSH 项目整类漏掉(CLAUDE.md 明列的常见漏法)。
vi.mock('../awb-cc.js', () => ({
  resolveAwbWorkspacePath: async (cwd: string | undefined) => {
    if (cwd?.startsWith('ssh://')) return '/data/operators/marcus/workspaces/ssh-scratch';
    const ws = (cwd ?? 'awb://default').replace(/^awb:\/\//, '') || 'default';
    return `/data/operators/marcus/workspaces/${ws}`;
  },
}));

type TestLogger = {
  debug: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  child: () => TestLogger;
};

function makeLogger(): TestLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => makeLogger(),
  };
}

function latestSocket(): FakeWebSocket {
  const last = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!last) throw new Error('fake socket was never constructed');
  return last;
}

async function openTransport() {
  const transport = createAwbCodexTransport({ logger: makeLogger() });
  const ws = await vi.waitFor(() => latestSocket());
  return { transport, ws };
}

/** Drive the fake socket to 'open' and wait for the transport to observe it. */
async function openAndSettle() {
  const { transport, ws } = await openTransport();
  ws.open();
  await vi.waitFor(() => {
    if (ws.listenerCount('message') === 0) throw new Error('transport has not wired message handler yet');
  });
  return { transport, ws };
}

beforeEach(() => {
  FakeWebSocket.instances = [];
  refreshAwbSession.mockClear();
});

describe('createAwbCodexTransport', () => {
  it('连上 Server 时带 Bearer token 打到 /codex-app-server', async () => {
    const { ws } = await openTransport();
    expect(ws.url).toBe('ws://node.example/codex-app-server');
    expect(ws.opts.headers?.Authorization).toBe('Bearer token-1');
  });

  it('connecting 期间 writeLine 排队, open 后一次性 drain', async () => {
    const { transport, ws } = await openTransport();

    const p1 = transport.writeLine('{"a":1}');
    const p2 = transport.writeLine('{"a":2}');
    // 还没 open, 不该发出去。
    expect(ws.sent).toHaveLength(0);

    ws.open();
    await expect(p1).resolves.toBeUndefined();
    await expect(p2).resolves.toBeUndefined();
    expect(ws.sent).toEqual(['{"a":1}', '{"a":2}']);
  });

  it('open 之后 writeLine 直接发送,不再排队', async () => {
    const { transport, ws } = await openAndSettle();
    await transport.writeLine('{"b":1}');
    expect(ws.sent).toEqual(['{"b":1}']);
  });

  it('onLine 按行拆分多行消息, 支持多个 handler fan-out', async () => {
    const { transport, ws } = await openAndSettle();

    const seenA: string[] = [];
    const seenB: string[] = [];
    transport.onLine((line) => seenA.push(line));
    transport.onLine((line) => seenB.push(line));

    ws.emit('message', Buffer.from('{"x":1}\n{"x":2}'));

    expect(seenA).toEqual(['{"x":1}', '{"x":2}']);
    expect(seenB).toEqual(['{"x":1}', '{"x":2}']);
  });

  it('对端关闭 ws 后触发 onClose, 之后 writeLine 一律 reject', async () => {
    const { transport, ws } = await openAndSettle();

    const closes: string[] = [];
    transport.onClose((info) => closes.push(info.reason));

    ws.emit('close', 1006, Buffer.alloc(0));

    expect(closes).toHaveLength(1);
    await expect(transport.writeLine('{"c":1}')).rejects.toThrow(/after close/);
  });

  it('close() 是幂等的 —— 第二次调用不会再触发一次 onClose', async () => {
    const { transport, ws } = await openAndSettle();

    const closes: string[] = [];
    transport.onClose(() => closes.push('x'));

    await transport.close('manual close 1');
    await transport.close('manual close 2');

    expect(closes).toHaveLength(1);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
  });

  // 节点对**所有** WS 端点都是先 accept()、再 auth_required + close(4401)
  // (awb_node/app.py 的 _ws_auth),握手永远是 101 —— 鉴权失败只会在 open 之后到。
  // 这是 node token 过期(久置 / 休眠唤醒)时真正走的那条路径。
  it('open 之后被 4401 踢掉:刷新一次 node token 并用新 socket 重连', async () => {
    const { ws: firstWs } = await openTransport();

    firstWs.emit('open');
    firstWs.emit('close', 4401, Buffer.from('{"error":"unauthorized","code":"auth_required"}'));

    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
    });
    expect(refreshAwbSession).toHaveBeenCalledTimes(1);
    expect(firstWs.terminate).toHaveBeenCalled();
  });

  it('刷新之后还被 4401 踢掉就断流,不无限重连', async () => {
    const { transport, ws: firstWs } = await openTransport();
    const closes: string[] = [];
    transport.onClose((info) => closes.push(info.reason));

    firstWs.emit('open');
    firstWs.emit('close', 4401, Buffer.alloc(0));
    const secondWs = await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
      return latestSocket();
    });

    secondWs.emit('open');
    secondWs.emit('close', 4401, Buffer.alloc(0));
    await vi.waitFor(() => {
      expect(closes).toEqual(['unauthorized']);
    });
    expect(refreshAwbSession).toHaveBeenCalledTimes(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });
});

describe('工作目录翻译 (thread/start · thread/resume)', () => {
  // 这层不翻的后果是整条链路死掉:codex 只认绝对路径,收到 `awb://default` 回
  // `-32600 Invalid request: AbsolutePathBuf deserialized without a base path`,
  // 桌面表现为 LAZY_CREATE_FAILED、一条消息都发不出去。
  // 按字段翻、不按方法白名单翻:turn/start 与 thread/fork 也带 cwd。实测踩过
  // 「只翻了 thread/start,turn/start 照样 -32600」。
  it.each(['thread/start', 'thread/resume', 'thread/fork', 'turn/start'])(
    '%s 的 cwd 翻成 Server 真实路径',
    async (method) => {
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();
    await vi.waitFor(() => expect(latestSocket().sent).toBeDefined());

    await t.writeLine(
      JSON.stringify({ id: 2, method, params: { cwd: 'awb://myws', approvalPolicy: 'never' } }),
    );
      const sent = JSON.parse(latestSocket().sent.at(-1)!);
      expect(sent.params.cwd).toBe('/data/operators/marcus/workspaces/myws');
      expect(sent.params.approvalPolicy).toBe('never');
    },
  );

  it('SSH 项目的 ssh:// 工作目录同样翻得动', async () => {
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();

    await t.writeLine(
      JSON.stringify({ id: 2, method: 'thread/start', params: { cwd: 'ssh://box/srv/app' } }),
    );
    const sent = JSON.parse(latestSocket().sent.at(-1)!);
    expect(sent.params.cwd).toBe('/data/operators/marcus/workspaces/ssh-scratch');
  });

  it('runtimeWorkspaceRoots 也翻', async () => {
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();

    await t.writeLine(
      JSON.stringify({
        id: 2,
        method: 'thread/start',
        params: { cwd: 'awb://a', runtimeWorkspaceRoots: ['awb://a', 'ssh://box/srv/app'] },
      }),
    );
    const sent = JSON.parse(latestSocket().sent.at(-1)!);
    expect(sent.params.runtimeWorkspaceRoots).toEqual([
      '/data/operators/marcus/workspaces/a',
      '/data/operators/marcus/workspaces/ssh-scratch',
    ]);
  });

  it('runtimeWorkspaceRoots 里的桌面绝对路径原样透传, 不当工作区名解析', async () => {
    // 无条件翻的后果是静默走错分支:`/home/dev/ref` 会被取最后一段当工作区名,
    // 解析成 `/data/operators/.../ref` —— 不报错, 直接指到另一个目录。
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();

    await t.writeLine(
      JSON.stringify({
        id: 2,
        method: 'thread/start',
        params: {
          cwd: 'awb://a',
          runtimeWorkspaceRoots: ['awb://a', '/home/dev/ref', 'C:\\Users\\dev\\ref'],
        },
      }),
    );
    const sent = JSON.parse(latestSocket().sent.at(-1)!);
    expect(sent.params.runtimeWorkspaceRoots).toEqual([
      '/data/operators/marcus/workspaces/a',
      '/home/dev/ref',
      'C:\\Users\\dev\\ref',
    ]);
  });

  it('params.config 里作为 object key 出现的工作目录也翻 (awb:// 与 ssh:// 各一条)', async () => {
    // maker-core 的 readonlyReferencesConfig 用 `{ [工作目录]: {...} }` 描述可写范围。
    // key 留在桌面口径 → codex 匹配不上任何真实路径, 整个 profile 的可写范围落空。
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();

    await t.writeLine(
      JSON.stringify({
        id: 2,
        method: 'thread/start',
        params: {
          cwd: 'awb://a',
          config: {
            'permissions.readonly_references': {
              filesystem: {
                ':root': 'read',
                'awb://a': { '.': 'write', '.git': 'read' },
                'ssh://box/srv/app': { '.': 'write' },
              },
            },
            'mcp_servers.kwork_ssh.command': 'node',
            'mcp_servers.kwork_ssh.args': ['/opt/awb/cc-mgr/kwork-ssh.cjs', '--session', 's1'],
          },
        },
      }),
    );
    const fs = JSON.parse(latestSocket().sent.at(-1)!).params.config[
      'permissions.readonly_references'
    ].filesystem;
    expect(fs['/data/operators/marcus/workspaces/a']).toEqual({ '.': 'write', '.git': 'read' });
    expect(fs['/data/operators/marcus/workspaces/ssh-scratch']).toEqual({ '.': 'write' });
    expect(fs['awb://a']).toBeUndefined();
    expect(fs['ssh://box/srv/app']).toBeUndefined();
    // 非路径的配置键与哨兵一律原样保留。
    expect(fs[':root']).toBe('read');
    const config = JSON.parse(latestSocket().sent.at(-1)!).params.config;
    expect(config['mcp_servers.kwork_ssh.command']).toBe('node');
    expect(config['mcp_servers.kwork_ssh.args']).toEqual([
      '/opt/awb/cc-mgr/kwork-ssh.cjs',
      '--session',
      's1',
    ]);
  });

  it('连接就绪前排队的帧也翻 (thread/start 常在 connecting 阶段就发出)', async () => {
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    // 还没 open,这一帧会进 pendingWrites
    const pending = t.writeLine(
      JSON.stringify({ id: 2, method: 'thread/start', params: { cwd: 'awb://queued' } }),
    );
    latestSocket().open();
    await pending;
    const sent = JSON.parse(latestSocket().sent.at(-1)!);
    expect(sent.params.cwd).toBe('/data/operators/marcus/workspaces/queued');
  });

  it('不带路径字段的帧原样搬字节', async () => {
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();

    const raw = JSON.stringify({ id: 3, method: 'turn/start', params: { threadId: 't' } });
    await t.writeLine(raw);
    expect(latestSocket().sent.at(-1)).toBe(raw);

    // 回给 codex 的 response 不带 method,不该被当成请求处理
    const resp = JSON.stringify({ id: 4, result: { decision: 'accept' } });
    await t.writeLine(resp);
    expect(latestSocket().sent.at(-1)).toBe(resp);
  });

  it('skills/list 的 cwds 与 perCwdExtraUserRoots[].cwd 也翻', async () => {
    const t = createAwbCodexTransport({ logger: makeLogger() as never });
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBe(1));
    latestSocket().open();

    await t.writeLine(
      JSON.stringify({
        id: 5,
        method: 'skills/list',
        params: {
          cwds: ['awb://a'],
          perCwdExtraUserRoots: [{ cwd: 'ssh://box/srv/app', extraUserRoots: [] }],
        },
      }),
    );
    const sent = JSON.parse(latestSocket().sent.at(-1)!);
    expect(sent.params.cwds).toEqual(['/data/operators/marcus/workspaces/a']);
    expect(sent.params.perCwdExtraUserRoots[0].cwd).toBe(
      '/data/operators/marcus/workspaces/ssh-scratch',
    );
  });
});


it('carries independent product sessions through the shared thread transport', async () => {
  const { translateWorkdirLine } = await import('../awb-codex-transport.js');
  for (const sid of ['lead', 'worker-1', 'worker-2']) {
    const frame = JSON.parse(await translateWorkdirLine(JSON.stringify({ id: sid, method: 'thread/start',
      params: { cwd: 'awb://project', config: { kwork_client_session_id: sid } } })));
    expect(frame.params.awbSessionId).toBe('server-' + sid);
    expect(frame.params.config).not.toHaveProperty('kwork_client_session_id');
    expect(frame.params.cwd).toBe('/data/operators/marcus/workspaces/project');
  }
});
