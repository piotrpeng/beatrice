/**
 * AWB / ssh:// 会话的上下文窗口以 Server 目录为准。
 *
 * 回归背景:桌面本地目录没有 claude-sonnet-5-5,窗口只剩 SDK 回报的 200000,
 * Server 目录的 1M 到不了 usage tracker,auto-compact 在 15 万(200k × 75%)就触发。
 */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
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

const MODEL = 'claude-sonnet-5-5';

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

function createDeps(
  serverWindow: (modelId: string) => number | null,
  serverEfforts: (modelId: string) => string[] | null = () => null,
): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true, authSource: 'api-key' } as never;
    },
    async triggerLogin() {
      return { authenticated: false };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };
  return {
    auth,
    runtimeConfig: { autoCompactThresholdPct: 75 },
    binaryPath: process.execPath,
    logger: createNoopLogger(),
    resolveModelContextLimit: (_providerId: string | null | undefined, modelId: string) =>
      serverWindow(modelId),
    resolveModelEfforts: (_providerId: string | null | undefined, modelId: string) =>
      serverEfforts(modelId),
  } as unknown as AgentDeps;
}

function createFakeQuery() {
  const items: unknown[] = [];
  let waiter: ((r: IteratorResult<unknown>) => void) | null = null;
  const pump = () => {
    if (waiter && items.length > 0) {
      const w = waiter;
      waiter = null;
      w({ done: false, value: items.shift() });
    }
  };
  return {
    emit(msg: unknown) {
      items.push(msg);
      pump();
    },
    [Symbol.asyncIterator]() {
      return {
        next: () =>
          new Promise<IteratorResult<unknown>>((resolve) => {
            waiter = resolve;
            pump();
          }),
      };
    },
    setPermissionMode: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async () => []),
    interrupt: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-awb-window-'));
  tempDirs.push(dir);
  return dir;
}

/** 起会话、让 SDK 回报 200000 窗口的一轮 result,返回 tracker 此时的窗口。 */
async function contextWindowAfterResult(
  serverWindow: (modelId: string) => number | null,
  session: { workingDir?: string; remoteHostId?: string },
): Promise<number> {
  process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
  process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
  const query = createFakeQuery();
  sdkMock.query.mockReturnValue(query);

  const agent = new ClaudeCodeAgent(createDeps(serverWindow));
  const handle = await agent.startSession({
    sessionId: 'session-awb-window',
    model: MODEL,
    workingDir: session.workingDir ?? (await makeTempDir()),
    permissionMode: 'acceptEdits',
    ...(session.remoteHostId ? { remoteHostId: session.remoteHostId } : {}),
  });

  void handle.send({ type: 'user', content: 'hi' });
  await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalled());
  query.emit({
    type: 'result',
    stop_reason: 'end_turn',
    total_cost_usd: 0,
    usage: { input_tokens: 249_345, output_tokens: 20 },
    modelUsage: { [MODEL]: { contextWindow: 200_000, costUSD: 0 } },
  });
  await vi.waitFor(() => expect(handle.getUsageSnapshot().contextTokens).toBeGreaterThan(0));
  const window = handle.getUsageSnapshot().contextWindow;
  await handle.close();
  return window;
}

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalIdleTimeout === undefined) delete process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS;
  else process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = originalIdleTimeout;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('ClaudeCodeAgent · AWB 会话上下文窗口取 Server 目录', () => {
  it('AWB 会话:本地目录没有该模型、SDK 回报 200000 时,窗口仍是 Server 目录的 1M', async () => {
    const window = await contextWindowAfterResult(
      (id) => (id.replace('[1m]', '') === MODEL ? 1_000_000 : null),
      { workingDir: 'awb://default', remoteHostId: 'awb' },
    );
    expect(window).toBe(1_000_000);
  });

  it('SSH 项目同样取 Server 目录', async () => {
    const window = await contextWindowAfterResult(() => 1_000_000, {
      workingDir: 'ssh://my-ssh-host/srv/app',
      remoteHostId: 'my-ssh-host',
    });
    expect(window).toBe(1_000_000);
  });

  it('Server 目录没有这条(冷启动 / 缺项)→ 保持 SDK 回报值,不估算', async () => {
    const window = await contextWindowAfterResult(() => null, {
      workingDir: 'awb://default',
      remoteHostId: 'awb',
    });
    expect(window).toBe(200_000);
  });

  it('本机会话不读 Server 目录:钩子的值不生效', async () => {
    const window = await contextWindowAfterResult(() => 1_000_000, {});
    expect(window).toBe(200_000);
  });
});

/** 起 AWB 会话,返回 SDK query 收到的 options.model / options.effort。 */
async function startAwbAndReadQueryOptions(
  model: string,
  deps: AgentDeps,
): Promise<{ model?: string; effort?: string }> {
  process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
  process.env.XDT_CC_SSE_IDLE_TIMEOUT_MS = '0';
  sdkMock.query.mockReturnValue(createFakeQuery());
  const agent = new ClaudeCodeAgent(deps);
  const handle = await agent.startSession({
    sessionId: 'session-awb-wire',
    model,
    effort: 'medium',
    workingDir: 'awb://default',
    remoteHostId: 'awb',
    permissionMode: 'acceptEdits',
  });
  void handle.send({ type: 'user', content: 'hi' });
  await vi.waitFor(() => expect(sdkMock.query).toHaveBeenCalled());
  const options = sdkMock.query.mock.calls[0][0].options as { model?: string; effort?: string };
  await handle.close();
  return options;
}

describe('ClaudeCodeAgent · AWB 会话的 wire 模型串与 effort 取 Server 目录', () => {
  it('Server 窗口 1M → wire 模型带 [1m];Server 窗口 200k → 不带', async () => {
    const big = await startAwbAndReadQueryOptions(MODEL, createDeps(() => 1_000_000));
    expect(big.model).toBe(`${MODEL}[1m]`);
    sdkMock.query.mockReset();
    const small = await startAwbAndReadQueryOptions(MODEL, createDeps(() => 200_000));
    expect(small.model).toBe(MODEL);
  });

  it('Server 目录给了档位 → 本地目录没档位的模型也传 effort;Server 给空档位 → 不传', async () => {
    const withEfforts = await startAwbAndReadQueryOptions(
      'claude-haiku-4-5',
      createDeps(() => null, () => ['low', 'medium', 'high']),
    );
    expect(withEfforts.effort).toBe('medium');
    sdkMock.query.mockReset();
    const none = await startAwbAndReadQueryOptions(
      MODEL,
      createDeps(() => null, () => []),
    );
    expect(none.effort).toBeUndefined();
  });
});
