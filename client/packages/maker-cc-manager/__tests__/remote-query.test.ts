/**
 * End-to-end test: spin up a real ManagerServer + fake SDK + connect via
 * RpcClient + drive RemoteQuery exactly as ClaudeCodeAgent would in production.
 *
 * Verifies the "fake Query" actually fulfils the Query-like interface:
 *   - AsyncIterable yields SDK events in arrival order
 *   - send() pushes user messages and triggers echo events
 *   - setModel / interrupt / etc. resolve
 *   - close() ends iteration cleanly
 *   - SESSION_CLOSED notification ends iteration too (manager-side close)
 */
// Modified by the Kwork project.

import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RpcClient } from '../src/client.js';
import { ManagerServer } from '../src/server.js';
import { SessionRegistry, type SdkQueryFactory, type SdkQueryLike } from '../src/session-registry.js';
import { wireSdkHandlers } from '../src/sdk-handlers.js';
import { createRemoteQuery, type RemoteQuery } from '../src/remote-query.js';
import { SERVER_METHODS, type ApprovalRequestResult } from '../src/protocol.js';

interface Ctx {
  server: ManagerServer;
  registry: SessionRegistry;
  socketPath: string;
  socket: net.Socket;
  client: RpcClient;
}

let ctx: Ctx | null = null;

function makeIpcPath(): string {
  const uniq = `cc-mgr-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${uniq}`;
  }
  return path.join(os.tmpdir(), `${uniq}.sock`);
}

/** 记录 daemon 侧 SDK stopTask 被调到的 taskId(round-trip 断言用)。 */
const stopTaskCalls: string[] = [];
const rewindCalls: Array<{ userUuid: string; dryRun: boolean }> = [];

function buildFakeFactory(): SdkQueryFactory {
  return (opts): SdkQueryLike => {
    async function* gen(): AsyncGenerator<unknown> {
      yield {
        type: 'system',
        subtype: 'init',
        session_id: 'sdk-uuid-x',
        cwd: opts.cwd,
        model: opts.model,
        permissionMode: opts.permissionMode,
      };
      for await (const userMsg of opts.inputStream) {
        yield {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `echo: ${JSON.stringify(userMsg)}` }] },
        };
        yield { type: 'result', subtype: 'success' };
        const backgroundEvents = (userMsg as { backgroundEvents?: number }).backgroundEvents ?? 0;
        for (let index = 0; index < backgroundEvents; index += 1) {
          yield { type: 'system', subtype: 'task_progress', task_id: 'test-background', index };
        }
      }
    }
    const g = gen();
    return {
      [Symbol.asyncIterator]: () => g,
      async interrupt() {},
      async setModel() {},
      async setPermissionMode() {},
      async applyFlagSettings() {},
      async stopTask(taskId: string) {
        stopTaskCalls.push(taskId);
      },
      async rewindFiles(userUuid: string, rewindOpts?: { dryRun?: boolean }) {
        rewindCalls.push({ userUuid, dryRun: rewindOpts?.dryRun === true });
        return {
          canRewind: true,
          filesChanged: ['src/a.ts'],
          insertions: 2,
          deletions: 1,
        };
      },
      async getContextUsage() {
        return {
          categories: [{ name: 'Messages', tokens: 42, color: 'inactive' }],
          totalTokens: 42,
          maxTokens: 200000,
          rawMaxTokens: 200000,
          percentage: 1,
          gridRows: [],
          model: opts.model,
          memoryFiles: [],
          mcpTools: [],
          agents: [],
          isAutoCompactEnabled: true,
          apiUsage: null,
        };
      },
    };
  };
}

beforeEach(async () => {
  stopTaskCalls.length = 0;
  rewindCalls.length = 0;
  const socketPath = makeIpcPath();
  const registry = new SessionRegistry({ sdkQueryFactory: buildFakeFactory() });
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
  wireSdkHandlers(server, registry);
  await server.start();
  const socket = net.connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const client = new RpcClient(socket);
  await client.hello();
  ctx = { server, registry, socketPath, socket, client };
});

