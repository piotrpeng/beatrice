import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';

import { runMigrationReplay } from '../migrationRunner';

const MIGRATION = '0110_drop_workspace_kind.sql';
const MANAGED_DIR = '/userData/dialogues/2026-06-16/s-dialogue';

function columnNames(db: Database.Database, table: string): string[] {
  return db
    .prepare(`PRAGMA table_info('${table}')`)
    .all()
    .map((row) => String((row as { name: unknown }).name));
}

/** 升级前的库：sessions / schedules 带 workspace_kind 列，sessions 上有它的索引。 */
function createLegacyDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE migration_meta (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL,
      working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project'
    );
    CREATE INDEX idx_sessions_workspace_kind ON sessions (workspace_kind);
    CREATE TABLE schedules (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      working_dir TEXT,
      workspace_kind TEXT NOT NULL DEFAULT 'project'
    );
    INSERT INTO sessions (id, title, working_dir, workspace_kind) VALUES
      ('s-dialogue', '本机老对话', '${MANAGED_DIR}', 'dialogue'),
      ('s-awb-default', 'AWB 对话', 'awb://default', 'dialogue'),
      ('s-empty', '无目录对话', NULL, 'dialogue'),
      ('s-project', '项目会话', 'awb://proj', 'project');
    INSERT INTO schedules (id, name, working_dir, workspace_kind) VALUES
      ('sch-dialogue', '对话任务', NULL, 'dialogue'),
      ('sch-project', '项目任务', '/repo', 'project');
  `);
  return db;
}

describe('0110 drop workspace_kind', () => {
  it('删列与索引，旧行与 working_dir 原样保留', () => {
    const db = createLegacyDb();
    const stagedDir = mkdtempSync(path.join(tmpdir(), 'drop-workspace-kind-'));
    try {
      copyFileSync(
        path.resolve(__dirname, '../../../../drizzle', MIGRATION),
        path.join(stagedDir, MIGRATION),
      );

      const result = runMigrationReplay(db, { drizzleDir: stagedDir, currentVersion: 109 });

      expect(result.applied.map((item) => item.seq)).toEqual([110]);
      expect(columnNames(db, 'sessions')).not.toContain('workspace_kind');
      expect(columnNames(db, 'schedules')).not.toContain('workspace_kind');
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_sessions_workspace_kind'").get(),
      ).toBeUndefined();
      expect(db.prepare('SELECT id, working_dir FROM sessions ORDER BY id').all()).toEqual([
        { id: 's-awb-default', working_dir: 'awb://default' },
        { id: 's-dialogue', working_dir: MANAGED_DIR },
        { id: 's-empty', working_dir: null },
        { id: 's-project', working_dir: 'awb://proj' },
      ]);
      expect(db.prepare('SELECT id, working_dir FROM schedules ORDER BY id').all()).toEqual([
        { id: 'sch-dialogue', working_dir: null },
        { id: 'sch-project', working_dir: '/repo' },
      ]);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
      db.close();
    }
  });
});
