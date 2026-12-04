import type Database from 'better-sqlite3';

/**
 * 幂等添加 schedules.model_agent_kind（自动化显式选择的 Harness）。
 *
 * 旧行保持 NULL：绑定任务继续跟随目标任务当前的 Harness，不需要回填。
 * SQL 文件只留占位查询，这里用 PRAGMA table_info 守卫加列（同 0090）；
 * 表不存在（半截库）时跳过，由后续建表迁移负责。
 *
 * ⚠ 本脚本必须保持 CommonJS（function + module.exports），禁止顶层 ESM export /
 * value import——生产 Electron 以 raw 形式 require() 加载。
 */
function run(db: Database.Database): void {
  const columns = db.prepare("PRAGMA table_info('schedules')").all() as Array<{ name: string }>;
  if (columns.length === 0 || columns.some((column) => column.name === 'model_agent_kind')) return;
  db.exec('ALTER TABLE `schedules` ADD `model_agent_kind` text');
}

module.exports = { run };
