-- Control Plane 当前完整表结构。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。
--
-- 何时执行
--   新环境：init-databases.sql 建完库和账号之后执行一次。
--   已有环境：不要重跑。改表结构另写 ALTER，并同步改本文件。
--
-- 不要
--   不要对 Node 库执行本文件。
--   不要把本文件当升级脚本。

CREATE TABLE IF NOT EXISTS schema_meta (
    component VARCHAR(64) PRIMARY KEY COMMENT '组件名，当前固定 control-plane',
    version INT NOT NULL COMMENT 'CP schema 版本号，取值见文件末尾的 INSERT',
    updated_at VARCHAR(40) NOT NULL COMMENT '版本写入时间，UTC ISO8601'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='CP 表结构版本';

CREATE TABLE IF NOT EXISTS nodes (
    id VARCHAR(64) PRIMARY KEY COMMENT '节点 ID，如 node_…',
    name VARCHAR(128) NOT NULL COMMENT '管理端显示名，全局唯一',
    public_url VARCHAR(2048) NOT NULL COMMENT '客户端可达的节点地址',
    status VARCHAR(32) NOT NULL DEFAULT 'offline' COMMENT 'online / offline，心跳更新',
    server_version VARCHAR(128) NULL COMMENT '节点上报的服务端版本',
    last_heartbeat_at VARCHAR(40) NULL COMMENT '最近一次心跳时间',
    metadata_json JSON NULL COMMENT '心跳附加信息，如资源快照',
    desired_config_revision BIGINT NOT NULL DEFAULT 0 COMMENT 'CP 期望节点应用的全局配置版本',
    applied_config_revision BIGINT NOT NULL DEFAULT 0 COMMENT '节点已应用的全局配置版本',
    config_sync_status VARCHAR(32) NOT NULL DEFAULT 'pending' COMMENT '配置同步状态，如 pending / applied / error',
    config_sync_error TEXT NULL COMMENT '最近一次配置同步失败原因',
    config_applied_at VARCHAR(40) NULL COMMENT '节点最近一次成功应用配置的时间',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    UNIQUE KEY uq_control_nodes_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='执行节点登记、心跳和配置同步';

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
    engine VARCHAR(16) NOT NULL COMMENT 'claude / codex；绑定按引擎分，只绑一个引擎不影响另一个',
    model_id VARCHAR(190) NOT NULL COMMENT '模型 id；不指向任何表，是对当期上游目录的一份「选择」',
    created_at VARCHAR(40) NOT NULL COMMENT '绑定时间',
    PRIMARY KEY (group_id, engine, model_id),
    KEY idx_control_model_group_models_model (model_id),
    CONSTRAINT fk_control_group_models_group FOREIGN KEY (group_id)
        REFERENCES model_groups(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='分组能用哪些模型，按引擎分';

CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY COMMENT '用户 ID，如 user_…，创建后不变',
    username VARCHAR(128) NOT NULL COMMENT '登录名，创建后不可改',
    display_name VARCHAR(256) NOT NULL COMMENT '显示名，可改',
    password_hash VARCHAR(256) NOT NULL COMMENT 'scrypt 密码哈希，不含明文',
    active TINYINT(1) NOT NULL DEFAULT 1 COMMENT '1=可登录；与 lifecycle 同步',
    lifecycle VARCHAR(32) NOT NULL DEFAULT 'active' COMMENT 'active / suspended / archived',
    kind VARCHAR(16) NOT NULL DEFAULT 'human' COMMENT 'human=真人；ai=数字员工（不可登录）',
    avatar MEDIUMTEXT NULL COMMENT '头像 data URL，本人在个人资料里改；NULL=没设',
    model_group_id VARCHAR(64) NULL COMMENT '挂哪个模型分组；NULL=没挂组=目录全放行',
    session_epoch BIGINT NOT NULL DEFAULT 1 COMMENT '会话代数。登出/改密码/停用 +1，该用户此前签发的节点票全部作废',
    last_login_at VARCHAR(40) NULL COMMENT '最近一次成功登录时间',
    ldap_username VARCHAR(128) NULL COMMENT '绑定的域账号（小写）；NULL=没绑，用本地密码登录',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    UNIQUE KEY uq_control_users_username (username),
    UNIQUE KEY uq_control_users_ldap_username (ldap_username),
    KEY idx_control_users_model_group (model_group_id),
    CONSTRAINT fk_control_users_model_group FOREIGN KEY (model_group_id)
        REFERENCES model_groups(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='CP 登录账号';

CREATE TABLE IF NOT EXISTS user_node_assignments (
    user_id VARCHAR(64) PRIMARY KEY COMMENT '用户 ID，一人同时只归属一台 Node',
    node_id VARCHAR(64) NOT NULL COMMENT '归属的节点 ID',
    revision BIGINT NOT NULL DEFAULT 1 COMMENT '归属版本；改派时递增，旧节点票立即失效',
    assigned_at VARCHAR(40) NOT NULL COMMENT '首次分配时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近改派时间',
    KEY idx_control_assignments_node (node_id),
    CONSTRAINT fk_control_assignment_user FOREIGN KEY (user_id) REFERENCES users(id),
    CONSTRAINT fk_control_assignment_node FOREIGN KEY (node_id) REFERENCES nodes(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户归属哪台执行节点';

CREATE TABLE IF NOT EXISTS operator_migrations (
    id VARCHAR(64) PRIMARY KEY COMMENT '迁移作业 ID',
    user_id VARCHAR(64) NOT NULL COMMENT '被迁移的用户 ID',
    source_node_id VARCHAR(64) NOT NULL COMMENT '源执行节点 ID',
    target_node_id VARCHAR(64) NOT NULL COMMENT '目标执行节点 ID',
    state VARCHAR(32) NOT NULL DEFAULT 'running' COMMENT 'running / succeeded / failed / cancelled',
    phase VARCHAR(32) NOT NULL DEFAULT 'preflight' COMMENT '当前阶段：preflight/provision/precopy/freeze/final/commit/verify/flip/evict/done',
    flipped TINYINT(1) NOT NULL DEFAULT 0 COMMENT '归属是否已切到目标节点；决定失败时回滚方向',
    error_text TEXT NULL COMMENT '失败原因',
    bytes_total BIGINT NULL COMMENT '当前这一轮同步要传的字节数（含帧头）',
    bytes_done BIGINT NULL COMMENT '当前这一轮已传字节数',
    files_total BIGINT NULL COMMENT '账号的普通文件总数',
    cancel_requested TINYINT(1) NOT NULL DEFAULT 0 COMMENT '管理员已请求取消；冻结前生效',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近进度更新时间',
    finished_at VARCHAR(40) NULL COMMENT '结束时间；NULL 表示仍在跑',
    KEY idx_control_migrations_user (user_id),
    KEY idx_control_migrations_state (state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='用户跨节点迁移作业与进度';

CREATE TABLE IF NOT EXISTS token_quota_resets (
    id VARCHAR(64) PRIMARY KEY COMMENT '重置记录 ID',
    user_id VARCHAR(64) NOT NULL COMMENT '被重置的账号 ID',
    username VARCHAR(128) NOT NULL COMMENT '重置当时的用户名',
    node_id VARCHAR(64) NOT NULL COMMENT '账号当时的归属节点',
    used_before BIGINT NOT NULL COMMENT '重置前本档已用 token',
    limit_tokens BIGINT NULL COMMENT '当时生效的 5 小时上限；NULL 表示不限',
    window_start VARCHAR(40) NULL COMMENT '被重置那一档的起点；NULL 表示当时没有窗口',
    resets_at BIGINT NULL COMMENT '那一档的重置时刻（epoch 秒）',
    client_ip VARCHAR(64) NULL COMMENT '发起重置的管理端 IP',
    created_at VARCHAR(40) NOT NULL COMMENT '重置时间',
    KEY idx_token_quota_resets_created (created_at),
    KEY idx_token_quota_resets_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理员重置 5 小时 token 额度用量的记录';

CREATE TABLE IF NOT EXISTS space_cleanup_orders (
    id VARCHAR(64) PRIMARY KEY COMMENT '清理单 ID',
    source VARCHAR(16) NOT NULL COMMENT 'manual（按清理项目）/ browse（按路径）/ rule（清理规则触发）',
    rule_id VARCHAR(128) NULL COMMENT '触发它的清理规则 ID',
    status VARCHAR(16) NOT NULL DEFAULT 'running' COMMENT 'running / done / partial / failed / cancelled',
    targets_json JSON NOT NULL COMMENT '目标：[{user_id, items | paths} | {node_id, paths}]',
    results_json JSON NULL COMMENT '每个目标（账号或节点数据目录）的结果：清掉、跳过、失败的路径和释放字节',
    freed_bytes BIGINT NOT NULL DEFAULT 0 COMMENT '已释放字节合计',
    cancel_requested TINYINT(1) NOT NULL DEFAULT 0 COMMENT '管理员已请求取消；下一个目标开始前生效',
    error_text TEXT NULL COMMENT '整单失败原因（如控制面重启中断）',
    client_ip VARCHAR(64) NULL COMMENT '发起请求的管理端 IP；规则触发为 rule',
    created_at VARCHAR(40) NOT NULL COMMENT '创建时间',
    finished_at VARCHAR(40) NULL COMMENT '结束时间；NULL 表示仍在跑',
    KEY idx_space_orders_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='管理端空间清理单与每个目标的结果';

CREATE TABLE IF NOT EXISTS node_credentials (
    id VARCHAR(64) PRIMARY KEY COMMENT '凭证记录 ID',
    node_id VARCHAR(64) NOT NULL COMMENT '所属节点 ID',
    credential_hash VARCHAR(64) NOT NULL COMMENT '节点注册/心跳凭证的 SHA-256，库中无明文',
    created_at VARCHAR(40) NOT NULL COMMENT '签发时间',
    last_used_at VARCHAR(40) NULL COMMENT '最近一次校验成功时间',
    revoked_at VARCHAR(40) NULL COMMENT '撤销时间；NULL 表示仍有效',
    UNIQUE KEY uq_control_node_credential_hash (credential_hash),
    KEY idx_control_node_credentials_node (node_id),
    CONSTRAINT fk_control_credential_node FOREIGN KEY (node_id) REFERENCES nodes(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='节点注册和心跳凭证，只存哈希';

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

CREATE TABLE IF NOT EXISTS platform_settings (
    setting_key VARCHAR(128) PRIMARY KEY COMMENT '设置键，如 model.catalog.snapshot、client.releases',
    value_json MEDIUMTEXT NOT NULL COMMENT 'JSON 值',
    updated_at VARCHAR(40) NOT NULL COMMENT '最近更新时间',
    updated_by VARCHAR(128) NULL COMMENT '最后写入者'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='CP 全局设置：模型目录、客户端发版、运行策略';

-- BEGIN TEAM TABLES (generated by `python -m awb_cp.team.schema_sql --write`)

CREATE TABLE IF NOT EXISTS team_activity (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	issue_id VARCHAR(64), 
	actor_type VARCHAR(16) NOT NULL, 
	actor_id VARCHAR(64) NOT NULL, 
	action VARCHAR(64) NOT NULL, 
	details_json JSON NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_activity_actor (space_id, actor_id, action), 
	KEY idx_team_activity_issue (issue_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_attachments (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	blob_id VARCHAR(64) NOT NULL,
	issue_id VARCHAR(64),
	comment_id VARCHAR(64),
	chat_message_id VARCHAR(64),
	run_id VARCHAR(64),
	uploader_type VARCHAR(16) NOT NULL,
	uploader_id VARCHAR(64) NOT NULL,
	filename VARCHAR(512) NOT NULL,
	content_type VARCHAR(256) NOT NULL,
	size_bytes BIGINT NOT NULL,
	image_width INTEGER,
	image_height INTEGER,
	embedded BOOL NOT NULL DEFAULT 0,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_attachments_chat_message (chat_message_id),
	KEY idx_team_attachments_comment (comment_id),
	KEY idx_team_attachments_issue (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_autopilot_runs (
	id VARCHAR(64) NOT NULL, 
	autopilot_id VARCHAR(64) NOT NULL, 
	project_scope_json JSON, 
	trigger_id VARCHAR(64), 
	source VARCHAR(16) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	issue_id VARCHAR(64), 
	run_id VARCHAR(64), 
	planned_at VARCHAR(40), 
	dedupe_key VARCHAR(256), 
	event VARCHAR(256) NOT NULL, 
	trigger_payload_json JSON, 
	failure_reason VARCHAR(256), 
	replayed_from_id VARCHAR(64), 
	signature_status VARCHAR(16), 
	selected_headers_json JSON, 
	raw_body MEDIUMTEXT, 
	response_status INTEGER, 
	response_body TEXT, 
	attempt_count INTEGER, 
	last_received_at VARCHAR(40), 
	triggered_at VARCHAR(40) NOT NULL, 
	completed_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_autopilot_runs_ap (autopilot_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_autopilot_triggers (
	id VARCHAR(64) NOT NULL, 
	autopilot_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	enabled BOOL NOT NULL DEFAULT 1, 
	label VARCHAR(128) NOT NULL, 
	cron_expression VARCHAR(128) NOT NULL, 
	timezone VARCHAR(64) NOT NULL, 
	next_run_at VARCHAR(40), 
	last_planned_at VARCHAR(40), 
	webhook_token_hash VARCHAR(64), 
	webhook_token_hint VARCHAR(16) NOT NULL, 
	signing_secret VARCHAR(256) NOT NULL, 
	event_filters_json JSON NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	last_fired_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_autopilot_triggers_ap (autopilot_id), 
	KEY idx_team_autopilot_triggers_token (webhook_token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_autopilots (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	title VARCHAR(256) NOT NULL, 
	description TEXT NOT NULL, 
	assignee_type VARCHAR(16) NOT NULL, 
	assignee_id VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	execution_mode VARCHAR(16) NOT NULL, 
	issue_title_template VARCHAR(256) NOT NULL, 
	project_id VARCHAR(64), 
	pause_reason VARCHAR(64), 
	subscriber_ids_json JSON NOT NULL, 
	collaborator_ids_json JSON NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	last_run_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_autopilots_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_blobs (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	project_id VARCHAR(64),
	filename VARCHAR(512) NOT NULL,
	content_type VARCHAR(256) NOT NULL,
	size_bytes BIGINT NOT NULL DEFAULT 0,
	image_width INTEGER,
	image_height INTEGER,
	sha256 VARCHAR(64) NOT NULL,
	created_by_type VARCHAR(16) NOT NULL,
	created_by_id VARCHAR(64) NOT NULL,
	run_id VARCHAR(64),
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_blobs_run (run_id),
	KEY idx_team_blobs_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_binding_tokens (
	token_hash VARCHAR(64) NOT NULL, 
	installation_id VARCHAR(64) NOT NULL, 
	external_user_id VARCHAR(128) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	expires_at VARCHAR(40) NOT NULL, 
	used_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (token_hash)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_chat_bindings (
	id VARCHAR(64) NOT NULL, 
	installation_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	external_chat_id VARCHAR(128) NOT NULL, 
	thread_id VARCHAR(128) NOT NULL, 
	chat_type VARCHAR(8) NOT NULL, 
	chat_id VARCHAR(64) NOT NULL, 
	pending_fresh BOOL NOT NULL DEFAULT 0, 
	context_since VARCHAR(40), 
	context_start_message_id VARCHAR(128) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_channel_chat_binding UNIQUE (installation_id, external_chat_id, thread_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_group_presence (
	installation_id VARCHAR(64) NOT NULL, 
	conversation_id VARCHAR(128) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	title VARCHAR(256) NOT NULL, 
	last_active_at VARCHAR(40), 
	mention_count INTEGER NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (installation_id, conversation_id), 
	KEY idx_team_channel_group_activity (installation_id, last_active_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_inbound_audit (
	id VARCHAR(64) NOT NULL, 
	installation_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	message_id VARCHAR(128) NOT NULL, 
	external_user_id VARCHAR(128) NOT NULL, 
	reason VARCHAR(32) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_channel_audit_inst (installation_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_inbound_dedup (
	installation_id VARCHAR(64) NOT NULL, 
	message_id VARCHAR(128) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	claim_token VARCHAR(64) NOT NULL, 
	claimed_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (installation_id, message_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_installations (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64) NOT NULL, 
	channel_type VARCHAR(16) NOT NULL, 
	app_id VARCHAR(128) NOT NULL, 
	config_json JSON NOT NULL, 
	secrets_json JSON NOT NULL, 
	bot_name VARCHAR(256) NOT NULL, 
	bot_identity_issue VARCHAR(64) NOT NULL, 
	installer_id VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	revoked_at VARCHAR(40), 
	PRIMARY KEY (id), 
	KEY idx_team_channel_inst_app (channel_type, app_id), 
	KEY idx_team_channel_inst_employee (employee_id, channel_type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_issue_origins (
	issue_id VARCHAR(64) NOT NULL, 
	installation_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	external_chat_id VARCHAR(128) NOT NULL, 
	thread_id VARCHAR(128) NOT NULL, 
	chat_type VARCHAR(16) NOT NULL, 
	sender_id VARCHAR(128) NOT NULL, 
	sender_name VARCHAR(128) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_run_deliveries (
	run_id VARCHAR(64) NOT NULL, 
	installation_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	external_chat_id VARCHAR(128) NOT NULL, 
	thread_id VARCHAR(128) NOT NULL, 
	reply_to VARCHAR(128) NOT NULL, 
	chat_type VARCHAR(16) NOT NULL, 
	sender_id VARCHAR(128) NOT NULL, 
	sender_name VARCHAR(128) NOT NULL, 
	quote VARCHAR(256) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	error TEXT, 
	created_at VARCHAR(40) NOT NULL, 
	sent_at VARCHAR(40), 
	PRIMARY KEY (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_channel_user_bindings (
	installation_id VARCHAR(64) NOT NULL, 
	external_user_id VARCHAR(128) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (installation_id, external_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_commands (
	id VARCHAR(64) NOT NULL,
	chat_id VARCHAR(64) NOT NULL,
	run_id VARCHAR(64) NOT NULL,
	node_id VARCHAR(64) NOT NULL,
	request_id VARCHAR(256) NOT NULL,
	generation VARCHAR(64) NOT NULL,
	revision INTEGER NOT NULL,
	type VARCHAR(32) NOT NULL,
	body_json JSON NOT NULL,
	status VARCHAR(16) NOT NULL,
	result_json JSON,
	error TEXT,
	created_at VARCHAR(40) NOT NULL,
	completed_at VARCHAR(40),
	PRIMARY KEY (id),
	CONSTRAINT uq_team_chat_command_request UNIQUE (chat_id, request_id),
	KEY idx_team_chat_commands_node (node_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_draft_restores (
	id VARCHAR(64) NOT NULL, 
	chat_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64) NOT NULL, 
	content TEXT NOT NULL, 
	attachments_json JSON, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_chat_draft_restores_chat (chat_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_event_batches (
	chat_id VARCHAR(64) NOT NULL,
	first_seq BIGINT NOT NULL,
	last_seq BIGINT NOT NULL,
	run_id VARCHAR(64) NOT NULL,
	first_run_seq INTEGER NOT NULL,
	last_run_seq INTEGER NOT NULL,
	object_key VARCHAR(512) NOT NULL,
	visible_output BOOL NOT NULL,
	compacted BOOL NOT NULL DEFAULT 0,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (chat_id, first_seq),
	KEY idx_team_chat_batches_run (run_id, last_run_seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_event_trash (
	id VARCHAR(64) NOT NULL, 
	object_key VARCHAR(512) NOT NULL, 
	delete_after VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_chat_event_trash_due (delete_after)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_guidance (
	message_id VARCHAR(64) NOT NULL,
	chat_id VARCHAR(64) NOT NULL,
	run_id VARCHAR(64) NOT NULL,
	author_id VARCHAR(64) NOT NULL,
	status VARCHAR(16) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	updated_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (message_id),
	KEY idx_team_chat_guidance_chat (chat_id, status),
	KEY idx_team_chat_guidance_due (status, updated_at),
	KEY idx_team_chat_guidance_run (run_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_interactions (
	id VARCHAR(64) NOT NULL,
	chat_id VARCHAR(64) NOT NULL,
	run_id VARCHAR(64) NOT NULL,
	generation VARCHAR(64) NOT NULL,
	request_key VARCHAR(512) NOT NULL,
	request_id_json JSON NOT NULL,
	kind VARCHAR(64) NOT NULL,
	request_json JSON NOT NULL,
	status VARCHAR(16) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_team_chat_interaction_request UNIQUE (run_id, request_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_messages (
	id VARCHAR(64) NOT NULL, 
	chat_id VARCHAR(64) NOT NULL, 
	`role` VARCHAR(16) NOT NULL, 
	content TEXT NOT NULL, 
	run_id VARCHAR(64), 
	failure_reason VARCHAR(64), 
	failure_dismissed_at VARCHAR(40), 
	elapsed_ms BIGINT, 
	quick_actions_json JSON, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_chat_messages_chat (chat_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_pinned_employees (
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64) NOT NULL, 
	position DOUBLE NOT NULL DEFAULT 0, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (space_id, user_id, employee_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_submissions (
	chat_id VARCHAR(64) NOT NULL,
	request_id VARCHAR(64) NOT NULL,
	request_hash VARCHAR(64) NOT NULL,
	message_id VARCHAR(64) NOT NULL,
	run_id VARCHAR(64) NOT NULL,
	queued BOOL NOT NULL,
	message_json JSON,
	PRIMARY KEY (chat_id, request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chat_wakeups (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	chat_id VARCHAR(64) NOT NULL,
	requester_id VARCHAR(64) NOT NULL,
	employee_id VARCHAR(64) NOT NULL,
	source_run_id VARCHAR(64) NOT NULL,
	source_message_id VARCHAR(64),
	last_run_id VARCHAR(64),
	generation VARCHAR(64) NOT NULL,
	kind VARCHAR(16) NOT NULL,
	status VARCHAR(16) NOT NULL,
	title VARCHAR(120) NOT NULL,
	instruction TEXT NOT NULL,
	condition_json JSON,
	expires_at VARCHAR(40) NOT NULL,
	next_eval_at VARCHAR(40) NOT NULL,
	interval_seconds INTEGER,
	check_count INTEGER NOT NULL DEFAULT 0,
	end_reason VARCHAR(48),
	last_note VARCHAR(500),
	created_at VARCHAR(40) NOT NULL,
	updated_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_chat_wakeups_chat (chat_id, status),
	KEY idx_team_chat_wakeups_due (status, next_eval_at),
	KEY idx_team_chat_wakeups_requester (space_id, requester_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_chats (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	employee_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	title VARCHAR(256) NOT NULL,
	project_id VARCHAR(64),
	session_id VARCHAR(256),
	generation VARCHAR(64) NOT NULL DEFAULT '',
	revision INTEGER NOT NULL DEFAULT 1,
	high_watermark BIGINT NOT NULL DEFAULT 0,
	raw_migrated BOOL NOT NULL DEFAULT 0,
	chat_temp_dir VARCHAR(1024),
	resume_anchor_json JSON,
	work_dir VARCHAR(1024),
	status VARCHAR(16) NOT NULL,
	pinned_at VARCHAR(40),
	last_read_at VARCHAR(40),
	created_at VARCHAR(40) NOT NULL,
	updated_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_chats_user (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_comments (
	id VARCHAR(64) NOT NULL, 
	issue_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	author_type VARCHAR(16) NOT NULL, 
	author_id VARCHAR(64) NOT NULL, 
	content MEDIUMTEXT NOT NULL, 
	type VARCHAR(32) NOT NULL, 
	parent_id VARCHAR(64), 
	thread_root_id VARCHAR(64) NOT NULL, 
	resolved_at VARCHAR(40), 
	resolved_by_type VARCHAR(16), 
	resolved_by_id VARCHAR(64), 
	conclusion_comment_id VARCHAR(64), 
	source_run_id VARCHAR(64), 
	quick_action_id VARCHAR(64), 
	suppressed_employee_ids_json JSON NOT NULL, 
	details_json JSON, 
	revision BIGINT NOT NULL DEFAULT 1, 
	deleted_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_comments_issue (issue_id, created_at), 
	KEY idx_team_comments_parent (parent_id), 
	KEY idx_team_comments_space (space_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_employee_draft_sessions (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	engine VARCHAR(16) NOT NULL, 
	messages_json JSON NOT NULL, 
	draft_json JSON NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_employee_draft_sessions_user (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_employee_mcp_servers (
	employee_id VARCHAR(64) NOT NULL, 
	server_id VARCHAR(64) NOT NULL, 
	enabled BOOL NOT NULL DEFAULT 1, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (employee_id, server_id), 
	KEY idx_team_employee_mcp_servers_server (server_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_employee_revisions (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64) NOT NULL, 
	actor_type VARCHAR(16) NOT NULL, 
	actor_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64), 
	action VARCHAR(32) NOT NULL, 
	field VARCHAR(64) NOT NULL, 
	old_json JSON, 
	new_json JSON, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_employee_revisions_emp (employee_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_employee_skills (
	employee_id VARCHAR(64) NOT NULL, 
	skill_id VARCHAR(64) NOT NULL, 
	enabled BOOL NOT NULL DEFAULT 1, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (employee_id, skill_id), 
	KEY idx_team_employee_skills_skill (skill_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_employees (
	user_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	owner_id VARCHAR(64) NOT NULL, 
	number INTEGER NOT NULL DEFAULT 0, 
	name VARCHAR(128) NOT NULL, 
	avatar TEXT NOT NULL, 
	description TEXT NOT NULL, 
	instructions MEDIUMTEXT NOT NULL, 
	starters_json JSON NOT NULL, 
	engine VARCHAR(16) NOT NULL, 
	model VARCHAR(256) NOT NULL, 
	effort VARCHAR(32) NOT NULL, 
	access VARCHAR(16) NOT NULL, 
	access_members_json JSON NOT NULL, 
	memory_enabled BOOL NOT NULL DEFAULT 1, 
	ssh_enabled BOOL NOT NULL DEFAULT 1, 
	docs_enabled BOOL NOT NULL DEFAULT 1, 
	host_enabled BOOL NOT NULL DEFAULT 1, 
	max_concurrent INTEGER NOT NULL DEFAULT 6, 
	allow_manage_employees BOOL NOT NULL DEFAULT 0, 
	custom_env_json JSON NOT NULL, 
	mcp_config_json JSON NOT NULL, 
	disabled_runtime_skills_json JSON NOT NULL, 
	system_key VARCHAR(32), 
	archived_at VARCHAR(40), 
	archived_by VARCHAR(64), 
	deleted_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (user_id), 
	KEY idx_team_employees_owner (owner_id), 
	KEY idx_team_employees_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goal_iterations (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	seq INTEGER NOT NULL, 
	`role` VARCHAR(16) NOT NULL, 
	run_id VARCHAR(64), 
	reasons_json JSON NOT NULL, 
	phase VARCHAR(16) NOT NULL, 
	submission TEXT NOT NULL, 
	evaluation_run_id VARCHAR(64), 
	verdict_json JSON, 
	passed INTEGER, 
	total INTEGER, 
	progress BOOL, 
	ladder_level INTEGER NOT NULL DEFAULT 0, 
	ledger_missing BOOL NOT NULL DEFAULT 0, 
	next_json JSON, 
	tokens BIGINT NOT NULL DEFAULT 0, 
	started_at VARCHAR(40) NOT NULL, 
	finished_at VARCHAR(40), 
	PRIMARY KEY (id), 
	KEY idx_team_goal_iterations_goal (goal_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goal_ledger (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	title VARCHAR(512) NOT NULL, 
	detail TEXT NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	parent_id VARCHAR(64), 
	position DOUBLE NOT NULL DEFAULT 0, 
	iteration_id VARCHAR(64), 
	author_type VARCHAR(16) NOT NULL, 
	author_id VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goal_ledger_goal (goal_id, kind, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goal_updates (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	author_type VARCHAR(16) NOT NULL, 
	author_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64), 
	content TEXT NOT NULL, 
	event VARCHAR(32) NOT NULL, 
	details_json JSON, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goal_updates_goal (goal_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goals (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	title VARCHAR(512) NOT NULL, 
	description TEXT NOT NULL, 
	scope TEXT NOT NULL, 
	constraints TEXT NOT NULL, 
	done_when TEXT NOT NULL, 
	stop_if TEXT NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	owner_type VARCHAR(16) NOT NULL, 
	owner_id VARCHAR(64) NOT NULL, 
	proposer_id VARCHAR(64) NOT NULL, 
	created_by_type VARCHAR(16) NOT NULL, 
	created_by_id VARCHAR(64) NOT NULL, 
	due_date VARCHAR(10), 
	stall_threshold INTEGER NOT NULL DEFAULT 3, 
	ladder_level INTEGER NOT NULL DEFAULT 0, 
	no_progress INTEGER NOT NULL DEFAULT 0, 
	best_passed INTEGER NOT NULL DEFAULT 0, 
	evaluation_streak INTEGER NOT NULL DEFAULT 0, 
	next_iteration_at VARCHAR(40), 
	pending_reasons_json JSON NOT NULL, 
	wait_json JSON, 
	last_digest_at VARCHAR(40), 
	budget_warned_at VARCHAR(40), 
	achieved_at VARCHAR(40), 
	cancelled_at VARCHAR(40), 
	cancelled_by VARCHAR(64), 
	revision BIGINT NOT NULL DEFAULT 1, 
	token_budget BIGINT, 
	paused_at VARCHAR(40), 
	pause_reason VARCHAR(32), 
	pause_detail_json JSON, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goals_loop (status, next_iteration_at), 
	KEY idx_team_goals_space (space_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_inbox (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	recipient_id VARCHAR(64) NOT NULL, 
	type VARCHAR(32) NOT NULL, 
	severity VARCHAR(16) NOT NULL, 
	issue_id VARCHAR(64), 
	title VARCHAR(512) NOT NULL, 
	body TEXT NOT NULL, 
	actor_type VARCHAR(16), 
	actor_id VARCHAR(64), 
	details_json JSON NOT NULL, 
	`read` BOOL NOT NULL DEFAULT 0, 
	archived BOOL NOT NULL DEFAULT 0, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_inbox_group (recipient_id, space_id, issue_id, created_at), 
	KEY idx_team_inbox_issue (issue_id), 
	KEY idx_team_inbox_recipient (recipient_id, archived, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_inbox_snoozes (
	issue_id VARCHAR(64) NOT NULL,
	recipient_id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	until VARCHAR(40) NOT NULL,
	snoozed_at VARCHAR(40),
	PRIMARY KEY (issue_id, recipient_id),
	KEY idx_team_inbox_snoozes_until (until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_issue_labels (
	issue_id VARCHAR(64) NOT NULL, 
	label_id VARCHAR(64) NOT NULL, 
	PRIMARY KEY (issue_id, label_id), 
	KEY idx_team_issue_labels_label (label_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_issue_pull_requests (
	issue_id VARCHAR(64) NOT NULL, 
	pull_request_id VARCHAR(64) NOT NULL, 
	linked_by_type VARCHAR(16) NOT NULL, 
	linked_by_id VARCHAR(64) NOT NULL, 
	close_intent BOOL NOT NULL DEFAULT 0, 
	excluded BOOL NOT NULL DEFAULT 0, 
	linked_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (issue_id, pull_request_id), 
	KEY idx_team_issue_prs_pr (pull_request_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_issue_source_contexts (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	issue_id VARCHAR(64), 
	origin_run_id VARCHAR(64), 
	source_issue_id VARCHAR(64) NOT NULL, 
	anchor_comment_id VARCHAR(64) NOT NULL, 
	captured_by_user_id VARCHAR(64) NOT NULL, 
	snapshot_version INTEGER NOT NULL DEFAULT 1, 
	snapshot_json JSON NOT NULL, 
	capture_digest VARCHAR(64) NOT NULL, 
	state VARCHAR(16) NOT NULL, 
	captured_at VARCHAR(40) NOT NULL, 
	attached_at VARCHAR(40), 
	PRIMARY KEY (id), 
	KEY idx_team_isc_issue (issue_id), 
	KEY idx_team_isc_origin_run (origin_run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_issue_unread (
	user_id VARCHAR(64) NOT NULL,
	issue_id VARCHAR(64) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	run_id VARCHAR(64),
	PRIMARY KEY (user_id, issue_id),
	KEY idx_team_issue_unread_issue (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_issue_views (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	shared BOOL NOT NULL DEFAULT 0, 
	config_json JSON NOT NULL, 
	position DOUBLE NOT NULL DEFAULT 0, 
	revision INTEGER NOT NULL DEFAULT 1, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_issue_views_space (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_issues (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	number INTEGER NOT NULL,
	title VARCHAR(512) NOT NULL,
	description TEXT NOT NULL,
	status VARCHAR(32) NOT NULL,
	priority VARCHAR(16) NOT NULL,
	assignee_type VARCHAR(16),
	assignee_id VARCHAR(64),
	creator_type VARCHAR(16) NOT NULL,
	creator_id VARCHAR(64) NOT NULL,
	requester_user_id VARCHAR(64),
	parent_id VARCHAR(64),
	stage INTEGER,
	project_id VARCHAR(64),
	position DOUBLE NOT NULL DEFAULT 0,
	start_date VARCHAR(10),
	due_date VARCHAR(10),
	properties_json JSON NOT NULL,
	metadata_json JSON NOT NULL,
	origin_type VARCHAR(16),
	origin_id VARCHAR(64),
	revision BIGINT NOT NULL DEFAULT 1,
	duplicate_of_issue_id VARCHAR(64),
	goal_id VARCHAR(64),
	unblock_json JSON,
	pr_auto_complete_disabled BOOL NOT NULL DEFAULT 0,
	archived_at VARCHAR(40),
	first_executed_at VARCHAR(40),
	last_activity_at VARCHAR(40) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	updated_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	CONSTRAINT uq_team_issues_number UNIQUE (space_id, number),
	KEY idx_team_issues_assignee (assignee_type, assignee_id),
	KEY idx_team_issues_goal (goal_id),
	KEY idx_team_issues_member_creator (space_id, creator_type, creator_id),
	KEY idx_team_issues_parent (parent_id),
	KEY idx_team_issues_project (project_id),
	KEY idx_team_issues_requester (space_id, requester_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_labels (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	resource_type VARCHAR(16) NOT NULL DEFAULT 'issue', 
	name VARCHAR(64) NOT NULL, 
	color VARCHAR(16) NOT NULL, 
	description VARCHAR(256) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_labels_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_mcp_servers (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	config_json JSON NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_mcp_servers_name UNIQUE (space_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_members (
	space_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	`role` VARCHAR(16) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	guest_project_ids JSON,
	pinned_at VARCHAR(40),
	PRIMARY KEY (space_id, user_id),
	KEY idx_team_members_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_merge_requests (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64), 
	issue_id VARCHAR(64), 
	project_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64), 
	connection_id VARCHAR(64) NOT NULL, 
	repo VARCHAR(512) NOT NULL, 
	source_branch VARCHAR(256) NOT NULL, 
	target_branch VARCHAR(256) NOT NULL, 
	title VARCHAR(512) NOT NULL, 
	description TEXT NOT NULL, 
	mr_iid INTEGER, 
	mr_url VARCHAR(2048) NOT NULL, 
	state VARCHAR(16) NOT NULL, 
	review_run_id VARCHAR(64), 
	reviewed_sha VARCHAR(64) NOT NULL DEFAULT '', 
	error TEXT NOT NULL, 
	reason TEXT NOT NULL, 
	decided_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_merge_requests_goal (goal_id), 
	KEY idx_team_merge_requests_issue (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_notification_prefs (
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	prefs_json JSON NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_pins (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	item_type VARCHAR(16) NOT NULL, 
	item_id VARCHAR(64) NOT NULL, 
	position DOUBLE NOT NULL DEFAULT 0, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_pins UNIQUE (space_id, user_id, item_type, item_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_project_file_versions (
	id VARCHAR(64) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	path VARCHAR(512) COLLATE utf8mb4_bin NOT NULL, 
	action VARCHAR(16) NOT NULL, 
	sha256 VARCHAR(64) NOT NULL, 
	size_bytes BIGINT NOT NULL DEFAULT 0, 
	object_key VARCHAR(256) NOT NULL, 
	actor_type VARCHAR(16) NOT NULL, 
	actor_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64), 
	issue_id VARCHAR(64), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_project_file_versions_created (created_at), 
	KEY idx_team_project_file_versions_path (resource_id, path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_project_files (
	id VARCHAR(64) NOT NULL, 
	resource_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	path VARCHAR(512) COLLATE utf8mb4_bin NOT NULL, 
	kind VARCHAR(8) NOT NULL, 
	sha256 VARCHAR(64) NOT NULL, 
	size_bytes BIGINT NOT NULL DEFAULT 0, 
	object_key VARCHAR(256) NOT NULL, 
	conflict_of VARCHAR(512) NOT NULL, 
	updated_by_type VARCHAR(16) NOT NULL, 
	updated_by_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64), 
	issue_id VARCHAR(64), 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_project_files_path UNIQUE (resource_id, path), 
	KEY idx_team_project_files_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_project_members (
	project_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	added_by VARCHAR(64) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (project_id, user_id),
	KEY idx_team_project_members_user (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_project_preferences (
	space_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	config_json JSON NOT NULL,
	PRIMARY KEY (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_project_resources (
	id VARCHAR(64) NOT NULL, 
	project_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	ref_json JSON NOT NULL, 
	secret TEXT, 
	label VARCHAR(256) NOT NULL, 
	position INTEGER NOT NULL DEFAULT 0, 
	created_by VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_project_resources_project (project_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_project_subscribers (
	project_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (project_id, user_id),
	KEY idx_team_project_subscribers_member (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_projects (
	id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	title VARCHAR(256) NOT NULL,
	description TEXT NOT NULL,
	icon VARCHAR(256) NOT NULL,
	status VARCHAR(16) NOT NULL,
	priority VARCHAR(16) NOT NULL,
	lead_type VARCHAR(16),
	lead_id VARCHAR(64),
	start_date VARCHAR(10),
	due_date VARCHAR(10),
	workflow_id VARCHAR(64),
	visibility VARCHAR(16) NOT NULL DEFAULT 'workspace',
	archived_at VARCHAR(40),
	created_by VARCHAR(64) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	updated_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (id),
	KEY idx_team_projects_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_properties (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	name VARCHAR(64) NOT NULL, 
	type VARCHAR(16) NOT NULL, 
	description VARCHAR(256) NOT NULL, 
	config_json JSON NOT NULL, 
	position DOUBLE NOT NULL DEFAULT 0, 
	archived_at VARCHAR(40), 
	deleted_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_properties_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_pull_requests (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	connection_id VARCHAR(64) NOT NULL, 
	repo VARCHAR(512) NOT NULL, 
	number INTEGER NOT NULL, 
	title VARCHAR(1024) NOT NULL, 
	body TEXT NOT NULL, 
	state VARCHAR(16) NOT NULL, 
	html_url VARCHAR(2048) NOT NULL, 
	branch VARCHAR(512) NOT NULL, 
	head_sha VARCHAR(64) NOT NULL, 
	author_login VARCHAR(256) NOT NULL, 
	ci_state VARCHAR(16) NOT NULL, 
	ci_url VARCHAR(2048) NOT NULL, 
	ci_sha VARCHAR(64) NOT NULL, 
	ci_updated_at VARCHAR(40), 
	conflicted BOOL NOT NULL DEFAULT 0, 
	conflict_sha VARCHAR(64), 
	conflict_checked_at VARCHAR(40), 
	changes_count VARCHAR(16) NOT NULL DEFAULT '', 
	diff_line_stats JSON, 
	merge_status VARCHAR(32) NOT NULL DEFAULT '', 
	merged_at VARCHAR(40), 
	pr_updated_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_pull_requests UNIQUE (connection_id, repo, number)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_quick_actions (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	name VARCHAR(32) NOT NULL, 
	description VARCHAR(200) NOT NULL, 
	target_type VARCHAR(16) NOT NULL, 
	target_id VARCHAR(64), 
	prompt TEXT NOT NULL, 
	visibility VARCHAR(16) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	use_count BIGINT NOT NULL DEFAULT 0, 
	last_used_at VARCHAR(40), 
	created_by VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_quick_actions_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_reactions (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	target_type VARCHAR(16) NOT NULL, 
	target_id VARCHAR(64) NOT NULL, 
	actor_type VARCHAR(16) NOT NULL, 
	actor_id VARCHAR(64) NOT NULL, 
	emoji VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_reactions UNIQUE (target_type, target_id, actor_type, actor_id, emoji), 
	KEY idx_team_reactions_target (target_type, target_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_run_messages (
	run_id VARCHAR(64) NOT NULL, 
	seq INTEGER NOT NULL, 
	type VARCHAR(32) NOT NULL, 
	tool VARCHAR(256) NOT NULL, 
	call_id VARCHAR(256) NOT NULL, 
	content TEXT NOT NULL, 
	input_json JSON, 
	output TEXT NOT NULL, 
	output_truncated BOOL NOT NULL DEFAULT 0, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (run_id, seq)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_run_supplements (
	id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64) NOT NULL, 
	comment_id VARCHAR(64) NOT NULL, 
	author_id VARCHAR(64) NOT NULL, 
	author_name VARCHAR(256) NOT NULL, 
	content TEXT NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	failure_reason VARCHAR(64), 
	attempt_count INTEGER NOT NULL DEFAULT 0, 
	delivered_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_run_supplements_run (run_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_run_tokens (
	token_hash VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	expires_at VARCHAR(40) NOT NULL, 
	revoked_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (token_hash), 
	KEY idx_team_run_tokens_run (run_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_runs (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	issue_id VARCHAR(64), 
	chat_id VARCHAR(64), 
	autopilot_run_id VARCHAR(64), 
	status VARCHAR(32) NOT NULL, 
	goal_id VARCHAR(64), 
	handoff_source_run_id VARCHAR(64), 
	delegated_from_run_id VARCHAR(64), 
	skill_versions_json JSON NOT NULL, 
	priority INTEGER NOT NULL DEFAULT 0, 
	trigger_source VARCHAR(32) NOT NULL, 
	trigger_comment_id VARCHAR(64), 
	coalesced_comment_ids_json JSON NOT NULL, 
	delivered_comment_ids_json JSON NOT NULL, 
	comment_thread_id VARCHAR(64) NOT NULL, 
	trigger_summary VARCHAR(512) NOT NULL, 
	handoff_note TEXT NOT NULL, 
	context_json JSON NOT NULL, 
	is_leader BOOL NOT NULL DEFAULT 0, 
	squad_id VARCHAR(64), 
	originator_user_id VARCHAR(64), 
	attempt INTEGER NOT NULL DEFAULT 1, 
	max_attempts INTEGER NOT NULL DEFAULT 2, 
	parent_run_id VARCHAR(64), 
	retry_of_run_id VARCHAR(64), 
	rerun_of_run_id VARCHAR(64), 
	force_fresh_session BOOL NOT NULL DEFAULT 0, 
	engine VARCHAR(16) NOT NULL, 
	model VARCHAR(256) NOT NULL, 
	node_id VARCHAR(64), 
	node_session_id VARCHAR(64), 
	session_id VARCHAR(256), 
	retired_session_id VARCHAR(256), 
	work_dir VARCHAR(1024), 
	branch_name VARCHAR(256), 
	changed_files_json JSON, 
	push_json JSON, 
	sync_json JSON, 
	lock_key VARCHAR(256), 
	wait_reason VARCHAR(256), 
	workflow_step VARCHAR(32), 
	issue_snapshot_json JSON NOT NULL, 
	result_output TEXT NOT NULL, 
	failure_reason VARCHAR(64), 
	error TEXT, 
	cancelled_by_type VARCHAR(16), 
	cancelled_by_id VARCHAR(64), 
	input_tokens BIGINT NOT NULL DEFAULT 0, 
	output_tokens BIGINT NOT NULL DEFAULT 0, 
	cache_read_tokens BIGINT NOT NULL DEFAULT 0, 
	cache_creation_tokens BIGINT NOT NULL DEFAULT 0, 
	fire_at VARCHAR(40), 
	dispatched_at VARCHAR(40), 
	started_at VARCHAR(40), 
	completed_at VARCHAR(40), 
	last_seen_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_runs_chat (chat_id), 
	KEY idx_team_runs_delegated (delegated_from_run_id), 
	KEY idx_team_runs_employee_status (employee_id, status), 
	KEY idx_team_runs_goal (goal_id), 
	KEY idx_team_runs_handoff (handoff_source_run_id), 
	KEY idx_team_runs_issue (issue_id, created_at), 
	KEY idx_team_runs_space_completed (space_id, completed_at), 
	KEY idx_team_runs_space_created (space_id, created_at), 
	KEY idx_team_runs_status (status, node_id), 
	KEY idx_team_runs_thread (comment_thread_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_share_links (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	code VARCHAR(64) NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	`role` VARCHAR(16) NOT NULL, 
	expires_at VARCHAR(40), 
	use_count INTEGER NOT NULL DEFAULT 0, 
	is_active BOOL NOT NULL DEFAULT 1, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_share_links_code UNIQUE (code), 
	KEY idx_team_share_links_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_skill_files (
	id VARCHAR(64) NOT NULL, 
	skill_id VARCHAR(64) NOT NULL, 
	path VARCHAR(512) NOT NULL, 
	content MEDIUMTEXT NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_skill_files UNIQUE (skill_id, path)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_skill_labels (
	skill_id VARCHAR(64) NOT NULL, 
	label_id VARCHAR(64) NOT NULL, 
	PRIMARY KEY (skill_id, label_id), 
	KEY idx_team_skill_labels_label (label_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_skill_versions (
	id VARCHAR(64) NOT NULL, 
	skill_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	version INTEGER NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	description TEXT NOT NULL, 
	content MEDIUMTEXT NOT NULL, 
	files_json JSON NOT NULL, 
	config_json JSON NOT NULL, 
	created_by_type VARCHAR(16) NOT NULL, 
	created_by_id VARCHAR(64) NOT NULL, 
	run_id VARCHAR(64), 
	restored_from_version INTEGER, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_skill_versions UNIQUE (skill_id, version)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_skills (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	description TEXT NOT NULL, 
	content MEDIUMTEXT NOT NULL, 
	config_json JSON NOT NULL, 
	version INTEGER NOT NULL DEFAULT 1, 
	created_by VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_skills_name UNIQUE (space_id, name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_solo_tokens (
	token_hash VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	session_id VARCHAR(128) NOT NULL, 
	expires_at VARCHAR(40) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (token_hash), 
	CONSTRAINT uq_team_solo_tokens_session UNIQUE (user_id, session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_spaces (
	id VARCHAR(64) NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	slug VARCHAR(64) NOT NULL, 
	description TEXT NOT NULL, 
	context TEXT NOT NULL, 
	icon VARCHAR(256) NOT NULL, 
	issue_prefix VARCHAR(16) NOT NULL, 
	issue_counter INTEGER NOT NULL DEFAULT 0, 
	employee_counter INTEGER NOT NULL DEFAULT 0, 
	settings_json JSON NOT NULL, 
	created_by VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_spaces_slug UNIQUE (slug)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_squad_members (
	squad_id VARCHAR(64) NOT NULL, 
	member_type VARCHAR(16) NOT NULL, 
	member_id VARCHAR(64) NOT NULL, 
	`role` VARCHAR(256) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (squad_id, member_type, member_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_squads (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	description TEXT NOT NULL, 
	leader_id VARCHAR(64) NOT NULL, 
	collaboration_mode VARCHAR(16) NOT NULL DEFAULT 'leader', 
	instructions TEXT NOT NULL, 
	avatar TEXT NOT NULL, 
	creator_id VARCHAR(64) NOT NULL, 
	archived_at VARCHAR(40), 
	archived_by VARCHAR(64), 
	deleted_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_squads_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_statuses (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	`key` VARCHAR(32) NOT NULL, 
	name VARCHAR(64) NOT NULL, 
	description VARCHAR(256) NOT NULL, 
	category VARCHAR(16) NOT NULL, 
	color VARCHAR(16) NOT NULL, 
	icon VARCHAR(64) NOT NULL, 
	is_system BOOL NOT NULL DEFAULT 0, 
	position DOUBLE NOT NULL DEFAULT 0, 
	archived_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	CONSTRAINT uq_team_statuses_key UNIQUE (space_id, `key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_subscribers (
	issue_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	reason VARCHAR(16) NOT NULL, 
	unsubscribed_at VARCHAR(40), 
	opt_out_scope VARCHAR(16), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (issue_id, user_id), 
	KEY idx_team_subscribers_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_template_installs (
	id VARCHAR(64) NOT NULL, 
	template_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	installed_by VARCHAR(64) NOT NULL, 
	template_version INTEGER NOT NULL DEFAULT 1, 
	created_json JSON NOT NULL, 
	status VARCHAR(16) NOT NULL DEFAULT 'installed', 
	undone_at VARCHAR(40), 
	undone_by VARCHAR(64), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_template_installs_tpl (template_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_templates (
	id VARCHAR(64) NOT NULL, 
	name VARCHAR(128) NOT NULL, 
	description TEXT NOT NULL, 
	source_space_id VARCHAR(64) NOT NULL, 
	published_by VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	content_json JSON NOT NULL, 
	summary_json JSON NOT NULL, 
	install_count INTEGER NOT NULL DEFAULT 0, 
	version INTEGER NOT NULL DEFAULT 1, 
	source_ids_json JSON, 
	withdrawn_at VARCHAR(40), 
	withdrawn_by VARCHAR(64), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_templates_status (status, updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_user_profiles (
	user_id VARCHAR(64) NOT NULL, 
	profile_description TEXT NOT NULL, 
	timezone VARCHAR(64) NOT NULL, 
	onboarded_at VARCHAR(40), 
	solo_team_tools BOOL NOT NULL DEFAULT 1, 
	solo_quota_auto_resume BOOL NOT NULL DEFAULT 1, 
	team_quota_auto_retry BOOL NOT NULL DEFAULT 1, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_vcs_connections (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	provider VARCHAR(16) NOT NULL, 
	instance_url VARCHAR(1024) NOT NULL, 
	account_login VARCHAR(256) NOT NULL, 
	access_token TEXT NOT NULL, 
	webhook_secret_hash VARCHAR(64) NOT NULL, 
	repo_namespace VARCHAR(512) NOT NULL, 
	connected_by VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_vcs_connections_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_wakeup_receipts (
	id VARCHAR(64) NOT NULL, 
	wakeup_id VARCHAR(64) NOT NULL, 
	revision BIGINT NOT NULL, 
	event_type VARCHAR(64) NOT NULL, 
	coalesced_count INTEGER NOT NULL DEFAULT 1, 
	payload_json JSON NOT NULL, 
	run_id VARCHAR(64), 
	processed_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_wakeup_receipts_pending (wakeup_id, processed_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_wakeups (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	issue_id VARCHAR(64) NOT NULL, 
	employee_id VARCHAR(64), 
	created_by VARCHAR(64), 
	source_run_id VARCHAR(64), 
	parent_comment_id VARCHAR(64), 
	instruction TEXT NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	mode VARCHAR(16) NOT NULL, 
	event_types_json JSON NOT NULL, 
	filter_actor_type VARCHAR(16), 
	filter_actor_id VARCHAR(64), 
	filter_employee_id VARCHAR(64), 
	filter_run_id VARCHAR(64), 
	interval_seconds BIGINT, 
	cron_expression VARCHAR(128), 
	timezone VARCHAR(64) NOT NULL, 
	next_fire_at VARCHAR(40), 
	condition_json JSON, 
	condition_state VARCHAR(256) NOT NULL, 
	enabled BOOL NOT NULL DEFAULT 1, 
	disabled_at VARCHAR(40), 
	expires_at VARCHAR(40), 
	expiry_seconds BIGINT, 
	on_timeout VARCHAR(8), 
	timed_out_at VARCHAR(40), 
	system_rule VARCHAR(32), 
	max_fires INTEGER, 
	fire_count INTEGER NOT NULL DEFAULT 0, 
	paused_reason VARCHAR(16), 
	revision BIGINT NOT NULL DEFAULT 1, 
	last_run_id VARCHAR(64), 
	last_error TEXT, 
	last_checkin_note VARCHAR(512), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_wakeups_due (enabled, next_fire_at), 
	KEY idx_team_wakeups_issue (issue_id), 
	KEY idx_team_wakeups_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_workflows (
	id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	name VARCHAR(64) NOT NULL, 
	description VARCHAR(256) NOT NULL, 
	initial_status_key VARCHAR(32) NOT NULL, 
	steps_json JSON NOT NULL, 
	is_default BOOL NOT NULL DEFAULT 0, 
	owner_id VARCHAR(64), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_workflows_space (space_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- END TEAM TABLES


-- Solo 自动化 Webhook 接收地址与投递记录。
CREATE TABLE IF NOT EXISTS solo_webhooks (
    id VARCHAR(36) PRIMARY KEY,
    address VARCHAR(36) NOT NULL UNIQUE,
    owner_id VARCHAR(64) NOT NULL,
    device_id VARCHAR(64) NOT NULL,
    schedule_id VARCHAR(36) NOT NULL,
    connection_id VARCHAR(36) NOT NULL,
    revision BIGINT NOT NULL,
    source VARCHAR(16) NOT NULL,
    events JSON NOT NULL,
    enabled BOOL NOT NULL,
    last_dispatch_at BIGINT NOT NULL,
    UNIQUE KEY uq_solo_webhook_schedule (owner_id, device_id, schedule_id),
    FOREIGN KEY (owner_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS solo_webhook_deliveries (
    webhook_id VARCHAR(36) NOT NULL,
    delivery_id VARCHAR(64) NOT NULL,
    event VARCHAR(129) NOT NULL,
    received_at BIGINT NOT NULL,
    state VARCHAR(16) NOT NULL,
    run_id VARCHAR(36),
    PRIMARY KEY (webhook_id, delivery_id),
    KEY ix_solo_webhook_delivery_history (webhook_id, received_at),
    KEY ix_solo_webhook_delivery_queue (webhook_id, state, received_at),
    FOREIGN KEY (webhook_id) REFERENCES solo_webhooks(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 14, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

CREATE TABLE IF NOT EXISTS feedback_updates (
    id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    project_key VARCHAR(64) NOT NULL,
    issue_number BIGINT NOT NULL,
    kind VARCHAR(16) NOT NULL,
    note_id BIGINT NULL,
    occurred_at VARCHAR(40) NOT NULL,
    read_at VARCHAR(40) NULL,
    PRIMARY KEY (id),
    INDEX idx_feedback_updates_unread (user_id, project_key, read_at, occurred_at),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
