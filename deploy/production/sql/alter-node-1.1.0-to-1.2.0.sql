-- Execution Node 表结构升级：1.1.0 → 1.2.0。schema 版本 3 → 6。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 kwork_node_01。逐库执行，不要对 kwork_control 执行。
--   CP 库另有 alter-control-1.1.0-to-1.2.0.sql，两份不能互换。
--
-- 何时执行
--   已有 1.1.0 环境（schema v3）升级到 1.2.0 应用镜像之前或之后都可以，每个 Node 库
--   执行一次。新环境不用执行：init-schema-node.sql 已经是本版。
--   v4 的库直接跑本脚本即可补齐到 v5，不必先补跑历史脚本。
--
--   **turns 行数多的现场建议在低峰手动跑**：建 idx_turn_created 期间写入会被挡住。
--   36 万行实测约 5 秒，行数是线性的。不手动跑也行，Node 应用启动时会自己建，
--   只是那一下的停顿落在启动窗口里。
--
-- 改了什么
--   一、用量与拒答都记引擎（v3 → v4）
--   turns 新增 engine：这一轮烧在哪个引擎上（claude / codex）。此前只有 sessions 有
--   engine，管理端要拆 token 归属只能 join sessions 或去解析 note 文本。值由服务端按
--   绑定的会话行派生，不听客户端。升级前的老行没有引擎信息，按 DEFAULT 'claude' 记。
--
--   compliance_hits 新增 engine：这条拒答来自哪个引擎。两侧语义完全不同——claude 的
--   category 是 Anthropic 安全分类器的原始值（cyber / bio / …）、带模型名；codex 的
--   category 是 app-server 回的结构化错误标识，协议里根本不带模型名。不标引擎的话，
--   两种拒答混在一张表里，管理端既解释不了空白的模型列，也说不清一条命中该按谁的口径追。
--   1.1.0 的合规命中只来自 Claude；Codex 合规采集随 1.2.0 才接入，所以历史行统一迁为
--   claude，不能留空导致历史报表出现未知引擎桶。
--
--   二、报表用的时间索引（v4 → v5）
--   turns 新增 idx_turn_created (created_at)。已有的 idx_turn_op_created 前导列是
--   operator_id，只有带账号条件的查询用得上；管理端「用量总览」「合规命中」这些不带
--   账号、只带时间窗口的报表进不去那条索引，只能扫全表，耗时随累计用量线性涨。
--   补这一条之后，窄窗口从扫全表变成扫窗口。36 万条 turns 实测：
--     1 天窗口   275 ms → 10.7 ms
--     7 天窗口   306 ms →   75 ms
--   代价：turns 多一条索引要维护，写入略慢，磁盘按 36 万行约 +47MB 估。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   Node 应用启动时也会自动做同样的升级，本脚本用于 DBA 自行控制变更的现场。
--   执行前请备份；本脚本没有反向脚本（回滚 = 删掉两个 engine 列与 idx_turn_created）。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'execution-node';   -- 应返回 6
--   SHOW COLUMNS FROM turns LIKE 'engine';                               -- 应有
--   SHOW COLUMNS FROM compliance_hits LIKE 'engine';                     -- 应有
--   SHOW INDEX FROM turns WHERE Key_name = 'idx_turn_created';           -- 应有

SET @db := DATABASE();

-- --------------------------------------------- 一、用量与拒答都记引擎

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE turns ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT ''claude'' COMMENT ''这一轮烧在哪个引擎上：claude / codex；服务端按绑定会话派生，不听客户端''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'compliance_hits' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE compliance_hits ADD COLUMN engine VARCHAR(64) NOT NULL DEFAULT ''claude'' COMMENT ''拒答来自哪个引擎：claude / codex；1.1.0 历史行统一为 claude'' AFTER session_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

UPDATE compliance_hits SET engine = 'claude' WHERE engine = '';
ALTER TABLE compliance_hits
    MODIFY COLUMN engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '拒答来自哪个引擎：claude / codex；1.1.0 历史行统一为 claude';

ALTER TABLE compliance_hits
    MODIFY COLUMN session_id VARCHAR(64) NOT NULL COMMENT '触发所在会话 ID，claude 是会话号 / codex 是 threadId',
    MODIFY COLUMN category VARCHAR(64) NOT NULL COMMENT '分类原始值，口径跟引擎走：claude 是 Anthropic 安全分类器的 cyber / bio 等，codex 是 app-server 回的结构化错误标识',
    MODIFY COLUMN explanation TEXT NULL COMMENT '引擎给出的拒答说明原文',
    MODIFY COLUMN model VARCHAR(128) NULL COMMENT '该轮使用的模型名；codex 协议不带模型名，那侧恒为空',
    COMMENT='引擎侧安全策略拒答命中记录；不加外键，命中必须无条件落库';

