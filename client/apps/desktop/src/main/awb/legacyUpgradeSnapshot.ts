import type Database from 'better-sqlite3';
import fs from 'node:fs';
import type { LegacyUpgradeStep } from '../../shared/legacyUpgradeProgress.js';

export const ADOPTED_LEGACY_DATABASE_KEY = 'awb-legacy-database-adopted-v2';

/** Stage SQLite's consistent snapshot (including WAL) in the target directory.
 * The caller links the file into place only after the owner is rechecked. */
export async function stageLegacyDatabaseSnapshot(
  Sqlite: typeof Database, source: Database.Database, stagingPath: string, nativeBinding?: string,
  onProgress?: (step: LegacyUpgradeStep) => void,
): Promise<void> {
  const version = source.pragma('data_version', { simple: true });
  fs.closeSync(fs.openSync(stagingPath, 'wx', 0o600));
  let lastUpdate = 0;
  const snapshot = await source.backup(stagingPath, {
    progress({ totalPages, remainingPages }) {
      const now = Date.now();
      if (now - lastUpdate >= 250) {
        lastUpdate = now;
        onProgress?.({ phase: 'snapshot', processed: totalPages - remainingPages, total: totalPages });
      }
      return 1024;
    },
  });
  onProgress?.({ phase: 'snapshot', processed: snapshot.totalPages, total: snapshot.totalPages });
  onProgress?.({ phase: 'verifying' });
  if (source.pragma('data_version', { simple: true }) !== version) {
    throw new Error('旧库仍在被写入，请关闭其他旧客户端后重试。');
  }
  const staged = new Sqlite(stagingPath, { fileMustExist: true, nativeBinding });
  try {
    if (staged.pragma('quick_check', { simple: true }) !== 'ok') {
      throw new Error('旧数据库副本未通过完整性检查。');
    }
    staged.pragma('journal_mode = DELETE');
    staged.exec('CREATE TABLE IF NOT EXISTS migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    staged.prepare('INSERT OR REPLACE INTO migration_meta (key, value) VALUES (?, ?)').run(ADOPTED_LEGACY_DATABASE_KEY, 'done');
  } finally {
    staged.close();
  }
}
