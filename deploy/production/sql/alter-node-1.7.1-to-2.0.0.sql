-- Execution Node 表结构升级：1.7.x → 2.0.0。schema 版本不变（仍为 9）。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 kwork_node_01。逐库执行，不要对 kwork_control 执行。
--
-- 何时执行
--   已有 1.7.0 / 1.7.1 环境升级到 2.0.0 应用镜像前，停写并完成一致备份后，每个 Node 库执行一次。
--   新环境不用执行：init-schema-node.sql 已经是本版。
--
-- 改了什么
--   新增 usage_turn_bindings：数字员工在同一个任务上连着跑几次时，每次的用量记回各自那一次，
--   不再被下一次拿走。只建一张新表，存量为空，不改存量数据，不挡写入。
--
-- 说明
--   CREATE TABLE IF NOT EXISTS，重复跑不会报错。Node 应用启动时也会自动建这张表，
--   本脚本用于 DBA 自行控制变更的现场。回滚 = 删掉 usage_turn_bindings。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'execution-node';   -- 应返回 9
--   SHOW TABLES LIKE 'usage_turn_bindings';                               -- 应有

CREATE TABLE IF NOT EXISTS usage_turn_bindings (
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    engine VARCHAR(64) NOT NULL COMMENT '引擎：目前只有 codex 登记',
    turn_id VARCHAR(256) NOT NULL COMMENT '引擎 turn 号',
    session_id VARCHAR(64) NOT NULL COMMENT '发起这个 turn 的 Server 会话 ID',
    created_at VARCHAR(32) NOT NULL COMMENT '登记时间；节点定期清掉两天前的',
    PRIMARY KEY (operator_id, engine, turn_id),
    KEY idx_usage_turn_binding_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='同一个引擎会话被几次运行先后续接时，按 turn 把每笔用量记回发起它的会话';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 9, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