-- --------------------------------------------- 二、报表用的时间索引

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'turns' AND INDEX_NAME = 'idx_turn_created') = 0,
    'CREATE INDEX idx_turn_created ON turns (created_at)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 三、额度记账桶指针

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operators' AND COLUMN_NAME = 'usage_send_bucket_id') = 0,
    'ALTER TABLE operators ADD COLUMN usage_send_bucket_id VARCHAR(64) NULL COMMENT ''当前额度记账桶（usage_send_bucket.id）'' AFTER token_quota_5h',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 四、用量/合规的日汇总表

-- 封闭日（已按日汇总过并清理明细的日期）的报表只查汇总表；汇总与 raw 明细
-- 对同一日期段互斥，报表口径不丢、不双算。老库升级后第一次 compactor 运行
-- 时把已有历史明细分批封闭进这三张表。

CREATE TABLE IF NOT EXISTS usage_daily (
    id VARCHAR(64) PRIMARY KEY COMMENT '汇总行 ID',
    day VARCHAR(10) NOT NULL COMMENT '上海时区日期 YYYY-MM-DD（turns.created_at 日期）',
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '引擎：claude / codex',
    model VARCHAR(128) NOT NULL DEFAULT 'unknown' COMMENT '已归一模型 id（去网关路由后缀）',
    input_tokens BIGINT NOT NULL DEFAULT 0 COMMENT '输入 token 合计',
    output_tokens BIGINT NOT NULL DEFAULT 0 COMMENT '输出 token 合计',
    cache_read_tokens BIGINT NOT NULL DEFAULT 0 COMMENT '缓存读 token 合计',
    cache_creation_tokens BIGINT NOT NULL DEFAULT 0 COMMENT '缓存写 token 合计',
    total_cost_usd DOUBLE NOT NULL DEFAULT 0 COMMENT '费用合计（美元）',
    turns INT NOT NULL DEFAULT 0 COMMENT '该桶内去重轮次数（按 COALESCE(turn_group,id) 逐桶去重）',
    created_at VARCHAR(32) NOT NULL COMMENT '汇总行生成时间',
    KEY idx_usage_daily_day_op (day, operator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='按日×人×引擎×模型的用量汇总；封闭日明细在 turns 清理，两侧互斥不双算';

CREATE TABLE IF NOT EXISTS usage_turn_group_days (
    id VARCHAR(64) PRIMARY KEY COMMENT '辅助行 ID',
    day VARCHAR(10) NOT NULL COMMENT '上海时区日期 YYYY-MM-DD',
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    turn_group VARCHAR(64) NOT NULL COMMENT 'COALESCE(turn_group, id) 的去重键',
    with_usage TINYINT(1) NOT NULL DEFAULT 1 COMMENT '该轮是否有用量（input/output/cost 任一非空）',
    created_at VARCHAR(32) NOT NULL COMMENT '汇总行生成时间',
    KEY idx_usage_tgd_day_op (day, operator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='封闭日内轮次去重辅助；一轮跨多模型行时轮次只在这里记 1';

CREATE TABLE IF NOT EXISTS compliance_daily (
    id VARCHAR(64) PRIMARY KEY COMMENT '汇总行 ID',
    day VARCHAR(10) NOT NULL COMMENT '上海时区日期 YYYY-MM-DD',
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '引擎：claude / codex',
    category VARCHAR(64) NOT NULL COMMENT '分类原始值，口径跟引擎走',
    hits INT NOT NULL DEFAULT 0 COMMENT '该桶命中次数',
    last_hit_at VARCHAR(32) NOT NULL COMMENT '该日最后一次命中时间',
    created_at VARCHAR(32) NOT NULL COMMENT '汇总行生成时间',
    KEY idx_compliance_daily_day_op (day, operator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='按日×人×引擎×类别的合规命中汇总；封闭日明细在 compliance_hits 清理';

CREATE TABLE IF NOT EXISTS usage_session_days (
    id VARCHAR(64) PRIMARY KEY COMMENT '辅助行 ID',
    day VARCHAR(10) NOT NULL COMMENT '上海时区日期 YYYY-MM-DD',
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    session_id VARCHAR(64) NOT NULL COMMENT '封闭日出现过的会话 ID',
    created_at VARCHAR(32) NOT NULL COMMENT '汇总行生成时间',
    UNIQUE KEY uq_usage_sess_day (day, operator_id, session_id),
    KEY idx_usage_sess_day_op (day, operator_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='封闭日出现过的 (日, 人, 会话)；报表会话数对窗口直接去重计数';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 6, DATE_FORMAT(UTC_TIMESTAMP(), '%Y-%m-%dT%H:%i:%s'))
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
