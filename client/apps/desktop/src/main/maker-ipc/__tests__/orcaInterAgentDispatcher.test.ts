// Modified by the Kwork project.
import type { SessionSendOptions, SessionSendResult, UserMessage } from '@cindy/maker-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue.js';
import { AcceptedCallbackDispatchCancelled } from '../acceptedCallbackRunner.js';
import {
  assertLiveOrcaReportOwner,
  createOrcaInterAgentDispatcher,
  type OrcaInterAgentDispatcherDeps,
  type OrcaInterAgentSendToSessionInternalParams,
  type OrcaInterAgentSendToSessionInternalResult,
} from '../orcaInterAgentDispatcher.js';

const mocks = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => mocks.logger,
}));

describe('Orca durable report ownership', () => {
  const link = { leadSessionId: 'lead', teamId: 'active-team' };

  it('accepts a report for its live Lead and active team', () => {
    expect(() => assertLiveOrcaReportOwner('lead', 'active-team', link, 'active')).not.toThrow();
  });

  it.each([
    ['another Lead', 'other-lead', 'active-team', link, 'active'],
    ['an ended team', 'lead', 'replacement-team', link, 'active'],
    ['no active team', 'lead', undefined, link, 'active'],
    ['an archived Worker', 'lead', 'active-team', link, 'archived'],
    ['a deleted Worker', 'lead', 'active-team', link, 'deleted'],
    ['a missing Worker', 'lead', 'active-team', link, undefined],
    ['a missing link', 'lead', 'active-team', null, 'active'],
  ] as const)('rejects %s before admission', (_label, leadId, teamId, workerLink, status) => {
    expect(() => assertLiveOrcaReportOwner(leadId, teamId, workerLink, status))
      .toThrow('Worker report no longer belongs to this Lead');
  });
});

interface TestSessionMeta {
  agentKind: 'codex';
  workDir: string;
  model: string;
}

function createLiveSession(
  send: (message: UserMessage, opts?: SessionSendOptions) => Promise<SessionSendResult>,
) {
  return {
    id: 'target-session',
    agentKind: 'codex' as const,
    isTurnRunning: vi.fn(() => false),
    send: vi.fn(send),
  };
}

function createHarness(overrides: Partial<OrcaInterAgentDispatcherDeps<TestSessionMeta>> = {}) {
  const order: string[] = [];
  const queuedItems: AgentInputQueuedMessage[] = [];
  const createOpts = {
    agentKind: 'codex' as const,
    workingDir: 'C:\\repo',
    model: 'gpt-5.4',
    permissionMode: 'bypassPermissions',
  };
  const meta: TestSessionMeta = {
    agentKind: 'codex',
    workDir: 'C:\\repo',
    model: 'gpt-5.4',
  };
  const dbRow = {
    title: 'Target Session',
    status: 'active',
    userSendAt: Date.parse('2026-06-12T01:02:03.000Z'),
  };
  const liveSession = createLiveSession(async (_message, opts) => {
    order.push('send-called');
    await opts?.onAccepted?.();
    order.push('vendor-released');
    return { accepted: true };
  });
  const deps: OrcaInterAgentDispatcherDeps<TestSessionMeta> = {
    createId: vi.fn(() => 'client-1'),
    getSessionMeta: vi.fn(async () => meta),
    getSessionRowSnapshot: vi.fn(async () => dbRow),
    getLiveSession: vi.fn(() => liveSession),
    shouldQueueNewTurn: vi.fn(() => false),
    hasSendToSessionLock: vi.fn(() => false),
    buildCreateOptsForQueuedSession: vi.fn(async () => createOpts),
    enqueueQueuedMessage: vi.fn((_sessionId, item) => {
      queuedItems.push(item);
    }),
    sendToSessionInternal: vi.fn(async () => ({
      ok: true,
      targetSessionId: 'target-session',
      agentKind: 'codex',
      wakeKind: 'resumed',
      targetTitle: dbRow.title,
      targetLastUserSendAt: new Date(dbRow.userSendAt).toISOString(),
    } as const)),
    createDbMessage: vi.fn(async () => {
      order.push('db');
    }),
    beginDirectTurnChangeSet: vi.fn(async () => {
      order.push('change-set');
    }),
    abortDirectTurnChangeSet: vi.fn(() => {
      order.push('abort-change-set');
    }),
    resolveWorkerSenderLabel: vi.fn(async (_workerId, fallback) => fallback),
    isSessionRunningError: vi.fn((err) =>
      err instanceof Error && (err as { code?: string }).code === 'SESSION_RUNNING'
    ),
    log: mocks.logger,
    ...overrides,
  };
  const dispatcher = createOrcaInterAgentDispatcher(deps);
  return { dispatcher, deps, order, queuedItems, liveSession };
}

