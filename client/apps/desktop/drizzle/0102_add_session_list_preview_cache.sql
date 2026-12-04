-- 0102: sessions 表增加 list_preview / list_preview_role / list_message_count 三个可空缓存列。
-- SQLite 的 ALTER TABLE ADD COLUMN 无 IF NOT EXISTS 语义，无法安全重放；
-- 实际加列在配套脚本 scripts/0102_add_session_list_preview_cache.ts 里用 PRAGMA table_info 守卫完成。
SELECT 1;