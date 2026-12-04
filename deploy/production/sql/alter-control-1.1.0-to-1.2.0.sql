-- Control Plane 表结构升级：1.1.0 → 1.2.0。schema 版本 5 → 12。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--   Node 库另有 alter-node-1.1.0-to-1.2.0.sql，两份不能互换。
--
-- 何时执行
--   已有 1.1.0 环境（schema v5）升级到 1.2.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--   中间状态也能直接跑：v6 ~ v11 的库按自身状态补齐到 v12，不必先补跑历史脚本。
--
-- 改了什么
--   本版把「模型」这条线整体重做，给用户跨节点迁移加了作业表，并把登录凭证收成一枚。
--
--   一、模型属性按引擎分（v5 → v6）
--     Claude 与 Codex 各有模型目录，但管理端的属性覆盖原来是一张不分引擎的全局字典：
--     给 Claude 改上下文窗口会连带改掉 Codex，辅助模型标记两个引擎互相顶掉，分组里
--     勾一个模型也对两个引擎同时放行。本版把引擎变成第二层键。
--       model_overrides     新表。原 models 表上的属性列搬到这张表，主键
--                           (engine, model_id)，两个引擎各存一份。
--       models              退回纯登记表（属性列搬完后删掉，见下）。
--       model_group_models  主键从 (group_id, model_id) 改成 (group_id, engine, model_id)。
--     存量数据一律归 claude：旧字典无从判断每行属于哪个引擎，而历史覆盖都是 Claude 侧
--     管理员手工加的。Codex 侧由管理员在管理端重新配。
--
--   二、删掉旧档位列（v6 → v7）
--     model_overrides 上的 efforts / default_effort 删掉，旧值不迁移。档位改由上游探测
--     （awb_common.engine.effort_probe），探测结果不进表，作为 runtime.config 的一个键
--     随控制面配置下发。管理员自定义档位见第七条。
--
--   三、模型目录不再物化成登记表（v7 → v8）
--     models 表原来同时扮演三个角色：上游供给的事实、管理端可勾选的清单、分组绑定的
--     外键目标。它只增不删（删行会 CASCADE 掉管理员配好的分组），于是一次刷新刷不出来
--     的模型永远挂在目录里，点进去必然失败。本版把目录降级成「对上游的一次读取 + 短期
--     缓存」，登记表整个删掉；绑定退化成一份纯选择，不再指向任何表。
--     行为变化：某次刷新成功后，同一认证模式同一引擎里「上次有、这次没有」的模型，会从
--     该引擎的所有分组绑定里删掉（模型下架自动移出分组）。手工添加的模型（is_manual=1）
--     不在任何目录里，天然豁免。
--
--   四、用户跨节点迁移作业表（v8 → v9）
--     管理端「归属节点」原来是纯路由改派：只改 user_node_assignments 一行，账号在目标
--     节点从零 provision，源节点数据一概不动。本版升级成真迁移（先搬数据再翻归属），
--     迁移是个长过程，需要有地方记进度、兜住失败回滚，于是新增 operator_migrations。
--
--   五、登录凭证收成一枚（v9 → v10）
--     原来客户端持两枚凭证：一枚 30 天的 control token 专门用来「换」一枚 15 分钟的
--     节点票，每 15 分钟换一次，换的时候旧 control token 当场作废。换票本身没有信息量
--     （换出来的还是同一个人的票），却带来两个反复出问题的点：换票互相作废、以及
--     登出/改密码之后旧票还能继续用到期。
--     本版删掉 control_sessions 表，客户端只保存节点票本身，用它直接换新票。
--       users.session_epoch  新增列。登出 / 改密码 / 停用把它 +1，该用户此前签发的
--                            所有节点票立刻作废（节点靠心跳拿到的这份计数对账）。
--       users.last_login_at   新增列。管理端「最近登录」原来从会话表算，会话表没了，
--                             改记在用户行上。
--       control_sessions      删表。**存量登录态全部失效**：升级后所有人都要重新登录
--                             一次，之后不再有这回事。这是本版唯一需要现场知情的动作。
--
--   六、节点不再需要管理端预先建（v10 → v11）
--     原来新节点上线是「管理端先建节点 → 生成一枚凭证 → 人工抄进节点环境变量」，
--     两边必须对上才能注册。本版改成节点自注册：节点首次启动自己生成凭证并留在本机，
--     起来直接向控制面报到；控制面认不出这个 node_id 就记一条待审批，管理员在管理端
--     「资源 → 待审批」点批准即完成接入。
--       node_registrations  新表。自注册待审批队列；批准后建 nodes 行并删本行。
--     存量节点不受影响：升级后旧凭证继续有效，不需要重新批准。
--
--   七、管理员自定义档位（v11 → v12）
--     网关模式下档位探测常常拿不到结论。管理端可以按模型、按引擎勾选可用档位，勾了就
--     以它为准，优先于上报 / 探测 / 猜测；默认档由系统在勾选的档里自动取。
--       model_overrides.custom_efforts  新增列，JSON 数组；NULL = 不自定义。
--
-- 数据影响
--   分组绑定、显示名、上下文窗口、辅助模型标记全部保留；旧数据没有引擎维度，按历史
--   功能范围统一归到 claude。旧 models 表 origin='manual' 的行迁成 is_manual=1，即使
--   没有其他覆盖字段也会保留。已有 model_overrides 的新值优先，迁移只补空缺。
--   control_sessions 中每个用户最近的 created_at / refreshed_at 会回填到 users.last_login_at，
--   然后才删会话表。operator_migrations 与 node_registrations 都是纯新增表。
--   账号、密码、归属、迁移记录、节点与其凭证一律不动；**只有已登录客户端的凭证作废**，
--   账号本身不受影响。
--
-- 说明
--   下面用 information_schema 判断后再执行，重复跑不会报错。模型覆盖、手工标记与最近
--   登录时间都在旧表删除前由本脚本搬完；任何一步失败时脚本不会写入 schema v12，修复
--   原因后可直接重跑。执行前请备份。
--
-- 回滚
--   本脚本没有反向脚本。已剪掉的分组绑定、已丢弃的档位值都无法还原。要退回旧版需要
--   手工重建 models 表、恢复外键与主键列数，并把 model_overrides 还原成全局字典。
--
-- 校验
--   SELECT version FROM schema_meta WHERE component = 'control-plane';   -- 应返回 12
--   SHOW TABLES LIKE 'models';                                          -- 应为空
--   SHOW TABLES LIKE 'control_sessions';                                -- 应为空
--   SHOW TABLES LIKE 'operator_migrations';                              -- 应有这一张
--   SHOW TABLES LIKE 'node_registrations';                               -- 应有这一张
--   SHOW COLUMNS FROM users;                                            -- 应含 session_epoch 与 last_login_at
--   SHOW COLUMNS FROM model_overrides;                                   -- 应含 is_manual 与 custom_efforts，不应有 efforts / default_effort
--   SHOW KEYS FROM model_group_models WHERE Key_name = 'PRIMARY';         -- 应为三列 group_id / engine / model_id
--   换镜像并启动应用后，确认存量覆盖已搬进新表（应大于 0）：
--   SELECT engine, COUNT(*) FROM model_overrides GROUP BY engine;

