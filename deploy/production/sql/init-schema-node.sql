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
    version INT NOT NULL COMMENT 'Node schema 版本号，取值见文件末尾的 INSERT',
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
    usage_send_bucket_id VARCHAR(64) NULL COMMENT '当前额度记账桶（usage_send_bucket.id）；NULL=尚未开桶',
    updated_at VARCHAR(32) NULL COMMENT '最近更新时间',
    model_group_id VARCHAR(64) NULL COMMENT 'CP 投影下来的模型分组 id；NULL=没挂组=全放行',
    kind VARCHAR(16) NOT NULL DEFAULT 'human' COMMENT 'CP 投影下来的账号种类：human=真人，ai=数字员工（没单独设额度时跟数字员工默认额度）',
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
    engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '引擎：claude 或 codex',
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
    engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '这一轮烧在哪个引擎上：claude / codex；服务端按绑定会话派生，不听客户端',
    auth_mode VARCHAR(32) NULL COMMENT '记账时该引擎的认证模式：gateway / claude_subscription；服务端按平台设置派生，老行为 NULL',
    KEY idx_turn_sess (session_id),
    KEY idx_turn_op (operator_id),
    KEY idx_turn_op_created (operator_id, created_at),
    KEY idx_turn_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='按轮用量与费用；按人按日汇总走 idx_turn_op_created，全局按时间窗口的报表走 idx_turn_created';

CREATE TABLE IF NOT EXISTS compliance_hits (
    id VARCHAR(64) PRIMARY KEY COMMENT '命中记录 ID',
    operator_id VARCHAR(64) NOT NULL COMMENT '触发的用户投影 ID',
    session_id VARCHAR(64) NOT NULL COMMENT '触发所在会话 ID，claude 是会话号 / codex 是 threadId',
    engine VARCHAR(64) NOT NULL DEFAULT 'claude' COMMENT '拒答来自哪个引擎：claude / codex；1.1.0 历史行统一为 claude',
    category VARCHAR(64) NOT NULL COMMENT '分类原始值，口径跟引擎走：claude 是 Anthropic 安全分类器的 cyber / bio 等，codex 是 app-server 回的结构化错误标识',
    explanation TEXT NULL COMMENT '引擎给出的拒答说明原文',
    model VARCHAR(128) NULL COMMENT '该轮使用的模型名；codex 协议不带模型名，那侧恒为空',
    created_at VARCHAR(32) NOT NULL COMMENT '命中时间',
    KEY idx_ch_op_created (operator_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='引擎侧安全策略拒答命中记录；不加外键，命中必须无条件落库';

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

CREATE TABLE IF NOT EXISTS usage_bindings (
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    engine VARCHAR(64) NOT NULL COMMENT '引擎：claude / codex',
    engine_session_id VARCHAR(256) NOT NULL COMMENT '引擎会话号：Claude CLI session uuid / Codex 根 threadId',
    session_id VARCHAR(64) NOT NULL COMMENT '归属的 Server 会话 ID',
    created_at VARCHAR(32) NOT NULL COMMENT '绑定时间',
    PRIMARY KEY (operator_id, engine, engine_session_id),
    KEY idx_usage_binding_sess (session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='有绑定的会话由 Server 从引擎调用记录自己记账，客户端上报的 token 不再计入';

CREATE TABLE IF NOT EXISTS usage_turn_bindings (
    operator_id VARCHAR(64) NOT NULL COMMENT '用户投影 ID',
    engine VARCHAR(64) NOT NULL COMMENT '引擎：目前只有 codex 登记',
    turn_id VARCHAR(256) NOT NULL COMMENT '引擎 turn 号',
    session_id VARCHAR(64) NOT NULL COMMENT '发起这个 turn 的 Server 会话 ID',
    created_at VARCHAR(32) NOT NULL COMMENT '登记时间；节点定期清掉两天前的',
    PRIMARY KEY (operator_id, engine, turn_id),
    KEY idx_usage_turn_binding_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='同一个引擎会话被几次运行先后续接时，按 turn 把每笔用量记回发起它的会话';

CREATE TABLE IF NOT EXISTS usage_meter_applied (
    record_key VARCHAR(64) NOT NULL COMMENT '已入账的引擎调用记录键（账号 + 引擎 + 记录 id 的摘要）',
    created_at VARCHAR(32) NOT NULL COMMENT '入账时间；超过节点回看窗口的定期清掉',
    PRIMARY KEY (record_key),
    KEY idx_usage_meter_applied_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点按 10 分钟累加入账，靠它跳过已经入过账的调用记录，重读不重复记';

CREATE TABLE IF NOT EXISTS platform_settings (
    setting_key VARCHAR(128) PRIMARY KEY COMMENT '节点本地设置键',
    value_json MEDIUMTEXT NOT NULL COMMENT 'JSON 值；全局策略仍以 CP 下发为准',
    updated_at VARCHAR(32) NOT NULL COMMENT '最近更新时间',
    updated_by VARCHAR(128) NULL COMMENT '最后写入者'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点本地设置';

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('execution-node', 9, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
