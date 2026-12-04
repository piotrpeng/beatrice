import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import { captureOrcaLeadHistoryReader } from '../orcaLeadHistoryReader.js';

const owner = vi.hoisted(() => ({ key: 'cloud:owner-a:1', pending: false }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => owner.key,
  isAppSessionBoundaryPending: () => owner.pending,
}));

const identity = { workerId: 'worker-1', workerSessionId: 'worker-session', workflowId: 'team-1', leadSessionId: 'lead-session' };
let db: Database.Database;
let client: DbClient;
beforeEach(() => {
  owner.key = 'cloud:owner-a:1'; owner.pending = false;
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, status TEXT, orca_role TEXT, cleared_at INTEGER);
    CREATE TABLE orca_teams (id TEXT PRIMARY KEY, lead_session_id TEXT, status TEXT);
    CREATE TABLE orca_workers (id TEXT PRIMARY KEY, team_id TEXT, session_id TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER, rewind_at INTEGER);
    INSERT INTO sessions VALUES ('lead-session','active','lead',100),('worker-session','active','worker',NULL),('other-lead','active','lead',NULL);
    INSERT INTO orca_teams VALUES ('team-1','lead-session','active');
    INSERT INTO orca_workers VALUES ('worker-1','team-1','worker-session');
    INSERT INTO messages VALUES ('cleared','cleared','lead-session','user','"old"',100,NULL),
      ('first','first','lead-session','user','"request"',101,NULL),
      ('second','second','lead-session','assistant','"answer"',102,NULL),
      ('third','third','lead-session','user','"next request"',102,NULL),
      ('rewound','rewound','lead-session','assistant','"hidden"',103,999),
      ('other','other','other-lead','assistant','"private"',104,NULL);
  `);
  client = { query: vi.fn(async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params)) } as unknown as DbClient;
  setCurrentDbClient(client, 'owner-a');
});
afterEach(() => { clearCurrentDbClient(); db.close(); });

describe('captured Orca Lead SQLite history', () => {
  it('paginates by created_at and rowid, hides clear/rewind, and returns chronological pages', async () => {
    const read = captureOrcaLeadHistoryReader();
    const page = await read({ ...identity, limit: 2 });
    expect(page).toMatchObject({ worker_id: 'worker-1', lead_session_id: 'lead-session', has_more: true, next_cursor: 'second', messages: [
      { id: 'second', content: 'answer' }, { id: 'third', content: 'next request' },
    ] });
    expect(await read({ ...identity, limit: 2, cursor: page.next_cursor! })).toMatchObject({ has_more: false, next_cursor: null, messages: [{ id: 'first' }] });
  });
  it.each(['other', 'rewound', 'cleared', 'missing'])('rejects an invisible or foreign cursor %s', async cursor => {
    await expect(captureOrcaLeadHistoryReader()({ ...identity, cursor })).rejects.toThrow(/cursor/i);
  });
  it.each([
    ["UPDATE orca_workers SET session_id='other-session'"],
    ["UPDATE orca_workers SET team_id='other-team'"],
    ["UPDATE orca_teams SET status='completed'"],
    ["UPDATE orca_teams SET lead_session_id='other-lead'"],
    ["UPDATE sessions SET orca_role=NULL WHERE id='lead-session'"],
    ["UPDATE sessions SET status='deleted' WHERE id='worker-session'"],
  ])('rejects changed worker/team/Lead ownership after capture (%s)', async sql => {
    const read = captureOrcaLeadHistoryReader(); db.exec(sql);
    await expect(read(identity)).rejects.toThrow(/ownership/i);
  });
  it('rejects account replacement before the link lookup settles without querying either account', async () => {
    const read = captureOrcaLeadHistoryReader();
    setCurrentDbClient(client, 'owner-b');
    await expect(read(identity)).rejects.toThrow(/owner/i);
    expect(client.query).not.toHaveBeenCalled();
  });
  it('rejects a boundary already pending at capture even after it is released', async () => {
    owner.pending = true; const read = captureOrcaLeadHistoryReader(); owner.pending = false;
    await expect(read(identity)).rejects.toThrow(/owner/i);
    expect(client.query).not.toHaveBeenCalled();
  });
  it.each(['boundary', 'scope', 'client'] as const)('discards returned SQL data when %s changes during await', async change => {
    const query = client.query.bind(client);
    client.query = async (...args: Parameters<DbClient['query']>) => {
      const rows = await query(...args);
      if (change === 'boundary') owner.pending = true;
      if (change === 'scope') owner.key = 'cloud:owner-b:2';
      if (change === 'client') setCurrentDbClient(client, 'owner-a');
      return rows as never;
    };
    await expect(captureOrcaLeadHistoryReader()(identity)).rejects.toThrow(/owner/i);
  });
  it('rejects invalid page sizes and unavailable ownership', async () => {
    await expect(captureOrcaLeadHistoryReader()({ ...identity, limit: 0 })).rejects.toThrow(/limit/i);
    await expect(captureOrcaLeadHistoryReader()({ ...identity, limit: 101 })).rejects.toThrow(/limit/i);
    clearCurrentDbClient();
    await expect(captureOrcaLeadHistoryReader()(identity)).rejects.toThrow(/owner/i);
  });
});
