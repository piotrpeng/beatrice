import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import type { WebContents } from 'electron';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, expect, it, vi } from 'vitest';
import type { DbClient } from '../client/DbClient';
import { clearCurrentDbClient, setCurrentDbClient } from '../client/current';
import { archiveIdleSoloTasks } from '../soloIdleArchive';
import { reportSoloArchiveProtection } from '../soloArchiveProtection';

const { windows, owner } = vi.hoisted(() => ({
  windows: vi.fn(),
  owner: { dataOwnerId: 'solo-test', ownerGeneration: 2 },
}));
windows.mockReturnValue([]);
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: windows },
}));
vi.mock('../../appSessionState', () => ({
  getActiveDataOwnerPushStamp: () => owner,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../appBadgeService', () => ({ hasSessionAttention: (id: string) => id === 'unread' }));
vi.mock('../ipc/sessions', () => ({ broadcastSessionPatched: vi.fn() }));

let raw: Database.Database | undefined;
let client: DbClient | undefined;

afterEach(() => {
  if (client) clearCurrentDbClient(client);
  raw?.close();
  windows.mockReturnValue([]);
});

it('archives eligible AWB and SSH tasks without touching activity, queue, or protected tasks', async () => {
  const now = Date.now();
  const old = now - 10 * 86_400_000;
  raw = new Database(':memory:');
  raw.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active', source TEXT NOT NULL DEFAULT 'desktop',
      working_dir TEXT, pinned_at INTEGER, hidden_at INTEGER, orca_role TEXT, worktree_path TEXT,
      awb_quota_resume_at INTEGER, updated_at INTEGER, user_send_at INTEGER, last_turn_ended_at INTEGER,
      active_turn_started_at INTEGER
    );
    CREATE TABLE messages (id TEXT, session_id TEXT, role TEXT);
    CREATE TABLE schedules (id TEXT, target_session_id TEXT);
    CREATE TABLE session_goals (session_id TEXT, status TEXT);
    CREATE TABLE im_bindings (target_session_id TEXT);
    CREATE TABLE agent_input_queue_snapshots (session_id TEXT, payload TEXT);
  `);
  client = { drizzle: drizzle(raw) } as unknown as DbClient;
  setCurrentDbClient(client, 'solo-test');
  const insert = raw.prepare('INSERT INTO sessions (id, working_dir, updated_at, user_send_at) VALUES (?, ?, ?, ?)');
  const cases = [
    'awb', 'ssh', 'draft', 'viewed', 'unread', 'queued', 'automation', 'goal', 'pinned',
    'worktree', 'attached', 'running', 'fresh', 'race', 'orca', 'hidden', 'auto', 'new-empty',
    'other-window-draft', 'other-window-split', 'opening',
  ];
  for (const id of cases) insert.run(id, id === 'ssh' ? 'ssh://host/repo' : 'awb://test', old, old);
  raw.exec(`
    INSERT INTO agent_input_queue_snapshots VALUES ('queued', '[{"clientId":"msg"}]');
    INSERT INTO schedules VALUES ('schedule', 'automation');
    INSERT INTO session_goals VALUES ('goal', 'active');
    INSERT INTO im_bindings VALUES ('attached');
    UPDATE sessions SET pinned_at = 1 WHERE id = 'pinned';
    UPDATE sessions SET worktree_path = 'any' WHERE id = 'worktree';
    UPDATE sessions SET active_turn_started_at = 1 WHERE id = 'running';
    UPDATE sessions SET orca_role = 'lead' WHERE id = 'orca';
    UPDATE sessions SET hidden_at = 1 WHERE id = 'hidden';
    UPDATE sessions SET source = 'scheduler' WHERE id = 'auto';
    UPDATE sessions SET user_send_at = NULL WHERE id = 'new-empty';
  `);
  raw.prepare('UPDATE sessions SET user_send_at = ? WHERE id = ?').run(now, 'fresh');
  let url = '';
  const secondary = Object.assign(new EventEmitter(), { id: 10, getURL: () => url });
  const contents = secondary as unknown as WebContents;
  windows.mockReturnValue([{ isDestroyed: () => false, webContents: contents }]);
  try {
    expect(await archiveIdleSoloTasks(7, new Set(), () => false)).toBe(0);
    url = 'http://localhost:5173/?secondaryWindow=1&bootSession=opening#/cc-agent/boot';
    reportSoloArchiveProtection(contents, { ...owner, ownerGeneration: 1 }, 'draft', ['other-window-draft']);
    expect(await archiveIdleSoloTasks(7, new Set(), () => false)).toBe(0);
    reportSoloArchiveProtection(contents, owner, 'draft', ['other-window-draft']);
    expect(await archiveIdleSoloTasks(7, new Set(), () => false)).toBe(0);
    reportSoloArchiveProtection(contents, owner, 'viewed', ['other-window-split']);
    const count = await archiveIdleSoloTasks(7, new Set(['draft', 'viewed']), (id) => {
      if (id === 'race') raw!.prepare('UPDATE sessions SET updated_at = ? WHERE id = ?').run(now, id);
      return false;
    });
    expect(count).toBe(2);
    expect(raw.prepare("SELECT id, updated_at, user_send_at FROM sessions WHERE status='archived' ORDER BY id").all())
      .toEqual([
        { id: 'awb', updated_at: old, user_send_at: old },
        { id: 'ssh', updated_at: old, user_send_at: old },
      ]);
  } finally {
    secondary.emit('destroyed');
  }
});
