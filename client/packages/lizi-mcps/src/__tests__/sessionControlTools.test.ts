// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry, type XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import {
  registerCancelSessionQueuedMessageTool,
  registerGetSessionRuntimeTool,
  registerSetSessionRuntimeTool,
  registerMoveSessionQueuedMessageTool,
  registerSteerSessionQueuedMessageTool,
  registerSteerSessionTool,
  registerStopSessionTurnTool,
  registerUpdateSessionQueuedMessageTool,
  type SessionControlDeps,
} from '../xdt-helper/session_control.js';

function parse(result: XdtHelperToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== 'text') throw new Error('missing text payload');
  return JSON.parse(first.text) as Record<string, unknown>;
}

function setup(opts?: { sessionId?: string | undefined }) {
  const sessionId = opts && 'sessionId' in opts ? opts.sessionId : 'caller-session';
  const deps: SessionControlDeps = {
    getSessionContext: () => ({
      sessionId,
      agentKind: 'codex',
      workingDir: '/repo',
    }),
    updateQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
      ok: true as const,
      queuedMessageId,
    })),
    cancelQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
      ok: true as const,
      queuedMessageId,
    })),
    steerQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
      ok: true as const,
      queuedMessageId,
      delivery: 'steered' as const,
    })),
    moveQueuedMessage: vi.fn(async ({ queuedMessageId }) => ({
      ok: true as const,
      queuedMessageId,
      position: 0,
    })),
    steerSession: vi.fn(async () => ({ ok: true as const, queuedMessageId: 'steer-1' })),
    stopSessionTurn: vi.fn(async () => ({
      ok: true as const,
      status: 'waiting-for-safe-point' as const,
      turnGeneration: 7,
    })),
    getSessionRuntimeConfiguration: vi.fn(async () => ({
      ok: true as const, runtimeGeneration: 4,
      configuration: { agentKind: 'codex' as const, model: 'gpt', providerId: 'awb-server', effort: 'high' as const, fastMode: false },
      pendingMutation: null, recoveryRequired: false,
    })),
    setSessionRuntime: vi.fn(async () => ({
      ok: true as const, runtimeGeneration: 5, generation: 5, status: 'applied' as const, effectiveBoundary: 'next_send' as const,
      configuration: { agentKind: 'codex' as const, model: 'next', providerId: 'awb-server', effort: 'low' as const, fastMode: true },
      pendingMutation: null, recoveryRequired: false,
    })),
    getSessionRuntime: vi.fn(async () => ({
      ok: true as const,
      runtime: {
        sessionId: 'target-session',
        phase: 'running' as const,
        recordStatus: 'active' as const,
        attention: false,
        workflow: null,
        source: 'live' as const,
        turnGeneration: 7,
        startedAtMs: Date.parse('2026-08-16T01:00:00.000Z'),
        lastActivityAtMs: Date.parse('2026-08-16T01:00:05.000Z'),
        currentActionSummary: '正在运行工具 Bash',
        gracefulStopState: 'waiting-for-safe-point' as const,
      },
    })),
  };
  const registry = new XdtHelperToolRegistry();
  registerUpdateSessionQueuedMessageTool(registry, deps);
  registerCancelSessionQueuedMessageTool(registry, deps);
  registerSteerSessionQueuedMessageTool(registry, deps);
  registerMoveSessionQueuedMessageTool(registry, deps);
  registerSteerSessionTool(registry, deps);
  registerStopSessionTurnTool(registry, deps);
  registerGetSessionRuntimeTool(registry, deps);
  registerSetSessionRuntimeTool(registry, deps);
  return { deps, registry };
}

