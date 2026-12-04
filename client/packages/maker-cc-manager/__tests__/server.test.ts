/**
 * Server smoke tests: hello handshake + unknown method + initialized gate.
 *
 * Uses an in-memory pair of net.Socket via net.createServer + net.connect to a
 * Unix socket in OS temp dir. Skipped if the platform can't create unix sockets
 * (rare; Windows since build 17063 supports them).
 */
// Modified by the Kwork project.

import * as net from 'node:net';
import * as path from 'node:path';
import * as os from 'node:os';
import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RpcClient, RpcClientError } from '../src/client.js';
import { createLevelGatedLogger, ManagerServer, resolveManagerLogLevel } from '../src/server.js';
import { MIN_COMPATIBLE_PROTOCOL_VERSION, PROTOCOL_VERSION } from '../src/protocol.js';

interface Ctx {
  server: ManagerServer;
  socketPath: string;
  socket: net.Socket;
  client: RpcClient;
}

let ctx: Ctx | null = null;

/**
 * Cross-platform IPC path:
 *   - posix: unix socket file under os.tmpdir()
 *   - win32: named pipe under \\.\pipe\ (unix sockets in tmpdir get EACCES)
 *
 * Node's net.createServer.listen() accepts both formats transparently.
 */
function makeIpcPath(): string {
  const uniq = `cc-mgr-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${uniq}`;
  }
  return path.join(os.tmpdir(), `${uniq}.sock`);
}

