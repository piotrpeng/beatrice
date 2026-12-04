-- 0091: skill_usage_sources / skill_usage_exposures 增加 origin 列（local | awb）。
-- 样本来源必须隔离：AWB 模式统计 Server operator 的 claude-home，本机模式统计
-- 桌面 ~/.claude，两者混算出来的使用次数是错的。
-- SQLite 的 ALTER TABLE ADD COLUMN 无 IF NOT EXISTS 语义，无法安全重放；
-- 实际加列在配套脚本 scripts/0091_add_skill_usage_origin.ts 里用 PRAGMA table_info 守卫完成。
SELECT 1;