function firstQueuedItem(items: AgentInputQueuedMessage[]): AgentInputQueuedMessage {
  const item = items[0];
  expect(item).toBeDefined();
  if (!item) throw new Error('expected a queued item');
  return item;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('reserved replacement input', () => {
  const replacement = {
    targetSessionId: 'target-session', rawContent: 'replacement', source: 'lead' as const,
    senderLabel: 'Lead', workerId: 'worker-1', meta: { source: 'orca', context: 'interrupt' },
  };

  it('restores pending input before reserving and never dispatches the replacement directly', async () => {
    const events: string[] = [];
    const h = createHarness({
      ensureQueueRestored: async () => { events.push('restore'); return true; },
      reserveNextInput: (_sessionId, item) => { events.push('reserve'); expect(item.origin).toMatchObject({ displayText: 'replacement' }); },
    });
    await expect(h.dispatcher.reserveNextOrcaInterAgentMessage({ ...replacement,
      onReserved: () => { events.push('reserved'); },
    })).resolves.toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1' });
    expect(events).toEqual(['restore', 'reserve', 'reserved']);
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
  });

  it('does not reserve when queue restoration fails or authority is revoked during restoration', async () => {
    let current = true;
    const reserve = vi.fn();
    const h = createHarness({ ensureQueueRestored: async () => false, reserveNextInput: reserve });
    await expect(h.dispatcher.reserveNextOrcaInterAgentMessage(replacement)).resolves.toMatchObject({ ok: false });
    h.deps.ensureQueueRestored = async () => { current = false; return true; };
    await expect(h.dispatcher.reserveNextOrcaInterAgentMessage({ ...replacement,
      beforeReserve: async () => { if (!current) throw new Error('revoked'); },
    })).rejects.toThrow('revoked');
    expect(reserve).not.toHaveBeenCalled();
  });
});

describe('sender-chosen steering into an active turn', () => {
  const report = {
    targetSessionId: 'target-session', rawContent: 'Completed work', source: 'worker' as const,
    senderLabel: 'Worker', workerId: 'worker-1', meta: { source: 'orca', context: 'report-test' },
  };
  const steerReport = { ...report, delivery: 'steer' as const };
  function setup(outcome: 'steered' | 'queued' | 'not-attempted' | 'rejected' = 'steered') {
    const live = { ...createLiveSession(async () => ({ accepted: true })),
      isTurnRunning: vi.fn(() => true), getTurnGeneration: vi.fn(() => 7),
      capabilities: { sameTurnSteer: { supported: true } }, remoteHostId: 'awb' as string | null };
    const steer = vi.fn<NonNullable<OrcaInterAgentDispatcherDeps<TestSessionMeta>['steerControlInput']>>(async () => outcome);
    const h = createHarness({ getLiveSession: () => live, steerControlInput: steer,
      shouldQueueNewTurn: () => true,
      resolveWorkerSenderLabel: async () => 'reviewer',
    });
    return { ...h, live, steer };
  }
  it('includes resolved role and worker_id in the model-visible report', async () => {
    const h = setup();
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(steerReport);
    expect(h.steer.mock.calls[0]?.[1].text).toContain('role=reviewer');
    expect(h.steer.mock.calls[0]?.[1].text).toContain('worker_id=worker-1');
  });
  it.each(['steered', 'queued'] as const)('preserves image files when steer is %s', async outcome => {
    const h = setup(outcome);
    h.deps.validateImageAttachments = async () => ({ ok: true, images: [
      { path: 'C:\\image.png', name: 'image.png', ext: 'png', size: 12, mimeType: 'image/png' },
    ] });
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, imagePaths: ['C:\\image.png'] });
    expect(result).toMatchObject({ ok: true, mode: outcome });
    expect(h.steer.mock.calls[0]?.[1].files).toEqual([expect.objectContaining({
      path: 'C:\\image.png', mimeType: 'image/png', pathOrigin: 'desktop-host', category: 'image',
    })]);
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
  });
  it('uses same-turn delivery with Orca identity and never runs turn-start callbacks', async () => {
    const h = setup();
    const accepted = vi.fn();
    const commit = vi.fn();
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted, onAcceptedCommit: commit });
    expect(result).toMatchObject({ ok: true, mode: 'steered', clientId: 'client-1' });
    expect(result).not.toHaveProperty('steerFallbackReason');
    expect(h.steer).toHaveBeenCalledWith('target-session', expect.objectContaining({
      clientId: 'client-1',
      persistedContent: '{"orcaSource":"worker","content":"Completed work"}',
      origin: { kind: 'orca', senderLabel: 'reviewer', displayText: 'Completed work' },
    }), { session: h.live, turnGeneration: 7 });
    // The message joined the running turn; accepted would claim a new turn's identity.
    expect(accepted).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    const item = h.steer.mock.calls[0]?.[1];
    if (!item) throw new Error('expected steered item');
    expect(h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', item)).toBeUndefined();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    expect(h.live.send).not.toHaveBeenCalled();
    expect(h.deps.createDbMessage).not.toHaveBeenCalled();
    expect(h.deps.beginDirectTurnChangeSet).not.toHaveBeenCalled();
  });
  it.each(['worker', 'lead'] as const)('keeps %s messages queued unless the sender asks to steer', async (source) => {
    const h = setup();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source }))
      .toMatchObject({ ok: true, mode: 'queued' });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(h.steer).not.toHaveBeenCalled();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...report, source }))
      .not.toHaveProperty('steerFallbackReason');
  });
  it('steers Lead messages into a worker turn on an AWB session when chosen', async () => {
    const h = setup();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...steerReport, source: 'lead', senderLabel: 'Lead',
    })).toMatchObject({ ok: true, mode: 'steered' });
    expect(h.steer).toHaveBeenCalledOnce();
  });
  it('dispatches directly to an idle target without a fallback reason', async () => {
    const h = setup();
    h.live.isTurnRunning.mockReturnValue(false);
    h.deps.shouldQueueNewTurn = () => false;
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(steerReport);
    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(result).not.toHaveProperty('steerFallbackReason');
    expect(h.steer).not.toHaveBeenCalled();
  });
  it('acknowledges retained queue ownership without enqueueing a duplicate', async () => {
    const h = setup('queued');
    const accepted = vi.fn();
    const commit = vi.fn();
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted, onAcceptedCommit: commit });
    expect(result).toMatchObject({ ok: true, mode: 'queued', clientId: 'client-1', steerFallbackReason: 'STEER_UNCERTAIN' });
    expect(accepted).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    const item = h.steer.mock.calls[0]?.[1];
    if (!item) throw new Error('expected retained report');
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', item);
    expect(accepted).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', {
      persistUserMessage: { clientId: item.clientId, content: item.persistedContent, delivery: 'turn' },
    }, { kind: 'session-dispatch', source: 'maker-ipc', dispatched: true });
    expect(commit).toHaveBeenCalledOnce();
  });
  it('fails a screening rejection instead of retrying it through the queue', async () => {
    const h = setup('rejected');
    const accepted = vi.fn();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted }))
      .toMatchObject({ ok: false, dispatchOutcome: { code: 'SEND_FAILED' } });
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
    expect(h.live.send).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
  });
  it('falls back to the ordinary path after an undelivered attempt', async () => {
    const h = setup('not-attempted');
    const accepted = vi.fn();
    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...steerReport, onAccepted: accepted });
    expect(result).toMatchObject({ ok: true, mode: 'queued', steerFallbackReason: 'INPUT_BOUNDARY_BUSY' });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(accepted).not.toHaveBeenCalled();
    const [, queued] = vi.mocked(h.deps.enqueueQueuedMessage).mock.calls[0] ?? [];
    if (!queued) throw new Error('expected queued report');
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    expect(accepted).toHaveBeenCalledOnce();
  });
  it.each([
    ['unsupported', 'STEER_UNSUPPORTED', 0],
    ['send-lock', 'INPUT_BOUNDARY_BUSY', 0],
    ['guarded', 'INPUT_BOUNDARY_BUSY', 1],
    ['generation', 'INPUT_BOUNDARY_BUSY', 0],
    ['replacement', 'INPUT_BOUNDARY_BUSY', 0],
  ] as const)('queues with a reason for %s', async (reason, steerFallbackReason, steerCalls) => {
    const h = setup(reason === 'guarded' ? 'not-attempted' : 'steered');
    if (reason === 'unsupported') h.live.capabilities.sameTurnSteer.supported = false;
    if (reason === 'send-lock') h.deps.hasSendToSessionLock = () => true;
    if (reason === 'generation') h.deps.buildCreateOptsForQueuedSession = async () => {
      h.live.getTurnGeneration.mockReturnValue(8);
      return { agentKind: 'codex', model: 'gpt-5.4', workingDir: 'C:\\repo' };
    };
    if (reason === 'replacement') h.deps.buildCreateOptsForQueuedSession = async () => {
      h.deps.getLiveSession = () => ({ ...h.live });
      return { agentKind: 'codex', model: 'gpt-5.4', workingDir: 'C:\\repo' };
    };
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(steerReport))
      .toMatchObject({ ok: true, mode: 'queued', steerFallbackReason });
    expect(h.deps.enqueueQueuedMessage).toHaveBeenCalledOnce();
    expect(h.steer).toHaveBeenCalledTimes(steerCalls);
  });
});

