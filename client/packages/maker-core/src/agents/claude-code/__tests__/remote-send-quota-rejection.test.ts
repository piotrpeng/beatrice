/**
 * 远端 cc 会话里 Server 额度闸拒了 query/send:转发循环关掉 RemoteQuery 后,事件循环
 * 要把额度提示作为终态错误报给用户,而不是走 remote_daemon_closed——后者在界面上
 * 是静默的,用户只看到消息发出去没反应(2026-10-15 实报)。
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn(), forkSession: vi.fn() }));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
function createLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createDeps(overrides: Partial<AgentDeps> = {}): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };
  return {
    auth,
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createLogger(),
    ...overrides,
  };
}

function createControlledStream() {
  const items: unknown[] = [];
  let waiter: {
    resolve: (value: IteratorResult<unknown>) => void;
    reject: (error: unknown) => void;
  } | null = null;
  let failure: unknown;
  let ended = false;
  const pump = (): void => {
    if (!waiter) return;
    const current = waiter;
    if (items.length > 0) {
      waiter = null;
      current.resolve({ done: false, value: items.shift() });
    } else if (failure !== undefined) {
      waiter = null;
      current.reject(failure);
    } else if (ended) {
      waiter = null;
      current.resolve({ done: true, value: undefined });
    }
  };
  return {
    emit(value: unknown): void {
      items.push(value);
      pump();
    },
    fail(error: unknown): void {
      failure = error;
      pump();
    },
    end(): void {
      ended = true;
      pump();
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve, reject) => {
            waiter = { resolve, reject };
            pump();
          }),
      };
    },
  };
}

function createFakeQuery(stream: ReturnType<typeof createControlledStream>) {
  return {
    [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](),
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {
      stream.end();
    }),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}


afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function startRemoteSession(sendError: Error) {
  const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-quota-rejection-'));
  tempDirs.push(workingDir);
  const stream = createControlledStream();
  const query = { ...createFakeQuery(stream), send: vi.fn(async () => { throw sendError; }) };
  const agent = new ClaudeCodeAgent(
    createDeps({
      runtimeConfig: { remoteEndpoint: 'https://gateway.example' },
      remoteCcQueryFactory: vi.fn(async () => query as never),
    }),
  );
  const handle = await agent.startSession({
    sessionId: 'remote-quota-session',
    remoteHostId: 'awb',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
  });
  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const event of handle.events()) events.push(event);
  })();
  await handle.send({ type: 'user', content: 'hello' });
  await vi.waitFor(() => expect(events.some((event) => event.type === 'done')).toBe(true));
  return { events, collected };
}

describe('Claude remote send rejected by token quota', () => {
  it('额度拒发 → 终态错误带额度信封和 Server 的提示,不是静默的 remote_daemon_closed', async () => {
    const hint = '本档 token 额度已用完（403 / 400），19:39 重置，请等待额度重置或联系管理员调整上限';
    const { events, collected } = await startRemoteSession(new Error(`RpcClientError: [QUOTA_EXCEEDED] ${hint}`));
    await collected;

    const errors = events.filter((event) => event.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.data).toMatchObject({
      message: `[QUOTA_EXCEEDED] ${hint}`,
      reason: 'quota_exceeded',
      isTerminal: true,
    });
    const done = events.filter((event) => event.type === 'done');
    expect(done).toHaveLength(1);
    expect(done[0]?.data).toMatchObject({ reason: 'quota_exceeded' });
  });

  it('其他发送失败照旧走 remote_daemon_closed', async () => {
    const { events, collected } = await startRemoteSession(new Error('RemoteQuery is closed'));
    await collected;

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({ reason: 'remote_daemon_closed' });
  });
});

async function startRemoteSessionWithOpenStream() {
  const workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-daemon-closed-'));
  tempDirs.push(workingDir);
  const stream = createControlledStream();
  const query = { ...createFakeQuery(stream), send: vi.fn(async () => {}) };
  const agent = new ClaudeCodeAgent(
    createDeps({
      runtimeConfig: { remoteEndpoint: 'https://gateway.example' },
      remoteCcQueryFactory: vi.fn(async () => query as never),
    }),
  );
  const handle = await agent.startSession({
    sessionId: 'remote-daemon-closed-session',
    remoteHostId: 'awb',
    model: 'claude-opus-4-6',
    workingDir,
    permissionMode: 'acceptEdits',
  });
  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const event of handle.events()) events.push(event);
  })();
  return { handle, stream, events, collected };
}

describe('Claude remote 事件流被节点断开', () => {
  it('空闲时被回收 → 不补 error/done,避免闲置会话被当成刚回复完而顶到侧栏最上面', async () => {
    const { handle, stream, events, collected } = await startRemoteSessionWithOpenStream();
    await handle.send({ type: 'user', content: 'hello' });
    stream.emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's', duration_ms: 1, num_turns: 1 });
    await vi.waitFor(() => expect(events.some((event) => event.type === 'done')).toBe(true));
    const doneBefore = events.filter((event) => event.type === 'done').length;

    stream.end();
    await collected;

    expect(events.filter((event) => event.type === 'done')).toHaveLength(doneBefore);
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('turn 进行中被断开 → 照旧补 remote_daemon_closed 的 error 和 done', async () => {
    const { handle, stream, events, collected } = await startRemoteSessionWithOpenStream();
    await handle.send({ type: 'user', content: 'hello' });

    stream.end();
    await collected;

    expect(events.find((event) => event.type === 'error')?.data).toMatchObject({ reason: 'remote_daemon_closed' });
    expect(events.find((event) => event.type === 'done')?.data).toMatchObject({ reason: 'remote_daemon_closed' });
  });
});
