-- 2.1.0 控制面升级到 2.2.0 时执行。
-- 新库使用 init-schema-control.sql。
-- 这一步会重建 team_employees 表，请在停写窗口执行。既有指令会保留。
-- 已是 MEDIUMTEXT 时跳过；已有长指令的库回滚应用时保留列宽。

SET @stmt := IF(
    (SELECT DATA_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'instructions') = 'text',
    'ALTER TABLE team_employees MODIFY COLUMN instructions MEDIUMTEXT NOT NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_members' AND COLUMN_NAME = 'guest_project_ids'
), 'DO 0', 'ALTER TABLE team_members ADD COLUMN guest_project_ids JSON NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_squads' AND COLUMN_NAME = 'collaboration_mode'
), 'DO 0', 'ALTER TABLE team_squads ADD COLUMN collaboration_mode VARCHAR(16) NOT NULL DEFAULT ''leader''');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 控制面启动时按原任务的项目动态回填，历史来源不明的运行保留 NULL。
SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_autopilot_runs' AND COLUMN_NAME = 'project_scope_json'
), 'DO 0', 'ALTER TABLE team_autopilot_runs ADD COLUMN project_scope_json JSON NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'diff_line_stats'
), 'DO 0', 'ALTER TABLE team_pull_requests ADD COLUMN diff_line_stats JSON NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (
    SELECT 1 FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'host_enabled'
), 'DO 0', 'ALTER TABLE team_employees ADD COLUMN host_enabled BOOL NOT NULL DEFAULT 1');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta (component, version, updated_at)
VALUES ('control-plane', 14, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = GREATEST(version, 14), updated_at = UTC_TIMESTAMP();
