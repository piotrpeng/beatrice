-- 0090: schedules 表增加 remote_host_id 列（AWB 远端调度会话身份）。
-- SQLite 的 ALTER TABLE ADD COLUMN 无 IF NOT EXISTS 语义，无法安全重放；
-- 实际加列在配套脚本 scripts/0090_add_schedule_remote_host_id.ts 里用 PRAGMA table_info 守卫完成。
SELECT 1;
