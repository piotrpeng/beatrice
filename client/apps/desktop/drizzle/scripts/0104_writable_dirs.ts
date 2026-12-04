import type Database from 'better-sqlite3';

/**
 * 0104 — 幂等添加 sessions.writable_dirs。
 *
 * 外部可写目录授权（与既有 extra_dirs 只读引用目录并列的新轴）：用户逐目录明确
 * 授予的附加可读写路径，不从 extra_dirs 推导，默认空数组——旧会话升级后行为不变、
 * 不会被隐式提权。SQLite 的 ALTER TABLE ADD COLUMN 不能安全重放（无 IF NOT EXISTS
 * 语义），所以 SQL 文件只保留占位查询，这里用 PRAGMA table_info 守卫加列（模式同
 * 0090/0069/0071/0073/0075）。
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
  const columns = new Set(tableColumnNames(db, 'sessions'));
  if (!columns.has('writable_dirs')) {
    db.exec("ALTER TABLE sessions ADD COLUMN writable_dirs text DEFAULT '[]' NOT NULL");
  }
}

module.exports = { run };
