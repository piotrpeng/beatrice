import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  terminate: vi.fn<() => Promise<number>>(),
  postMessage: vi.fn<(request: { id: number; name: string }) => void>(),
}));

vi.mock('node:worker_threads', () => ({
  Worker: class extends EventEmitter {
    postMessage = state.postMessage;
    terminate = state.terminate;
  },
}));
vi.mock('../../localDb/betterSqliteFactory.js', () => ({
  resolveBetterSqliteModuleEntry: () => undefined,
  resolveBetterSqliteNativeBinding: () => undefined,
}));

import {
  hasActiveLegacyMigrationWorker,
  startLegacyConversationMigrationWorker,
  stopLegacyMigrationWorkers,
} from '../legacyConversationMigrationClient.js';

it('awaits worker termination before releasing the upgrade lock during quit', async () => {
  let releaseWorker!: (code: number) => void;
  state.terminate.mockReturnValue(new Promise(resolve => { releaseWorker = resolve; }));
  const worker = startLegacyConversationMigrationWorker('old.db', 'current.db', () => true);
  const migration = expect(worker.migrate()).rejects.toThrow('worker closed');
  expect(state.postMessage).toHaveBeenCalledWith({ id: 1, name: 'migrate', args: [] });

  const stopping = stopLegacyMigrationWorkers();
  expect(hasActiveLegacyMigrationWorker()).toBe(true);
  releaseWorker(1);
  await Promise.all([migration, stopping]);

  expect(hasActiveLegacyMigrationWorker()).toBe(false);
  expect(state.terminate).toHaveBeenCalledOnce();
  expect(() => startLegacyConversationMigrationWorker('old.db', 'current.db', () => true)).toThrow('app is closing');
});