describe('Orca accepted commit lifecycle', () => {
  const request = {
    targetSessionId: 'target-session', rawContent: 'Implement feature', source: 'lead' as const,
    senderLabel: 'Lead', meta: { source: 'orca', context: 'accepted-commit-regression' },
  };
  const sendOpts = { persistUserMessage: { clientId: 'client-1', content: 'task', delivery: 'turn' as const } };
  const dispatched = { kind: 'session-dispatch' as const, source: 'maker-ipc', dispatched: true as const };

  it('commits direct accepted side effects only after vendor dispatch succeeds', async () => {
    const h = createHarness();
    const commit = vi.fn(() => { h.order.push('commit'); });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: () => { h.order.push('accepted'); }, onAcceptedCommit: commit,
    })).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(h.order).toEqual(['send-called', 'db', 'change-set', 'accepted', 'vendor-released', 'commit']);
    expect(commit).toHaveBeenCalledOnce();
  });

  it('commits queued accepted side effects only after vendor dispatch succeeds and only once', async () => {
    const h = createHarness({ shouldQueueNewTurn: () => true });
    const accepted = vi.fn();
    const commit = vi.fn();
    const rollback = vi.fn();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: accepted, onAcceptedRollback: rollback, onAcceptedCommit: commit,
    })).toMatchObject({ ok: true, mode: 'queued' });
    expect(accepted).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems));
    expect(accepted).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', sendOpts, dispatched);
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', sendOpts, dispatched);
    await h.dispatcher.rollbackQueuedOrcaInterAgentAcceptedCallback('target-session', 'client-1');
    expect(commit).toHaveBeenCalledOnce();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('never commits queued side effects without a preceding accepted callback', async () => {
    const h = createHarness({ shouldQueueNewTurn: () => true });
    const commit = vi.fn();
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...request, onAccepted: vi.fn(), onAcceptedCommit: commit });
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', sendOpts, dispatched);
    expect(commit).not.toHaveBeenCalled();
    expect(h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems))).toBeUndefined();
  });

  it('rolls back queued accepted side effects without commit when vendor dispatch fails', async () => {
    const h = createHarness({ shouldQueueNewTurn: () => true });
    const rollback = vi.fn();
    const commit = vi.fn();
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({ ...request, onAccepted: vi.fn(), onAcceptedRollback: rollback, onAcceptedCommit: commit });
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems));
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', sendOpts, {
      kind: 'session-dispatch', source: 'maker-ipc', dispatched: false, reason: 'cancelled-before-dispatch',
      context: 'accepted-commit-regression', message: 'cancelled',
    });
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it('passes accepted cancellation through the queued boundary for rollback without commit', async () => {
    const h = createHarness({ shouldQueueNewTurn: () => true });
    const cancelled = new AcceptedCallbackDispatchCancelled('cancel task');
    const rollback = vi.fn();
    const commit = vi.fn();
    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: () => { throw cancelled; }, onAcceptedRollback: rollback, onAcceptedCommit: commit,
    });
    await expect(h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems))).rejects.toBe(cancelled);
    await h.dispatcher.rollbackQueuedOrcaInterAgentAcceptedCallback('target-session', 'client-1');
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(['cancelled', 'throws', 'accepted-cancelled'] as const)('rolls back direct %s after accepted without commit', async (failure) => {
    const h = createHarness();
    const rollback = vi.fn();
    const commit = vi.fn();
    const vendor = vi.fn();
    h.liveSession.send.mockImplementation(async (_message, opts) => {
      await opts?.onAccepted?.();
      vendor();
      if (failure === 'throws') throw new Error('vendor dispatch failed');
      return { accepted: false, reason: 'cancelled-before-dispatch' };
    });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: () => {
        if (failure === 'accepted-cancelled') throw new AcceptedCallbackDispatchCancelled('cancel task');
      }, onAcceptedRollback: rollback, onAcceptedCommit: commit,
    })).toMatchObject({ ok: false });
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    expect(h.deps.abortDirectTurnChangeSet).toHaveBeenCalledOnce();
    expect(vendor).toHaveBeenCalledTimes(failure === 'accepted-cancelled' ? 0 : 1);
  });

  it('rolls back accepted side effects before requeueing a direct SESSION_RUNNING race', async () => {
    const h = createHarness();
    const accepted = vi.fn();
    const rollback = vi.fn();
    const commit = vi.fn();
    h.liveSession.send.mockImplementation(async (_message, opts) => {
      await opts?.onAccepted?.();
      throw Object.assign(new Error('Session is running'), { code: 'SESSION_RUNNING' });
    });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: accepted, onAcceptedRollback: rollback, onAcceptedCommit: commit,
    })).toMatchObject({ ok: true, mode: 'queued' });
    expect(accepted).toHaveBeenCalledOnce();
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems));
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', sendOpts, dispatched);
    expect(accepted).toHaveBeenCalledTimes(2);
    expect(commit).toHaveBeenCalledOnce();
  });

  it.each(['resumed', 'already-active', 'created'] as const)('commits cold/lazy %s only after accepted and successful dispatch', async (wakeKind) => {
    const h = createHarness({ getLiveSession: () => null });
    const commit = vi.fn(() => { h.order.push('commit'); });
    h.deps.sendToSessionInternal = vi.fn<(params: OrcaInterAgentSendToSessionInternalParams) => Promise<OrcaInterAgentSendToSessionInternalResult>>(async (params) => {
      expect(params.onAcceptedCommit).toBe(commit);
      await params.onAccepted?.();
      expect(commit).not.toHaveBeenCalled();
      h.order.push('vendor-released');
      return { ok: true, targetSessionId: 'target-session', agentKind: 'codex', wakeKind, targetTitle: null, targetLastUserSendAt: null };
    });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: () => { h.order.push('accepted'); }, onAcceptedCommit: commit,
    })).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(h.order).toEqual(['accepted', 'vendor-released', 'commit']);
    expect(commit).toHaveBeenCalledOnce();
  });

  it('defers cold/lazy queued commit until its later vendor dispatch', async () => {
    const h = createHarness({ getLiveSession: () => null });
    const accepted = vi.fn();
    const rollback = vi.fn();
    const commit = vi.fn();
    h.deps.sendToSessionInternal = vi.fn<(params: OrcaInterAgentSendToSessionInternalParams) => Promise<OrcaInterAgentSendToSessionInternalResult>>(async (params) => {
      expect(params.onAcceptedCommit).toBe(commit);
      h.dispatcher.registerQueuedOrcaInterAgentAcceptedCallback(params.clientId, params.onAccepted!, params.onAcceptedRollback, params.onAcceptedCommit);
      return { ok: true, targetSessionId: 'target-session', agentKind: 'codex', wakeKind: 'queued', targetTitle: null, targetLastUserSendAt: null };
    });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: accepted, onAcceptedRollback: rollback, onAcceptedCommit: commit,
    })).toMatchObject({ ok: true, mode: 'queued' });
    expect(accepted).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', { clientId: 'client-1' } as AgentInputQueuedMessage);
    expect(commit).not.toHaveBeenCalled();
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback('target-session', sendOpts, dispatched);
    expect(accepted).toHaveBeenCalledOnce();
    expect(commit).toHaveBeenCalledOnce();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('rolls back cold/lazy accepted state before a queued receipt without committing it', async () => {
    const h = createHarness({ getLiveSession: () => null });
    const rollback = vi.fn();
    const commit = vi.fn();
    h.deps.sendToSessionInternal = vi.fn<(params: OrcaInterAgentSendToSessionInternalParams) => Promise<OrcaInterAgentSendToSessionInternalResult>>(async (params) => {
      await params.onAccepted?.();
      return { ok: true, targetSessionId: 'target-session', agentKind: 'codex', wakeKind: 'queued', targetTitle: null, targetLastUserSendAt: null };
    });
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: vi.fn(), onAcceptedRollback: rollback, onAcceptedCommit: commit,
    })).toMatchObject({ ok: true, mode: 'queued' });
    expect(rollback).toHaveBeenCalledOnce();
    expect(commit).not.toHaveBeenCalled();
  });

  it('logs an ordinary commit failure without rolling back a dispatched turn', async () => {
    const h = createHarness();
    const rollback = vi.fn();
    expect(await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      ...request, onAccepted: vi.fn(), onAcceptedRollback: rollback,
      onAcceptedCommit: () => { throw new Error('commit failed'); },
    })).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(rollback).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith('accepted callback failed', expect.objectContaining({ err: 'commit failed' }));
  });
});