afterEach(async () => {
  if (!ctx) return;
  ctx.client.dispose();
  ctx.socket.destroy();
  await ctx.server.stop();
  ctx = null;
});

describe('RemoteQuery', () => {
  it('caches confirmed SDK modes through start, controls, attach and close', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client, sessionId: 's-mode',
      startParams: { cwd: '/w', model: 'm', env: {}, permissionMode: 'plan' },
    });
    await collect(remote, 1);
    expect(remote.getExecutionPlanMode()).toBe(true);
    await remote.setPermissionMode('default', 'ask');
    expect(remote.getExecutionPlanMode()).toBe(false);
    await remote.detach();
    expect(remote.getExecutionPlanMode()).toBeNull();
    const socket = net.connect(ctx!.socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    const client = new RpcClient(socket);
    await client.hello();
    try {
      const attached = await createRemoteQuery({ client, sessionId: 's-mode', attach: {} });
      expect(attached.getExecutionPlanMode()).toBe(false);
      await attached.setPermissionMode('plan');
      expect(attached.getExecutionPlanMode()).toBe(true);
      await attached.close();
      expect(attached.getExecutionPlanMode()).toBeNull();
    } finally {
      client.dispose();
      socket.destroy();
    }
  });

  it.each([false, true])('handles permission control during pending plan approval without RPC deadlock (reject=%s)', async (reject) => {
    let approvalPending = false;
    const control = vi.fn(async () => {
      expect(approvalPending).toBe(true);
      if (reject) throw new Error('SDK mode rejected');
    });
    const registry = new SessionRegistry({
      sdkQueryFactory: (opts) => {
        const base = buildFakeFactory()(opts);
        return {
          ...base,
          setPermissionMode: control,
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'sdk-plan', permissionMode: 'plan' };
            for await (const _ of opts.inputStream) {
              approvalPending = true;
              const decision = await opts.canUseTool!('ExitPlanMode', { plan: 'implement' }, { toolUseID: 'p1' });
              approvalPending = false;
              yield { type: 'result', subtype: 'success', decision };
            }
          },
        };
      },
      onApprovalRequest: async (sessionId, params) => ctx!.server.sendRequest<ApprovalRequestResult>(
        handlers.getAttachedClientCtx(sessionId)!, SERVER_METHODS.APPROVAL_REQUEST, params, { timeoutMs: 1000 },
      ),
    });
    const handlers = wireSdkHandlers(ctx!.server, registry);
    let remote: RemoteQuery;
    ctx!.client.setRequestHandler(SERVER_METHODS.APPROVAL_REQUEST, async () => {
      expect(remote.getExecutionPlanMode()).toBeNull();
      try {
        await remote.setPermissionMode('default', 'auto');
        expect(remote.getExecutionPlanMode()).toBe(false);
        return { kind: 'plan_review', behavior: 'allow' };
      } catch {
        return { kind: 'plan_review', behavior: 'deny', reason: 'restore failed' };
      }
    });
    remote = await createRemoteQuery({
      client: ctx!.client, sessionId: 's-approval', rpcTimeoutMs: 1000,
      startParams: { cwd: '/w', model: 'm', env: {}, permissionMode: 'plan', hostPermissionMode: 'auto' },
    });
    await collect(remote, 1);
    expect(remote.getExecutionPlanMode()).toBe(true);
    await remote.send({ type: 'user', message: 'plan' });
    const events: unknown[] = [];
    await vi.waitFor(async () => {
      expect(registry.get('s-approval').toolGuardTurnActive).toBe(false);
    }, { timeout: 2000 });
    for await (const message of remote) {
      events.push(message);
      if ((message as { type?: string }).type === 'result') break;
    }
    expect(events.at(-1)).toMatchObject({ decision: { behavior: reject ? 'deny' : 'allow' } });
    expect(remote.getExecutionPlanMode()).toBe(reject ? null : false);
    expect(control).toHaveBeenCalledTimes(1);
    await remote.close();
  });

  it('does not infer actual mode from options and ignores stale or other-session events', async () => {
    let notify: (n: { method: string; params: unknown }) => void = () => undefined;
    const client = {
      request: vi.fn(async () => ({ sessionId: 's-unknown', executionPlanMode: null })),
      subscribe(callback: typeof notify) { notify = callback; return () => undefined; },
      subscribeClose: () => () => undefined,
      isClosed: () => false,
    } as unknown as RpcClient;
    const remote = await createRemoteQuery({
      client, sessionId: 's-unknown', startParams: { cwd: '/w', model: 'm', env: {}, permissionMode: 'plan' },
    });
    expect(remote.getExecutionPlanMode()).toBeNull();
    await remote.setPermissionMode('plan');
    // An acknowledgement alone is not a mode observation.
    expect(remote.getExecutionPlanMode()).toBeNull();
    const event = (sessionId: string, seq: number, executionPlanMode: boolean | null) => notify({
      method: 'query/event', params: { sessionId, seq, executionPlanMode, message: { type: 'result' } },
    });
    event('s-unknown', 2, true);
    event('other', 3, false);
    event('s-unknown', 1, false);
    expect(remote.getExecutionPlanMode()).toBe(true);
    event('s-unknown', 3, null);
    expect(remote.getExecutionPlanMode()).toBeNull();
    await remote.close();
  });

  it.each([true, false])('hydrates attach snapshots without letting replay or stale responses overwrite newer evidence (alive=%s)', async (alive) => {
    let notify: (n: { method: string; params: unknown }) => void = () => undefined;
    const client = {
      request: vi.fn(async (method: string) => {
        if (method === 'session/attach') {
          notify({ method: 'query/event', params: {
            sessionId: 's-hydrate', seq: 8, executionPlanMode: true, message: { type: 'result' },
          } });
          return { sessionId: 's-hydrate', currentSeq: 8, alive, replayLossy: false, executionPlanMode: false };
        }
        return { ok: true };
      }),
      subscribe(callback: typeof notify) { notify = callback; return () => undefined; },
      subscribeClose: () => () => undefined,
      isClosed: () => false,
    } as unknown as RpcClient;
    const remote = await createRemoteQuery({ client, sessionId: 's-hydrate', attach: { sinceSeq: 7 } });
    expect(remote.getExecutionPlanMode()).toBe(alive ? false : null);
    notify({ method: 'query/event', params: {
      sessionId: 's-hydrate', seq: 7, executionPlanMode: true, message: { type: 'result' },
    } });
    expect(remote.getExecutionPlanMode()).toBe(alive ? false : null);
    await remote.close();
  });

  it('iterates init message after createRemoteQuery with startParams', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's1',
      startParams: {
        cwd: '/tmp/w',
        model: 'claude-opus-4-7[1m]',
        env: {},
      },
    });
    // Pull events.
    const events = await collect(remote, 1);
    expect(events[0]).toMatchObject({ type: 'system', subtype: 'init' });
    await remote.close();
  });

  it('send() preserves immediate priority through manager into SDK input stream', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's2',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const input = {
      type: 'user',
      message: { role: 'user', content: 'hello now' },
      parent_tool_use_id: null,
      uuid: 'message-uuid',
      priority: 'now',
    };
    await remote.send(input);
    const more = await collectAgent(remote, 2);
    const echoed = JSON.parse(
      ((more[0] as { message: { content: Array<{ text: string }> } }).message.content[0]?.text ?? '')
        .replace(/^echo: /, ''),
    );
    expect(echoed).toEqual(input);
    expect((more[1] as { type: string }).type).toBe('result');
    await remote.close();
  });

  it('setModel / setPermissionMode / applyFlagSettings / interrupt resolve without throwing', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's3',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    await remote.setModel('claude-haiku-4-5-20251001');
    await remote.setPermissionMode('plan');
    await remote.applyFlagSettings({ effortLevel: 'high' });
    await remote.interrupt();
    await remote.close();
  });

  it('stopTask() round-trips taskId through manager into SDK stopTask', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-stop-task',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    await remote.stopTask('task-abc');
    expect(stopTaskCalls).toEqual(['task-abc']);
    await remote.close();
  });

  it('rewindFiles() round-trips through manager into SDK rewindFiles', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-rewind',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const result = await remote.rewindFiles('user-uuid-1', { dryRun: true });
    expect(result).toMatchObject({ canRewind: true, filesChanged: ['src/a.ts'] });
    expect(rewindCalls).toEqual([{ userUuid: 'user-uuid-1', dryRun: true }]);
    await remote.close();
  });

  it('getContextUsage() round-trips through manager into SDK control request', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-context',
      startParams: { cwd: '/w', model: 'm-context', env: {} },
    });
    await collect(remote, 1);
    const usage = await remote.getContextUsage() as { totalTokens: number; model: string };
    expect(usage).toMatchObject({ totalTokens: 42, model: 'm-context' });
    await remote.close();
  });

  it('getContextUsage uses a longer timeout than send/interrupt', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-context-timeout',
      startParams: { cwd: '/w', model: 'm-context', env: {} },
      rpcTimeoutMs: 15_000,
      contextUsageTimeoutMs: 60_000,
    });
    await collect(remote, 1);
    const usage = await remote.getContextUsage() as { totalTokens: number };
    expect(usage.totalTokens).toBe(42);
    await remote.close();
  });

  it('hydrates attach context usage and deduplicates notifications by revision', async () => {
    let onNotification: ((notification: { method: string; params: unknown }) => void) | undefined;
    const request = vi.fn(async (method: string) => {
      if (method === 'session/attach') {
        return {
          sessionId: 's-context-attach',
          currentSeq: 7,
          alive: true,
          replayLossy: false,
          contextUsage: {
            revision: 2,
            observedAfterSeq: 7,
            updatedAt: '2026-08-17T00:00:00.000Z',
            usage: { totalTokens: 42 },
          },
        };
      }
      return { ok: true };
    });
    const fakeClient = {
      request,
      subscribe(callback: typeof onNotification) {
        onNotification = callback;
        return () => undefined;
      },
      subscribeClose() {
        return () => undefined;
      },
      isClosed: () => false,
    } as unknown as RpcClient;

    const remote = await createRemoteQuery({
      client: fakeClient,
      sessionId: 's-context-attach',
      attach: {},
    });
    onNotification?.({
      method: 'query/contextUsage',
      params: {
        sessionId: 's-context-attach',
        contextUsage: {
          revision: 2,
          observedAfterSeq: 7,
          updatedAt: '2026-08-17T00:00:01.000Z',
          usage: { totalTokens: 99 },
        },
      },
    });
    onNotification?.({
      method: 'query/contextUsage',
      params: {
        sessionId: 's-context-attach',
        contextUsage: {
          revision: 1,
          observedAfterSeq: 3,
          updatedAt: '2026-08-17T00:00:02.000Z',
          usage: { totalTokens: 10 },
        },
      },
    });
    onNotification?.({
      method: 'query/contextUsage',
      params: {
        sessionId: 's-context-attach',
        contextUsage: {
          revision: 3,
          observedAfterSeq: 9,
          updatedAt: '2026-08-17T00:00:03.000Z',
          usage: { totalTokens: 50 },
        },
      },
    });

    const frames = await collect(remote, 2);
    expect(frames).toEqual([
      {
        type: 'x-cindy-context-usage',
        data: {
          revision: 2,
          updatedAt: '2026-08-17T00:00:00.000Z',
          usage: { totalTokens: 42 },
        },
      },
      {
        type: 'x-cindy-context-usage',
        data: {
          revision: 3,
          updatedAt: '2026-08-17T00:00:03.000Z',
          usage: { totalTokens: 50 },
        },
      },
    ]);
    await remote.close();
  });

  it('close() ends iterator (consumer for-await sees done)', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's4',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const doneP = drainToDone(remote);
    await remote.close();
    await doneP;
  });

  it('detach() preserves daemon-side session for reattach', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-detach',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const doneP = drainToDone(remote);
    await remote.detach();
    await doneP;

    const list = await ctx!.client.request<{ sessions: Array<{ sessionId: string; alive: boolean }> }>(
      'session/list',
      {},
    );
    expect(list.sessions.find((s) => s.sessionId === 's-detach')).toMatchObject({ alive: true });
  });

  it('close() terminates daemon-side session', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-full-close',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    await remote.close();

    const list = await ctx!.client.request<{ sessions: Array<{ sessionId: string; alive: boolean }> }>(
      'session/list',
      {},
    );
    expect(list.sessions.find((s) => s.sessionId === 's-full-close')).toMatchObject({ alive: false });
  });

  it('manager-side session/kill closes the iterator', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's5',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const doneP = drainToDone(remote);
    await ctx!.client.request('session/kill', { sessionId: 's5' });
    await doneP;
  });

  it('attach mode resumes an existing session (via second client)', async () => {
    // Client A: creates the session (auto-attached as part of query/start).
    await ctx!.client.request('query/start', {
      sessionId: 's-attach',
      cwd: '/w',
      model: 'm',
      env: {},
    });
    // Client B: brand-new RpcClient on a brand-new socket. Attaching from
    // this client replaces client A's attach (single-attach policy).
    const socketB = net.connect(ctx!.socketPath);
    await new Promise<void>((resolve, reject) => {
      socketB.once('connect', () => resolve());
      socketB.once('error', reject);
    });
    const clientB = new RpcClient(socketB);
    await clientB.hello();
    const remote = await createRemoteQuery({
      client: clientB,
      sessionId: 's-attach',
      attach: {},
    });
    // Push a user message and assert we see echo (new events).
    await remote.send({ type: 'user', text: 'after-attach' });
    const events = await collectAgent(remote, 2);
    expect((events[0] as { type: string }).type).toBe('assistant');
    expect((events[1] as { type: string }).type).toBe('result');
    await remote.close();
    clientB.dispose();
    socketB.destroy();
  });

  it('throws when both startParams and attach are provided', async () => {
    await expect(
      createRemoteQuery({
        client: ctx!.client,
        sessionId: 'sx',
        startParams: { cwd: '/w', model: 'm', env: {} },
        attach: {},
      }),
    ).rejects.toThrow(/mutually exclusive/);
  });

  it('throws when neither startParams nor attach is provided', async () => {
    await expect(
      createRemoteQuery({
        client: ctx!.client,
        sessionId: 'sx',
      }),
    ).rejects.toThrow(/must specify either/);
  });

  // U4: daemon-side abrupt death (force-upgrade pkill / SIGKILL / network blip).
  // SESSION_CLOSED notification may not flush; RemoteQuery must still end its
  // iterator on stream close so ClaudeCodeAgent's for-await exits and U2
  // fallback fires (emits error + done → maker session lifecycle cleanup).
  it('iterator ends when underlying RPC stream closes (peer killed)', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-stream-close',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const doneP = drainToDone(remote);
    // Simulate peer death: destroy the socket from underneath. Server-side
    // SESSION_CLOSED would normally also race here, but we're testing the
    // **stream-close** path explicitly.
    ctx!.socket.destroy();
    await doneP;
  });

  // Verifies RpcClient.dispose() also ends the iterator (our own teardown,
  // not peer-driven). Mirrors what cc-manager-client.openCcManagerSession's
  // dispose() does when forceUpgrade soft-closes the cc session.
  /**
   * 跨太平洋 VPN 桥的核心回归:流断掉时不能把这一轮判成会话结束。
   *
   * 旧行为(不传 reopen)由下面 'iterator ends when RpcClient.dispose() runs'
   * 守着;这里守新行为 —— 换一条连接、`sinceSeq` 续上,同一个迭代器不结束,
   * 用户那一轮回复接着出。
   */
  it('reopen: reconnects on stream drop and keeps the same iterator alive', async () => {
    const extraSockets: net.Socket[] = [];
    const dial = async (): Promise<RpcClient> => {
      const socket = net.connect(ctx!.socketPath);
      extraSockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once('connect', () => resolve());
        socket.once('error', reject);
      });
      const client = new RpcClient(socket);
      await client.hello();
      return client;
    };

    const first = await dial();
    let current = first;
    const remote = await createRemoteQuery({
      client: first,
      sessionId: 's-reconnect',
      startParams: { cwd: '/w', model: 'm', env: {} },
      reopen: async () => {
        current = await dial();
        return current;
      },
      rpcTimeoutMs: 5_000,
    });

    // init 事件先落袋 —— 这一步让 lastSeq 有值,重连才有断点可续。
    await collectAgent(remote, 1);
    expect(remote.getExecutionPlanMode()).toBe(false);

    // 拔线:等价于 WebSocket 被 terminate 掉。
    extraSockets[0].destroy();
    await vi.waitFor(() => expect(remote.getExecutionPlanMode()).toBeNull());

    // 退避第一档 1s,给到 10s 余量。
    await vi.waitFor(() => expect(current).not.toBe(first), { timeout: 10_000 });
    await vi.waitFor(() => expect(remote.getExecutionPlanMode()).toBe(false));

    // 续上之后这一轮还能继续走:send 走的是换过的那条连接。
    await remote.send({ type: 'user', message: 'hi' });
    const events = await collectAgent(remote, 2, 10_000);
    expect(JSON.stringify(events)).toContain('echo');

    await remote.close();
    for (const s of extraSockets) s.destroy();
  }, 30_000);

  it('recovers a send whose server accepted it before the reply was lost', async () => {
    const { client, registry, socket, socketPath } = ctx!;
    const extraSockets: net.Socket[] = [];
    let remote: RemoteQuery | undefined;
    try {
      remote = await createRemoteQuery({
        client, sessionId: 's-lost-send-reply',
        startParams: { cwd: '/w', model: 'm', env: {} },
        reopen: async () => {
          const nextSocket = net.connect(socketPath);
          extraSockets.push(nextSocket);
          const next = new RpcClient(nextSocket);
          await next.hello();
          return next;
        },
        rpcTimeoutMs: 5_000,
      });
      const stream = remote[Symbol.asyncIterator]();
      await stream.next();
      const originalSend = registry.sendMessage.bind(registry);
      const send = vi.spyOn(registry, 'sendMessage').mockImplementationOnce((...args) => {
        originalSend(...args);
        socket.destroy();
      });
      await expect(remote.send({ type: 'user', message: 'run once' })).resolves.toBeUndefined();
      expect(await stream.next()).toMatchObject({ value: { type: 'assistant' } });
      expect(await stream.next()).toMatchObject({ value: { type: 'result' } });
      expect(send).toHaveBeenCalledTimes(1);
    } finally {
      await remote?.close();
      for (const next of extraSockets) next.destroy();
    }
  }, 15_000);

  it.each([false, true])('handles a new send on a destroyed socket (stop before reconnect: %s)', async (stop) => {
    const { client, registry, socket, socketPath } = ctx!;
    let reopened: net.Socket | undefined;
    const remote = await createRemoteQuery({
      client, sessionId: 's-send-after-drop',
      startParams: { cwd: '/w', model: 'm', env: {} },
      reopen: async () => {
        reopened = net.connect(socketPath);
        const next = new RpcClient(reopened);
        await next.hello();
        return next;
      },
      rpcTimeoutMs: 5_000,
    });
    try {
      await collectAgent(remote, 1);
      const send = vi.spyOn(registry, 'sendMessage');
      socket.destroy();
      const sending = remote.send({ type: 'user', message: 'send after disconnect' });
      if (stop) {
        await expect(remote.interrupt()).rejects.toThrow('stream closed');
        await sending;
        expect(send).not.toHaveBeenCalled();
        return;
      }
      await expect(sending).resolves.toBeUndefined();
      expect(send).toHaveBeenCalledOnce();
      expect(await collectAgent(remote, 2)).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: 'result', subtype: 'success' }),
      ]));
    } finally {
      await remote.close();
      reopened?.destroy();
    }
  }, 15_000);

  it('keeps the subscription after the replay buffer drops events', async () => {
    const { client, registry, socket, socketPath } = ctx!;
    const extraSockets: net.Socket[] = [];
    const onReplayLossy = vi.fn();
    let remote: RemoteQuery | undefined;
    try {
      remote = await createRemoteQuery({
        client, sessionId: 's-lossy-replay',
        onReplayLossy,
        startParams: { cwd: '/w', model: 'm', env: {} },
        reopen: async () => {
          const nextSocket = net.connect(socketPath);
          extraSockets.push(nextSocket);
          const next = new RpcClient(nextSocket);
          await next.hello();
          return next;
        },
        rpcTimeoutMs: 5_000,
      });
      const stream = remote[Symbol.asyncIterator]();
      await stream.next();
      socket.destroy();
      registry.sendMessage('s-lossy-replay', {
        type: 'user', message: 'finished while disconnected', backgroundEvents: 4_001,
      });
      await vi.waitFor(() => expect(onReplayLossy).toHaveBeenCalledOnce(), { timeout: 5_000 });
      expect(await stream.next()).toMatchObject({ value: { type: 'result' } });
      await expect(remote.send({ type: 'user', message: 'after replay gap' })).resolves.toBeUndefined();
    } finally {
      await remote?.close();
      for (const next of extraSockets) next.destroy();
    }
  }, 15_000);

  it('iterator ends when RpcClient.dispose() runs', async () => {
    const remote = await createRemoteQuery({
      client: ctx!.client,
      sessionId: 's-client-dispose',
      startParams: { cwd: '/w', model: 'm', env: {} },
    });
    await collect(remote, 1);
    const doneP = drainToDone(remote);
    ctx!.client.dispose();
    await doneP;
  });
});

