// Modified by the Kwork project.
export type OrcaWorkerResumeGuard = () => Promise<void>;

export interface OrcaWorkerResumeSchedulerDeps<Target extends { sessionId: string }, Prepared, Runtime> {
  withSessionLock<T>(sessionId: string, operation: () => Promise<T>): Promise<T>;
  getLiveSession(sessionId: string): Runtime | null | undefined;
  isActiveTarget(target: Target): Promise<boolean>;
  prepare(target: Target, assertCurrent?: OrcaWorkerResumeGuard): Promise<Prepared | null>;
  bootstrap(target: Target, prepared: Prepared, assertCurrent?: OrcaWorkerResumeGuard): Promise<Runtime>;
  markResumed(target: Target, runtime: Runtime, assertCurrent?: OrcaWorkerResumeGuard): Promise<void>;
  /** The adapter must close this runtime by identity, never a replacement with the same ID. */
  closeResumed(target: Target, runtime: Runtime): Promise<void>;
  onBackgroundError?(error: unknown, target: Target): void;
}

/** Coalesces cold resumes under the send lock and fences every asynchronous boundary. */
export function createOrcaWorkerResumeScheduler<Target extends { sessionId: string }, Prepared, Runtime>(
  deps: OrcaWorkerResumeSchedulerDeps<Target, Prepared, Runtime>,
) {
  const pending = new Map<string, { cancelled: boolean; promise: Promise<boolean> }>();

  function request(target: Target, assertCurrent?: OrcaWorkerResumeGuard): Promise<boolean> {
    const existing = pending.get(target.sessionId);
    if (existing && !existing.cancelled) {
      return assertCurrent
        ? assertCurrent().then(() => existing.promise).then(async (resumed) => { await assertCurrent(); return resumed; })
        : existing.promise;
    }
    const flight = { cancelled: false, promise: undefined as unknown as Promise<boolean> };
    const checkCurrent = async () => {
      if (flight.cancelled) throw new Error('Orca Worker resume cancelled');
      await assertCurrent?.();
      if (flight.cancelled) throw new Error('Orca Worker resume cancelled');
      if (!await deps.isActiveTarget(target)) throw new Error('Orca Worker is no longer active');
      if (flight.cancelled) throw new Error('Orca Worker resume cancelled');
      await assertCurrent?.();
      if (flight.cancelled) throw new Error('Orca Worker resume cancelled');
    };
    // Defer lock acquisition until the flight is published, including synchronous adapters.
    flight.promise = Promise.resolve().then(() => deps.withSessionLock(target.sessionId, async () => {
      await checkCurrent();
      if (deps.getLiveSession(target.sessionId)) return false;
      const prepared = await deps.prepare(target, checkCurrent);
      await checkCurrent();
      if (prepared === null || deps.getLiveSession(target.sessionId)) return false;
      let runtime: Runtime | undefined;
      let bootstrapped = false;
      try {
        runtime = await deps.bootstrap(target, prepared, checkCurrent);
        bootstrapped = true;
        const checkRuntimeCurrent = async () => {
          await checkCurrent();
          if (deps.getLiveSession(target.sessionId) !== runtime) {
            throw new Error('Orca Worker runtime changed during resume');
          }
        };
        await checkRuntimeCurrent();
        await deps.markResumed(target, runtime, checkRuntimeCurrent);
        await checkRuntimeCurrent();
        return true;
      } catch (error) {
        if (bootstrapped && deps.getLiveSession(target.sessionId) === runtime) {
          await deps.closeResumed(target, runtime as Runtime);
        }
        throw error;
      }
    })).finally(() => {
      if (pending.get(target.sessionId) === flight) pending.delete(target.sessionId);
    });
    pending.set(target.sessionId, flight);
    return flight.promise;
  }

  return {
    request,
    requestInBackground(target: Target, assertCurrent?: OrcaWorkerResumeGuard): void {
      void request(target, assertCurrent).catch((error) => deps.onBackgroundError?.(error, target));
    },
    cancelAll(): void {
      for (const flight of pending.values()) flight.cancelled = true;
    },
    cancel(sessionId: string): void {
      const flight = pending.get(sessionId);
      if (flight) flight.cancelled = true;
    },
  };
}
