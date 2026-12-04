-- 0103: 自动化 Sidebar 索引用的物化"每 session 最新 run"表 + 维护触发器 + 若干局部索引。
-- 新建表/索引/触发器全部用 IF NOT EXISTS，可安全重放；实际 DDL 与历史数据回填在配套脚本
-- scripts/0103_schedule_session_latest_runs.ts 里用 PRAGMA table_info 守卫完成（模式同 0090）。
SELECT 1;
