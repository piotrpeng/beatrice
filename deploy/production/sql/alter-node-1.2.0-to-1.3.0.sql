-- Execution Node 表结构升级：1.2.0 → 1.3.0。schema 版本 6 → 7。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 kwork_node_01。逐库执行，不要对 kwork_control 执行。
--
-- 何时执行
--   已有 1.2.0 环境（schema v6）升级到 1.3.0 应用镜像之前或之后都可以，每个 Node 库
--   执行一次。新环境不用执行：init-schema-node.sql 已经是本版。
--
-- 改了什么
--   turns 新增 auth_mode：这一轮记账时该引擎走订阅（claude_subscription）还是网关
--   （gateway）。认证模式是平台设置，管理员随时能切，只有在记账那一刻落下才知道某一轮
--   走的是哪条通道；用户「用量历史」页的任务表据此显示 Anthropic / ChatGPT / Kwork。
--   升级前的老行不知道当时的通道，留 NULL，页面显示「—」。只加一个可为空的列，不改
--   存量数据，不挡写入。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   Node 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。
--   执行前请备份；本脚本没有反向脚本（回滚 = 删掉 turns.auth_mode）。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'execution-node';   -- 应返回 7
--   SHOW COLUMNS FROM turns LIKE 'auth_mode';                            -- 应有

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'auth_mode') = 0,
    'ALTER TABLE turns ADD COLUMN auth_mode VARCHAR(32) NULL COMMENT ''记账时该引擎的认证模式：gateway / claude_subscription；服务端按平台设置派生，老行为 NULL''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 7, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
