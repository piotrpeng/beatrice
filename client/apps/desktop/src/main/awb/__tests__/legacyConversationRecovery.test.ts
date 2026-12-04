import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { LegacyUpgradeStep } from '../../../shared/legacyUpgradeProgress.js';

const state = vi.hoisted(() => ({ dir: '', owner: 'account', progress: vi.fn() }));
vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, send: state.progress },
    }],
  },
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner,
  getActiveAppSession: () => ({ dataOwnerId: state.owner }),
  isAppSessionBoundaryPending: () => false,
  LOCAL_DATA_OWNER_ID: 'local-v1',
}));
vi.mock('../../localDb/index.js', () => ({ getDbPathForUser: (owner: string) => path.join(state.dir, owner + '.db') }));
vi.mock('../legacyPreferences.js', () => ({
  hasConfirmedLegacyAwbPreferences: (owner: string) => owner === 'account',
  copyLegacyAwbPreferences: vi.fn(),
  copyLegacyAwbFiles: vi.fn(),
}));
vi.mock('../legacyConversationMigrationClient.js', async () => {
  const { createLegacyConversationMigrationDb } = await import('../legacyConversationMigrationDb.js');
  const { stageLegacyDatabaseSnapshot } = await import('../legacyUpgradeSnapshot.js');
  return {
    startLegacyConversationMigrationWorker: (
      sourcePath: string, targetPath: string, isCurrent: () => boolean,
      onProgress?: (step: LegacyUpgradeStep) => void,
    ) => {
      const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
      return {
        stageSnapshot: (staging: string) => stageLegacyDatabaseSnapshot(Database, source, staging, undefined, onProgress),
        migrate: async () => {
          const target = new Database(targetPath, { fileMustExist: true });
          try {
            return createLegacyConversationMigrationDb(source, target, onProgress).migrate();
          } finally {
            target.close();
          }
        },
        close: async () => { source.close(); },
      };
    },
  };
});

import { adoptLegacyDatabaseForOwner, startAwbLegacyConversationRecovery } from '../legacyConversationRecovery.js';

function open(owner: string) {
  return new Database(path.join(state.dir, owner + '.db'));
}

function init(owner: string) {
  const db = open(owner);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, source TEXT, title TEXT, pinned_at INTEGER, cleared_at INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, created_at INTEGER, rewind_at INTEGER);
    CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT, status TEXT);
    CREATE TABLE daily_spend (day TEXT PRIMARY KEY, cost REAL);
    CREATE TABLE schedules (id TEXT PRIMARY KEY, status TEXT, next_fire_at INTEGER);
  `);
  return db;
}

beforeEach(() => {
  state.owner = 'account';
  state.progress.mockClear();
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awb-history-recovery-'));
  const source = init('local-v1');
  source.exec(`
    CREATE TABLE legacy_extra (id TEXT PRIMARY KEY, data TEXT);
    INSERT INTO legacy_extra VALUES ('extra', 'original data');
    INSERT INTO sessions VALUES ('old', 'active', 'desktop', 'Original title', 123, NULL);
    INSERT INTO messages VALUES ('message', 'old', 'user', 'Stored message', 456, NULL);
    INSERT INTO orca_teams VALUES ('old-team', 'old', 'completed');
    INSERT INTO orca_workers VALUES ('old-worker', 'old-team', 'old', 'done');
    INSERT INTO schedules VALUES ('schedule', 'active', 456);
    INSERT INTO daily_spend VALUES ('2026-11-01', 1.0);
  `);
  source.close();
});

afterEach(() => fs.rmSync(state.dir, { recursive: true, force: true }));

it('adopts the complete database before opening it on a direct upgrade', async () => {
  await adoptLegacyDatabaseForOwner('account');
  await startAwbLegacyConversationRecovery('account');

  const db = open('account');
  try {
    expect(db.prepare('SELECT data FROM legacy_extra').pluck().get()).toBe('original data');
    expect(db.prepare('SELECT title, pinned_at FROM sessions').get()).toEqual({ title: 'Original title', pinned_at: 123 });
    expect(db.prepare('SELECT status FROM schedules').pluck().get()).toBe('paused');
    expect(state.progress).toHaveBeenLastCalledWith('local-db:legacy-upgrade-progress', expect.objectContaining({
      report: expect.objectContaining({ sourceSessions: 1, presentSessions: 1 }),
    }));
  } finally {
    db.close();
  }
});

it('fills in a 2.0.x profile locally and leaves the active account data intact on retry', async () => {
  const db = init('account');
  db.exec(`
    INSERT INTO sessions VALUES ('new', 'active', 'desktop', 'New title', NULL, NULL);
    INSERT INTO sessions VALUES ('old', 'active', 'desktop', 'Changed title', NULL, NULL);
  `);
  try {
    await adoptLegacyDatabaseForOwner('account');
    await startAwbLegacyConversationRecovery('account');
    expect(db.prepare('SELECT title, pinned_at FROM sessions ORDER BY id').all()).toEqual([
      { title: 'New title', pinned_at: null },
      { title: 'Changed title', pinned_at: 123 },
    ]);
    expect(db.prepare('SELECT content FROM messages').pluck().get()).toBe('Stored message');
    expect(state.progress).toHaveBeenCalledWith('local-db:legacy-upgrade-progress', {
      ownerId: 'account', phase: 'messages', processed: 1, total: 1,
    });
    expect(db.prepare('SELECT team_id FROM orca_workers').pluck().get()).toBe('old-team');
    expect(db.prepare('SELECT cost FROM daily_spend').pluck().get()).toBe(1);
    expect(db.prepare('SELECT status FROM schedules').pluck().get()).toBe('paused');
    db.exec("UPDATE schedules SET status = 'active'");
    await startAwbLegacyConversationRecovery('account');
    expect(db.prepare('SELECT status FROM schedules').pluck().get()).toBe('active');
  } finally {
    db.close();
  }
});

it('does not reuse the upgrade for a later account', async () => {
  state.owner = 'another';
  await adoptLegacyDatabaseForOwner('another');
  await startAwbLegacyConversationRecovery('another');
  expect(fs.existsSync(path.join(state.dir, 'another.db'))).toBe(false);
});
