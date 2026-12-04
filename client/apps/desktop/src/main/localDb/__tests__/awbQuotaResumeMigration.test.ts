import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { runMigrationReplay } from '../migrationRunner';

const MIGRATION = '0113_awb_quota_resume.sql';

describe('0113 Kwork 额度自动续跑排程列', () => {
  it('加两列,旧会话原样保留且默认没有排程', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE migration_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        working_dir TEXT,
        awb_session_id TEXT
      );
      INSERT INTO sessions (id, title, working_dir, awb_session_id) VALUES
        ('s-awb', 'AWB 会话', 'awb://proj', 'sess_1'),
        ('s-ssh', 'SSH 会话', 'ssh://host/dir', NULL);
    `);
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'awb-quota-resume-'));
    try {
      copyFileSync(
        path.resolve(__dirname, '../../../../drizzle', MIGRATION),
        path.join(stagedDir, MIGRATION),
      );
      const result = runMigrationReplay(db, { drizzleDir: stagedDir, currentVersion: 112 });

      expect(result.applied.map((item) => item.seq)).toEqual([113]);
      expect(
        db
          .prepare(
            'SELECT id, title, awb_session_id, awb_quota_resume_at, awb_quota_resume_mode FROM sessions ORDER BY id',
          )
          .all(),
      ).toEqual([
        { id: 's-awb', title: 'AWB 会话', awb_session_id: 'sess_1', awb_quota_resume_at: null, awb_quota_resume_mode: null },
        { id: 's-ssh', title: 'SSH 会话', awb_session_id: null, awb_quota_resume_at: null, awb_quota_resume_mode: null },
      ]);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      db.close();
    }
  });
});
