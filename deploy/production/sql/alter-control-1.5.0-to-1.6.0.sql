-- Control Plane 表结构升级：1.5.0 → 1.6.0。schema 版本不变（仍为 14）。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--
-- 何时执行
--   已有 1.5.0 环境升级到 1.6.0 应用镜像之前或之后都可以，执行一次即可。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   团队协作（Team 模式）：
--     team_run_messages 新增 output_truncated   工具输出只存了节点回报的前 8192 字节预览时为 1；存量行为 0
--     team_events                               删表：实时事件改为只在内存里推送，不再落库、不再回放
--     team_goals 新增委托单列                   范围、约束、不许改的文件、额度上限、连续失败上限、自报停止条件、
--                                               SSH 主机名单、合并审批、版本号、平台暂停、待跑检查；存量目标按
--                                               「没有委托单」照旧运行（合并审批默认开、版本 1）
--     team_goal_updates 新增 abandoned          进展汇报里「试过、放弃的方案」
--     team_runs 新增 changed_files_json         运行结束时任务分支改了哪些文件（核对不许改的文件）
--     team_chat_draft_restores 新增 attachments_json  停止 / 撤回时退回输入框的那条消息原带的附件；存量记录为空
--     team_goal_checks / team_goal_contract_versions / team_merge_requests  新表：完成条件检查、委托单版本、合并申请
--     team_employees 新增 system_key            内置员工的固定标识（团队助手 Kwork 为 kwork）；存量员工为空
--     排序位置与关键结果数值列 FLOAT → DOUBLE  单精度只有约 7 位有效数字：大数存错、同值反复判成「变了」、
--                                               拖拽取中点十几二十次后两项位置相同。原值按单精度存的部分精度找不回，
--                                               之后写入的值按双精度存（team_issues / team_statuses / team_properties /
--                                               team_issue_views / team_pins / team_chat_pinned_employees 的 position，
--                                               team_goal_key_results 的 target/current/start_value 与 position，
--                                               team_goal_kr_changes 的 prev_value / value）
--   加列可空或带默认值，改浮点列类型只放宽精度，不改存量数据，不挡写入；team_events 里只是已推送过的事件，没有要保留的数据。
--
-- 说明
--   先查 information_schema，列已存在就跳过，重复跑不会报错。CP 启动时也会自动补齐。
--   执行前请备份；回滚 = 删掉本文件新增的列和三张新表（team_events 表不再使用，无需重建）。
--
-- 校验
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_chat_draft_restores'
--      AND COLUMN_NAME = 'attachments_json';                                -- 应为 1
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_run_messages'
--      AND COLUMN_NAME = 'output_truncated';                                  -- 应为 1
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_goals'
--      AND COLUMN_NAME IN ('scope', 'require_merge_approval', 'paused_at', 'checks_purpose'); -- 应为 4
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE()
--      AND TABLE_NAME IN ('team_goal_checks', 'team_goal_contract_versions', 'team_merge_requests'); -- 应为 3
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_events';          -- 应为 0
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'team\_%' AND DATA_TYPE = 'float'; -- 应为 0

SET @db := DATABASE();

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_run_messages' AND COLUMN_NAME = 'output_truncated') = 0,
    'ALTER TABLE team_run_messages ADD COLUMN output_truncated BOOL NOT NULL DEFAULT 0 COMMENT ''output 只是前 8192 字节预览，后面的节点没有上传'' AFTER output',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chat_draft_restores' AND COLUMN_NAME = 'attachments_json') = 0,
    'ALTER TABLE team_chat_draft_restores ADD COLUMN attachments_json JSON NULL COMMENT ''停止或撤回时退回输入框的消息原带附件'' AFTER content',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