describe('Orca lead/worker dispatcher', () => {
  it('runs direct accepted side effects after DB persistence and before vendor turn release', async () => {
    const h = createHarness();

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Implement feature',
      source: 'lead',
      senderLabel: 'Lead',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'direct-test' },
      onAccepted: async () => {
        h.order.push('accepted');
      },
    });

    expect(result).toMatchObject({
      ok: true,
      mode: 'dispatched',
      clientId: 'client-1',
      dispatchOutcome: { kind: 'session-dispatch', source: 'orca', dispatched: true },
      targetTitle: 'Target Session',
      targetLastUserSendAt: '2026-06-12T01:02:03.000Z',
    });
    expect(h.order).toEqual(['send-called', 'db', 'change-set', 'accepted', 'vendor-released']);
    expect(h.deps.beginDirectTurnChangeSet).toHaveBeenCalledWith('target-session', 'client-1');
    expect(h.deps.abortDirectTurnChangeSet).not.toHaveBeenCalled();
    expect(h.deps.createDbMessage).toHaveBeenCalledWith('target-session', {
      clientId: 'client-1',
      role: 'user',
      content: '{"orcaSource":"lead","content":"Implement feature"}',
      agentMeta: { origin: { kind: 'orca', senderLabel: 'Lead', displayText: 'Implement feature' } },
    });
    expect(h.liveSession.send).toHaveBeenCalledWith(
      {
        type: 'user',
        content:
          '[From Orca Lead]\nImplement feature\n\n---\n(Bridge note: your worker_id for tool calls is worker-1.)',
      },
      expect.objectContaining({ throwOnStartFailure: true }),
    );
  });

  it('delays queued accepted side effects until the coordinator accepted hook runs', async () => {
    const accepted = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Queued task',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'queued-test' },
      onAccepted: accepted,
    });

    expect(result).toMatchObject({ ok: true, mode: 'queued' });
    expect(accepted).not.toHaveBeenCalled();
    expect(h.queuedItems).toHaveLength(1);
    expect(h.deps.beginDirectTurnChangeSet).not.toHaveBeenCalled();

    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', firstQueuedItem(h.queuedItems));

    expect(accepted).toHaveBeenCalledTimes(1);
  });

  it('discards queued accepted callbacks without rollback when the queued item never ran', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Discard me',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'discard-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    const queued = firstQueuedItem(h.queuedItems);
    h.dispatcher.discardQueuedOrcaInterAgentAcceptedCallback(queued.clientId);
    await h.dispatcher.rollbackQueuedOrcaInterAgentAcceptedCallback('target-session', queued.clientId);

    expect(accepted).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('does not roll back direct dispatch failures before accepted runs', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const h = createHarness({
      getLiveSession: vi.fn(() =>
        createLiveSession(async () => {
          h.order.push('send-called');
          return { accepted: false, reason: 'cancelled-before-dispatch' };
        })
      ),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Will fail before accepted',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'pre-accept-failure-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    expect(result).toMatchObject({
      ok: false,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'orca',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
      },
    });
    expect(h.order).toEqual(['send-called']);
    expect(h.deps.createDbMessage).not.toHaveBeenCalled();
    expect(accepted).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
  });

  it('rolls back direct accepted side effects when dispatch fails after accepted', async () => {
    const accepted = vi.fn(() => {
      h.order.push('accepted');
    });
    const rollback = vi.fn(() => {
      h.order.push('rollback');
    });
    const h = createHarness({
      getLiveSession: vi.fn(() =>
        createLiveSession(async (_message, opts) => {
          h.order.push('send-called');
          await opts?.onAccepted?.();
          h.order.push('send-returned-cancelled');
          return { accepted: false, reason: 'cancelled-before-dispatch' };
        })
      ),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Will cancel',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'rollback-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    expect(result).toMatchObject({
      ok: false,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'orca',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
      },
    });
    expect(h.order).toEqual([
      'send-called',
      'db',
      'change-set',
      'accepted',
      'send-returned-cancelled',
      'abort-change-set',
      'rollback',
    ]);
    expect(h.deps.abortDirectTurnChangeSet).toHaveBeenCalledWith('target-session');
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it('leaves lazy-resume turn capture to sendToSessionInternal', async () => {
    const h = createHarness({
      getLiveSession: vi.fn(() => null),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Resume target',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'resume-test' },
    });

    expect(result).toMatchObject({ ok: true, mode: 'dispatched' });
    expect(h.deps.sendToSessionInternal).toHaveBeenCalledWith(expect.objectContaining({
      targetSessionId: 'target-session',
      clientId: 'client-1',
    }));
    expect(h.deps.beginDirectTurnChangeSet).not.toHaveBeenCalled();
    expect(h.deps.abortDirectTurnChangeSet).not.toHaveBeenCalled();
  });

  it('rolls back queued accepted side effects when dispatch settles as not dispatched', async () => {
    const accepted = vi.fn();
    const rollback = vi.fn();
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
    });

    await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Queued failure',
      source: 'lead',
      senderLabel: 'Lead',
      meta: { source: 'orca', context: 'queued-rollback-test' },
      onAccepted: accepted,
      onAcceptedRollback: rollback,
    });

    const queued = firstQueuedItem(h.queuedItems);
    await h.dispatcher.runQueuedOrcaInterAgentAcceptedCallback('target-session', queued);
    await h.dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(
      'target-session',
      {
        persistUserMessage: {
          clientId: queued.clientId,
          content: queued.persistedContent,
          delivery: 'turn',
        },
      },
      {
        kind: 'session-dispatch',
        source: 'maker-ipc',
        dispatched: false,
        reason: 'cancelled-before-dispatch',
        context: 'queued-rollback-test',
        message: 'Session send was cancelled before vendor dispatch: queued-rollback-test',
      },
    );

    expect(accepted).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledTimes(1);
  });

  it('returns receipt fields and preserves queued Orca origin metadata', async () => {
    const h = createHarness({
      shouldQueueNewTurn: vi.fn(() => true),
      resolveWorkerSenderLabel: vi.fn(async () => 'Reviewer'),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
      targetSessionId: 'target-session',
      rawContent: 'Done',
      source: 'worker',
      senderLabel: 'Worker',
      workerId: 'worker-1',
      meta: { source: 'orca', context: 'receipt-test' },
    });

    expect(result).toEqual({
      ok: true,
      mode: 'queued',
      clientId: 'client-1',
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'orca',
        dispatched: true,
        wakeKind: 'queued',
      },
      targetTitle: 'Target Session',
      targetLastUserSendAt: '2026-06-12T01:02:03.000Z',
    });
    expect(h.queuedItems[0]).toMatchObject({
      clientId: 'client-1',
      text: '[From Orca Worker]\n(Worker identity: worker_id=worker-1, role=Reviewer.)\nDone',
      persistedContent: '{"orcaSource":"worker","content":"Done"}',
      origin: {
        kind: 'orca',
        senderLabel: 'Reviewer',
        displayText: 'Done',
      },
    });
  });
});

