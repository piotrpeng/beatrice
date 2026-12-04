// Modified by the Kwork project.
import { describe, expect, it, vi } from 'vitest';
import { createOrcaWorkerResumeScheduler, type OrcaWorkerResumeSchedulerDeps } from '../orcaWorkerResumeScheduler';

type Target = { sessionId: string; teamId: string };
type Runtime = { id: string };
const target: Target = { sessionId: 'worker-1', teamId: 'team-1' };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
function setup(overrides: Partial<OrcaWorkerResumeSchedulerDeps<Target, string, Runtime>> = {}) {
  let live: Runtime | null = null;
  const deps: OrcaWorkerResumeSchedulerDeps<Target, string, Runtime> = {
    withSessionLock: vi.fn(async (_id, operation) => operation()),
    getLiveSession: vi.fn(() => live),
    isActiveTarget: vi.fn(async () => true),
    prepare: vi.fn(async () => 'stored-config'),
    bootstrap: vi.fn(async () => { live = { id: 'new-runtime' }; return live; }),
    markResumed: vi.fn(async () => undefined),
    closeResumed: vi.fn(async () => { live = null; }),
    onBackgroundError: vi.fn(),
    ...overrides,
  };
  return { deps, scheduler: createOrcaWorkerResumeScheduler(deps), setLive(value: Runtime | null) { live = value; } };
}

describe('OrcaWorkerResumeScheduler D1943', () => {
  it('coalesces duplicate cold resumes inside the session send lock', async () => {
    const { deps, scheduler } = setup();
    const first = scheduler.request(target);
    const second = scheduler.request(target);
    expect(second).toBe(first);
    await expect(first).resolves.toBe(true);
    expect(deps.withSessionLock).toHaveBeenCalledOnce();
    expect(deps.bootstrap).toHaveBeenCalledOnce();
    expect(deps.markResumed).toHaveBeenCalledWith(target, { id: 'new-runtime' }, expect.any(Function));
    await expect(scheduler.request(target)).resolves.toBe(false);
    expect(deps.bootstrap).toHaveBeenCalledOnce();
  });

  it('cancels while waiting for the send lock without preparing or bootstrapping', async () => {
    const gate = deferred<void>();
    const { deps, scheduler } = setup({ withSessionLock: async (_id, operation) => { await gate.promise; return operation(); } });
    const result = scheduler.request(target);
    scheduler.cancel(target.sessionId);
    gate.resolve();
    await expect(result).rejects.toThrow('cancelled');
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.bootstrap).not.toHaveBeenCalled();
  });

  it('cancels every queued cold resume across an owner boundary', async () => {
    const gate = deferred<void>();
    const { deps, scheduler } = setup({ withSessionLock: async (_id, operation) => { await gate.promise; return operation(); } });
    const first = scheduler.request(target);
    const second = scheduler.request({ ...target, sessionId: 'worker-2' });
    scheduler.cancelAll();
    gate.resolve();
    await expect(first).rejects.toThrow('cancelled');
    await expect(second).rejects.toThrow('cancelled');
    expect(deps.bootstrap).not.toHaveBeenCalled();
  });

  it('rejects a revoked guard after prepare before creating a runtime', async () => {
    let current = true;
    const { deps, scheduler } = setup({ prepare: vi.fn(async () => { current = false; return 'config'; }) });
    await expect(scheduler.request(target, async () => { if (!current) throw new Error('permission changed'); })).rejects.toThrow('permission changed');
    expect(deps.bootstrap).not.toHaveBeenCalled();
  });

  it('rejects a target retired during prepare and skips bootstrap', async () => {
    let active = true;
    const { deps, scheduler } = setup({
      isActiveTarget: vi.fn(async () => active),
      prepare: vi.fn(async () => { active = false; return 'config'; }),
    });
    await expect(scheduler.request(target)).rejects.toThrow('no longer active');
    expect(deps.bootstrap).not.toHaveBeenCalled();
  });

  it('closes its own runtime when cancelled during bootstrap and never marks resumed', async () => {
    const started = deferred<void>();
    const gate = deferred<void>();
    const runtime = { id: 'bootstrapped' };
    const { deps, scheduler, setLive } = setup({ bootstrap: vi.fn(async () => {
      started.resolve(); await gate.promise; setLive(runtime); return runtime;
    }) });
    const result = scheduler.request(target);
    await started.promise;
    scheduler.cancel(target.sessionId);
    gate.resolve();
    await expect(result).rejects.toThrow('cancelled');
    expect(deps.closeResumed).toHaveBeenCalledWith(target, runtime);
    expect(deps.markResumed).not.toHaveBeenCalled();
  });

  it.each(['cancel', 'retire', 'replace'] as const)('fences the markResumed adapter before its mutation when %s occurs during its lookup', async (change) => {
    let active = true;
    const mutation = vi.fn();
    const { deps, scheduler, setLive } = setup({
      isActiveTarget: vi.fn(async () => active),
      markResumed: vi.fn(async (_target, _runtime, assertCurrent) => {
        await Promise.resolve();
        if (change === 'cancel') scheduler.cancel(target.sessionId);
        if (change === 'retire') active = false;
        if (change === 'replace') setLive({ id: 'replacement' });
        await assertCurrent?.();
        mutation();
      }),
    });
    await expect(scheduler.request(target)).rejects.toThrow();
    expect(mutation).not.toHaveBeenCalled();
    if (change === 'replace') expect(deps.closeResumed).not.toHaveBeenCalled();
    else expect(deps.closeResumed).toHaveBeenCalledOnce();
  });

  it('checks the guard after markResumed and closes the new runtime on revocation', async () => {
    let current = true;
    const { deps, scheduler } = setup({ markResumed: vi.fn(async () => { current = false; }) });
    await expect(scheduler.request(target, async () => { if (!current) throw new Error('account changed'); })).rejects.toThrow('account changed');
    expect(deps.closeResumed).toHaveBeenCalledOnce();
  });

  it('never closes a replacement runtime that took over the same session ID', async () => {
    const { deps, scheduler, setLive } = setup({ markResumed: vi.fn(async () => { setLive({ id: 'replacement' }); }) });
    await expect(scheduler.request(target)).rejects.toThrow('runtime changed');
    expect(deps.closeResumed).not.toHaveBeenCalled();
  });

  it('allows a fresh request after cancellation without the old flight deleting the new one', async () => {
    const gate = deferred<void>();
    let lockTail = Promise.resolve();
    const { deps, scheduler } = setup({ withSessionLock: (_id, operation) => {
      const result = lockTail.then(() => gate.promise).then(operation);
      lockTail = result.then(() => undefined, () => undefined);
      return result;
    } });
    const first = scheduler.request(target);
    scheduler.cancel(target.sessionId);
    const next = scheduler.request(target);
    gate.resolve();
    await expect(first).rejects.toThrow('cancelled');
    await expect(next).resolves.toBe(true);
    expect(deps.bootstrap).toHaveBeenCalledOnce();
  });

  it('reports background errors without leaving an unhandled rejection', async () => {
    const reported = deferred<unknown>();
    const { scheduler, deps } = setup({
      prepare: vi.fn(async () => { throw new Error('prepare failed'); }),
      onBackgroundError: vi.fn((error) => reported.resolve(error)),
    });
    expect(scheduler.requestInBackground(target)).toBeUndefined();
    await expect(reported.promise).resolves.toMatchObject({ message: 'prepare failed' });
    expect(deps.bootstrap).not.toHaveBeenCalled();
  });
});
