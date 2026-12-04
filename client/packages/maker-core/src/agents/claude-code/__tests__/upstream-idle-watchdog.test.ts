/**
 * upstream-response-idle 看门狗的挂起感知回归测试(#1015,分层自愈不变量第 6 处)。
 *
 * 背景:PR #944 确立「壁钟差 ≠ 清醒时间」——系统挂起(合盖睡眠)期间进程被冻结,
 * 裸 setTimeout 在唤醒后立刻到期,会把一条其实还健康的 turn 判死。前 5 处已按
 * 分片计时修复,claude-code 的 armUpstreamResponseIdle 是漏下的第 6 处:合盖
 * 40 分钟再打开,SDK 连接其实还活着,旧实现的 30min 裸定时器却立刻开火,推
 * upstream_response_idle_timeout 终态 error 并 interrupt 一条健康 turn。
 *
 * 覆盖(假时钟 + 可控 SDK 流):
 *  - 正常清醒静默满阈值 → 开火(interrupt + 终态 error);
 *  - 系统挂起 8 小时 → 不开火(该片作废、额度重开);随后清醒走满仍开火
 *    (吸收不等于豁免);
 *  - 工具执行期间(pendingToolIds 非空)→ 停表不开火;tool_result 配对完
 *    重新起表、走满开火;
 *  - turn 正常结束 → 清表,不再开火。
 */
// Modified by the Kwork project.
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { AgentEvent, InteractionDecision } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const sdkMock = vi.hoisted(() => ({
  forkSession: vi.fn(),
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  forkSession: sdkMock.forkSession,
  query: sdkMock.query,
}));

import { ClaudeCodeAgent } from '../index.js';

const tempDirs: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalIdleTimeout = process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;

function createNoopLogger(): Logger {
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

function createDeps(): AgentDeps {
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
    logger: createNoopLogger(),
  };
}

