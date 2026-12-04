import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { KWORK_HELPER_SOCK_ENV, METHODS, PROTOCOL_VERSION } from '@cindy/maker-cc-manager';

import {
  isAwbCcMgrUnauthorizedPayload,
  waitForAwbCcMgrPostOpen,
  watchAwbCcMgrAuthKick,
  wsToDuplex,
} from '../ccBridge.js';

/**
 * 脚本化 daemon:记录收到的每条 RPC, 按方法回一个最小可用的 result。
 * `openAwbCcManagerSession` 的 start-vs-attach 判定是行为断言的对象 ——
 * 断言最终发出的是 `query/start`(fresh)还是 `session/attach`(reattach),
 * 以及 forceFresh 时是否先发了 `session/kill` 并等 session 变 dead。
 */
const daemon = vi.hoisted(() => ({
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
  /** session/list 是否报 alive。kill 会把它翻成 false(session 真的退出了)。 */
  alive: true,
  /** 模拟 consume loop 慢退出:kill 之后 session/list 仍报 alive。 */
  stayAliveAfterKill: false,
  killError: null as string | null,
  /** 这个方法一律回错误。 */
  failMethod: null as string | null,
  /** callback/attach 回的 env;null = 旧 daemon 那样不带 env。 */
  callbackEnv: null as Record<string, string> | null,
  /** 每开一条桥记一个 socket,用来断言失败路径有没有收掉它。 */
  sockets: [] as Array<{ terminate: { mock: { calls: unknown[] } }; emit: (e: string, ...a: unknown[]) => boolean }>,
  urls: [] as string[],
}));

// 工厂会被 vitest 提升到 import 之前执行,所以这里不能在类定义期引用顶层的
// `EventEmitter`(那时还没初始化,报 Cannot access '__vi_import_0__')。用动态
// import 在工厂内部拿。
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events');
  class HarnessWebSocket extends EventEmitter {
    readonly OPEN = 1;
    readyState = 1;

    constructor(url: string) {
      super();
      daemon.urls.push(url);
      daemon.sockets.push(this as never);
      queueMicrotask(() => this.emit('open'));
    }

    send(data: unknown, cb?: (err?: Error) => void): void {
      cb?.();
      const line = Buffer.isBuffer(data) ? data.toString('utf8') : String(data);
      for (const raw of line.split('\n')) {
        if (!raw.trim()) continue;
        const msg = JSON.parse(raw) as {
          type: string;
          id: number;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.type !== 'request' || !msg.method) continue;
        daemon.requests.push({ method: msg.method, params: msg.params ?? {} });
        let result: unknown = {};
        let error: { code: string; message: string } | null = null;
        if (msg.method === daemon.failMethod) {
          error = { code: 'SDK_ERROR', message: `${msg.method} failed` };
        } else if (msg.method === METHODS.CALLBACK_ATTACH) {
          result = daemon.callbackEnv ? { env: daemon.callbackEnv } : {};
        } else if (msg.method === METHODS.PROTOCOL_HELLO) {
          result = { protocolVersion: PROTOCOL_VERSION, managerVersion: 'test' };
        } else if (msg.method === METHODS.SESSION_LIST) {
          result = {
            sessions: [
              {
                sessionId: 'sess-1',
                alive: daemon.alive,
                lastSeq: 3,
              },
            ],
          };
        } else if (msg.method === METHODS.SESSION_KILL) {
          if (daemon.killError) {
            error = { code: 'SDK_ERROR', message: daemon.killError };
          } else if (!daemon.stayAliveAfterKill) {
            daemon.alive = false;
          }
        } else if (msg.method === METHODS.SESSION_ATTACH) {
          result = { sessionId: 'sess-1', currentSeq: 3, alive: true, replayLossy: false };
        }
        const response = error
          ? { type: 'response', id: msg.id, error }
          : { type: 'response', id: msg.id, result };
        queueMicrotask(() => this.emit('message', Buffer.from(JSON.stringify(response) + '\n')));
      }
    }

    close(): void {}

    terminate = vi.fn();
  }
  return { WebSocket: HarnessWebSocket };
});