SET @db := DATABASE();

-- --------------------------------------------- 一、模型属性按引擎分

CREATE TABLE IF NOT EXISTS model_overrides (
    engine VARCHAR(16) NOT NULL COMMENT 'claude / codex；同一模型 id 两个引擎各存一份',
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id',
    display_name_override VARCHAR(128) NULL COMMENT '管理员覆盖的显示名；NULL=用探测上报的',
    context_window INT NULL COMMENT '上下文窗口覆盖；NULL=用探测值或内置已知值',
    is_oneshot TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=辅助模型；每个引擎最多一行为 1，由应用保证',
    is_manual TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=管理员手工添加的模型；豁免目录刷新的自动剪枝',
    custom_efforts JSON NULL COMMENT '管理员自定义档位，如 ["low","high"]；NULL=按上报 / 探测 / 猜测',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    PRIMARY KEY (engine, model_id),
    KEY idx_control_model_overrides_oneshot (engine, is_oneshot)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理端模型属性覆盖，按引擎各存一份';

-- CREATE TABLE IF NOT EXISTS 不会给 v6 / v7 的已有表补列，数据回填前先确保目标列存在。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'is_manual') = 0,
    'ALTER TABLE model_overrides ADD COLUMN is_manual TINYINT(1) NOT NULL DEFAULT 0 '
    'COMMENT ''1=管理员手工添加的模型；豁免目录刷新的自动剪枝'' AFTER is_oneshot',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- v5 旧表没有引擎维度；当时仅有 Claude 模型管理，统一归 claude。逐字段只补空缺，