/** 可控 SDK 消息流(与 auto-continued-turn-in-flight.test.ts 同款 harness)。 */
function createControlledStream() {
  const items: unknown[] = [];
  let waiter: { resolve: (r: IteratorResult<unknown>) => void; reject: (e: unknown) => void } | null = null;
  let ended = false;
  const failure: unknown = null;

  function pump(): void {
    if (!waiter) return;
    if (items.length > 0) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: false, value: items.shift() });
    } else if (failure !== null) {
      const w = waiter;
      waiter = null;
      w.reject(failure);
    } else if (ended) {
      const w = waiter;
      waiter = null;
      w.resolve({ done: true, value: undefined });
    }
  }

  return {
    emit(msg: unknown): void {
      items.push(msg);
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
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-idle-watchdog-'));
  tempDirs.push(dir);
  return dir;
}

async function startSessionWithStream(
  model = 'claude-opus-4-6',
  resumeSessionId?: string,
  remote = false,
) {
  const configDir = await makeTempDir();
  process.env.CLAUDE_CONFIG_DIR = configDir;
  const workingDir = await makeTempDir();

  const stream = createControlledStream();
  const fakeQuery = createFakeQuery(stream);
  const acceptedInputs: unknown[] = [];
  sdkMock.query.mockImplementation((options: unknown) => {
    const prompt = (options as { prompt?: AsyncIterable<unknown> } | undefined)?.prompt;
    if (prompt) {
      void (async () => {
        try {
          for await (const item of prompt) { acceptedInputs.push(item); }
        } catch { /* end / abort 都算正常收尾 */ }
      })();
    }
    return fakeQuery;
  });

  const deps = createDeps();
  let onApprovalRequest: ((params: unknown) => Promise<unknown>) | undefined;
  if (remote) {
    deps.remoteCcQueryFactory = async (options) => {
      onApprovalRequest = options.onApprovalRequest;
      return Object.assign(fakeQuery, {
        send: vi.fn(async (input: unknown) => { acceptedInputs.push(input); }),
      }) as never;
    };
  }
  const agent = new ClaudeCodeAgent(deps);
  const handle = await agent.startSession({
    sessionId: 'session-idle-watchdog',
    model,
    workingDir,
    permissionMode: 'acceptEdits',
    ...(remote ? { remoteHostId: 'remote-idle-watchdog' } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
  });

  const events: AgentEvent[] = [];
  const collected = (async () => {
    for await (const ev of handle.events()) {
      events.push(ev);
    }
  })();

  return { agent, handle, stream, fakeQuery, events, collected, acceptedInputs, onApprovalRequest };
}

async function startPendingRemoteApproval(kind: 'permission' | 'ask_user_question' | 'plan_review' = 'permission') {
  process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '60000';
  const session = await startSessionWithStream(undefined, undefined, true);
  let resolveDecision!: (decision: InteractionDecision) => void;
  let rejectDecision!: (reason: Error) => void;
  const resolver = vi.fn(() => new Promise<InteractionDecision>((resolve, reject) => {
    resolveDecision = resolve;
    rejectDecision = reject;
  }));
  session.handle.setInteractionResolver?.(resolver);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await session.handle.send({ type: 'user', content: 'wait for remote confirmation' });
  session.stream.emit({
    type: 'stream_event',
    event: { type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: 'toolu_remote_approval', name: 'Bash', input: {} } },
  });
  await vi.advanceTimersByTimeAsync(5);
  const approval = session.onApprovalRequest!({
    sessionId: 'session-idle-watchdog', requestId: 'toolu_remote_approval', kind,
    toolName: kind === 'permission' ? 'Bash' : kind === 'plan_review' ? 'ExitPlanMode' : 'AskUserQuestion',
    input: { command: 'rm -rf build' },
  });
  await pumpUntil(() => resolver.mock.calls.length === 1, 'remote approval displayed');
  return {
    ...session, approval, resolveDecision, rejectDecision,
    async cleanup() {
      // Close settles any interaction still pending after a failed assertion.
      session.stream.end();
      await session.handle.close();
      await approval.catch(() => undefined);
      await session.collected;
      vi.useRealTimers();
    },
  };
}

function successResult(): Record<string, unknown> {
  return {
    type: 'result',
    is_error: false,
    subtype: 'success',
    result: 'ok',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
}

function assistantToolUse(
  id: string,
  command = 'sleep 999',
  parentToolUseId?: string,
  model?: string,
): Record<string, unknown> {
  return {
    type: 'assistant',
    parent_tool_use_id: parentToolUseId ?? null,
    message: {
      role: 'assistant',
      ...(model ? { model } : {}),
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }],
    },
  };
}

function userToolResult(
  id: string,
  content = 'done',
  parentToolUseId?: string,
): Record<string, unknown> {
  return {
    type: 'user',
    parent_tool_use_id: parentToolUseId ?? null,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content }],
    },
  };
}

/** 假时钟下的条件等待:每步推 1ms 假时间并排空微任务(累计消耗可忽略)。 */
async function pumpUntil(cond: () => boolean, label: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await vi.advanceTimersByTimeAsync(1);
  }
  throw new Error(`timed out: ${label}`);
}

function idleTimeoutError(events: AgentEvent[]): AgentEvent | undefined {
  return events.find(
    (e) =>
      e.type === 'error' &&
      (e.data as Record<string, unknown> | undefined)?.reason === 'upstream_response_idle_timeout',
  );
}