vi.mock('../store.js', () => ({
  readAwbSessionCredentials: () => ({
    nodeUrl: 'http://node.example',
    nodeAccessToken: 'token-1',
    nodeId: 'node-1',
    operator: 'alice',
  }),
}));

vi.mock('../controlPlane.js', () => ({
  refreshAwbSession: vi.fn(async () => undefined),
}));

class FakeWebSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = this.OPEN;

  send(_data: unknown, callback?: (err?: Error) => void): void {
    callback?.();
  }

  close(): void {}

  terminate = vi.fn();
}

describe('wsToDuplex', () => {
  it('turns a 4410 close reason into the stream error', async () => {
    const ws = new FakeWebSocket();
    const stream = wsToDuplex(ws);
    const error = new Promise<Error>((resolve) => stream.once('error', resolve));

    ws.emit('close', 4410, Buffer.from('cc-mgr daemon failed to start'));

    await expect(error).resolves.toMatchObject({ message: 'cc-mgr daemon failed to start' });
  });

  it('keeps old servers with an empty close reason compatible', async () => {
    const ws = new FakeWebSocket();
    const stream = wsToDuplex(ws);
    const close = new Promise<void>((resolve) => stream.once('close', resolve));

    ws.emit('close', 4410, Buffer.alloc(0));

    await close;
    expect(stream.errored).toBeNull();
  });

  it('a write failing after the RPC client let go does not crash the process', async () => {
    // ws 在连接关闭时回给压缩中写入的错误；此时流上已没有 RpcClient 的 error 监听。
    const ws = new FakeWebSocket();
    ws.send = (_data, callback) => {
      setImmediate(() => callback?.(new Error('The socket was closed while data was being compressed')));
    };
    const stream = wsToDuplex(ws);
    const close = new Promise<void>((resolve) => stream.once('close', resolve));

    stream.write(Buffer.from('{}\n'));

    await close;
    expect(stream.errored?.message).toBe('The socket was closed while data was being compressed');
  });
});

describe('isAwbCcMgrUnauthorizedPayload', () => {
  it('recognizes the node 4401 kick JSON', () => {
    expect(
      isAwbCcMgrUnauthorizedPayload('{"error":"unauthorized","code":"auth_required"}'),
    ).toBe(true);
    expect(isAwbCcMgrUnauthorizedPayload(Buffer.from('{"code":"auth_required"}'))).toBe(true);
    expect(isAwbCcMgrUnauthorizedPayload('{"type":"response","id":1}')).toBe(false);
  });
});

describe('waitForAwbCcMgrPostOpen', () => {
  it('treats an immediate auth_required message as unauthorized', async () => {
    const ws = new FakeWebSocket();
    const pending = waitForAwbCcMgrPostOpen(ws, { settleMs: 50 });
    ws.emit('message', '{"error":"unauthorized","code":"auth_required"}');
    await expect(pending).resolves.toEqual({ kind: 'unauthorized' });
  });

  it('treats close 4401 as unauthorized', async () => {
    const ws = new FakeWebSocket();
    const pending = waitForAwbCcMgrPostOpen(ws, { settleMs: 50 });
    ws.emit('close', 4401, Buffer.from(''));
    await expect(pending).resolves.toEqual({ kind: 'unauthorized' });
  });

  it('is ready when the socket stays open', async () => {
    const ws = new FakeWebSocket();
    await expect(waitForAwbCcMgrPostOpen(ws, { settleMs: 20 })).resolves.toEqual({ kind: 'ready' });
  });

  it('still sees 4401 when the kick happens before settle starts', async () => {
    const ws = new FakeWebSocket();
    const watch = watchAwbCcMgrAuthKick(ws);
    ws.emit('close', 4401, Buffer.from(''));
    await expect(watch.settle(20)).resolves.toEqual({ kind: 'unauthorized' });
  });
});

