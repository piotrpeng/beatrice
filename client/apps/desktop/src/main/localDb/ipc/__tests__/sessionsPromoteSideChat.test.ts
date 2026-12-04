/**
 * sessionsPromoteSideChat.test.ts — 辅助对话「保存到左侧栏」。
 *
 * 空的辅助对话不能转正:首发要靠 source='side-chat' 从宿主分叉上下文。
 */
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { messages, sessions } from '../../schema';
import type { SessionRouteLock } from '../../sessionRouteLock';

type SessionRouteLockMock = SessionRouteLock &
  MockInstance<(sessionId: string, task: () => Promise<unknown>) => Promise<unknown>>;

const h = vi.hoisted(() => ({
  db: null as ReturnType<typeof drizzle> | null,
  sqlite: null as InstanceType<typeof import('better-sqlite3')> | null,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  tapWindowBroadcast: vi.fn(),
  routeLock: vi.fn(async <T>(_sessionId: string, task: () => Promise<T>): Promise<T> =>
    task(),
  ) as SessionRouteLockMock,
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      h.handlers.set(channel, handler);
    }),
  },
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
  tapWindowBroadcast: h.tapWindowBroadcast,
}));
vi.mock('../../agentIslandSessionPatch', () => ({ notifyAgentIslandSessionPatch: vi.fn() }));
vi.mock('../../../messagePersistBroadcaster', () => ({ noteSessionClearBoundary: vi.fn() }));
vi.mock('../../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));
vi.mock('../../../sessionIds', () => ({ resolveBusinessSessionId: (id: string) => id }));

import { registerSessionIpc } from '../sessions';
import { setSessionRouteLockImplementation } from '../../sessionRouteLock';

function createDb(): void {
  h.sqlite?.close();
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE task_tags(id TEXT PRIMARY KEY,name TEXT,color TEXT,favorite_order INTEGER,sort_order INTEGER,revision INTEGER,name_customized INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE session_task_tags(session_id TEXT,tag_id TEXT);
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY NOT NULL,
      title TEXT NOT NULL DEFAULT 'New CCS',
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
  `);
  h.sqlite = sqlite;
  h.db = drizzle(sqlite, { schema: { messages, sessions } });
}

function insertSideChat(id: string, opts: { userSendAt?: number; withMessage?: boolean } = {}): void {
  h.sqlite!
    .prepare(
      `INSERT INTO sessions (id, working_dir, source, parent_session_id, user_send_at, created_at, updated_at)
       VALUES (?, 'awb://acc', 'side-chat', 'host', ?, 1, 1)`,
    )
    .run(id, opts.userSendAt ?? null);
  if (opts.withMessage) {
    h.sqlite!
      .prepare(
        `INSERT INTO messages (id, client_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, 'user', '"hi"', 1)`,
      )
      .run(`${id}-m`, `${id}-c`, id);
  }
}

function sourceOf(id: string): string {
  return (h.sqlite!.prepare('SELECT source FROM sessions WHERE id = ?').get(id) as { source: string }).source;
}

function promote(id: string): Promise<unknown> {
  const handler = h.handlers.get('local-db:sessions:promote-side-chat');
  if (!handler) throw new Error('promote-side-chat handler not registered');
  return Promise.resolve(handler({ senderFrame: null }, id));
}

beforeEach(() => {
  vi.clearAllMocks();
  h.handlers.clear();
  createDb();
  setSessionRouteLockImplementation(h.routeLock);
  registerSessionIpc();
});

afterEach(() => {
  setSessionRouteLockImplementation(null);
});

describe('local-db:sessions:promote-side-chat', () => {
  it('refuses an empty side chat so its first send still forks from the host', async () => {
    insertSideChat('empty');
    await expect(promote('empty')).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(sourceOf('empty')).toBe('side-chat');
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });

  it('promotes a side chat once a message was sent and tells every window', async () => {
    insertSideChat('sent', { userSendAt: 5 });
    insertSideChat('orphan', { withMessage: true });
    await promote('sent');
    await promote('orphan');
    expect(sourceOf('sent')).toBe('desktop');
    expect(sourceOf('orphan')).toBe('desktop');
    expect(h.tapWindowBroadcast).toHaveBeenCalledWith('local-db:sessions:created', { sessionId: 'sent' });
  });

  it('is a no-op for an already promoted side chat', async () => {
    insertSideChat('again', { userSendAt: 5 });
    await promote('again');
    h.tapWindowBroadcast.mockClear();
    await expect(promote('again')).resolves.toBeUndefined();
    expect(h.tapWindowBroadcast).not.toHaveBeenCalled();
  });
});
