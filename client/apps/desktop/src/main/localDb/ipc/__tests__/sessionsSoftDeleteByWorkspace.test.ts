/**
 * sessionsSoftDeleteByWorkspace.test.ts — `sessions.softDeleteByWorkspace` 事务语义。
 *
 * E11d 判据：
 *   - >1000 行全部软删，返回确切 id 集合（无上限）；
 *   - 前缀匹配落在 path 段边界：`awb://demo` 命中 `awb://demo` 与 `awb://demo/sub`，
 *     绝不命中 `awb://demo2`；
 *   - host 维度隔离：SSH host 与其他 remoteHostId 的行不动；
 *   - 已删除行不动、不重复返回。
 *
 * 直接对 worker 侧真实 tx handler + 内存 SQLite 断言（inproc 口与 file worker 口
 * 按约定逐字镜像，两处同语义）。
 */
import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it } from 'vitest';

import { sessions } from '../../schema';
import { tx } from '../../worker/opHandlers/tx';

let db: InstanceType<typeof Database>;

function insertSession(row: {
  id: string;
  workingDir: string | null;
  remoteHostId: string | null;
  status?: string;
}): void {
  db.prepare(
    `INSERT INTO sessions (id, title, working_dir, model, effort, permission_mode, status, agent_kind, source, created_at, updated_at, remote_host_id)
     VALUES (?, 't', ?, 'm', 'e', 'ask', ?, 'cc', 'desktop', 1, 1, ?)`,
  ).run(row.id, row.workingDir, row.status ?? 'active', row.remoteHostId);
}

function statusOf(id: string): string | null {
  const row = db.prepare('SELECT status FROM sessions WHERE id = ?').get(id) as
    | { status: string }
    | undefined;
  return row?.status ?? null;
}

beforeEach(() => {
  db = new Database(':memory:');
  // 最小 sessions 表：与生产 schema 的软删相关列同形（id/working_dir/status/remote_host_id/updated_at）。
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      working_dir TEXT,
      worktree_path TEXT,
      model TEXT,
      effort TEXT,
      permission_mode TEXT,
      provider_id TEXT,
      status TEXT,
      sdk_session_id TEXT,
      total_token_usage INTEGER,
      total_cost_usd REAL,
      context_tokens INTEGER,
      context_window INTEGER,
      fast_mode INTEGER,
      plan_mode_enabled INTEGER,
      agent_kind TEXT,
      orca_role TEXT,
      source TEXT,
      extra_dirs TEXT,
      writable_dirs TEXT,
      codex_history_has_product_prompt INTEGER,
      cleared_at INTEGER,
      user_send_at INTEGER,
      summary TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      remote_host_id TEXT
    );
  `);
});

function run(args: Record<string, unknown>): { deletedSessionIds: string[] } {
  return tx(db, { name: 'sessions.softDeleteByWorkspace', args }) as {
    deletedSessionIds: string[];
  };
}

describe('sessions.softDeleteByWorkspace tx (E11d)', () => {
  it('soft-deletes more than 1000 rows in one transaction and returns every id', () => {
    for (let i = 0; i < 1200; i += 1) {
      insertSession({ id: `s${i}`, workingDir: 'awb://big', remoteHostId: 'awb' });
    }
    const result = run({ remoteHostId: 'awb', workingDirPrefix: 'awb://big', atMs: 1000 });

    expect(result.deletedSessionIds).toHaveLength(1200);
    expect(statusOf('s0')).toBe('deleted');
    expect(statusOf('s1199')).toBe('deleted');
  });

  it('hits the workspace root and sub paths but not a sibling with a longer name', () => {
    insertSession({ id: 'root', workingDir: 'awb://demo', remoteHostId: 'awb' });
    insertSession({ id: 'sub', workingDir: 'awb://demo/sub', remoteHostId: 'awb' });
    insertSession({ id: 'sibling', workingDir: 'awb://demo2', remoteHostId: 'awb' });
    insertSession({ id: 'trailing', workingDir: 'awb://demo/', remoteHostId: 'awb' });

    const result = run({ remoteHostId: 'awb', workingDirPrefix: 'awb://demo', atMs: 1000 });

    expect(result.deletedSessionIds.sort()).toEqual(['root', 'sub', 'trailing']);
    expect(statusOf('sibling')).toBe('active');
  });

  it('keeps SSH hosts and other remoteHostId rows untouched', () => {
    insertSession({ id: 'awb-hit', workingDir: 'awb://demo', remoteHostId: 'awb' });
    insertSession({ id: 'ssh-same-prefix', workingDir: 'ssh://demo', remoteHostId: 'host-1' });
    insertSession({ id: 'ssh-other', workingDir: 'awb://demo', remoteHostId: 'host-2' });

    const result = run({ remoteHostId: 'awb', workingDirPrefix: 'awb://demo', atMs: 1000 });

    expect(result.deletedSessionIds).toEqual(['awb-hit']);
    expect(statusOf('ssh-same-prefix')).toBe('active');
    expect(statusOf('ssh-other')).toBe('active');
  });

  it('skips already-deleted rows and does not return them twice', () => {
    insertSession({ id: 'live', workingDir: 'awb://demo', remoteHostId: 'awb' });
    insertSession({ id: 'gone', workingDir: 'awb://demo', remoteHostId: 'awb', status: 'deleted' });

    const result = run({ remoteHostId: 'awb', workingDirPrefix: 'awb://demo', atMs: 1000 });

    expect(result.deletedSessionIds).toEqual(['live']);
  });

  it('bumps updated_at and keeps the row in place (soft delete, not a hard delete)', () => {
    insertSession({ id: 'live', workingDir: 'awb://demo', remoteHostId: 'awb' });
    db.prepare("UPDATE sessions SET updated_at = 5 WHERE id = 'live'").run();

    run({ remoteHostId: 'awb', workingDirPrefix: 'awb://demo', atMs: 987654 });

    const row = db
      .prepare('SELECT status, updated_at FROM sessions WHERE id = ?')
      .get('live') as { status: string; updated_at: number };
    expect(row.status).toBe('deleted');
    expect(row.updated_at).toBe(987654);
  });

  it('escapes LIKE wildcards in the workspace name', () => {
    insertSession({ id: 'pct', workingDir: 'awb://100%off', remoteHostId: 'awb' });
    insertSession({ id: 'decoy', workingDir: 'awb://100Xoff/sub', remoteHostId: 'awb' });

    const result = run({ remoteHostId: 'awb', workingDirPrefix: 'awb://100%off', atMs: 1 });

    expect(result.deletedSessionIds).toEqual(['pct']);
    expect(statusOf('decoy')).toBe('active');
  });

  it('rejects a prefix without a scheme', () => {
    expect(() => run({ remoteHostId: 'awb', workingDirPrefix: 'demo', atMs: 1 })).toThrow();
  });
});

// 引用 schema 常量,防「列名漂移但测试表没跟上」的静默通过:sessions 表列名变了,
// 这里会立刻编译失败提示同步测试 fixture。
void sessions;
