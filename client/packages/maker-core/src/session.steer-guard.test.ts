import { describe, expect, it, vi } from 'vitest';
import { Session } from './session.js';
import type { AgentSessionHandle } from './agents/base-agent.js';

function makeSession() {
  const steer = vi.fn(async (_message: unknown, _opts?: unknown) => {});
  const handle = {
    id: 'thread-1',
    agentKind: 'codex',
    model: 'gpt-5.4',
    async send() {},
    steer,
    async abort() {},
    async close() {},
    async *events() {
      await new Promise(() => {});
    },
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
    isTurnRunning: () => true,
  } as unknown as AgentSessionHandle;
  const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };
  const session = new Session({
    id: 'session-1',
    agentKind: 'codex',
    workDir: 'repo',
    handle,
    capabilities: { sameTurnSteer: { supported: true } } as never,
    logger: logger as never,
  });
  return { session, steer };
}

describe('Session.steer host guard', () => {
  it('runs the guard before delivery and keeps it out of provider options', async () => {
    const { session, steer } = makeSession();
    const guard = vi.fn(async () => {});
    await session.steer('more', { beforeProviderStart: guard });
    expect(guard).toHaveBeenCalledOnce();
    expect(steer).toHaveBeenCalledOnce();
    expect(steer.mock.calls[0]![1]).not.toHaveProperty('beforeProviderStart');
  });

  it('does not deliver once the guard rejects', async () => {
    const { session, steer } = makeSession();
    await expect(session.steer('more', {
      beforeProviderStart: async () => { throw new Error('MCP_APP_SERVER_CHANGED'); },
    })).rejects.toThrow('MCP_APP_SERVER_CHANGED');
    expect(steer).not.toHaveBeenCalled();
  });
});
