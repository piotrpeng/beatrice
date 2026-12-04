-- 0104: sessions 表增加 writable_dirs 列（用户逐目录明确授予的附加可读写目录）。
-- SQLite 的 ALTER TABLE ADD COLUMN 无 IF NOT EXISTS 语义，无法安全重放；
-- 实际加列在配套脚本 scripts/0104_writable_dirs.ts 里用 PRAGMA table_info 守卫完成。
SELECT 1;
