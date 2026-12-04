import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';

vi.mock('../../localDb/index.js', () => ({
  getDbPathForUser: vi.fn(),
  getRawDb: vi.fn(),
}));
vi.mock('../legacyPreferences.js', () => ({ hasConfirmedLegacyAwbPreferences: vi.fn(() => false) }));

import { copyLegacyAutomation, copyLegacyDatabasePreferences, mergeOwnedLegacyData } from '../legacyDatabaseCopy.js';

it('copies old project and tool settings once, keeping current values and terminal groups', () => {
  const source = new Database(':memory:');
  const target = new Database(':memory:');
  try {
    for (const db of [source, target]) {
      db.exec(`
        CREATE TABLE project_aliases (project_key TEXT PRIMARY KEY, alias TEXT);
        CREATE TABLE custom_mcp_servers (id TEXT PRIMARY KEY, name TEXT);
        CREATE TABLE workspace_terminal_tabs (id TEXT PRIMARY KEY, workspace_key TEXT);
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
      `);
    }
    source.exec(`
      INSERT INTO project_aliases VALUES ('both','old'), ('legacy','old name');
      INSERT INTO custom_mcp_servers VALUES ('custom','old tool');
      INSERT INTO workspace_terminal_tabs VALUES ('legacy-tab','both'), ('tab-a','legacy'), ('tab-b','legacy');
    `);
    target.exec(`
      INSERT INTO project_aliases VALUES ('both','new');
      INSERT INTO workspace_terminal_tabs VALUES ('new-tab','both');
    `);

    copyLegacyDatabasePreferences(source, target);

    expect(target.prepare('SELECT alias FROM project_aliases ORDER BY project_key').pluck().all()).toEqual(['new', 'old name']);
    expect(target.prepare('SELECT name FROM custom_mcp_servers').pluck().all()).toEqual(['old tool']);
    expect(target.prepare('SELECT id FROM workspace_terminal_tabs ORDER BY id').pluck().all()).toEqual(['new-tab', 'tab-a', 'tab-b']);
    target.exec('DELETE FROM custom_mcp_servers');
    copyLegacyDatabasePreferences(source, target);
    expect(target.prepare('SELECT name FROM custom_mcp_servers').all()).toEqual([]);
    expect(source.prepare('SELECT name FROM custom_mcp_servers').pluck().get()).toBe('old tool');
  } finally {
    source.close();
    target.close();
  }
});

it('restores automation definitions paused and imports old run history without an active lease', () => {
  const source = new Database(':memory:');
  const target = new Database(':memory:');
  try {
    for (const db of [source, target]) {
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
        CREATE TABLE sessions (id TEXT PRIMARY KEY);
        CREATE TABLE schedules (id TEXT PRIMARY KEY, status TEXT, next_fire_at INTEGER, target_session_id TEXT);
        CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, schedule_id TEXT, session_id TEXT, status TEXT, heartbeat_at INTEGER);
      `);
    }
    source.exec(`
      INSERT INTO schedules VALUES ('legacy','active',123,'old-session'), ('present','active',456,NULL);
      INSERT INTO schedule_runs VALUES ('old-run','legacy','old-session','running',123);
    `);
    target.exec("INSERT INTO schedules VALUES ('present','active',789,NULL)");
    copyLegacyAutomation(source, target);
    expect(target.prepare('SELECT id, status, next_fire_at, target_session_id FROM schedules ORDER BY id').all()).toEqual([
      { id: 'legacy', status: 'paused', next_fire_at: null, target_session_id: null },
      { id: 'present', status: 'active', next_fire_at: 789, target_session_id: null },
    ]);
    expect(target.prepare('SELECT status, heartbeat_at, session_id FROM schedule_runs').all()).toEqual([
      { status: 'interrupted', heartbeat_at: null, session_id: null },
    ]);
    expect(source.prepare("SELECT status FROM schedules WHERE id='legacy'").pluck().get()).toBe('active');
  } finally {
    source.close();
    target.close();
  }
});

it('merges an owned old database without overwriting current dialogs or bringing back cleared messages', () => {
  const source = new Database(':memory:');
  const target = new Database(':memory:');
  try {
    for (const db of [source, target]) {
      db.exec(`
        CREATE TABLE migration_meta (key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE sessions (id TEXT PRIMARY KEY,title TEXT,status TEXT,cleared_at INTEGER);
        CREATE TABLE messages (id TEXT PRIMARY KEY,session_id TEXT,role TEXT,content TEXT,created_at INTEGER,rewind_at INTEGER);
      `);
    }
    source.exec(`
      INSERT INTO sessions VALUES ('same','old title','active',NULL), ('old','original title','active',100);
      INSERT INTO messages VALUES ('cleared','same','user','old input',100,NULL), ('original','old','user','original input',200,NULL), ('old-cleared','old','user','hidden old input',50,NULL);
    `);
    target.exec(`
      INSERT INTO sessions VALUES ('same','renamed later','active',150), ('new','new conversation','active',NULL);
      INSERT INTO messages VALUES ('current','same','user','new input',160,NULL);
    `);
    mergeOwnedLegacyData(source, target);
    expect(target.prepare('SELECT title FROM sessions ORDER BY id').pluck().all()).toEqual([
      'new conversation', 'original title', 'renamed later',
    ]);
    expect(target.prepare('SELECT id FROM messages ORDER BY id').pluck().all()).toEqual(['current','original']);
    expect(source.prepare('SELECT count(*) FROM messages').pluck().get()).toBe(3);
  } finally {
    source.close();
    target.close();
  }
});
