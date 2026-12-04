import fs from 'node:fs';
import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import { getDbPathForUser } from '../localDb/index.js';
import { startLegacyConversationMigrationWorker } from './legacyConversationMigrationClient.js';
import { ADOPTED_LEGACY_DATABASE_KEY } from './legacyUpgradeSnapshot.js';

export const LEGACY_MIGRATION_FIXTURE_SOURCE = '__smoke_legacy_source__';
const KEEP = '__legacy_smoke_keep__';
const RESTORE = '__legacy_smoke_restore__';

/** Exercise the packaged worker and its actual SQLite adapter. Record IDs
 * added here are confined to the launcher’s temporary userData directory. */
export async function runLegacyMigrationPackagedSmoke(db: Database.Database, useProfileFixture: boolean) {
  const sourcePath = getDbPathForUser(LEGACY_MIGRATION_FIXTURE_SOURCE);
  if (useProfileFixture) {
    if (!fs.existsSync(sourcePath)) throw new Error('Missing legacy smoke database fixture');
  } else {
    const insert = db.prepare('INSERT INTO sessions (id,title,created_at,updated_at) VALUES (?,?,?,?)');
    insert.run(KEEP, 'new account title', 1000, 1000);
    await db.backup(sourcePath);
    const legacy = createBetterSqliteDatabase(sourcePath, { fileMustExist: true });
    try {
      legacy.prepare('UPDATE sessions SET title = ? WHERE id = ?').run('old title', KEEP);
      legacy.prepare('INSERT INTO sessions (id,title,created_at,updated_at,awb_session_id) VALUES (?,?,?,?,?)')
        .run(RESTORE, 'original title', 1000, 1000, 'sess_smoke');
      legacy.prepare('INSERT INTO messages (id,client_id,session_id,role,content,created_at) VALUES (?,?,?,?,?,?)')
        .run(RESTORE, RESTORE, RESTORE, 'user', 'original message', 1000);
      legacy.prepare('INSERT INTO messages (id,client_id,session_id,role,content,created_at,agent_meta) VALUES (?,?,?,?,?,?,?)')
        .run(RESTORE + '-answer', RESTORE + '-answer', RESTORE, 'assistant', 'original answer', 1001,
          JSON.stringify({ sdkSessionId: 'native-smoke' }));
    } finally {
      legacy.close();
    }
  }

  const existing = db.prepare("SELECT id,title FROM sessions WHERE status = 'active' ORDER BY created_at DESC LIMIT 1")
    .get() as { id: string; title: string } | undefined;
  const adopted = !!db.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(ADOPTED_LEGACY_DATABASE_KEY);
  let countedMessages = 0;
  let progressed = false;
  const worker = startLegacyConversationMigrationWorker(sourcePath, db.name, () => true, step => {
    if (step.phase === 'messages') {
      countedMessages = Math.max(countedMessages, step.processed);
      progressed ||= step.processed > 0 && step.processed < step.total;
    }
  });
  try {
    const report = await worker.migrate();
    if (!report || await worker.migrate() !== null) throw new Error('Legacy worker did not commit the smoke migration');
    if (report.presentSessions !== report.sourceSessions || !report.sourceSessions) {
      throw new Error(`Legacy worker restored ${report.presentSessions}/${report.sourceSessions} conversations`);
    }
    if (!adopted && !useProfileFixture && !countedMessages) {
      throw new Error('Packaged legacy worker did not report message progress');
    }
    if (!useProfileFixture && (
      db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get(RESTORE) !== 'original title'
      || db.prepare('SELECT content FROM messages WHERE id = ?').pluck().get(RESTORE) !== 'original message'
    )) throw new Error('Legacy worker did not preserve the original conversation');
    if (existing && db.prepare('SELECT title FROM sessions WHERE id = ?').pluck().get(existing.id) !== existing.title) {
      throw new Error('Legacy worker modified the current account title');
    }
    return { report, progressed };
  } finally {
    await worker.close();
  }
}