/* ─────────────────── start-vs-attach 判定 (forceFreshQuery) ─────────────────── */

const openOpts = () => ({
  sessionId: 'sess-1',
  startParams: { cwd: '/data/operators/alice/workspaces/myws' } as never,
  claudeBinaryPath: '/usr/local/bin/claude',
});

const methodsSeen = (): string[] => daemon.requests.map((r) => r.method);

beforeEach(() => {
  daemon.requests = [];
  daemon.alive = true;
  daemon.stayAliveAfterKill = false;
  daemon.killError = null;
  daemon.failMethod = null;
  daemon.callbackEnv = null;
  daemon.sockets = [];
  daemon.urls = [];
});

const terminated = (index: number): boolean =>
  (daemon.sockets[index]?.terminate.mock.calls.length ?? 0) > 0;

describe('openAwbCcManagerSession forced fresh start', () => {
  it('forceFreshQuery + alive session: kill 后再 start, 绝不 attach', async () => {
    // rewind 重建的核心回归:旧 query 的 close 是异步的, daemon 上可能还是
    // alive。此时 attach 会丢 resumeSessionAt / forkSession, 且旧流随后退出把
    // 新 attach 的流切断 → [REMOTE_DAEMON_CLOSED]。必须 kill + 等死 + start。
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    const onSessionResolved = vi.fn();
    const handle = await openAwbCcManagerSession({ ...openOpts(), forceFreshQuery: true, onSessionResolved });
    expect(onSessionResolved).toHaveBeenCalledWith(false);

    const seen = methodsSeen();
    expect(seen).toContain(METHODS.SESSION_KILL);
    expect(seen).toContain(METHODS.QUERY_START);
    expect(seen).not.toContain(METHODS.SESSION_ATTACH);
    // kill 必须排在 start 之前;kill 之后还要 list 确认已死。
    expect(seen.indexOf(METHODS.SESSION_KILL)).toBeLessThan(seen.indexOf(METHODS.QUERY_START));
    expect(seen.filter((m) => m === METHODS.SESSION_LIST).length).toBeGreaterThanOrEqual(2);
    await handle.dispose();
  });

  it('不带 forceFreshQuery:alive session 仍走 attach (app 重启接回活着的会话)', async () => {
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    const onSessionResolved = vi.fn();
    const handle = await openAwbCcManagerSession({ ...openOpts(), onSessionResolved });
    expect(onSessionResolved).toHaveBeenCalledWith(true);

    const seen = methodsSeen();
    expect(seen).toContain(METHODS.SESSION_ATTACH);
    expect(seen).not.toContain(METHODS.SESSION_KILL);
    expect(seen).not.toContain(METHODS.QUERY_START);
    await handle.dispose();
  });

  it('session 已 dead:不需要 kill, 直接 start', async () => {
    daemon.alive = false;
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    const handle = await openAwbCcManagerSession({ ...openOpts(), forceFreshQuery: true });

    const seen = methodsSeen();
    // dead 条目的清理 kill 允许发,但绝不能 attach。
    expect(seen).toContain(METHODS.QUERY_START);
    expect(seen).not.toContain(METHODS.SESSION_ATTACH);
    await handle.dispose();
  });

  it('kill 后仍在预算内 alive:抛错, 不降级 attach (attach 到 kill-pending 会吞消息)', async () => {
    // 注入极小的等待预算,确定性走到超时分支 —— 不依赖 fake timers(与 RPC
    // 自身的 timeout / 微任务响应交互太脆)。断言两件事:必须抛错,且绝不 attach。
    daemon.stayAliveAfterKill = true;
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    await expect(
      openAwbCcManagerSession({
        ...openOpts(),
        forceFreshQuery: true,
        forceFreshKillWaitMs: 50,
      }),
    ).rejects.toThrow(/still alive .* after kill/);
    expect(methodsSeen()).not.toContain(METHODS.SESSION_ATTACH);
    expect(methodsSeen()).not.toContain(METHODS.QUERY_START);
    expect(terminated(0)).toBe(true);
  });
});

