-- Execution Node 当前完整表结构。
--
-- 对哪个库执行
--   每个 Node 自己的库，例如 kwork_node_01。逐库执行，不要对 CP 库执行。
--
-- 何时执行
--   新环境 / 新增 Node：init-databases.sql 建完该 Node 库和账号之后执行一次。
--   已有环境：不要重跑。改表结构另写 ALTER，并同步改本文件。
--
-- 不要
--   不要对 kwork_control 执行本文件。
--   不要把本文件当升级脚本。

CREATE TABLE IF NOT EXISTS schema_meta (
    component VARCHAR(64) PRIMARY KEY COMMENT '组件名，当前固定 execution-node',
    version INT NOT NULL COMMENT 'Node schema 版本号，当前为 3',
    updated_at VARCHAR(32) NOT NULL COMMENT '版本写入时间'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='Node 表结构版本';

CREATE TABLE IF NOT EXISTS operators (
    id VARCHAR(64) PRIMARY KEY COMMENT '节点侧用户投影 ID，通常等于 CP 的 user_id',
    name VARCHAR(128) NOT NULL COMMENT '不可变用户 ID，协议和主键关联用这个，不是登录名',
    display_name VARCHAR(256) NOT NULL COMMENT '显示名，可改',
    personal_root TEXT NOT NULL COMMENT '该用户在本节点的目录根，/data/operators/<username>/',
    created_at VARCHAR(32) NOT NULL COMMENT '投影创建时间',
    active TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=可跑会话；与 lifecycle 同步',
    unix_user VARCHAR(128) NULL COMMENT '宿主机 Linux 用户名，如 awb_alice',
    unix_uid BIGINT NULL COMMENT 'Linux uid；非空值在本节点唯一',
    unix_gid BIGINT NULL COMMENT 'Linux gid',
    home_dir TEXT NULL COMMENT 'Linux HOME，通常是 personal_root/home',
    credential_mode VARCHAR(32) NOT NULL DEFAULT 'inherit' COMMENT 'inherit=用节点 Claude 登录；operator_file / operator_env 为账号自备凭据',
    lifecycle VARCHAR(32) NOT NULL DEFAULT 'active' COMMENT 'provisioning / active / suspended / isolation_degraded / archived',
    created_unix TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1=本节点已创建过对应 Linux 用户',
    workspace_quota_bytes BIGINT NULL COMMENT '工作区配额字节数；NULL=跟全局，0=不限，>0=该用户上限',
    token_quota_5h BIGINT NULL COMMENT '每档 5 小时 token 上限；NULL=跟全局，0=不限，>0=该用户上限',
    updated_at VARCHAR(32) NULL COMMENT '最近更新时间',
    model_group_id VARCHAR(64) NULL COMMENT 'CP 投影下来的模型分组 id；NULL=没挂组=全放行',
    UNIQUE KEY uq_operators_name (name),
    UNIQUE KEY uq_operators_unix_uid (unix_uid)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='本节点上的用户投影、Linux 身份和工作区配额';

CREATE TABLE IF NOT EXISTS workspaces (
    id VARCHAR(64) PRIMARY KEY COMMENT '工作区 ID',
    operator_id VARCHAR(64) NOT NULL COMMENT '所属用户投影 ID',
    name VARCHAR(128) NOT NULL COMMENT '工作区名，同一用户下唯一；新建用户默认有 default',
    path TEXT NOT NULL COMMENT '工作区绝对路径，也是 Claude cwd 和文件树根',
    created_at VARCHAR(32) NOT NULL COMMENT '创建时间',
    UNIQUE KEY uq_ws_op_name (operator_id, name),
    KEY idx_ws_op (operator_id),
    CONSTRAINT fk_ws_op FOREIGN KEY (operator_id) REFERENCES operators(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户工作区';

CREATE TABLE IF NOT EXISTS sessions (
    id VARCHAR(64) PRIMARY KEY COMMENT '会话 ID，客户端 AWB 会话对应这一行',
    operator_id VARCHAR(64) NOT NULL COMMENT '所属用户投影 ID',
    workspace_id VARCHAR(64) NOT NULL COMMENT '所属工作区 ID',
    title VARCHAR(512) NOT NULL DEFAULT '' COMMENT '会话标题',
    engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '引擎，生产固定 claude',
    resume_id VARCHAR(256) NULL COMMENT 'Claude Code resume 标识；空则无法续聊',
    status VARCHAR(32) NOT NULL DEFAULT 'idle' COMMENT 'idle / running 等会话状态',
    created_at VARCHAR(32) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(32) NOT NULL COMMENT '最近活动时间',
    KEY idx_sess_op (operator_id),
    KEY idx_sess_ws (workspace_id),
    CONSTRAINT fk_sess_op FOREIGN KEY (operator_id) REFERENCES operators(id),
    CONSTRAINT fk_sess_ws FOREIGN KEY (workspace_id) REFERENCES workspaces(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点上的 Agent 会话';

CREATE TABLE IF NOT EXISTS turns (
    id VARCHAR(64) PRIMARY KEY COMMENT '一轮问答 ID',
    session_id VARCHAR(64) NOT NULL COMMENT '所属会话 ID',
    operator_id VARCHAR(64) NOT NULL COMMENT '所属用户投影 ID，方便按人汇总用量',
    status VARCHAR(32) NOT NULL COMMENT '该轮状态，用量上报固定 done',
    note TEXT NULL COMMENT '用量上报备注，如来源和 Claude 会话标识；不落对话正文',
    created_at VARCHAR(32) NOT NULL COMMENT '该轮开始时间',
    finished_at VARCHAR(32) NULL COMMENT '该轮结束时间',
    input_tokens BIGINT NULL COMMENT '输入 token',
    output_tokens BIGINT NULL COMMENT '输出 token',
    cache_read_tokens BIGINT NULL COMMENT '命中缓存的 token',
    cache_creation_tokens BIGINT NULL COMMENT '写入缓存的 token',
    total_cost_usd DOUBLE NULL COMMENT '该轮费用，美元',
    model VARCHAR(128) NULL COMMENT '实际使用的模型名',
    turn_group VARCHAR(64) NULL COMMENT '同一轮拆出的多条模型行共用；轮次统计按它去重，NULL 的老行按行本身算一轮',
    KEY idx_turn_sess (session_id),
    KEY idx_turn_op (operator_id),
    KEY idx_turn_op_created (operator_id, created_at),
    CONSTRAINT fk_turn_sess FOREIGN KEY (session_id) REFERENCES sessions(id),
    CONSTRAINT fk_turn_op FOREIGN KEY (operator_id) REFERENCES operators(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='按轮用量与费用；按人按日汇总走 idx_turn_op_created';

CREATE TABLE IF NOT EXISTS compliance_hits (
    id VARCHAR(64) PRIMARY KEY COMMENT '命中记录 ID',
    operator_id VARCHAR(64) NOT NULL COMMENT '触发的用户投影 ID',
    session_id VARCHAR(64) NOT NULL COMMENT '触发所在会话 ID',
    category VARCHAR(64) NOT NULL COMMENT '官方分类原始值，如 cyber / bio',
    explanation TEXT NULL COMMENT '官方给出的拒答说明原文',
    model VARCHAR(128) NULL COMMENT '该轮使用的模型名',
    created_at VARCHAR(32) NOT NULL COMMENT '命中时间',
    KEY idx_ch_op_created (operator_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='官方安全分类器拒答命中记录；不加外键，命中必须无条件落库';

CREATE TABLE IF NOT EXISTS platform_settings (
    setting_key VARCHAR(128) PRIMARY KEY COMMENT '节点本地设置键',
    value_json MEDIUMTEXT NOT NULL COMMENT 'JSON 值；全局策略仍以 CP 下发为准',
    updated_at VARCHAR(32) NOT NULL COMMENT '最近更新时间',
    updated_by VARCHAR(128) NULL COMMENT '最后写入者'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点本地设置';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 3, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
