-- Execution Node 表结构升级：1.5.0 → 1.6.0。schema 版本 8 → 9。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 kwork_node_01。逐库执行，不要对 kwork_control 执行。
--
-- 何时执行
--   已有 1.5.0 环境（schema v8）升级到 1.6.0 应用镜像之前或之后都可以，每个 Node 库
--   执行一次。新环境不用执行：init-schema-node.sql 已经是本版。
--
-- 改了什么
--   1. 新增 usage_meter_applied：节点已经入账过的调用记录键，导入时去重（节点按 10 分钟把用量
--      累加进 turns 的同一行，靠它保证重读不重复记）。只建一张新表，不改存量数据，不挡写入。
--   2. turns 去掉指向 sessions、operators 的两条外键（fk_turn_sess、fk_turn_op）。账号迁到
--      别的节点后，这里删掉该账号的会话和账号记录，它在本节点的用量明细作为历史留着，外键
--      会挡住这一步。索引不动，存量数据不动。
--   3. operators 加 kind（human / ai）：控制面投影账号时带下来，数字员工没单独设额度时跟管理端的
--      「数字员工默认额度」。存量行都按 human 填，下一次投影对账会把数字员工改成 ai。
--
-- 说明
--   CREATE TABLE IF NOT EXISTS，重复跑不会报错；去外键先查 information_schema，没有就跳过。
--   Node 应用启动时也会自动建这张表，本脚本用于 DBA 自行控制变更的现场。
--   执行前请备份；回滚 = 删掉 usage_meter_applied、operators.kind，并按需把两条外键加回 turns。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'execution-node';   -- 应返回 9
--   SHOW TABLES LIKE 'usage_meter_applied';                               -- 应有
--   SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
--    WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'turns'
--      AND CONSTRAINT_TYPE = 'FOREIGN KEY';                                  -- 应为 0
--   SHOW COLUMNS FROM operators LIKE 'kind';                              -- 应有

CREATE TABLE IF NOT EXISTS usage_meter_applied (
    record_key VARCHAR(64) NOT NULL COMMENT '已入账的引擎调用记录键（账号 + 引擎 + 记录 id 的摘要）',
    created_at VARCHAR(32) NOT NULL COMMENT '入账时间；超过节点回看窗口的定期清掉',
    PRIMARY KEY (record_key),
    KEY idx_usage_meter_applied_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点按 10 分钟累加入账，靠它跳过已经入过账的调用记录，重读不重复记';

SET @stmt = IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'turns'
        AND CONSTRAINT_NAME = 'fk_turn_sess' AND CONSTRAINT_TYPE = 'FOREIGN KEY') > 0,
    'ALTER TABLE turns DROP FOREIGN KEY fk_turn_sess', 'SELECT 1');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt = IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
      WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'turns'
        AND CONSTRAINT_NAME = 'fk_turn_op' AND CONSTRAINT_TYPE = 'FOREIGN KEY') > 0,
    'ALTER TABLE turns DROP FOREIGN KEY fk_turn_op', 'SELECT 1');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt = IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'kind') = 0,
    'ALTER TABLE operators ADD COLUMN kind VARCHAR(16) NOT NULL DEFAULT ''human'' COMMENT ''CP 投影下来的账号种类：human=真人，ai=数字员工（没单独设额度时跟数字员工默认额度）''',
    'SELECT 1');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 9, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
