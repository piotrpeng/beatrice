/**
 * 降级应用器 × 真实 schedules 表 —— 锁的是「定时任务的模型真的被写回库里」。
 *
 * 走 better-sqlite3 内存库 + 真 DrizzleScheduleStorage,只 mock 掉「拿到哪份目录」
 * 与「哪个 storage 实例」这两处外部边界。需要 better-sqlite3,由 db tier 运行。
 */

import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

import * as schema from '../../localDb/schema';
import type { SchedulerDrizzleDb } from '../../scheduler-host/storage';

const DDL = `
  CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'desktop', status TEXT NOT NULL DEFAULT 'active', working_dir TEXT, user_send_at INTEGER, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, total_cost_usd REAL, total_cost_amount REAL NOT NULL DEFAULT 0, total_cost_currency TEXT, total_cost_is_approximate INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, prompt TEXT NOT NULL,
    job_type TEXT NOT NULL DEFAULT 'prompt', job_config TEXT,
    execution_mode TEXT NOT NULL DEFAULT 'agent', script_config TEXT,
    source TEXT DEFAULT 'user', project_config_id TEXT,
    legacy_session_fallback INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'cron', cron_expr TEXT NOT NULL, timezone TEXT NOT NULL,
    recurring INTEGER NOT NULL DEFAULT 1, manual INTEGER NOT NULL DEFAULT 0, webhook_trigger TEXT, interval_ms INTEGER,
    agent_kind TEXT NOT NULL, subscription_resume_client_id TEXT, model_agent_kind TEXT, model TEXT, provider_id TEXT, effort TEXT,
    fast_mode INTEGER NOT NULL DEFAULT 0, working_dir TEXT,
    remote_host_id TEXT,
    use_worktree INTEGER NOT NULL DEFAULT 0, target_session_id TEXT,
    persistent_session INTEGER NOT NULL DEFAULT 0, silent_when_idle INTEGER NOT NULL DEFAULT 0,
    pre_run_hook_command TEXT, pre_run_hook_timeout_ms INTEGER, skip_log_session_id TEXT,
    notify_desktop INTEGER NOT NULL DEFAULT 1, notify_feishu INTEGER NOT NULL DEFAULT 0,
    notify_wecom_group INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    last_fired_at INTEGER, last_finished_at INTEGER, next_fire_at INTEGER, expire_at INTEGER
  );
`;

let sqlite: Database.Database;
let storage: InstanceType<typeof import('../../scheduler-host/storage.js').DrizzleScheduleStorage>;
const broadcasts: string[] = [];

vi.mock('electron', () => ({
  app: { getPath: () => process.env.TMPDIR ?? '/tmp' },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../maker-host/subagent-model-settings-store.js', () => ({
  readSubagentModelSettings: () => ({ claudeCode: null, codex: null }),
  writeSubagentModelSettingsPatch: () => undefined,
}));
vi.mock('../../scheduler-host/index.js', () => ({
  getScheduleStorageIfInitialized: () => storage,
}));
vi.mock('../../maker-ipc/schedule.js', () => ({
  broadcastSchedulerChanged: (id: string) => broadcasts.push(id),
}));

import { DrizzleScheduleStorage } from '../../scheduler-host/storage.js';
import { schedules } from '../../localDb/schema.js';
import { applyModelChoiceReconcile } from '../applyModelChoiceReconcile.js';
import { recordAwbModelCatalog, resetAwbModelCatalogSnapshot } from '../modelCatalogSnapshot.js';

const CATALOG = { models: [{ id: 'grok-4.6' }, { id: 'gpt-5.5' }] };

function seedSchedule(id: string, agentKind: string, model: string): void {
  sqlite
    .prepare(
      `INSERT INTO schedules (id, name, prompt, agent_kind, model, cron_expr, timezone, created_at, updated_at)
       VALUES (?, ?, '/x', ?, ?, '0 9 * * *', 'Asia/Shanghai', 0, 0)`,
    )
    .run(id, id, agentKind, model);
}

function modelOf(id: string): string | null {
  const row = sqlite.prepare('SELECT model FROM schedules WHERE id = ?').get(id) as
    | { model: string | null }
    | undefined;
  return row?.model ?? null;
}

beforeEach(() => {
  sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  sqlite.exec(DDL);
  storage = new DrizzleScheduleStorage(() => drizzle(sqlite, { schema }) as SchedulerDrizzleDb);
  broadcasts.length = 0;
  resetAwbModelCatalogSnapshot();
});

afterEach(() => {
  sqlite.close();
});

describe('applyModelChoiceReconcile against real schedule storage', () => {
  it('rewrites a stale schedule model to the first catalog entry', async () => {
    seedSchedule('s1', 'codex', 'gpt-4-gone');
    recordAwbModelCatalog(CATALOG, 'codex');

    const changed = await applyModelChoiceReconcile('codex');

    expect(changed).toBe(1);
    expect(modelOf('s1')).toBe('grok-4.6');
    expect(broadcasts).toContain('s1');
  });

  it('leaves a schedule whose model is still in the catalog', async () => {
    seedSchedule('s2', 'codex', 'gpt-5.5');
    recordAwbModelCatalog(CATALOG, 'codex');

    expect(await applyModelChoiceReconcile('codex')).toBe(0);
    expect(modelOf('s2')).toBe('gpt-5.5');
    expect(broadcasts).toHaveLength(0);
  });

  it('leaves schedules with no stored model (they use the default route)', async () => {
    sqlite
      .prepare(
        `INSERT INTO schedules (id, name, prompt, agent_kind, model, cron_expr, timezone, created_at, updated_at)
         VALUES ('s3', 's3', '/x', 'codex', NULL, '0 9 * * *', 'Asia/Shanghai', 0, 0)`,
      )
      .run();
    recordAwbModelCatalog(CATALOG, 'codex');

    expect(await applyModelChoiceReconcile('codex')).toBe(0);
    expect(modelOf('s3')).toBeNull();
  });

  it('touches only the engine whose catalog arrived', async () => {
    seedSchedule('cc', 'claude-code', 'gpt-4-gone');
    seedSchedule('cx', 'codex', 'gpt-4-gone');
    recordAwbModelCatalog(CATALOG, 'codex');

    await applyModelChoiceReconcile('codex');

    expect(modelOf('cx')).toBe('grok-4.6');
    // claude-code 那行没被 codex 的目录动过。
    expect(modelOf('cc')).toBe('gpt-4-gone');
  });

  it('reconciles an explicit Harness choice against that Harness catalog, not the bound task engine', async () => {
    seedSchedule('pick-cx', 'claude-code', 'gpt-4-gone');
    sqlite.prepare("UPDATE schedules SET model_agent_kind = 'codex' WHERE id = 'pick-cx'").run();
    recordAwbModelCatalog({ models: [{ id: 'claude-x' }] }, 'claude-code');
    recordAwbModelCatalog(CATALOG, 'codex');

    expect(await applyModelChoiceReconcile('claude-code')).toBe(0);
    expect(modelOf('pick-cx')).toBe('gpt-4-gone');

    expect(await applyModelChoiceReconcile('codex')).toBe(1);
    expect(modelOf('pick-cx')).toBe('grok-4.6');
  });
});
