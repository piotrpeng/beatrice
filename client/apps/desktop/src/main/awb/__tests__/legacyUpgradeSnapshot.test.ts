import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { expect, it } from 'vitest';

import { ADOPTED_LEGACY_DATABASE_KEY, stageLegacyDatabaseSnapshot } from '../legacyUpgradeSnapshot.js';

it('adopts a consistent copy of the entire old database, including committed WAL records', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-adoption-'));
  const source = new Database(path.join(root, 'source.db'));
  const staged = path.join(root, 'staged.db');
  try {
    source.pragma('journal_mode=WAL');
    source.exec(`
      CREATE TABLE migration_meta (key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE user_state (kind TEXT PRIMARY KEY,value TEXT);
      INSERT INTO user_state VALUES ('title','original title'), ('attachment','original reference');
    `);
    await stageLegacyDatabaseSnapshot(Database, source, staged);
    const snapshot = new Database(staged, { readonly: true });
    try {
      expect(snapshot.prepare('SELECT value FROM user_state ORDER BY kind').pluck().all())
        .toEqual(['original reference', 'original title']);
      expect(snapshot.prepare('SELECT key FROM migration_meta').pluck().get()).toBe(ADOPTED_LEGACY_DATABASE_KEY);
      expect(source.prepare('SELECT count(*) FROM migration_meta').pluck().get()).toBe(0);
    } finally {
      snapshot.close();
    }
  } finally {
    source.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