describe('kwork_helper session control tools', () => {
  it('D1950 exposes runtime configuration and maps the complete atomic patch', async () => {
    const { registry, deps } = setup();
    expect(parse(await registry.call('get_session_runtime', { session_id: 'target' }))).toMatchObject({
      runtime_generation: 4, harness: 'codex', provider: 'awb-server', model: 'gpt', effort: 'high', fast: false,
      pending_mutation: null, recovery_required: false,
    });
    expect(parse(await registry.call('set_session_runtime', {
      session_id: 'target', expected_generation: 4,
      patch: { harness: 'codex', model: 'next', provider: 'awb-server', effort: 'low', fast: true },
    }))).toMatchObject({ ok: true, runtime_generation: 5, generation: 5, effective_boundary: 'next_send' });
    expect(deps.setSessionRuntime).toHaveBeenCalledWith({ targetSessionId: 'target', expectedGeneration: 4,
      patch: { harness: 'codex', model: 'next', providerId: 'awb-server', effort: 'low', fastMode: true } });
  });

  it('D1950 preserves explicit false/null patches and passes CAS failures through', async () => {
    const { registry, deps } = setup();
    vi.mocked(deps.setSessionRuntime).mockResolvedValueOnce({ ok: false, errorCode: 'CONFLICT', message: 'read again' });
    expect(parse(await registry.call('set_session_runtime', {
      session_id: 'target', expected_generation: 4, patch: { provider: null, effort: null, fast: false },
    }))).toMatchObject({ ok: false, errorCode: 'CONFLICT', data: { hint: 'read again' } });
    expect(deps.setSessionRuntime).toHaveBeenCalledWith({ targetSessionId: 'target', expectedGeneration: 4,
      patch: { providerId: null, effort: null, fastMode: false } });
  });

  it('D1950 rejects invalid runtime patches before calling the host', async () => {
    const { registry, deps } = setup();
    for (const args of [
      { session_id: 'target', patch: { model: 'next' } },
      { session_id: 'target', expected_generation: 0, patch: {} },
      { session_id: 'target', expected_generation: 0, patch: { harness: 'codex' } },
      { session_id: 'target', expected_generation: 0, patch: { typo: true } },
    ]) {
      expect((await registry.call('set_session_runtime', args)).isError).toBe(true);
    }
    expect(deps.setSessionRuntime).not.toHaveBeenCalled();
  });

  it('updates and cancels only through the caller-bound ownership context', async () => {
    const { deps, registry } = setup();

    expect(parse(await registry.call('update_session_queued_message', {
      session_id: 'target-session',
      queued_message_id: 'queued-1',
      message: 'revised',
    }))).toMatchObject({
      ok: true,
      session_id: 'target-session',
      queued_message_id: 'queued-1',
      updated: true,
    });
    expect(deps.updateQueuedMessage).toHaveBeenCalledWith({
      callerSessionId: 'caller-session',
      targetSessionId: 'target-session',
      queuedMessageId: 'queued-1',
      message: 'revised',
    });

    expect(parse(await registry.call('cancel_session_queued_message', {
      session_id: 'target-session',
      queued_message_id: 'queued-2',
    }))).toMatchObject({
      ok: true,
      queued_message_id: 'queued-2',
      cancelled: true,
    });
  });

  it('fails closed without a caller session for ownership-sensitive actions', async () => {
    const { deps, registry } = setup({ sessionId: undefined });

    for (const [name, args] of [
      ['update_session_queued_message', {
        session_id: 'target', queued_message_id: 'q', message: 'next',
      }],
      ['cancel_session_queued_message', { session_id: 'target', queued_message_id: 'q' }],
      ['steer_session_queued_message', { session_id: 'target', queued_message_id: 'q' }],
      ['move_session_queued_message', { session_id: 'target', queued_message_id: 'q', position: 0 }],
      ['steer_session', { session_id: 'target', message: 'urgent context' }],
    ] as const) {
      expect(parse(await registry.call(name, args))).toMatchObject({
        ok: false,
        errorCode: 'NO_SESSION_CONTEXT',
      });
    }
    expect(deps.updateQueuedMessage).not.toHaveBeenCalled();
    expect(deps.cancelQueuedMessage).not.toHaveBeenCalled();
    expect(deps.steerQueuedMessage).not.toHaveBeenCalled();
    expect(deps.moveQueuedMessage).not.toHaveBeenCalled();
    expect(deps.steerSession).not.toHaveBeenCalled();
  });

  it('converts a queued message to a steer and reports a retained fallback reason', async () => {
    const { deps, registry } = setup();

    expect(parse(await registry.call('steer_session_queued_message', {
      session_id: 'target-session',
      queued_message_id: 'queued-1',
    }))).toEqual({
      ok: true,
      session_id: 'target-session',
      queued_message_id: 'queued-1',
      delivery: 'steered',
    });
    expect(deps.steerQueuedMessage).toHaveBeenCalledWith({
      callerSessionId: 'caller-session',
      targetSessionId: 'target-session',
      queuedMessageId: 'queued-1',
    });

    vi.mocked(deps.steerQueuedMessage).mockResolvedValueOnce({
      ok: true,
      queuedMessageId: 'queued-2',
      delivery: 'queued',
      reason: 'STEER_UNCERTAIN',
    });
    expect(parse(await registry.call('steer_session_queued_message', {
      session_id: 'caller-session',
      queued_message_id: 'queued-2',
    }))).toEqual({
      ok: true,
      session_id: 'caller-session',
      queued_message_id: 'queued-2',
      delivery: 'queued',
      reason: 'STEER_UNCERTAIN',
    });

    vi.mocked(deps.steerQueuedMessage).mockResolvedValueOnce({
      ok: false,
      errorCode: 'NOT_AUTHORIZED',
      message: 'user message',
    });
    expect(parse(await registry.call('steer_session_queued_message', {
      session_id: 'target-session',
      queued_message_id: 'user-1',
    }))).toMatchObject({ ok: false, errorCode: 'NOT_AUTHORIZED' });
  });

  it('moves a queued message and returns the final position', async () => {
    const { deps, registry } = setup();
    vi.mocked(deps.moveQueuedMessage).mockResolvedValueOnce({
      ok: true,
      queuedMessageId: 'queued-1',
      position: 3,
    });

    expect(parse(await registry.call('move_session_queued_message', {
      session_id: 'target-session',
      queued_message_id: 'queued-1',
      position: 10,
    }))).toEqual({
      ok: true,
      session_id: 'target-session',
      queued_message_id: 'queued-1',
      position: 3,
    });
    expect(deps.moveQueuedMessage).toHaveBeenCalledWith({
      callerSessionId: 'caller-session',
      targetSessionId: 'target-session',
      queuedMessageId: 'queued-1',
      position: 10,
    });

    expect(parse(await registry.call('move_session_queued_message', {
      session_id: 'target-session',
      queued_message_id: 'queued-1',
      position: -1,
    }))).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(deps.moveQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it('steers, requests graceful stop and projects bounded runtime metadata', async () => {
    const { deps, registry } = setup();

    expect(parse(await registry.call('steer_session', {
      session_id: 'target-session',
      message: 'check this first',
    }))).toMatchObject({
      ok: true,
      queued_message_id: 'steer-1',
      steered: true,
    });
    expect(deps.steerSession).toHaveBeenCalledWith({
      callerSessionId: 'caller-session',
      targetSessionId: 'target-session',
      message: 'check this first',
    });

    expect(parse(await registry.call('stop_session_turn', {
      session_id: 'target-session',
    }))).toMatchObject({
      ok: true,
      status: 'waiting-for-safe-point',
      turn_generation: 7,
    });

    expect(parse(await registry.call('get_session_runtime', {
      session_id: 'target-session',
    }))).toEqual({
      ok: true,
      runtime_generation: 4,
      harness: 'codex', model: 'gpt', provider: 'awb-server', effort: 'high', fast: false,
      pending_mutation: null, recovery_required: false,
      session_id: 'target-session',
      phase: 'running',
      active: true,
      record_status: 'active',
      source: 'live',
      attention: false,
      workflow: null,
      turn_generation: 7,
      started_at: '2026-08-16T01:00:00.000Z',
      last_activity_at: '2026-08-16T01:00:05.000Z',
      current_action_summary: '正在运行工具 Bash',
      graceful_stop_state: 'waiting-for-safe-point',
    });
  });

  it('preserves structured host failures', async () => {
    const { deps, registry } = setup();
    vi.mocked(deps.updateQueuedMessage).mockResolvedValueOnce({
      ok: false,
      errorCode: 'NOT_AUTHORIZED',
      message: 'not yours',
    });
    vi.mocked(deps.stopSessionTurn).mockResolvedValueOnce({
      ok: false,
      errorCode: 'UNSUPPORTED_CAPABILITY',
      message: 'soft stop unsupported',
    });

    expect(parse(await registry.call('update_session_queued_message', {
      session_id: 'target', queued_message_id: 'q', message: 'next',
    }))).toMatchObject({ ok: false, errorCode: 'NOT_AUTHORIZED' });
    expect(parse(await registry.call('stop_session_turn', {
      session_id: 'target',
    }))).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });
  });
});