-- 兼容脚本重跑以及应用已先搬过部分字段的中间状态。origin='manual' 即使没有其他覆盖
-- 也必须落一行，避免删 models 后手工模型消失。
SET @has_models := (
    SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models'
);
SET @has_display_override := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'display_name_override'
);
SET @has_context_window := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'context_window'
);
SET @has_is_oneshot := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'is_oneshot'
);
SET @has_origin := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'models' AND COLUMN_NAME = 'origin'
);

SET @stmt := IF(
    @has_models > 0,
    CONCAT(
        'INSERT INTO model_overrides '
        '(engine, model_id, display_name_override, context_window, is_oneshot, is_manual, updated_at) ',
        'SELECT ''claude'', id, ',
        IF(@has_display_override > 0, 'display_name_override', 'NULL'), ', ',
        IF(@has_context_window > 0, 'context_window', 'NULL'), ', ',
        IF(@has_is_oneshot > 0, 'COALESCE(is_oneshot, 0)', '0'), ', ',
        IF(@has_origin > 0, 'IF(origin = ''manual'', 1, 0)', '0'), ', ',
        'COALESCE(updated_at, UTC_TIMESTAMP()) FROM models WHERE ',
        IF(@has_display_override > 0, 'display_name_override IS NOT NULL OR ', ''),
        IF(@has_context_window > 0, 'context_window IS NOT NULL OR ', ''),
        IF(@has_is_oneshot > 0, 'is_oneshot = 1 OR ', ''),
        IF(@has_origin > 0, 'origin = ''manual''', '0'), ' ',
        'ON DUPLICATE KEY UPDATE ',
        'display_name_override = COALESCE(model_overrides.display_name_override, VALUES(display_name_override)), ',
        'context_window = COALESCE(model_overrides.context_window, VALUES(context_window)), ',
        'is_manual = IF(model_overrides.is_manual = 1, 1, VALUES(is_manual))'
    ),
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_group_models' AND COLUMN_NAME = 'engine') = 0,
    'ALTER TABLE model_group_models ADD COLUMN engine VARCHAR(16) NOT NULL DEFAULT ''claude'' AFTER group_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 主键换成 (group_id, engine, model_id)。按主键列数和顺序判断，兼容上次执行只加了
-- engine、还没来得及改主键就中断的状态。
SET @pk_columns := (
    SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ',')
    FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_group_models' AND INDEX_NAME = 'PRIMARY'
);
SET @stmt := IF(
    COALESCE(@pk_columns, '') <> 'group_id,engine,model_id',
    'ALTER TABLE model_group_models DROP PRIMARY KEY, ADD PRIMARY KEY (group_id, engine, model_id)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 二、删掉旧档位列

-- 旧值不做数据迁移，直接丢弃。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'efforts') > 0,
    'ALTER TABLE model_overrides DROP COLUMN efforts',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'default_effort') > 0,
    'ALTER TABLE model_overrides DROP COLUMN default_effort',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 三、模型目录不再物化成登记表

-- 绑定表去掉指向 models 的外键（旧库才有；叫什么名字在旧库上可能不同，按 referenced table 查）。
SET @fk := (
    SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_group_models'
      AND REFERENCED_TABLE_NAME = 'models' AND REFERENCED_COLUMN_NAME = 'id'
    LIMIT 1
);
SET @stmt := IF(@fk IS NULL, 'DO 0', CONCAT('ALTER TABLE model_group_models DROP FOREIGN KEY `', @fk, '`'));
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

DROP TABLE IF EXISTS models;

-- --------------------------------------------- 四、用户跨节点迁移作业表

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'operator_migrations') = 0,
    'CREATE TABLE operator_migrations ('
    '  id VARCHAR(64) PRIMARY KEY COMMENT ''迁移作业 ID'','
    '  user_id VARCHAR(64) NOT NULL COMMENT ''被迁移的用户 ID'','
    '  source_node_id VARCHAR(64) NOT NULL COMMENT ''源执行节点 ID'','
    '  target_node_id VARCHAR(64) NOT NULL COMMENT ''目标执行节点 ID'','
    '  state VARCHAR(32) NOT NULL DEFAULT ''running'' COMMENT ''running / succeeded / failed'','
    '  phase VARCHAR(32) NOT NULL DEFAULT ''preflight'' COMMENT ''当前阶段：preflight/freeze/export/fetch/provision/import/verify/flip/evict/done'','
    '  flipped TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''归属是否已切到目标节点；决定失败时回滚方向'','
    '  error_text TEXT NULL COMMENT ''失败原因'','
    '  payload_bytes BIGINT NULL COMMENT ''归档字节数'','
    '  sha256 VARCHAR(64) NULL COMMENT ''归档 SHA-256，传输完整性校验'','
    '  created_at VARCHAR(40) NOT NULL COMMENT ''创建时间'','
    '  updated_at VARCHAR(40) NOT NULL COMMENT ''最近进度更新时间'','
    '  finished_at VARCHAR(40) NULL COMMENT ''结束时间；NULL 表示仍在跑'','
    '  KEY idx_control_migrations_user (user_id),'
    '  KEY idx_control_migrations_state (state)'
    ') ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT ''用户跨节点迁移作业与进度''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- --------------------------------------------- 五、登录凭证收成一枚

