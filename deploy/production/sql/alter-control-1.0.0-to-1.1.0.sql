-- Control Plane 表结构升级：1.0.0 → 1.1.0（模型分组）。schema 版本 3 → 5。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--   Node 库另有 alter-node-1.0.0-to-1.1.0.sql，两份不能互换。
--
-- 何时执行
--   已有 1.0.0 环境（schema v3）升级到 1.1.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   「停用模型」原来是一个全局开关，一停所有人都用不了。换成模型分组：建分组、
--   每组勾一批模型、把账号挂到分组上，账号在客户端只看得到组里的模型。
--
--   schema v3 → v4：分组本身
--     models              模型登记表。探测到的模型 upsert 进来，**只增不删** ——
--                         分组绑定挂在它上面，网关探不到时删行会连带清掉管理员
--                         配好的分组，改用 last_seen_at 表达「最近没见到」。
--     model_groups        分组。
--     model_group_models  分组和模型的绑定，两侧都有外键。
--     users.model_group_id  账号挂哪个组；NULL = 没挂组 = 按平台默认分组，
--                         没设默认分组就是目录全放行。
--
--   schema v4 → v5：模型属性入表
--     models 增加 display_name_override / context_window / efforts /
--     default_effort / is_oneshot。这些原来存在 runtime.config 的
--     model_overrides JSON 里，现在表是事实，配置里那份变成 CP 从表算出来、
--     推给节点的副本。
--
--     顺带修掉：手工添加的模型（网关没上报、管理端自己加的）以前只以 JSON 条目
--     存在，要等一次目录刷新才会进 models 表、才能被分组勾选。现在直接落一行
--     origin='manual'。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。
--   本脚本**只改表结构**。存量 model_overrides JSON 的数据搬迁由 CP 应用启动时
--   自动完成（只补空缺、不覆盖已有值，重复执行安全）。现场若要求 DBA 先改结构、
--   稍后再换镜像，跑完本脚本即可，等应用起来自己搬。
--   CP 应用启动时也会自动做同样的结构升级，本脚本用于 DBA 自行控制变更的现场。

SET @db := DATABASE();

-- ------------------------------------------------- schema v3 → v4：分组

CREATE TABLE IF NOT EXISTS models (
    id VARCHAR(190) PRIMARY KEY COMMENT '模型 id，与网关 / 订阅目录里的一致',
    display_name VARCHAR(256) NULL COMMENT '探测上报的显示名，仅供管理端列表展示',
    origin VARCHAR(32) NOT NULL DEFAULT 'gateway' COMMENT 'gateway / subscription 由探测写入，manual 为手工添加',
    first_seen_at VARCHAR(40) NOT NULL COMMENT '第一次被探测到的时间',
    last_seen_at VARCHAR(40) NULL COMMENT '最近一次被探测到的时间；久未更新说明上游不再供它',
    display_name_override VARCHAR(128) NULL COMMENT '管理员覆盖的显示名；NULL=用探测上报的',
    context_window INT NULL COMMENT '上下文窗口覆盖；NULL=用探测值或内置已知值',
    efforts JSON NULL COMMENT '推理强度档位覆盖，如 ["low","medium","high"]',
    default_effort VARCHAR(16) NULL COMMENT '默认推理强度档位覆盖',
    is_oneshot TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=辅助模型；全表最多一行为 1，由应用保证',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='模型登记表与管理端属性覆盖，只增不删，供分组绑定引用';

CREATE TABLE IF NOT EXISTS model_groups (
    id VARCHAR(64) PRIMARY KEY COMMENT '分组 ID，如 mgrp_…',
    name VARCHAR(128) NOT NULL COMMENT '分组名，全局唯一',
    description VARCHAR(512) NULL COMMENT '分组说明',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    UNIQUE KEY uq_control_model_groups_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='模型分组';

CREATE TABLE IF NOT EXISTS model_group_models (
    group_id VARCHAR(64) NOT NULL COMMENT '分组 ID',
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id',
    created_at VARCHAR(40) NOT NULL COMMENT '绑定时间',
    PRIMARY KEY (group_id, model_id),
    KEY idx_control_model_group_models_model (model_id),
    CONSTRAINT fk_control_group_models_group FOREIGN KEY (group_id)
        REFERENCES model_groups(id) ON DELETE CASCADE,
    CONSTRAINT fk_control_group_models_model FOREIGN KEY (model_id)
        REFERENCES models(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='分组能用哪些模型';

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'model_group_id') = 0,
    'ALTER TABLE users ADD COLUMN model_group_id VARCHAR(64) NULL COMMENT ''挂哪个模型分组；NULL=没挂组=按平台默认分组'' AFTER lifecycle',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users'
     AND INDEX_NAME = 'idx_control_users_model_group') = 0,
    'ALTER TABLE users ADD KEY idx_control_users_model_group (model_group_id)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users'
     AND CONSTRAINT_NAME = 'fk_control_users_model_group') = 0,
    'ALTER TABLE users ADD CONSTRAINT fk_control_users_model_group FOREIGN KEY (model_group_id) REFERENCES model_groups(id) ON DELETE SET NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- schema v4 → v5：模型属性入表
--
-- 上面新建 models 时已经带了这五列；下面这些 ALTER 是给「已经停在 v4、models
-- 表早就存在」的库补列用的，新建的库这里全部 no-op。

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'display_name_override') = 0,
    'ALTER TABLE models ADD COLUMN display_name_override VARCHAR(128) NULL COMMENT ''管理员覆盖的显示名；NULL=用探测上报的'' AFTER last_seen_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'context_window') = 0,
    'ALTER TABLE models ADD COLUMN context_window INT NULL COMMENT ''上下文窗口覆盖；NULL=用探测值或内置已知值'' AFTER display_name_override',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'efforts') = 0,
    'ALTER TABLE models ADD COLUMN efforts JSON NULL COMMENT ''推理强度档位覆盖，如 ["low","medium","high"]'' AFTER context_window',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'default_effort') = 0,
    'ALTER TABLE models ADD COLUMN default_effort VARCHAR(16) NULL COMMENT ''默认推理强度档位覆盖'' AFTER efforts',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'is_oneshot') = 0,
    'ALTER TABLE models ADD COLUMN is_oneshot TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''1=辅助模型；全表最多一行为 1，由应用保证'' AFTER default_effort',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 5, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- 校验：应返回 5。
-- SELECT version FROM schema_meta WHERE component = 'control-plane';
-- 三张新表都在，且 models 带五个覆盖列：
-- SHOW TABLES LIKE 'model%';
-- SHOW COLUMNS FROM models;
-- users 多了 model_group_id：
-- SHOW COLUMNS FROM users LIKE 'model_group_id';
-- 换镜像并启动应用后，确认存量覆盖已搬进表（数量应与原 model_overrides 条目数一致）：
-- SELECT COUNT(*) FROM models WHERE display_name_override IS NOT NULL
--     OR context_window IS NOT NULL OR efforts IS NOT NULL
--     OR default_effort IS NOT NULL OR is_oneshot = 1;
