import type Database from 'better-sqlite3';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LegacyUpgradeStep } from '../../shared/legacyUpgradeProgress.js';
import { extractText } from '../sessionTaskSummary.logic.js';
import { LEGACY_UPGRADE_TABLES } from './legacyUpgradeManifest.js';

const MIGRATION_KEY = 'awb-legacy-db-preferences-v2';
const TABLES = Object.entries(LEGACY_UPGRADE_TABLES)
  .filter(([, kind]) => kind === 'preferences').map(([table]) => table);

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

export function copyLegacyDatabasePreferences(source: Database.Database, target: Database.Database): void {
  target.transaction(() => {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(MIGRATION_KEY)) return;
    const alreadyImported = !!target.prepare("SELECT 1 FROM migration_meta WHERE key = 'awb-legacy-db-preferences-v1'").get();
    for (const table of TABLES) {
      if (alreadyImported && table !== 'recent_workdirs') continue;
      const columns = commonColumns(source, target, table);
      if (!columns.length) continue;
      const columnList = columns.map(quote).join(', ');
      const rows = source.prepare(`SELECT ${columnList} FROM ${table}`).raw().iterate() as Iterable<unknown[]>;
      const existingWorkspaces = table === 'workspace_terminal_tabs'
        ? new Set(target.prepare('SELECT DISTINCT workspace_key FROM workspace_terminal_tabs').pluck().all())
        : null;
      const workspaceColumn = columns.indexOf('workspace_key');
      const insert = target.prepare(
        `INSERT INTO ${table} (${columnList}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`,
      );
      for (const row of rows) {
        if (!existingWorkspaces?.has(row[workspaceColumn])) insert.run(...row);
      }
    }
    target.prepare('INSERT INTO migration_meta (key, value) VALUES (?, ?)').run(MIGRATION_KEY, 'done');
  })();
}

function commonColumns(source: Database.Database, target: Database.Database, table: string): string[] {
  const old = new Set((source.pragma(`table_info(${table})`) as { name: string }[]).map(({ name }) => name));
  return (target.pragma(`table_info(${table})`) as { name: string }[])
    .map(({ name }) => name)
    .filter((name) => old.has(name));
}

function copyRows(
  source: Database.Database, target: Database.Database, table: string,
  where: string, args: unknown[], transform: (record: Record<string, unknown>) => boolean,
): void {
  const columns = commonColumns(source, target, table);
  if (!columns.length) return;
  const list = columns.map(quote).join(', ');
  const select = source.prepare(`SELECT ${list} FROM ${table} ${where}`);
  const insert = target.prepare(
    `INSERT INTO ${table} (${list}) VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT DO NOTHING`,
  );
  for (const row of select.iterate(...args) as Iterable<Record<string, unknown>>) {
    if (transform(row)) insert.run(...columns.map(column => row[column]));
  }
}

export function copyLegacyAutomation(source: Database.Database, target: Database.Database): void {
  const key = 'awb-legacy-automation-v1';
  target.transaction(() => {
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return;
    if (!commonColumns(source, target, 'schedules').length) return;
    const sessionExists = target.prepare('SELECT 1 FROM sessions WHERE id = ?');
    copyRows(source, target, 'schedules', '', [], row => {
      if (row.status === 'active') row.status = 'paused';
      row.next_fire_at = null;
      for (const key of ['target_session_id', 'skip_log_session_id']) {
        if (row[key] && !sessionExists.get(row[key])) row[key] = null;
      }
      return true;
    });
    const scheduleExists = target.prepare('SELECT 1 FROM schedules WHERE id = ?');
    copyRows(source, target, 'schedule_runs', '', [], row => {
      if (!scheduleExists.get(row.schedule_id)) return false;
      if (row.session_id && !sessionExists.get(row.session_id)) row.session_id = null;
      if (row.status === 'running') row.status = 'interrupted';
      row.heartbeat_at = null;
      return true;
    });
    target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(key, 'done');
  })();
}

/** Import missing records into an account that already upgraded. Preserve
 * destination changes and the visible history's clear/delete boundaries. */
