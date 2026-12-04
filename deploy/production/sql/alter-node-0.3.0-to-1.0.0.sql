-- Execution Node 表结构升级：0.3.0 → 1.0.0。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 kwork_node_01。逐库执行，不要对 kwork_control 执行。
--
-- 何时执行
--   已有 0.3.0 环境升级到 1.0.0 应用镜像之前或之后都可以，每个 Node 库执行一次。
--   新环境不用执行：init-schema-node.sql 已经是本版。
--
-- 改了什么
--   1. 新增 schema_meta：0.3.0 的 Node 库没有版本号。
--   2. turns 不再落对话正文：
--      input_text  → note（老数据是 `[usage_report source=…]` 备注，保留）
--      output_text → 删列（写入方恒为空串）
--      error       → 删列（写入方恒为 NULL）
--   3. turns 新增 turn_group：一轮里每个模型各记一行（子 agent 常跑主线之外的模型），
--      同轮的几行共用这个值。轮次统计改成按它去重，老数据为 NULL、按行本身算一轮，
--      历史数字不变。
--   4. schema 版本记为 2。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   Node 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。

CREATE TABLE IF NOT EXISTS schema_meta (
    component VARCHAR(64) PRIMARY KEY COMMENT '组件名，当前固定 execution-node',
    version INT NOT NULL COMMENT 'Node schema 版本号，当前为 2',
    updated_at VARCHAR(32) NOT NULL COMMENT '版本写入时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Node 表结构版本';

SET @db := DATABASE();

-- input_text → note（两列都在的库直接删 input_text，以 note 为准）
SET @has_input := (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'input_text');
SET @has_note := (SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'note');
SET @stmt := CASE
    WHEN @has_input > 0 AND @has_note = 0 THEN
        'ALTER TABLE turns CHANGE COLUMN input_text note TEXT NULL COMMENT ''用量上报备注，如来源和 Claude 会话标识；不落对话正文'''
    WHEN @has_input > 0 THEN 'ALTER TABLE turns DROP COLUMN input_text'
    ELSE 'DO 0'
END;
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'output_text') > 0,
    'ALTER TABLE turns DROP COLUMN output_text',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'error') > 0,
    'ALTER TABLE turns DROP COLUMN error',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'turn_group') = 0,
    'ALTER TABLE turns ADD COLUMN turn_group VARCHAR(64) NULL COMMENT ''同一轮拆出的多条模型行共用；轮次统计按它去重，NULL 的老行按行本身算一轮''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 2, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 2，turns 有 note 和 turn_group，没有 input_text / output_text / error。
-- SELECT version FROM schema_meta WHERE component = 'execution-node';
-- SHOW COLUMNS FROM turns;
