import path from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from '../localDb/betterSqliteFactory.js';
import type { LegacyUpgradeStep } from '../../shared/legacyUpgradeProgress.js';
import type { LegacyConversationMigrationDb } from './legacyConversationMigrationDb.js';

export type MigrationClient = {
  [K in keyof LegacyConversationMigrationDb]: (
    ...args: Parameters<LegacyConversationMigrationDb[K]>
  ) => Promise<ReturnType<LegacyConversationMigrationDb[K]>>;
} & { close(): Promise<void>; stageSnapshot(staging: string): Promise<void> };

const runningWorkers = new Set<() => Promise<void>>();
let stoppingForQuit = false;

export function hasActiveLegacyMigrationWorker(): boolean {
  return runningWorkers.size > 0;
}

export async function stopLegacyMigrationWorkers(): Promise<void> {
  stoppingForQuit = true;
  await Promise.all([...runningWorkers].map(close => close()));
}

export function startLegacyConversationMigrationWorker(
  source: string, target: string, isCurrent: () => boolean, onProgress?: (step: LegacyUpgradeStep) => void,
): MigrationClient {
  if (stoppingForQuit) throw new Error('The app is closing');
  const worker = new Worker(path.join(__dirname, 'legacyConversationMigrationWorker.js'), {
    workerData: {
      source, target,
      modulePath: resolveBetterSqliteModuleEntry(),
      nativeBinding: resolveBetterSqliteNativeBinding(),
    },
  });
  let requestId = 0;
  let fatal: Error | undefined;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const stop = (error: Error) => {
    fatal ??= error;
    for (const { reject } of pending.values()) reject(fatal);
    pending.clear();
  };
  worker.on('error', stop);
  worker.on('exit', code => stop(new Error(`Conversation migration worker exited (${code})`)));
  worker.on('message', ({ id, result, code, error, progress }) => {
    if (progress) {
      if (!fatal && isCurrent() && pending.has(id)) onProgress?.(progress);
      return;
    }
    const request = pending.get(id);
    if (!request) return;
    pending.delete(id);
    if (error) request.reject(Object.assign(new Error(error), { code }));
    else request.resolve(result);
  });
  let closing: Promise<void> | undefined;
  const cancellation = setInterval(() => {
    if (!isCurrent()) void close();
  }, 100).unref();
  function close(): Promise<void> {
    clearInterval(cancellation);
    stop(new Error('Conversation migration worker closed'));
    closing ??= worker.terminate().then(() => { runningWorkers.delete(close); });
    return closing;
  }
  runningWorkers.add(close);
  type Commands = LegacyConversationMigrationDb & { stageSnapshot(staging: string): void };
  function call<K extends keyof Commands>(
    name: K, ...args: Parameters<Commands[K]>
  ): Promise<ReturnType<Commands[K]>> {
    if (fatal || !isCurrent()) return Promise.reject(fatal ?? new Error('Conversation migration owner changed'));
    return new Promise((resolve, reject) => {
      const id = ++requestId;
      pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      try {
        worker.postMessage({ id, name, args });
      } catch (error) {
        pending.delete(id);
        reject(error);
      }
    });
  }
  return {
    stageSnapshot: staging => call('stageSnapshot', staging),
    migrate: () => call('migrate'),
    close,
  };
}