export function mergeOwnedLegacyData(
  source: Database.Database, target: Database.Database, onProgress?: (step: LegacyUpgradeStep) => void,
): void {
  const key = 'awb-legacy-owned-merge-v2';
  if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return;
  const sourceVersion = source.pragma('data_version', { simple: true });
  let attached = false;
  if (path.isAbsolute(source.name) && process.platform !== 'win32') {
    try {
      target.prepare('ATTACH DATABASE ? AS awb_legacy_upgrade').run(pathToFileURL(source.name).href + '?mode=ro');
      attached = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'SQLITE_CANTOPEN') throw error;
      // Some SQLite builds cannot open ATTACH URI filenames. The separate
      // read-only source connection remains available for streamed copying.
    }
  }
  try {
    target.transaction(() => {
      if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(key)) return;
      target.pragma('defer_foreign_keys = ON');
      const targetSession = target.prepare('SELECT status, cleared_at AS clearedAt FROM sessions WHERE id = ?');
      const copy = (table: string, transform: (row: Record<string, unknown>) => boolean = () => true) => {
        copyRows(source, target, table, '', [], transform);
      };
      const hasLiveSession = (value: unknown) => {
        if (typeof value !== 'string') return false;
        const row = targetSession.get(value) as { status?: string } | undefined;
        return !!row && row.status !== 'deleted';
      };
      copy('sessions');
      if (commonColumns(source, target, 'sessions').includes('pinned_at')) {
        const oldPins = source.prepare("SELECT id,pinned_at FROM sessions WHERE status = 'active' AND pinned_at IS NOT NULL");
        const restorePin = target.prepare("UPDATE sessions SET pinned_at = ? WHERE id = ? AND status = 'active' AND pinned_at IS NULL");
        for (const { id, pinned_at } of oldPins.iterate() as Iterable<{ id: string; pinned_at: number }>) {
          restorePin.run(pinned_at, id);
        }
      }
      const originalTitle = source.prepare("SELECT title FROM sessions WHERE id = ?");
      const firstCurrentUser = target.prepare(
        "SELECT content FROM messages WHERE session_id = ? AND role = 'user' AND rewind_at IS NULL ORDER BY created_at, rowid LIMIT 1",
      );
      const titleUpdate = target.prepare("UPDATE sessions SET title = ? WHERE id = ? AND title = ?");
      for (const row of target.prepare(
        "SELECT id,title FROM sessions WHERE status IN ('active','archived')",
      ).all() as { id: string; title: string }[]) {
        const old = originalTitle.get(row.id) as { title?: string } | undefined;
        const first = firstCurrentUser.get(row.id) as { content: string } | undefined;
        if (!old?.title || !first) continue;
        const generated = extractText(first.content, 'user').trim().replace(/\s+/g, ' ').slice(0, 80) || 'New Maker';
        if (row.title === generated) titleUpdate.run(old.title, row.id, generated);
      }
      const oldSession = source.prepare('SELECT cleared_at AS clearedAt FROM sessions WHERE id = ?');
      const messageColumns = commonColumns(source, target, 'messages');
      const clearBoundaries = new Map<unknown, number | false>();
      const total = messageColumns.length ? source.prepare('SELECT count(*) FROM messages').pluck().get() as number : 0;
      let processed = 0;
      let lastUpdate = Date.now();
      onProgress?.({ phase: 'messages', processed, total });
      if (attached && messageColumns.includes('created_at')) {
        const list = messageColumns.map(quote).join(', ');
        const selected = messageColumns.map(name => 'm.' + quote(name)).join(', ');
        target.exec(`
          INSERT INTO main.messages (${list})
          SELECT ${selected} FROM awb_legacy_upgrade.messages m
          JOIN main.sessions current ON current.id = m.session_id
          JOIN awb_legacy_upgrade.sessions older ON older.id = m.session_id
          WHERE current.status != 'deleted'
            AND m.created_at > max(coalesce(current.cleared_at, -1), coalesce(older.cleared_at, -1))
          ON CONFLICT DO NOTHING
        `);
      } else copy('messages', row => {
        processed++;
        if (onProgress && processed % 1024 === 0) {
          const now = Date.now();
          if (now - lastUpdate >= 250) {
            onProgress({ phase: 'messages', processed, total });
            lastUpdate = now;
          }
        }
        let boundary = clearBoundaries.get(row.session_id);
        if (boundary === undefined) {
          const current = targetSession.get(row.session_id) as { status: string; clearedAt: number | null } | undefined;
          const prior = oldSession.get(row.session_id) as { clearedAt: number | null } | undefined;
          boundary = current && current.status !== 'deleted'
            ? Math.max(current.clearedAt ?? -Infinity, prior?.clearedAt ?? -Infinity) : false;
          clearBoundaries.set(row.session_id, boundary);
        }
        return boundary !== false && Number(row.created_at) > boundary;
      });
      onProgress?.({ phase: 'messages', processed: total, total });
      onProgress?.({ phase: 'verifying' });
      copyLegacyDatabasePreferences(source, target);
      for (const table of ['right_sidebar_tabs', 'session_task_tags', 'session_pr_refs'] as const) {
        const group = new Set(commonColumns(source, target, table).includes('session_id')
          ? target.prepare(`SELECT DISTINCT session_id FROM ${table}`).pluck().all() : []);
        copy(table, row => {
          if (!hasLiveSession(row.session_id) || group.has(row.session_id)) return false;
          if (table === 'session_task_tags') {
            if (target.prepare('SELECT 1 FROM task_tags WHERE id = ?').get(row.tag_id)) return true;
            const name = source.prepare('SELECT name FROM task_tags WHERE id = ?').pluck().get(row.tag_id);
            const id = name && target.prepare('SELECT id FROM task_tags WHERE name = ?').pluck().get(name);
            if (!id) return false;
            row.tag_id = id;
          }
          return true;
        });
      }
      copy('media_blobs');
      const existingRefs = commonColumns(source, target, 'media_refs').includes('ref_id')
        ? target.prepare('SELECT 1 FROM media_refs WHERE ref_kind = ? AND ref_id = ? AND hash = ?') : null;
      copy('media_refs', row => {
        if (row.ref_kind === 'session-attachment' && !hasLiveSession(row.ref_id)) return false;
        if (row.origin_session_id && !hasLiveSession(row.origin_session_id)) return false;
        return !existingRefs?.get(row.ref_kind, row.ref_id, row.hash);
      });
      copy('session_goals', row => {
        if (!hasLiveSession(row.session_id)) return false;
        if (['active', 'usageLimited'].includes(String(row.status))) {
          row.status = 'paused';
          row.usage_reset_at = null;
        }
        return true;
      });
      copy('agent_input_queue_snapshots', row => {
        if (hasLiveSession(row.session_id)) {
          target.prepare('INSERT OR IGNORE INTO migration_meta (key,value) VALUES (?,?)')
            .run('awb-legacy-dormant-queue:' + row.session_id, JSON.stringify({ payload: row.payload, updatedAt: row.updated_at }));
        }
        return false;
      });
      for (const table of ['daily_spend', 'daily_model_usage', 'account_usage_snapshots', 'skill_usage_sources',
        'skill_usage_exposures', 'ghost_cards', 'hook_group_context_cursors', 'hook_group_message_stats',
        'hook_group_messages']) {
        copy(table);
      }
      copy('wechat_sync_state', row => {
        row.is_active = 0;
        return true;
      });
      copy('wechat_inbox', row => {
        if (['pending', 'dispatching', 'accepted_running', 'waiting_desktop', 'delivery_pending'].includes(String(row.status))) {
          row.status = 'interrupted';
        }
        row.lease_until = null;
        if (row.session_id && !hasLiveSession(row.session_id)) row.session_id = null;
        return true;
      });
      copy('wechat_outbox', row => {
        if (row.status === 'pending' || row.status === 'sending') row.status = 'failed_terminal';
        return true;
      });
      copy('wechat_file_attachments', row => {
        if (row.session_id && !hasLiveSession(row.session_id)) row.session_id = null;
        return true;
      });
      copy('orca_teams', row => hasLiveSession(row.lead_session_id));
      copy('orca_workers', row => {
        if (!hasLiveSession(row.session_id) || !target.prepare('SELECT 1 FROM orca_teams WHERE id = ?').get(row.team_id)) return false;
        if (row.status === 'running') row.status = 'idle';
        return true;
      });
      copy('subagent_runs', row => {
        if (row.status === 'running') row.status = 'stopped';
        return hasLiveSession(row.session_id);
      });
      copy('subagent_run_aliases', row =>
        !!target.prepare('SELECT 1 FROM subagent_runs WHERE id = ?').get(row.run_id));
      copyLegacyAutomation(source, target);
      if (source.pragma('data_version', { simple: true }) !== sourceVersion) throw new Error('旧库仍在被写入，请关闭其他旧客户端后重试。');
      if (target.pragma('main.quick_check', { simple: true }) !== 'ok') throw new Error('合并后的数据库未通过完整性检查。');
      target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(key, 'done');
    })();
  } finally {
    if (attached) target.exec('DETACH DATABASE awb_legacy_upgrade');
  }
}