/* ============================== helpers ============================== */

/**
 * Like collect, but skips the synthetic `x-cindy-context-usage` frames that
 * remote-query interleaves into the same stream — callers asserting on agent
 * messages should not have to know how many usage snapshots landed in between.
 * The frames themselves are covered by their own test.
 */
async function collectAgent(
  remote: RemoteQuery,
  count: number,
  timeoutMs = 2000,
): Promise<unknown[]> {
  const out: unknown[] = [];
  const start = Date.now();
  for await (const ev of remote) {
    if ((ev as { type?: string }).type !== 'x-cindy-context-usage') out.push(ev);
    if (out.length >= count) return out;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`collectAgent timed out after ${timeoutMs}ms (got ${out.length}/${count})`);
    }
  }
  return out;
}

async function collect(remote: RemoteQuery, count: number, timeoutMs = 2000): Promise<unknown[]> {
  const out: unknown[] = [];
  const start = Date.now();
  for await (const ev of remote) {
    out.push(ev);
    if (out.length >= count) return out;
    if (Date.now() - start > timeoutMs) {
      throw new Error(`collect timed out after ${timeoutMs}ms (got ${out.length}/${count})`);
    }
  }
  return out;
}

async function drainToDone(remote: RemoteQuery, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  for await (const _ of remote) {
    void _;
    if (Date.now() - start > timeoutMs) {
      throw new Error('drainToDone timed out');
    }
  }
}