-- 会话代数：登出 / 改密码 / 停用 +1，该用户此前签发的节点票全部作废。
-- 默认 1 与代码侧的「票的 epoch 恒 ≥1」对齐；存量行补 1 后旧票（没有这个 claim
-- 或者值对不上）一律失效，正好覆盖「升级后要重新登录一次」这件预期行为。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'session_epoch') = 0,
    'ALTER TABLE users ADD COLUMN session_epoch BIGINT NOT NULL DEFAULT 1 '
    'COMMENT ''会话代数。登出/改密码/停用 +1，该用户此前签发的节点票全部作废''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'users' AND COLUMN_NAME = 'last_login_at') = 0,
    'ALTER TABLE users ADD COLUMN last_login_at VARCHAR(40) NULL '
    'COMMENT ''最近一次成功登录时间''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 管理端旧版最近登录取 MAX(COALESCE(refreshed_at, created_at))。先按同一语义回填，
-- 已有 last_login_at 更晚时不回退；重复执行也不会改变结果。
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLES
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'control_sessions') > 0,
    'UPDATE users AS u JOIN ('
    '  SELECT user_id, MAX(COALESCE(refreshed_at, created_at)) AS session_at'
    '  FROM control_sessions GROUP BY user_id'
    ') AS s ON s.user_id = u.id '
    'SET u.last_login_at = CASE '
    '  WHEN u.last_login_at IS NULL OR u.last_login_at < s.session_at THEN s.session_at '
    '  ELSE u.last_login_at END',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 删会话表。先按外键名删约束，再删表——直接 DROP TABLE 在部分 MySQL 配置下
-- 会因为外键残留而失败，分两步对现场更稳。
SET @fk := (
    SELECT CONSTRAINT_NAME FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'control_sessions'
       AND CONSTRAINT_TYPE = 'FOREIGN KEY' LIMIT 1
);
SET @stmt := IF(@fk IS NULL, 'DO 0', CONCAT('ALTER TABLE control_sessions DROP FOREIGN KEY `', @fk, '`'));
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

DROP TABLE IF EXISTS control_sessions;

-- --------------------------------------------- 六、节点自注册待审批队列

CREATE TABLE IF NOT EXISTS node_registrations (
    node_id VARCHAR(64) PRIMARY KEY COMMENT '自报到的节点 ID；批准后成为 nodes.id',
    reason VARCHAR(32) NOT NULL COMMENT 'new=没见过的节点 / credential_mismatch=见过但凭证对不上',
    status VARCHAR(32) NOT NULL DEFAULT 'pending' COMMENT 'pending=待审批 / refused=已拒绝',
    name VARCHAR(128) NOT NULL COMMENT '节点自报的显示名',
    public_url VARCHAR(2048) NOT NULL COMMENT '节点自报的对外地址',
    management_url VARCHAR(2048) NULL COMMENT '节点自报的管理地址',
    server_version VARCHAR(128) NULL COMMENT '节点自报的服务端版本',
    credential_hash VARCHAR(64) NOT NULL COMMENT '节点自持凭证的 SHA-256；批准时装的就是这一份',
    source_ip VARCHAR(64) NULL COMMENT '最近一次报到的来源地址，供管理员判断要不要批准',
    attempts INT NOT NULL DEFAULT 1 COMMENT '报到次数；节点每个心跳周期重报一次',
    first_seen_at VARCHAR(40) NOT NULL COMMENT '首次报到时间',
    last_seen_at VARCHAR(40) NOT NULL COMMENT '最近一次报到时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点自注册待审批队列；批准后建 nodes 行并删本行';

-- --------------------------------------------- 七、管理员自定义档位

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'model_overrides' AND COLUMN_NAME = 'custom_efforts') = 0,
    'ALTER TABLE model_overrides ADD COLUMN custom_efforts JSON NULL '
    'COMMENT ''管理员自定义档位，如 ["low","high"]；NULL=按上报 / 探测 / 猜测'' AFTER is_manual',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 12, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
