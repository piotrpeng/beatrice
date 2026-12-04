import type Database from 'better-sqlite3';

/**
 * 0091 — 幂等添加 skill_usage_sources.origin / skill_usage_exposures.origin。
 *
 * skill 用量统计的样本源有两个互不相干的空间：桌面本机 `~/.claude`（origin=local）
 * 与 Server operator 的 claude-home（origin=awb）。混在一起算出来的使用次数、
 * 版本对比和证据索引都是错的，所以查询一律按 origin 过滤。
 * 存量行都是本机扫出来的，默认值 'local' 即为正确回填。
 *
 * SQLite 的 ALTER TABLE ADD COLUMN 不能安全重放（无 IF NOT EXISTS 语义），所以 SQL 文件
 * 只保留占位查询，这里用 PRAGMA table_info 守卫加列（模式同 0090）。
 *
 * ⚠ 本脚本必须保持 CommonJS（function + module.exports），禁止顶层 ESM export /
 * value import——生产 Electron 以 raw 形式 require() 加载。
 */
function tableColumnNames(db: Database.Database, tableName: string): string[] {
  return db
    .prepare(`PRAGMA table_info('${tableName}')`)
    .all()
    .map((row) => String((row as { name: unknown }).name));
}

function run(db: Database.Database): void {
  for (const table of ['skill_usage_sources', 'skill_usage_exposures']) {
    const columns = new Set(tableColumnNames(db, table));
    if (columns.size === 0) continue;
    if (!columns.has('origin')) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN origin text DEFAULT 'local' NOT NULL`);
    }
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_skill_usage_exposures_origin_skill '
      + 'ON skill_usage_exposures (origin, skill_name)',
  );
}

module.exports = { run };
