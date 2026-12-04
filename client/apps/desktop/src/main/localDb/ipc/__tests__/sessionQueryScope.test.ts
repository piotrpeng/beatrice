/**
 * sessions 行上的相关子查询（消息数 / 最新预览 / 标签 / 预览回写的新旧守卫）必须绑定到
 * 外层 sessions.id。
 *
 * 单表查询里 drizzle 把 `${sessions.id}` 渲染成裸 `"id"`；写在 `FROM messages m` 的子查询里，
 * 裸 `"id"` 被解析成 `m.id`，`m.session_id = m.id` 永不成立，且退化成整张 messages 表扫描
 * （43 万条消息的真实库上，一次详情查询 21 秒、挡住整个数据库工作线程）。
 *
 * 两道门：值要对（未回填的会话也得到真实消息数 / 预览 / 标签）；计划要对（messages 全程
 * SEARCH，不出现 SCAN）。
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { messages, sessions } from '../../schema';

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../client/current', () => ({
  getDbClient: () => ({ drizzle: h.db }),
  getCurrentDbClientUserId: () => 'test-user',
}));
vi.mock('../../dialogueWorkspace', () => ({ ensureDialogueWorkspaceDir: vi.fn() }));
vi.mock('../../../git-context/prRefsStore', () => ({
  recomputePrRefsForSession: vi.fn(async () => undefined),
}));
vi.mock('../../../imageCacheStore', () => ({ removeSession: vi.fn(async () => undefined) }));
vi.mock('../recentWorkdirs', () => ({ upsertRecentWorkdir: vi.fn(async () => undefined) }));
vi.mock('../../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: vi.fn(() => undefined),
  tapWindowBroadcast: vi.fn(),
}));
vi.mock('../../agentIslandSessionPatch', () => ({ notifyAgentIslandSessionPatch: vi.fn() }));
vi.mock('../../../messagePersistBroadcaster', () => ({ noteSessionClearBoundary: vi.fn() }));
vi.mock('../../../sessionIds', () => ({ resolveBusinessSessionId: (id: string) => id }));
vi.mock('../../../maker-host/claude-transcript-relocation.js', () => ({
  relocateClaudeTranscriptsForSessionMove: vi.fn(async () => ({ persistedSdkSessionId: null })),
}));

import { persistSessionListPreview } from '../../sessionListProjection';
import { selectSessionWithCount } from '../sessions';

const TARGET = 'target';
const OTHER = 'other';

let sqlite: Database.Database;
let lastSql: { sql: string; params: unknown[] } | null;

function createDb(): void {
  sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE task_tags (
      id TEXT PRIMARY KEY NOT NULL,
      name TEXT NOT NULL,
      name_customized INTEGER NOT NULL DEFAULT 0,
      color TEXT NOT NULL,
      favorite_order INTEGER,
      sort_order INTEGER,
      revision INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE session_task_tags (
      session_id TEXT NOT NULL,
      tag_id TEXT NOT NULL,
      PRIMARY KEY (session_id, tag_id)
    );
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT 'New Maker',
      working_dir TEXT,
      model TEXT NOT NULL DEFAULT 'claude-sonnet-4-6',
      scheduled_model_baseline TEXT,
      awb_session_id TEXT,
      awb_quota_resume_at INTEGER,
      awb_quota_resume_mode TEXT,
      effort TEXT NOT NULL DEFAULT 'high',
      permission_mode TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'active',
      sdk_session_id TEXT,
      total_token_usage INTEGER NOT NULL DEFAULT 0,
      total_cost_usd REAL NOT NULL DEFAULT 0,
      total_cost_amount REAL NOT NULL DEFAULT 0,
      total_cost_currency TEXT,
      total_cost_is_approximate INTEGER NOT NULL DEFAULT 0,
      context_tokens INTEGER NOT NULL DEFAULT 0,
      context_window INTEGER NOT NULL DEFAULT 0,
      fast_mode INTEGER NOT NULL DEFAULT 0,
      cleared_at INTEGER,
      pinned_at INTEGER,
      hidden_at INTEGER,
      notifications_muted INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      agent_kind TEXT NOT NULL DEFAULT 'cc',
      user_send_at INTEGER,
      parent_session_id TEXT,
      forked_at_message_id TEXT,
      worktree_path TEXT,
      source TEXT NOT NULL DEFAULT 'desktop',
      feishu_open_id TEXT,
      feishu_bot_app_id TEXT,
      used_project_context INTEGER NOT NULL DEFAULT 0,
      extra_dirs TEXT NOT NULL DEFAULT '[]',
      writable_dirs TEXT NOT NULL DEFAULT '[]',
      one_m INTEGER NOT NULL DEFAULT 0,
      orca_role TEXT,
      remote_host_id TEXT,
      codex_history_has_product_prompt INTEGER,
      codex_plan_json TEXT,
      im_bot_context_id TEXT,
      im_user_id TEXT,
      summary TEXT,
      provider_id TEXT,
      plan_mode_enabled INTEGER NOT NULL DEFAULT 0,
      active_turn_started_at INTEGER,
      active_turn_pid INTEGER,
      last_turn_ended_at INTEGER,
      list_preview TEXT,
      list_preview_role TEXT,
      list_message_count INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      tool_use_id TEXT,
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
    CREATE INDEX idx_messages_session_created ON messages (session_id, created_at);
    CREATE INDEX idx_messages_rewind_at ON messages (rewind_at);
    CREATE INDEX idx_messages_created_at ON messages (created_at);
  `);
  const insertSession = sqlite.prepare(
    `INSERT INTO sessions (id, working_dir, created_at, updated_at) VALUES (?, '/proj', 1, 1)`,
  );
  insertSession.run(TARGET);
  insertSession.run(OTHER);
  const insertMessage = sqlite.prepare(
    `INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  insertMessage.run('m1', 'c1', TARGET, 'user', JSON.stringify({ text: 'hello' }), null, 1);
  insertMessage.run('m2', 'c2', TARGET, 'assistant', JSON.stringify('final answer'), null, 2);
  insertMessage.run(
    'm3',
    'c3',
    TARGET,
    'user',
    JSON.stringify({ text: '继续' }),
    JSON.stringify({ autoResume: true }),
    3,
  );
  for (let i = 0; i < 300; i += 1) {
    insertMessage.run(`o${i}`, `oc${i}`, OTHER, 'user', JSON.stringify({ text: `x${i}` }), null, 10 + i);
  }
  sqlite
    .prepare(`INSERT INTO task_tags (id, name, color) VALUES ('tag1', 'bug', 'red')`)
    .run();
  sqlite
    .prepare(`INSERT INTO session_task_tags (session_id, tag_id) VALUES (?, 'tag1')`)
    .run(TARGET);
  lastSql = null;
  h.db = drizzle(sqlite, {
    schema: { messages, sessions },
    logger: { logQuery: (sql, params) => void (lastSql = { sql, params }) },
  });
}

describe('sessions 相关子查询绑定到外层 sessions.id', () => {
  beforeEach(() => {
    createDb();
  });

  it('未回填的会话也得到真实的消息数、最新预览与标签', async () => {
    const row = await selectSessionWithCount(h.db as never, TARGET);
    expect(row).toBeDefined();
    expect(row!.messageCount).toBe(3);
    expect(row!.latestMessageExtract).toBe('final answer');
    expect(row!.latestMessageRole).toBe('assistant');
    expect(row!.tags?.map((t) => t.name)).toEqual(['bug']);
  });

  it('查询计划里 messages 只走 SEARCH，不扫整张表', async () => {
    await selectSessionWithCount(h.db as never, TARGET);
    expect(lastSql).not.toBeNull();
    const plan = sqlite
      .prepare(`EXPLAIN QUERY PLAN ${lastSql!.sql}`)
      .all(...(lastSql!.params as never[])) as Array<{ detail: string }>;
    const scans = plan.map((p) => p.detail).filter((d) => /^SCAN (m|messages)\b/.test(d));
    expect(scans).toEqual([]);
  });

  it('预览回写：已有更新的可见消息时拒绝写入旧预览，没有时才写入', async () => {
    await persistSessionListPreview(TARGET, 'stale', 'user', 1, 'c1');
    expect(
      sqlite.prepare('SELECT list_preview FROM sessions WHERE id = ?').get(TARGET),
    ).toEqual({ list_preview: null });

    await persistSessionListPreview(TARGET, 'final answer', 'assistant', 2, 'c2');
    expect(
      sqlite.prepare('SELECT list_preview, list_preview_role FROM sessions WHERE id = ?').get(TARGET),
    ).toEqual({ list_preview: 'final answer', list_preview_role: 'assistant' });
  });
});
