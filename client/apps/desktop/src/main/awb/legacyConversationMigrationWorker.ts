import { createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import type Database from 'better-sqlite3';
import type { LegacyUpgradeStep } from '../../shared/legacyUpgradeProgress.js';
import { createLegacyConversationMigrationDb } from './legacyConversationMigrationDb.js';
import { stageLegacyDatabaseSnapshot } from './legacyUpgradeSnapshot.js';

const port = parentPort;
if (!port) throw new Error('The conversation migration requires a worker thread');

const options = workerData as {
  source: string;
  target: string;
  modulePath?: string;
  nativeBinding?: string;
};
const load = createRequire(import.meta.url);
const Sqlite = load(options.modulePath ?? 'better-sqlite3') as typeof Database;

port.on('message', async ({ id, name, args }) => {
  const progress = (step: LegacyUpgradeStep) => port.postMessage({ id, progress: step });
  try {
    const source = new Sqlite(options.source, { readonly: true, fileMustExist: true, nativeBinding: options.nativeBinding });
    try {
      if (name === 'stageSnapshot') {
        await stageLegacyDatabaseSnapshot(Sqlite, source, args[0], options.nativeBinding, progress);
        port.postMessage({ id });
        return;
      }
      const target = new Sqlite(options.target, { fileMustExist: true, nativeBinding: options.nativeBinding });
      try {
        target.pragma('busy_timeout = 5000');
        target.pragma('foreign_keys = ON');
        // Keep FTS pages in memory while inserting large message histories.
        target.pragma('cache_size = -65536');
        port.postMessage({ id, result: createLegacyConversationMigrationDb(source, target, progress).migrate() });
      } finally {
        target.close();
      }
    } finally {
      source.close();
    }
  } catch (error) {
    port.postMessage({ id, code: (error as NodeJS.ErrnoException)?.code ?? 'WORKER_RPC_ERROR', error: String(error) });
  }
});