/** The adopted snapshot stays complete. Only the executable state changes
 * before the upgraded runtime starts, and queued inputs remain dormant. */
export function suspendAdoptedLegacyRuntime(target: Database.Database): void {
  const exists = (name: string) => (target.pragma(`table_info(${name})`) as unknown[]).length > 0;
  target.transaction(() => {
    const once = 'awb-legacy-adopted-runtime-suspended-v1';
    if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(once)) return;
    if (exists('schedules')) target.exec("UPDATE schedules SET status = 'paused', next_fire_at = NULL WHERE status = 'active'");
    if (exists('schedule_runs')) target.exec("UPDATE schedule_runs SET status = 'interrupted', heartbeat_at = NULL WHERE status = 'running'");
    if (exists('session_goals')) target.exec("UPDATE session_goals SET status = 'paused', usage_reset_at = NULL WHERE status IN ('active','usageLimited')");
    if (exists('wechat_sync_state')) target.exec("UPDATE wechat_sync_state SET is_active = 0 WHERE is_active = 1");
    if (exists('wechat_inbox')) target.exec("UPDATE wechat_inbox SET status = 'interrupted', lease_until = NULL WHERE status IN ('pending','dispatching','accepted_running','waiting_desktop','delivery_pending')");
    if (exists('wechat_outbox')) target.exec("UPDATE wechat_outbox SET status = 'failed_terminal' WHERE status IN ('pending','sending')");
    if (exists('agent_input_queue_snapshots')) {
      const write = target.prepare('INSERT OR IGNORE INTO migration_meta (key,value) VALUES (?,?)');
      const snapshots = target.prepare('SELECT session_id AS id, payload, updated_at AS updatedAt FROM agent_input_queue_snapshots').all() as
        { id: string; payload: string; updatedAt: number }[];
      for (const { id, ...snapshot } of snapshots) write.run('awb-legacy-dormant-queue:' + id, JSON.stringify(snapshot));
      target.exec('DELETE FROM agent_input_queue_snapshots');
    }
    target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(once, 'done');
  })();
}