DROP TABLE IF EXISTS team_events;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'system_key') = 0,
    'ALTER TABLE team_employees ADD COLUMN system_key VARCHAR(32) NULL COMMENT ''内置员工的固定标识（kwork = 团队助手）；普通员工为空'' AFTER disabled_runtime_skills_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'scope') = 0,
    'ALTER TABLE team_goals ADD COLUMN scope TEXT NULL COMMENT ''范围说明''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'scope_project_ids_json') = 0,
    'ALTER TABLE team_goals ADD COLUMN scope_project_ids_json JSON NULL COMMENT ''范围内的项目 id''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'constraints') = 0,
    'ALTER TABLE team_goals ADD COLUMN constraints TEXT NULL COMMENT ''只提醒的约束''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'protected_paths_json') = 0,
    'ALTER TABLE team_goals ADD COLUMN protected_paths_json JSON NULL COMMENT ''不许改的路径 glob''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'token_budget') = 0,
    'ALTER TABLE team_goals ADD COLUMN token_budget BIGINT NULL COMMENT ''本目标及子目标累计 token 上限''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'fail_limit') = 0,
    'ALTER TABLE team_goals ADD COLUMN fail_limit INTEGER NULL COMMENT ''连续最终失败几次就暂停''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'stop_when') = 0,
    'ALTER TABLE team_goals ADD COLUMN stop_when TEXT NULL COMMENT ''员工自报的停止条件''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'ssh_hosts_json') = 0,
    'ALTER TABLE team_goals ADD COLUMN ssh_hosts_json JSON NULL COMMENT ''只能连的 SSH 主机；NULL = 不限''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'require_merge_approval') = 0,
    'ALTER TABLE team_goals ADD COLUMN require_merge_approval BOOL NOT NULL DEFAULT 1 COMMENT ''合并进主分支要提出人批''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'contract_version') = 0,
    'ALTER TABLE team_goals ADD COLUMN contract_version INTEGER NOT NULL DEFAULT 1 COMMENT ''委托单版本''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'consecutive_failures') = 0,
    'ALTER TABLE team_goals ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'paused_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN paused_at VARCHAR(40) NULL COMMENT ''平台叫停时间''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'pause_reason') = 0,
    'ALTER TABLE team_goals ADD COLUMN pause_reason VARCHAR(32) NULL COMMENT ''budget / failures / deadline / protected_paths / question''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'pause_detail_json') = 0,
    'ALTER TABLE team_goals ADD COLUMN pause_detail_json JSON NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'checks_requested_at') = 0,
    'ALTER TABLE team_goals ADD COLUMN checks_requested_at VARCHAR(40) NULL COMMENT ''等平台跑命令型检查''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'checks_purpose') = 0,
    'ALTER TABLE team_goals ADD COLUMN checks_purpose VARCHAR(16) NULL COMMENT ''submit / manual''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'abandoned') = 0,
    'ALTER TABLE team_goal_updates ADD COLUMN abandoned TEXT NULL COMMENT ''试过、放弃的方案''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_runs' AND COLUMN_NAME = 'changed_files_json') = 0,
    'ALTER TABLE team_runs ADD COLUMN changed_files_json JSON NULL COMMENT ''任务分支相对基点改了哪些文件''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_goal_checks (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	kind VARCHAR(16) NOT NULL, 
	name VARCHAR(256) NOT NULL, 
	command TEXT NOT NULL, 
	project_id VARCHAR(64), 
	timeout_seconds INTEGER NOT NULL DEFAULT 600, 
	position DOUBLE NOT NULL DEFAULT 0, 
	state VARCHAR(16) NOT NULL, 
	exit_code INTEGER, 
	output TEXT NOT NULL, 
	ref VARCHAR(256) NOT NULL, 
	checked_at VARCHAR(40), 
	confirmed_by VARCHAR(64), 
	confirmed_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goal_checks_goal (goal_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE IF NOT EXISTS team_goal_contract_versions (
	id VARCHAR(64) NOT NULL, 
	goal_id VARCHAR(64) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	version INTEGER NOT NULL, 
	snapshot_json JSON NOT NULL, 
	changed_json JSON NOT NULL, 
	author_type VARCHAR(16) NOT NULL, 
	author_id VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_goal_contract_versions_goal (goal_id, version)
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
	error TEXT NOT NULL, 
	reason TEXT NOT NULL, 
	decided_by VARCHAR(64), 
	decided_at VARCHAR(40), 
	created_at VARCHAR(40) NOT NULL, 
	updated_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (id), 
	KEY idx_team_merge_requests_goal (goal_id), 
	KEY idx_team_merge_requests_issue (issue_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 浮点列改双精度（MODIFY 可重复执行）
ALTER TABLE team_issues MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_statuses MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_properties MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_issue_views MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_pins MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_chat_pinned_employees MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_goal_checks MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_goal_key_results MODIFY COLUMN target_value DOUBLE NOT NULL;
ALTER TABLE team_goal_key_results MODIFY COLUMN current_value DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_goal_key_results MODIFY COLUMN start_value DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_goal_key_results MODIFY COLUMN position DOUBLE NOT NULL DEFAULT 0;
ALTER TABLE team_goal_kr_changes MODIFY COLUMN prev_value DOUBLE NOT NULL;
ALTER TABLE team_goal_kr_changes MODIFY COLUMN value DOUBLE NOT NULL;
ALTER TABLE team_user_profiles ADD COLUMN solo_quota_auto_resume BOOL NOT NULL DEFAULT 1;
ALTER TABLE team_user_profiles ADD COLUMN team_quota_auto_retry BOOL NOT NULL DEFAULT 1;

-- BEGIN NATIVE CHAT SCHEMA

SET @db := DATABASE();

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'generation') = 0, 'ALTER TABLE team_chats ADD COLUMN generation VARCHAR(64) NOT NULL DEFAULT ''''', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'revision') = 0, 'ALTER TABLE team_chats ADD COLUMN revision INTEGER NOT NULL DEFAULT 1', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'high_watermark') = 0, 'ALTER TABLE team_chats ADD COLUMN high_watermark BIGINT NOT NULL DEFAULT 0', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'raw_migrated') = 0, 'ALTER TABLE team_chats ADD COLUMN raw_migrated BOOL NOT NULL DEFAULT 0', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'chat_temp_dir') = 0, 'ALTER TABLE team_chats ADD COLUMN chat_temp_dir VARCHAR(1024)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF((SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chats' AND COLUMN_NAME = 'resume_anchor_json') = 0, 'ALTER TABLE team_chats ADD COLUMN resume_anchor_json JSON', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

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

-- END NATIVE CHAT SCHEMA

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 14, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);
