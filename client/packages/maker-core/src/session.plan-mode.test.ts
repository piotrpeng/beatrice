import { describe, expect, it, vi } from 'vitest';

import { Session } from './session.js';
import type { AgentSessionHandle } from './agents/base-agent.js';

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function createSession(options: {
  supported?: boolean;
  armed?: boolean | null;
  execution?: () => boolean | null;
  setPlanMode?: (enabled: boolean) => Promise<void>;
  close?: () => Promise<void>;
} = {}) {
  let armed = options.armed === undefined ? false : options.armed;
  let executing = false;
  const eventsEnded = deferred();
  const logger = {
    trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
    child() { return logger; },
  };
  const setPlanMode = vi.fn(options.setPlanMode ?? (async (enabled: boolean) => { armed = enabled; }));
  const handle = {
    id: 'plan-thread', agentKind: 'codex', model: 'gpt-5.4',
    setInteractionResolver() {},
    getPlanMode: () => armed,
    ...(options.execution ? { getExecutionPlanMode: options.execution } : {}),
    setPlanMode,
    async send() { executing = armed === true; armed = false; },
    async *events() { await eventsEnded.promise; },
    async close() { await options.close?.(); eventsEnded.resolve(); },
    async detach() { await options.close?.(); eventsEnded.resolve(); },
  } as unknown as AgentSessionHandle;
  const session = new Session({
    id: 'plan-session', agentKind: 'codex', workDir: '/repo', handle,
    capabilities: { planMode: { supported: options.supported ?? true } } as never,
    logger, turnStallMs: 0,
  });
  return { session, handle, setPlanMode, isExecuting: () => executing };
}

describe('Session stable Plan boundary', () => {
  it('reads actual execution state after a real send consumes the UI selection', async () => {
    let fixture!: ReturnType<typeof createSession>;
    fixture = createSession({ armed: true, execution: () => fixture.isExecuting() });
    const { session } = fixture;
    await session.send('make a plan');
    expect(session.getPlanMode()).toBe(false);
    expect(session.stablePlanModeState).toEqual({ enabled: true, generation: 0 });
    await session.close();
  });

  it('uses the live execution getter even when it disagrees with the armed selection', () => {
    let executing: boolean | null = true;
    const { session } = createSession({ execution: () => executing });
    expect(session.stablePlanModeState).toEqual({ enabled: true, generation: 0 });
    executing = false;
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 0 });
    executing = null;
    expect(session.stablePlanModeState).toBeNull();
  });

  it('falls back to the provider Plan selection and fails closed for unknown state', () => {
    expect(createSession().session.stablePlanModeState).toEqual({ enabled: false, generation: 0 });
    expect(createSession({ armed: true }).session.stablePlanModeState).toEqual({ enabled: true, generation: 0 });
    expect(createSession({ armed: null }).session.stablePlanModeState).toBeNull();
  });

  it('treats unsupported Plan as disabled without consulting an unknown provider getter', async () => {
    const execution = vi.fn(() => null);
    const { session, setPlanMode } = createSession({ supported: false, execution });
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 0 });
    expect(execution).not.toHaveBeenCalled();
    await expect(session.setPlanMode(true)).rejects.toThrow();
    expect(setPlanMode).not.toHaveBeenCalled();
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 0 });
  });

  it('invalidates synchronously until an asynchronous provider switch settles', async () => {
    const switchDone = deferred();
    let enabled = false;
    const { session } = createSession({ execution: () => enabled, setPlanMode: async (target) => {
      await switchDone.promise;
      enabled = target;
    } });
    const before = session.stablePlanModeState;
    const switching = session.setPlanMode(true);
    expect(session.stablePlanModeState).toBeNull();
    switchDone.resolve();
    await switching;
    expect(session.stablePlanModeState).toEqual({ enabled: true, generation: 1 });
    expect(before).toEqual({ enabled: false, generation: 0 });
  });

  it('keeps the boundary closed until every overlapping switch settles', async () => {
    const first = deferred();
    const second = deferred();
    let enabled = false;
    const { session, setPlanMode } = createSession({ execution: () => enabled, setPlanMode: async (target) => {
      await (target ? first : second).promise;
      enabled = target;
    } });
    const enabling = session.setPlanMode(true);
    const disabling = session.setPlanMode(false);
    expect(setPlanMode).toHaveBeenCalledTimes(2);
    first.resolve();
    await enabling;
    expect(session.stablePlanModeState).toBeNull();
    second.resolve();
    await disabling;
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 2 });
  });

  it('does not revive an earlier approval after a rejected switch', async () => {
    const switchDone = deferred();
    const { session } = createSession({ setPlanMode: () => switchDone.promise });
    const switching = session.setPlanMode(true);
    const rejected = expect(switching).rejects.toThrow('RPC failed');
    expect(session.stablePlanModeState).toBeNull();
    switchDone.reject(new Error('RPC failed'));
    await rejected;
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 1 });
  });

  it('counts a synchronous provider throw as an invalidation and releases in-flight state', async () => {
    const { session } = createSession({ setPlanMode: () => { throw new Error('sync failure'); } });
    await expect(session.setPlanMode(true)).rejects.toThrow('sync failure');
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 1 });
  });

  it('preserves the generation for an idle no-op but invalidates a round trip', async () => {
    const { session, setPlanMode } = createSession();
    await session.setPlanMode(false);
    expect(setPlanMode).not.toHaveBeenCalled();
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 0 });
    await session.setPlanMode(true);
    await session.setPlanMode(false);
    expect(session.stablePlanModeState).toEqual({ enabled: false, generation: 2 });
  });

  it('checks UI selection for no-op while retaining actual execution Plan protection', async () => {
    const { session, setPlanMode } = createSession({ execution: () => true });
    await session.setPlanMode(false);
    expect(setPlanMode).not.toHaveBeenCalled();
    expect(session.stablePlanModeState).toEqual({ enabled: true, generation: 0 });
  });

  it.each(['close', 'detach'] as const)('fails closed from the synchronous %s boundary', async (method) => {
    const shutdown = deferred();
    const { session, setPlanMode } = createSession({ close: () => shutdown.promise });
    const closing = session[method]();
    expect(session.stablePlanModeState).toBeNull();
    await expect(session.setPlanMode(true)).rejects.toThrow();
    expect(setPlanMode).not.toHaveBeenCalled();
    shutdown.resolve();
    await closing;
    expect(session.stablePlanModeState).toBeNull();
  });
});