afterEach(async () => {
  vi.useRealTimers();
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  if (originalIdleTimeout === undefined) {
    delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
  } else {
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = originalIdleTimeout;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('upstream-response-idle watchdog suspend awareness', () => {
  it('清醒静默满阈值 → 开火;系统挂起 8 小时 → 不开火,随后清醒走满仍开火', async () => {
    // 150s = 60s + 60s + 30s 三个分片,覆盖"满片消耗"与"尾片短于片长"两种形态。
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '150000';
    const { handle, stream, events, fakeQuery, collected } = await startSessionWithStream();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await handle.send({ type: 'user', content: 'long silent turn' });
    expect(handle.isTurnRunning?.()).toBe(true);

    // 模拟合盖 8 小时:壁钟猛跳但定时器只"走"一个分片 —— 片尾发现真实耗时远超
    // 片长,判为被冻结,该片作废、完整重判(不开火、额度重开)。
    vi.setSystemTime(Date.now() + 8 * 3_600_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(idleTimeoutError(events)).toBeUndefined();
    expect(fakeQuery.interrupt).not.toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(true);

    // 吸收不等于豁免:醒来后清醒地连续静默满 150s(60+60+30)→ 仍然开火。
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(idleTimeoutError(events)).toBeUndefined(); // 120s < 150s,还差尾片
    await vi.advanceTimersByTimeAsync(30_000);
    await pumpUntil(() => idleTimeoutError(events) !== undefined, 'watchdog fired after awake quota');
    expect(fakeQuery.interrupt).toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(false);

    vi.useRealTimers();
    stream.end();
    await handle.close().catch(() => undefined);
    await collected;
  });

  it.each([undefined, 'resumed-idle-session'])(
    'incomplete streamed tool input retains the idle watchdog (resume=%s)',
    async (resumeSessionId) => {
      delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
      const { handle, stream, events, fakeQuery, collected, acceptedInputs } = await startSessionWithStream(undefined, resumeSessionId);
      expect((sdkMock.query.mock.calls.at(-1)?.[0] as { options: { resume?: string } }).options.resume)
        .toBe(resumeSessionId);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      await handle.send({ type: 'user', content: 'synthetic tool input stall' });
      stream.emit({
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0,
          content_block: { type: 'tool_use', id: 'toolu_partial', name: 'Bash', input: {} } },
      });
      await vi.advanceTimersByTimeAsync(5);
      stream.emit({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0,
          delta: { type: 'input_json_delta', partial_json: '{"command":"' } },
      });
      await vi.advanceTimersByTimeAsync(5);
      await vi.advanceTimersByTimeAsync(29 * 60_000);
      expect(idleTimeoutError(events)).toBeUndefined();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(idleTimeoutError(events)).toBeDefined();
      expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(acceptedInputs).toHaveLength(1);

      // Acknowledged interruption ends this turn; only an explicit new send runs again.
      stream.emit(successResult());
      await vi.advanceTimersByTimeAsync(5);
      await handle.send({ type: 'user', content: 'next explicit input' });
      expect(handle.isTurnRunning?.()).toBe(true);
      stream.emit(successResult());
      await vi.advanceTimersByTimeAsync(5);
      expect(handle.isTurnRunning?.()).toBe(false);
      expect(fakeQuery.interrupt).toHaveBeenCalledTimes(1);
      expect(acceptedInputs).toHaveLength(2);
      vi.useRealTimers();
      stream.end();
      await handle.close().catch(() => undefined);
      await collected;
    },
  );

  it('工具执行期间停表不开火;tool_result 配对完重新起表、走满才开火', async () => {
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '120000';
    const { handle, stream, events, fakeQuery, collected } = await startSessionWithStream();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await handle.send({ type: 'user', content: 'run a long tool' });

    // Streaming arguments are upstream work. Progress keeps refreshing its budget,
    // even when the total argument-generation duration exceeds that budget.
    stream.emit({
      type: 'stream_event',
      event: { type: 'content_block_start', index: 0,
        content_block: { type: 'tool_use', id: 'toolu_long', name: 'Bash', input: {} } },
    });
    await vi.advanceTimersByTimeAsync(5);
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(60_000);
      stream.emit({
        type: 'stream_event',
        event: { type: 'content_block_delta', index: 0,
          delta: { type: 'input_json_delta', partial_json: i === 0 ? '{"command":"' : 'x' } },
      });
      await vi.advanceTimersByTimeAsync(5);
      expect(fakeQuery.interrupt).not.toHaveBeenCalled();
    }

    // assistant 发起 tool_use → ball 交回客户端,watchdog 停表。
    stream.emit(assistantToolUse('toolu_long'));
    await vi.advanceTimersByTimeAsync(5);
    // 远超阈值的工具执行(20 分钟)也不开火。
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(idleTimeoutError(events)).toBeUndefined();
    expect(fakeQuery.interrupt).not.toHaveBeenCalled();
    expect(handle.isTurnRunning?.()).toBe(true);

    // tool_result 配对完 → ball 回上游,立即重新起表(完整额度)。
    stream.emit(userToolResult('toolu_long'));
    await vi.advanceTimersByTimeAsync(5);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(idleTimeoutError(events)).toBeUndefined(); // 60s < 120s
    await vi.advanceTimersByTimeAsync(60_000);
    await pumpUntil(() => idleTimeoutError(events) !== undefined, 'watchdog fired after tool completion');
    expect(fakeQuery.interrupt).toHaveBeenCalled();

    vi.useRealTimers();
    stream.end();
    await handle.close().catch(() => undefined);
    await collected;
  });

  it('permission waiting before a complete assistant message pauses the idle watchdog', async () => {
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '120000';
    const { handle, stream, events, fakeQuery, collected } = await startSessionWithStream();
    type CanUseTool = (tool: string, input: Record<string, unknown>, opts: { toolUseID: string }) => Promise<unknown>;
    const canUseTool = (sdkMock.query.mock.calls.at(-1)?.[0] as { options: { canUseTool: CanUseTool } }).options.canUseTool;
    const resolver = vi.fn(() => new Promise<never>(() => {}));
    handle.setInteractionResolver?.(resolver);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      await handle.send({ type: 'user', content: 'wait for confirmation' });
      stream.emit({
        type: 'stream_event',
        event: { type: 'content_block_start', index: 0,
          content_block: { type: 'tool_use', id: 'toolu_approval', name: 'Bash', input: {} } },
      });
      await vi.advanceTimersByTimeAsync(5);
      void canUseTool('Bash', { command: 'rm -rf build' }, { toolUseID: 'toolu_approval' });
      await vi.advanceTimersByTimeAsync(20 * 60_000);
      expect(resolver).toHaveBeenCalledOnce();
      expect(idleTimeoutError(events)).toBeUndefined();
      expect(fakeQuery.interrupt).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      stream.end();
      await handle.close().catch(() => undefined);
      await collected;
    }
  });

  it.each(['permission', 'ask_user_question', 'plan_review'] as const)(
    'remote %s waiting before a complete assistant pauses idle; allowed tool resumes timing after its result',
    async (kind) => {
      const session = await startPendingRemoteApproval(kind);
      const { handle, stream, events, fakeQuery } = session;
      try {
        await vi.advanceTimersByTimeAsync(90_000); // idle=60s, remote approval deadline=29min
        expect(idleTimeoutError(events)).toBeUndefined();
        expect(fakeQuery.interrupt).not.toHaveBeenCalled();
        session.resolveDecision(kind === 'ask_user_question'
          ? { kind, answers: {} }
          : { kind, behavior: 'allow' });
        await expect(session.approval).resolves.toMatchObject({ kind });
        // Approval proves executable input even if the full assistant is delayed.
        await vi.advanceTimersByTimeAsync(120_000);
        expect(fakeQuery.interrupt).not.toHaveBeenCalled();
        stream.emit(userToolResult('toolu_remote_approval'));
        await pumpUntil(() => events.some(e => e.type === 'tool_result_full'), 'remote result received');
        await vi.advanceTimersByTimeAsync(59_000);
        expect(idleTimeoutError(events)).toBeUndefined();
        await vi.advanceTimersByTimeAsync(1_001);
        expect(idleTimeoutError(events)).toBeDefined();
        expect(fakeQuery.interrupt).toHaveBeenCalledOnce();
        expect(handle.isTurnRunning?.()).toBe(false);
        await handle.send({ type: 'user', content: 'explicit next turn' });
        stream.emit(successResult());
        await pumpUntil(() => handle.isTurnRunning?.() === false, 'next turn finished');
        expect(session.acceptedInputs).toHaveLength(2);
      } finally {
        await session.cleanup();
      }
    },
  );

  it.each(['deny', 'reject', 'timeout'] as const)(
    'remote approval %s restores the idle budget even without a tool result',
    async (outcome) => {
      const session = await startPendingRemoteApproval();
      try {
        await vi.advanceTimersByTimeAsync(90_000);
        expect(session.fakeQuery.interrupt).not.toHaveBeenCalled();
        if (outcome === 'deny') session.resolveDecision({ kind: 'permission', behavior: 'deny' });
        else if (outcome === 'reject') session.rejectDecision(new Error('fixture resolver failed'));
        else await vi.advanceTimersByTimeAsync(29 * 60_000 - 90_000); // 走到本仓远端审批 29 分钟超时
        await expect(session.approval).resolves.toMatchObject({ behavior: 'deny' });
        await vi.advanceTimersByTimeAsync(59_000);
        expect(session.fakeQuery.interrupt).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1_001);
        expect(session.fakeQuery.interrupt).toHaveBeenCalledOnce();
        expect(idleTimeoutError(session.events)).toBeDefined();
      } finally {
        await session.cleanup();
      }
    },
  );

  it.each(['allow', 'deny'] as const)(
    'cancelled remote approval with late %s cannot change the next turn idle budget',
    async (behavior) => {
      const session = await startPendingRemoteApproval();
      try {
        await vi.advanceTimersByTimeAsync(30_000);
        await session.handle.abort();
        expect(session.fakeQuery.interrupt).toHaveBeenCalledOnce();
        await session.handle.send({ type: 'user', content: 'explicit next turn' });
        await vi.advanceTimersByTimeAsync(30_000);
        session.resolveDecision({ kind: 'permission', behavior });
        await session.approval;
        await vi.advanceTimersByTimeAsync(30_001);
        expect(session.fakeQuery.interrupt).toHaveBeenCalledTimes(2);
        expect(idleTimeoutError(session.events)).toBeDefined();
        expect(session.acceptedInputs).toHaveLength(2);
      } finally {
        await session.cleanup();
      }
    },
  );

  it('a cancelled remote denial cannot remove a reused tool id in the next turn', async () => {
    const session = await startPendingRemoteApproval();
    try {
      await session.handle.abort();
      await session.handle.send({ type: 'user', content: 'next turn with a running tool' });
      session.stream.emit(assistantToolUse('toolu_remote_approval'));
      await vi.advanceTimersByTimeAsync(5);
      session.resolveDecision({ kind: 'permission', behavior: 'deny' });
      await session.approval;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(session.fakeQuery.interrupt).toHaveBeenCalledOnce(); // only the explicit Stop
      session.stream.emit(userToolResult('toolu_remote_approval'));
      await pumpUntil(() => session.events.some(e => e.type === 'tool_result_full'), 'next turn tool result');
      await vi.advanceTimersByTimeAsync(60_001);
      expect(session.fakeQuery.interrupt).toHaveBeenCalledTimes(2);
      expect(session.acceptedInputs).toHaveLength(2);
    } finally {
      await session.cleanup();
    }
  });

  it('a remote approval callback throwing releases its idle pause', async () => {
    const session = await startPendingRemoteApproval();
    try {
      session.resolveDecision({ kind: 'permission', behavior: 'deny' });
      await session.approval;
      session.handle.setInteractionResolver?.(() => { throw new Error('fixture synchronous failure'); });
      await expect(session.onApprovalRequest!({
        sessionId: 'session-idle-watchdog', requestId: 'toolu_remote_throws',
        kind: 'ask_user_question', toolName: 'AskUserQuestion', input: {},
      })).rejects.toThrow('fixture synchronous failure');
      await vi.advanceTimersByTimeAsync(60_001);
      expect(session.fakeQuery.interrupt).toHaveBeenCalledOnce();
      expect(idleTimeoutError(session.events)).toBeDefined();
    } finally {
      await session.cleanup();
    }
  });

  it('turn 正常结束 → 清表,不再开火', async () => {
    process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '100000';
    const { handle, stream, events, fakeQuery, collected } = await startSessionWithStream();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await handle.send({ type: 'user', content: 'quick turn' });
    stream.emit(successResult());
    await pumpUntil(() => handle.isTurnRunning?.() === false, 'turn done');

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(idleTimeoutError(events)).toBeUndefined();
    expect(fakeQuery.interrupt).not.toHaveBeenCalled();

    vi.useRealTimers();
    stream.end();
    await handle.close().catch(() => undefined);
    await collected;
  });
});