/* ─────────────────────── 打开失败时收掉桥 ─────────────────────── */

describe('openAwbCcManagerSession releases the bridge when opening fails', () => {
  it('session/list 失败:收掉桥', async () => {
    daemon.failMethod = METHODS.SESSION_LIST;
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    await expect(openAwbCcManagerSession(openOpts())).rejects.toThrow(/session\/list failed/);
    expect(daemon.sockets).toHaveLength(1);
    expect(terminated(0)).toBe(true);
  });

  it('query/start 失败:收掉桥,之后也不重连', async () => {
    daemon.alive = false;
    daemon.failMethod = METHODS.QUERY_START;
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    await expect(openAwbCcManagerSession(openOpts())).rejects.toThrow(/query\/start failed/);
    expect(terminated(0)).toBe(true);
    // 重连退避首项 1s:半建的 RemoteQuery 若还挂着断线回调,这时会再开一条桥去 attach。
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(daemon.sockets).toHaveLength(1);
    expect(methodsSeen()).not.toContain(METHODS.SESSION_ATTACH);
  });
});

describe('openAwbCcCallbackBridge releases bridges whose attach failed', () => {
  const callbackOpts = () => ({
    sessionId: 'sess-1',
    onIssueSubmit: vi.fn(),
    onMcpProxy: vi.fn(),
    onMcpStream: vi.fn(),
  });

  it('首次 attach 失败:收掉这条桥再抛', async () => {
    const { openAwbCcCallbackBridge } = await import('../ccBridge.js');
    await expect(openAwbCcCallbackBridge(callbackOpts() as never)).rejects.toThrow(/env/);
    expect(daemon.sockets).toHaveLength(1);
    expect(terminated(0)).toBe(true);
  });

  it('重连时 attach 失败:收掉那一次新开的桥', async () => {
    daemon.callbackEnv = { [KWORK_HELPER_SOCK_ENV]: '/tmp/cc-mgr.sock' };
    const { openAwbCcCallbackBridge } = await import('../ccBridge.js');
    const handle = await openAwbCcCallbackBridge(callbackOpts() as never);

    try {
      daemon.callbackEnv = null;
      daemon.sockets[0]!.emit('close', 1006, Buffer.alloc(0));
      await vi.waitFor(() => {
        expect(daemon.sockets).toHaveLength(2);
        expect(terminated(1)).toBe(true);
      }, { timeout: 4000 });
    } finally {
      handle.dispose();
    }
  });

  it('回连带 role=callback,首连和重连都一样;Claude 的桥不带', async () => {
    daemon.callbackEnv = { [KWORK_HELPER_SOCK_ENV]: '/tmp/cc-mgr.sock' };
    const { openAwbCcCallbackBridge, openAwbCcBridge } = await import('../ccBridge.js');
    const handle = await openAwbCcCallbackBridge(callbackOpts() as never);
    try {
      daemon.sockets[0]!.emit('close', 1006, Buffer.alloc(0));
      await vi.waitFor(() => {
        expect(methodsSeen().filter((method) => method === METHODS.CALLBACK_ATTACH)).toHaveLength(2);
      }, { timeout: 4000 });
    } finally {
      handle.dispose();
    }
    await (await openAwbCcBridge()).dispose();

    expect(daemon.urls).toEqual([
      'ws://node.example/cc-mgr?role=callback',
      'ws://node.example/cc-mgr?role=callback',
      'ws://node.example/cc-mgr',
    ]);
  });

  it('节点长时间起不来也不放弃,恢复后接回并停止重试', async () => {
    const env = { [KWORK_HELPER_SOCK_ENV]: '/tmp/cc-mgr.sock' };
    daemon.callbackEnv = env;
    const { openAwbCcCallbackBridge } = await import('../ccBridge.js');
    const handle = await openAwbCcCallbackBridge(callbackOpts() as never);

    // openAwbCcBridge 里有动态 import,光推假时钟等不到它,每步让出一次真实事件循环。
    const advance = async (ms: number): Promise<void> => {
      for (let elapsed = 0; elapsed < ms; elapsed += 500) {
        await vi.advanceTimersByTimeAsync(500);
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      daemon.callbackEnv = null;
      daemon.sockets[0]!.emit('close', 1006, Buffer.alloc(0));
      await advance(5 * 60_000);
      expect(daemon.sockets.length).toBeGreaterThan(6);

      daemon.callbackEnv = env;
      await advance(30_000);
      const reconnected = daemon.sockets.length;
      await advance(60_000);
      // 快照时可能还有一次已发起、尚未落地的尝试(动态 import 走真实事件循环);
      // 若恢复后仍在重试,退避上限 15s 下 60s 内会多出不止一个连接。
      expect(daemon.sockets.length).toBeLessThanOrEqual(reconnected + 1);
    } finally {
      vi.useRealTimers();
      handle.dispose();
    }
  });
});

/* ─────────────── 调用方 Object.assign 包裹后 close 仍真正执行 ─────────────── */

describe('openAwbCcManagerSession close 不自我递归', () => {
  /**
   * 复刻上层两个真实调用点(awb-cc.ts / maker-host/index.ts):它们拿返回值后立刻
   * `Object.assign(remoteQuery, { close: 收传输的闭包 })`,好让 maker-core 只调
   * Query.close() 就把整条传输收掉。若 session 层内部的 dispose 回读
   * `remoteQuery.close()`,就变成 close → dispose → close 自己咬自己。
   */
  const wrapLikeCallers = (handle: {
    remoteQuery: { close: () => Promise<void> };
    dispose: () => Promise<void>;
  }) => {
    let wrapperCalls = 0;
    const originalDispose = handle.dispose;
    Object.assign(handle.remoteQuery, {
      close: async () => {
        wrapperCalls += 1;
        return originalDispose();
      },
    });
    return {
      invoke: () => handle.remoteQuery.close(),
      wrapperCalls: () => wrapperCalls,
    };
  };

  it('close 恰好走一次并真的发出 query/close(不是爆栈后静默跳过)', async () => {
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    const handle = await openAwbCcManagerSession(openOpts());
    daemon.requests = [];

    const wrapped = wrapLikeCallers(handle as never);
    await wrapped.invoke();

    // 递归版本会一路爆栈:每一层都被 dispose 的 try/catch 吞掉,一次 query/close
    // 都发不出去,而每一层还会再调一次 transport.dispose()。次数就是判据。
    expect(wrapped.wrapperCalls()).toBe(1);
    expect(daemon.requests.filter((r) => r.method === METHODS.QUERY_CLOSE)).toHaveLength(1);
  });

  it('close 之后不再冒出多余重连(session/attach 不再出现)', async () => {
    // 递归版本里 close 爆栈 → unsubscribe 没跑 → transport.dispose() 触发的
    // fireClose 仍会落到 RemoteQuery 的断线重连上;退避数组首项 1000ms,所以 1s 后
    // 会对同一个 sessionId 做 session/attach,把刚重建的新 query 顶掉 → 用户看到
    // [REMOTE_DAEMON_CLOSED]。修好后 close 已退订,这段重连根本不该发生。
    const { openAwbCcManagerSession } = await import('../ccBridge.js');
    const handle = await openAwbCcManagerSession(openOpts());
    daemon.requests = [];

    const wrapped = wrapLikeCallers(handle as never);
    await wrapped.invoke();
    await new Promise((resolve) => setTimeout(resolve, 1400));

    expect(daemon.requests.filter((r) => r.method === METHODS.SESSION_ATTACH)).toHaveLength(0);
    expect(daemon.requests.filter((r) => r.method === METHODS.QUERY_START)).toHaveLength(0);
  });
});

