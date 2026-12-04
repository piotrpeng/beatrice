/**
 * Claude 侧 SDK 白名单(`availableModels`)的 AWB-backed 判据。
 *
 * 回归背景:CLI 把 flag settings 的 availableModels 当组织白名单,子代理派发时按它校验
 * 模型可用性。AWB / ssh:// 会话的模型由 Server 目录决定,而 host 注入的 capabilities 是
 * **本机**供应商目录 —— 两边 id 形状不同(本机 `chatgpt/gpt-5.6-sol[1m]` vs Server 裸
 * `gpt-5.6-sol`)。旧实现把本机那份当白名单发给 Server 上的 CLI,等于宣称一批网关供不
 * 出来的模型(订阅侧 opus 等)可用;内置 Explore 子代理按档位挑模型时正好会挑中 opus,
 * 撞网关 503「No available channel」。
 *
 * 反向边界必须成立:本机会话照旧用本机目录(host 没接这个钩子时也不受影响)。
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

/** AWB-backed 会话在桌面上是「已鉴权」形态(凭证在 Server 上)。 */
function createDeps(serverModels: (agent: 'claude-code' | 'codex') => readonly string[] | null) {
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
    runtimeConfig: { serverAvailableSdkModels: serverModels },
    binaryPath: process.execPath,
    logger: createNoopLogger(),
  } as unknown as AgentDeps;
}

function createFakeQuery() {
  return {
    [Symbol.asyncIterator]() {
      return { next: () => new Promise<IteratorResult<unknown>>(() => {}) };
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-allowlist-'));
  tempDirs.push(dir);
  return dir;
}

/** 从这次 startSession 真正交给 SDK 的 options 里取 flag settings 的 availableModels。 */
function allowlistFromLastQuery(): string[] | undefined {
  const calls = sdkMock.query.mock.calls;
  const options = calls[calls.length - 1]?.[0] as
    | { options?: { settings?: { availableModels?: string[] } } }
    | undefined;
  return options?.options?.settings?.availableModels;
}

afterEach(async () => {
  sdkMock.forkSession.mockReset();
  sdkMock.query.mockReset();
  if (originalClaudeConfigDir === undefined) {
    delete process.env.CLAUDE_CONFIG_DIR;
  } else {
    process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  }
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('ClaudeCodeAgent · SDK 白名单按来源取目录', () => {
  it('AWB 会话:白名单用 Server 目录给的串,不含本机目录的订阅侧模型', async () => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const agent = new ClaudeCodeAgent(
      createDeps(() => ['deepseek-v4.1-flash[1m]', 'gpt-5.6-sol[1m]']),
    );
    const handle = await agent.startSession({
      sessionId: 'session-allowlist-awb',
      model: 'deepseek-v4.1-flash',
      workingDir: 'awb://default',
      permissionMode: 'auto',
      remoteHostId: 'awb',
    });

    const allowlist = allowlistFromLastQuery();
    expect(allowlist).toContain('gpt-5.6-sol[1m]');
    // 本机目录那份会带 provider 前缀,Server 供的模型没有 —— 混进来就是发给网关必 404 的串。
    expect(allowlist?.some((m) => m.includes('chatgpt/'))).toBe(false);
    await handle.close();
  });

  it('SSH 项目同样按 Server 目录 —— 只判 remoteHostId === "awb" 会漏掉整类', async () => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const agent = new ClaudeCodeAgent(createDeps(() => ['server-only-model']));
    const handle = await agent.startSession({
      sessionId: 'session-allowlist-ssh',
      model: 'deepseek-v4.1-flash',
      workingDir: 'ssh://my-ssh-host/srv/app',
      permissionMode: 'auto',
      remoteHostId: 'my-ssh-host',
    });

    expect(allowlistFromLastQuery()).toContain('server-only-model');
    await handle.close();
  });

  it('Server 目录未知(返回 null)→ 退回本机目录,不把白名单清空', async () => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const agent = new ClaudeCodeAgent(createDeps(() => null));
    const handle = await agent.startSession({
      sessionId: 'session-allowlist-cold',
      model: 'deepseek-v4.1-flash',
      workingDir: 'awb://default',
      permissionMode: 'auto',
      remoteHostId: 'awb',
    });

    // 退回本机目录 = 至少含当前选中模型自己(具体本机内容随 bundled 目录变,不写死)。
    expect(allowlistFromLastQuery()).toBeTruthy();
    await handle.close();
  });

  it('本机会话不读 Server 目录:钩子返回的串不出现在白名单里', async () => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const agent = new ClaudeCodeAgent(createDeps(() => ['server-only-model']));
    const handle = await agent.startSession({
      sessionId: 'session-allowlist-local',
      model: 'claude-opus-4-6',
      workingDir: await makeTempDir(),
      permissionMode: 'auto',
    });

    expect(allowlistFromLastQuery()).not.toContain('server-only-model');
    await handle.close();
  });
});