beforeEach(async () => {
  const socketPath = makeIpcPath();
  const server = new ManagerServer({
    socketPath,
    managerVersion: 'test-0.0.0',
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  await server.start();
  const socket = net.connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const client = new RpcClient(socket);
  ctx = { server, socketPath, socket, client };
});

afterEach(async () => {
  if (!ctx) return;
  ctx.client.dispose();
  ctx.socket.destroy();
  await ctx.server.stop();
  ctx = null;
});

describe('ManagerServer Phase 1 skeleton', () => {
  it('keeps untimed server interactions pending until the client responds or disconnects', async () => {
    let attached: Parameters<Parameters<ManagerServer['setHandler']>[1]>[1] | undefined;
    ctx!.server.setHandler('test/attach', (_params, client) => {
      attached = client;
      return {};
    });
    await ctx!.client.hello();
    await ctx!.client.request('test/attach', {});
    let answer: ((value: Record<string, unknown>) => void) | undefined;
    ctx!.client.setRequestHandler('approval/request', async () => await new Promise((resolve) => {
      answer = resolve;
    }));
    let settled = false;
    const pending = ctx!.server.sendRequest(attached!, 'approval/request', {}, { timeoutMs: 0 });
    void pending.then(() => { settled = true; });
    for (let i = 0; !answer && i < 100; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(answer).toBeDefined();
    expect(settled).toBe(false);
    answer!({ kind: 'ask_user_question', answers: { question: 'answer' } });
    await expect(pending).resolves.toMatchObject({ answers: { question: 'answer' } });

    const disconnected = ctx!.server.sendRequest(attached!, 'approval/request', {}, { timeoutMs: 0 });
    const rejected = expect(disconnected).rejects.toThrow(/disconnect|closed/i);
    ctx!.socket.destroy();
    await rejected;
  });

  it('returns hello response with server version', async () => {
    const res = await ctx!.client.hello();
    expect(res.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(res.managerVersion).toBe('test-0.0.0');
  });

  it('rejects a protocol version outside the compatible range', async () => {
    await expect(
      ctx!.client.request('protocol/hello', { protocolVersion: 999 }),
    ).rejects.toBeInstanceOf(RpcClientError);
    try {
      await ctx!.client.request('protocol/hello', { protocolVersion: 999 });
    } catch (err) {
      expect((err as RpcClientError).rpcError.code).toBe('INVALID_PROTOCOL_VERSION');
    }
  });

  // 执行节点镜像与桌面应用的升级节奏不同步:旧桌面短暂连到刚重建的新节点、或
  // 新桌面短暂连到还没重建的旧节点,都不能直接起不来(手册「已知的坑」
  // 17c9604c2)。MIN_COMPATIBLE_PROTOCOL_VERSION..PROTOCOL_VERSION 闭区间内的
  // 任何版本都该被接受。
  it('accepts every protocol version in the compatible range', async () => {
    for (let v = MIN_COMPATIBLE_PROTOCOL_VERSION; v <= PROTOCOL_VERSION; v += 1) {
      const res = await ctx!.client.request('protocol/hello', { protocolVersion: v });
      expect(res).toMatchObject({ protocolVersion: PROTOCOL_VERSION });
    }
  });

  it('rejects a protocol version just below the compatible range', async () => {
    try {
      await ctx!.client.request(
        'protocol/hello',
        { protocolVersion: MIN_COMPATIBLE_PROTOCOL_VERSION - 1 },
      );
      throw new Error('expected rejection');
    } catch (err) {
      expect((err as RpcClientError).rpcError.code).toBe('INVALID_PROTOCOL_VERSION');
    }
  });

  it('returns NOT_INITIALIZED for any method before hello', async () => {
    try {
      await ctx!.client.request('query/start', { sessionId: 'x' });
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcError.code).toBe('NOT_INITIALIZED');
    }
  });

  it('returns UNKNOWN_METHOD for an unregistered method (after hello)', async () => {
    await ctx!.client.hello();
    try {
      await ctx!.client.request('totally/made-up', {});
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcError.code).toBe('UNKNOWN_METHOD');
    }
  });

  it('honors setHandler for custom methods', async () => {
    ctx!.server.setHandler('echo/test', async (params) => ({ echoed: params }));
    await ctx!.client.hello();
    const result = await ctx!.client.request<{ echoed: unknown }>('echo/test', { hello: 'world' });
    expect(result.echoed).toEqual({ hello: 'world' });
  });
});

describe('RpcClient stream failures', () => {
  it('rejects pending requests with the original stream error', async () => {
    const stream = new Duplex({
      read() {},
      write(_chunk, _encoding, callback) {
        callback();
      },
    });
    const client = new RpcClient(stream);
    const pending = client.request('query/start', { sessionId: 'x' });
    const streamError = new Error('cc-mgr daemon failed to start');

    stream.destroy(streamError);

    await expect(pending).rejects.toBe(streamError);
    client.dispose();
  });
});

describe('daemon 日志级别闸', () => {
  it('默认只放行 info 及以上，连接/断开那类 debug 不落盘', () => {
    const written: string[] = [];
    const sink = {
      debug: (m: string) => written.push(`debug:${m}`),
      info: (m: string) => written.push(`info:${m}`),
      warn: (m: string) => written.push(`warn:${m}`),
      error: (m: string) => written.push(`error:${m}`),
    };
    const gated = createLevelGatedLogger(sink, resolveManagerLogLevel(undefined));

    // 生产里这两条正是把 daemon 日志淹掉的元凶：每次探活一对。
    gated.debug('client connected', { totalClients: 1 });
    gated.debug('client disconnected', { totalClients: 0 });
    gated.info('manager started', { socketPath: '/tmp/x.sock' });

    expect(written).toEqual(['info:manager started']);
  });

  it('CC_MGR_LOG_LEVEL=debug 时 debug 全放行', () => {
    const written: string[] = [];
    const sink = {
      debug: (m: string) => written.push(`debug:${m}`),
      info: (m: string) => written.push(`info:${m}`),
      warn: (m: string) => written.push(`warn:${m}`),
      error: (m: string) => written.push(`error:${m}`),
    };
    const gated = createLevelGatedLogger(sink, resolveManagerLogLevel('debug'));

    gated.debug('client connected');
    gated.info('manager started');

    expect(written).toEqual(['debug:client connected', 'info:manager started']);
  });

  it('未知/空白级别退回 info，不静默放行 debug', () => {
    expect(resolveManagerLogLevel('verbose')).toBe('info');
    expect(resolveManagerLogLevel('  ')).toBe('info');
    expect(resolveManagerLogLevel(undefined)).toBe('info');
    expect(resolveManagerLogLevel(' WARN ')).toBe('warn');
  });

  it('warn 档丢掉 info 与 debug，保留 warn/error', () => {
    const written: string[] = [];
    const sink = {
      debug: () => written.push('debug'),
      info: () => written.push('info'),
      warn: () => written.push('warn'),
      error: () => written.push('error'),
    };
    const gated = createLevelGatedLogger(sink, 'warn');

    gated.debug('a');
    gated.info('b');
    gated.warn('c');
    gated.error('d');

    expect(written).toEqual(['warn', 'error']);
  });
});
