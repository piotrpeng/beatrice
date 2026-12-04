import type Database from 'better-sqlite3';

/**
 * 0103 — 自动化 Sidebar 索引用的物化"每 session 最新 run"表（perf(desktop) #3556，接入 7a52654e0）。
 *
 * listSidebarIndexRuns 原来每次刷新都要对 schedule_runs 全表按 session 分组扫描取最新行，
 * 随同一任务的运行次数线性增长。改成一张只存"每 session 最新一条 run"的物化表，
 * 写路径靠 SQLite 触发器在 INSERT/UPDATE/DELETE schedule_runs 时同步维护，读路径
 * 只是一次主键 join。
 *
 * schedule_runs 索引与新表/触发器都用 CREATE ... IF NOT EXISTS，可安全重放；
 * 旧数据回填用窗口函数一次性按 (session_id, fired_at DESC, id DESC) 取每组第一行。
 *
 * ⚠ 本脚本必须保持 CommonJS（function + module.exports），禁止顶层 ESM export /
 * value import——生产 Electron 以 raw 形式 require() 加载。
 */
function tableHasColumns(db: Database.Database, name: string, requiredColumns: string[]): boolean {
  const table = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name);
  if (!table) return false;
  const columns = new Set(
    db
      .prepare(`PRAGMA table_info(${name})`)
      .all()
      .map((row) => String((row as { name: unknown }).name)),
  );
  return requiredColumns.every((column) => columns.has(column));
}

function run(db: Database.Database): void {
  if (
    tableHasColumns(db, 'schedule_runs', [
      'id',
      'schedule_id',
      'session_id',
      'fired_at',
      'status',
      'read_at',
      'heartbeat_at',
    ])
  ) {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_running_schedule
        ON schedule_runs (schedule_id) WHERE status = 'running';
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_running_heartbeat
        ON schedule_runs (heartbeat_at)
        WHERE status = 'running' AND heartbeat_at IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_running_legacy
        ON schedule_runs (fired_at)
        WHERE status = 'running' AND heartbeat_at IS NULL;
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_unread_terminal
        ON schedule_runs (schedule_id, status, fired_at)
        WHERE read_at IS NULL
          AND status IN ('success', 'failed', 'aborted', 'interrupted');
      CREATE INDEX IF NOT EXISTS idx_schedule_runs_session_latest
        ON schedule_runs (session_id, fired_at, id) WHERE session_id IS NOT NULL;
    `);
  }

  if (
    tableHasColumns(db, 'sessions', ['id']) &&
    tableHasColumns(db, 'schedule_runs', ['id', 'session_id', 'fired_at'])
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_session_latest_runs (
        session_id text PRIMARY KEY NOT NULL,
        run_id text NOT NULL,
        fired_at integer NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON UPDATE no action ON DELETE cascade,
        FOREIGN KEY (run_id) REFERENCES schedule_runs(id) ON UPDATE no action ON DELETE cascade
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_schedule_session_latest_runs_run
        ON schedule_session_latest_runs (run_id);
    `);
  }

  if (
    !tableHasColumns(db, 'schedule_runs', ['id', 'session_id', 'fired_at']) ||
    !tableHasColumns(db, 'schedule_session_latest_runs', ['session_id', 'run_id', 'fired_at'])
  ) {
    return;
  }

  db.exec(`
    DELETE FROM schedule_session_latest_runs;
    INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
    SELECT session_id, id, fired_at
    FROM (
      SELECT session_id, id, fired_at,
        ROW_NUMBER() OVER (
          PARTITION BY session_id
          ORDER BY fired_at DESC, id DESC
        ) AS position
      FROM schedule_runs
      WHERE session_id IS NOT NULL
    )
    WHERE position = 1;

    CREATE TRIGGER IF NOT EXISTS schedule_session_latest_run_insert
    AFTER INSERT ON schedule_runs
    WHEN NEW.session_id IS NOT NULL
    BEGIN
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      VALUES (NEW.session_id, NEW.id, NEW.fired_at)
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at
      WHERE excluded.fired_at > schedule_session_latest_runs.fired_at
        OR (excluded.fired_at = schedule_session_latest_runs.fired_at
          AND excluded.run_id > schedule_session_latest_runs.run_id);
    END;

    CREATE TRIGGER IF NOT EXISTS schedule_session_latest_run_delete
    AFTER DELETE ON schedule_runs
    WHEN OLD.session_id IS NOT NULL
    BEGIN
      DELETE FROM schedule_session_latest_runs
      WHERE session_id = OLD.session_id AND run_id = OLD.id;
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      SELECT OLD.session_id, id, fired_at
      FROM schedule_runs
      WHERE session_id = OLD.session_id
      ORDER BY fired_at DESC, id DESC
      LIMIT 1
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at;
    END;

    CREATE TRIGGER IF NOT EXISTS schedule_session_latest_run_update
    AFTER UPDATE OF session_id, fired_at ON schedule_runs
    BEGIN
      DELETE FROM schedule_session_latest_runs
      WHERE session_id = OLD.session_id AND run_id = OLD.id;
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      SELECT OLD.session_id, id, fired_at
      FROM schedule_runs
      WHERE OLD.session_id IS NOT NULL AND session_id = OLD.session_id
      ORDER BY fired_at DESC, id DESC
      LIMIT 1
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at;
      INSERT INTO schedule_session_latest_runs (session_id, run_id, fired_at)
      SELECT NEW.session_id, NEW.id, NEW.fired_at
      WHERE NEW.session_id IS NOT NULL
      ON CONFLICT(session_id) DO UPDATE SET
        run_id = excluded.run_id,
        fired_at = excluded.fired_at
      WHERE excluded.fired_at > schedule_session_latest_runs.fired_at
        OR (excluded.fired_at = schedule_session_latest_runs.fired_at
          AND excluded.run_id > schedule_session_latest_runs.run_id);
    END;
  `);
}

module.exports = { run };