describe('Orca image attachments', () => {
  const request = {
    targetSessionId: 'target-session', rawContent: 'look at this', source: 'lead' as const,
    senderLabel: 'Lead', meta: { source: 'orca', context: 'image-attachments' },
    imagePaths: ['/abs/shot.png'],
  };
  const validatedImage = {
    ok: true as const,
    images: [{ path: '/abs/shot.png', name: 'shot.png', ext: 'png', size: 10, mimeType: 'image/png' }],
  };

  it('queues an image message for a target without a live session instead of dropping the image', async () => {
    const h = createHarness({
      getLiveSession: () => null,
      validateImageAttachments: vi.fn(async () => validatedImage),
    });

    await expect(h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(request))
      .resolves.toMatchObject({ ok: true, mode: 'queued' });
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
    expect(firstQueuedItem(h.queuedItems).files).toEqual([
      expect.objectContaining({ path: '/abs/shot.png', category: 'image', pathOrigin: 'desktop-host' }),
    ]);
  });

  it('rejects image attachments for SSH remote targets without sending anything', async () => {
    const h = createHarness({
      getSessionRowSnapshot: async () => ({
        title: 'Target Session',
        status: 'active',
        userSendAt: Date.parse('2026-06-12T01:02:03.000Z'),
        remoteHostId: 'ssh-host-1',
      }),
      validateImageAttachments: vi.fn(async () => validatedImage),
    });

    const result = await h.dispatcher.dispatchOrEnqueueOrcaInterAgentMessage(request);
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).toContain('SSH remote targets are not supported');
    expect(h.liveSession.send).not.toHaveBeenCalled();
    expect(h.deps.sendToSessionInternal).not.toHaveBeenCalled();
    expect(h.deps.enqueueQueuedMessage).not.toHaveBeenCalled();
  });
});
