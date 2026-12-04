/**
 * Claude 侧鉴权门的 AWB-backed 判据。
 *
 * AWB-backed 会话(`awb://` 工作区与 `ssh://` 项目)的凭证在 Kwork Server 上,桌面
 * 不持票。桌面鉴权门对它没有对象:产品模式下 auth.getState() 必然 authenticated:false,
 * 放它过去会把会话堵死在"未登录"上,并把用户导向产品模式下不存在的登录入口。
 *
 * 与 codex 侧同位置口径一致。反向边界(桌面本机会话)必须继续被拦。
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

import { AgentNotAuthenticatedError } from '../../base-agent.js';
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

/** 桌面一票没有:产品模式下的真实形态。 */
function createUnauthenticatedDeps(): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: false, errorReason: 'no_key' };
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
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createNoopLogger(),
  };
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
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'maker-core-claude-authgate-'));
  tempDirs.push(dir);
  return dir;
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

describe('ClaudeCodeAgent 鉴权门', () => {
  it('桌面无凭证时 awb:// 与 ssh:// 会话都不被拦', async () => {
    for (const { remoteHostId, workingDir } of [
      { remoteHostId: 'awb', workingDir: 'awb://default' },
      { remoteHostId: 'my-ssh-host', workingDir: 'ssh://my-ssh-host/srv/app' },
    ] as const) {
      process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
      sdkMock.query.mockReturnValue(createFakeQuery());

      const agent = new ClaudeCodeAgent(createUnauthenticatedDeps());
      const handle = await agent.startSession({
        sessionId: `session-authgate-${remoteHostId}`,
        model: 'claude-opus-4-6',
        workingDir,
        permissionMode: 'auto',
        remoteHostId,
      });
      expect(handle).toBeTruthy();
      await handle.close();
    }
  });

  it('桌面本机会话无凭证仍然被拦', async () => {
    process.env.CLAUDE_CONFIG_DIR = await makeTempDir();
    sdkMock.query.mockReturnValue(createFakeQuery());

    const agent = new ClaudeCodeAgent(createUnauthenticatedDeps());
    await expect(
      agent.startSession({
        sessionId: 'session-authgate-local',
        model: 'claude-opus-4-6',
        workingDir: await makeTempDir(),
        permissionMode: 'auto',
      }),
    ).rejects.toBeInstanceOf(AgentNotAuthenticatedError);
  });
});
