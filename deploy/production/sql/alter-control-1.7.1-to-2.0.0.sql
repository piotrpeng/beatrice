-- Control Plane 表结构升级：1.7.x → 2.0.0。schema 版本不变（仍为 14）。
--
-- 对哪个库执行
--   kwork_control（或现场给 CP 起的独立库名）。**不要对 Node 库执行。**
--
-- 何时执行
--   已有 1.7.0 / 1.7.1 环境升级到 2.0.0 应用镜像之前执行一次（1.7.1 只换了 Node 镜像，CP 表结构和 1.7.0 相同）。
--   新环境不用执行：init-schema-control.sql 已经是本版。
--
-- 改了什么
--   团队协作（Team 模式）· 目标（ADR-0041）：去掉待定决策
--     team_goal_ledger 删掉 options_json / default_choice / answer / answered_by / answered_at
--       存量决策先转成已知事实，标题写明当时的回答（没回答的写默认选项），员工下一轮照样读得到；「有待定决策」的通知一并删掉
--     team_goals 删掉 achieved_by                   不再有「手动标记达成」，达成只由评估判
--   团队协作 · 额度：数字员工不再有自己的额度，用量记在叫它干活的人头上
--     team_employees 删掉 quota_alert_window       「员工额度用到 80% / 用完」两种通知不再有
--   团队协作 · 目标（ADR-0047）：负责人有事才醒
--     team_goals 新增 wait_json                   负责人交代的「在等」（等哪几个任务、到哪天再看）；存量为空
--     team_goal_iterations 新增 next_json         每一轮收尾交代的下一步；存量为空
--     team_goals 删掉 idle_level                  没进展不再按档位退避，改成停下等动静
--   团队协作 · 项目仓库：
--     team_vcs_connections 新增 repo_namespace  「在 GitLab 上新建」的项目仓库建在哪个组；存量为空（还没设）
--     team_runs 新增 push_json                    运行结束推任务分支的结果；存量为空（没推过）
--   团队协作 · 代码托管：
--     team_pull_requests 新增 changes_count / merge_status  MR 卡片上的改动文件数与合并状态；存量为空，下次收到该 MR 的 webhook 补上
--   团队协作 · 项目共享文件夹（ADR-0038）：
--     新表 team_project_files / team_project_file_versions  共享文件夹的文件目录与改动历史（内容在对象存储）；存量为空
--     team_runs 新增 sync_json                    运行结束共享文件夹的同步结果；存量为空
--   团队协作 · 目标下的合并请求：
--     team_merge_requests 新增 reviewed_sha     审查开始时源分支的 head；合并时带给 GitLab 核对，审完又推了提交就重审；
--       存量为空，升级时还在审的那些交「通过」后先按当时的 head 重审一次再合并
--   团队协作 · 对话附件：
--     team_blobs 新增 run_id（及索引 idx_team_blobs_run）  数字员工在哪次运行里传的文件；回复只认领自己这次运行传的，
--       不再按「这个员工、这段时间」去认领（并发的另一段私聊的文件会被拿走）；存量为空，旧文件不会再被自动挂到回复上
--     老的空目录 / 上传项目资源由 CP 后台转成共享文件夹（上传的用原压缩包填满；JSON 改写不放在本脚本里）
--   团队协作 · 项目里的 SSH 机器（ADR-0045）：
--     team_project_resources 新增 secret            SSH 机器的登录凭证（密码或私钥，不回给接口）；存量为空，
--       老 SSH 资源照旧按员工各自登记的同名主机连，编辑时补上凭证
--   团队协作 · 聊天工具渠道（ADR-0043）：数字员工接钉钉、泛微 E10 这类聊天工具；管理端「聊天工具渠道」按平台打开（开关存在 platform_settings）
--     新表 team_channel_installations / team_channel_user_bindings / team_channel_binding_tokens /
--       team_channel_chat_bindings / team_channel_inbound_dedup / team_channel_inbound_audit / team_channel_run_deliveries /
--       team_channel_group_presence（钉钉机器人所在的群）/ team_channel_issue_origins（渠道里 /issue 建的任务来自哪个会话）；
--       存量为空
--   团队协作 · 成员：
--     新表 team_share_links                      团队空间的分享链接（owner / admin 生成，拿到链接的人加入）；存量为空
--   团队协作 · 评论：
--     team_comments.content 由 TEXT 加宽为 MEDIUMTEXT   评论上限 64 KiB，TEXT 只有 65535 字节，正好 64 KiB 的评论存不进去；
--       只加宽，存量不动。**这一步会重建 team_comments 整张表**：耗时按表大小（几十万行、几百 MB 约几十秒，GB 级可到
--       几分钟），重建期间写入被挡，需要约一张表大小的磁盘 / tmpdir 余量；放在停写窗口里执行。已经是 MEDIUMTEXT 的跳过。
--       不要靠 CP 启动兜底（启动时发现还是 TEXT 也会加宽，但会让启动卡住、可能被健康检查杀掉）
--     team_comments 新增 details_json、team_goal_updates 新增 details_json   平台写的句子（超时 / 暂停 / 换路 / 审查没过 / 卡住纠偏 /
--       委派回传）的文案 key + 参数，界面按语言渲染；content 照旧是英文原文，员工读的还是它。新增列可空；
--       存量为空，CP 启动时按英文模板解析回填（只处理 details_json 为空的行，可重入）；不是平台模板的记成 {}，
--       界面退回显示 content。这两列只在表末尾追加，MySQL 8 上是秒级的元数据改动
--   账号：
--     users.display_name  真人账号的显示名还是建号时默认填的用户名（逐字相同）的，改成首字母大写（marcus → Marcus）；
--       管理员改过的、数字员工不动。域账号的显示名由下一轮域账号同步按目录值（首字母大写）刷新
--   其余加列可空或带默认值，不改存量数据。
--
-- 说明
--   先查 information_schema，列已存在（或已删）就跳过，重复跑不会报错。CP 启动时也会自动补齐。
--   执行前请备份；回滚应用镜像到 1.7.x 不需要回滚 SQL（旧代码不碰新列，MEDIUMTEXT 照常读写）。
--   **不要把 team_comments.content 缩回 TEXT**：上线后可能已有超过 65535 字节的评论，缩列会失败或截断。
--   一定要回滚表结构时 = 删掉本文件新增的列和表；删掉的决策列、achieved_by 和 quota_alert_window 按 1.7.0 的 init-schema-control.sql 加回，
--   转成事实的决策不会变回决策。
--
-- 校验
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_goal_ledger'
--      AND COLUMN_NAME IN ('options_json', 'default_choice', 'answer', 'answered_by', 'answered_at'); -- 应为 0
--   SELECT COUNT(*) FROM team_goal_ledger WHERE kind = 'decision';           -- 应为 0
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'achieved_by'; -- 应为 0
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'quota_alert_window'; -- 应为 0
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND (TABLE_NAME, COLUMN_NAME) IN (('team_vcs_connections', 'repo_namespace'),
--      ('team_runs', 'push_json'), ('team_runs', 'sync_json'), ('team_project_resources', 'secret'),
--      ('team_pull_requests', 'changes_count'), ('team_pull_requests', 'merge_status'), ('team_blobs', 'run_id'),
--      ('team_merge_requests', 'reviewed_sha')); -- 应为 8
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('team_project_files', 'team_project_file_versions'); -- 应为 2
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'team\\_channel\\_%'; -- 应为 9
--   SELECT COUNT(*) FROM information_schema.TABLES
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_share_links'; -- 应为 1
--   SELECT COUNT(*) FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND (TABLE_NAME, COLUMN_NAME) IN (('team_comments', 'details_json'),
--      ('team_goal_updates', 'details_json')); -- 应为 2
--   SELECT DATA_TYPE FROM information_schema.COLUMNS
--    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'team_comments' AND COLUMN_NAME = 'content'; -- 应为 mediumtext
--   SELECT COUNT(*) FROM users WHERE kind = 'human' AND BINARY display_name = BINARY username
--    AND BINARY username <> BINARY CONCAT(UPPER(LEFT(username, 1)), SUBSTRING(username, 2)); -- 应为 0

SET @db := DATABASE();

-- ---- 目标：待定决策转成已知事实，再删决策那几列（和 CP 启动迁移 _fold_goal_decisions 同一口径；
--      中文字面量写成 UTF-8 十六进制，不受客户端字符集影响）
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'default_choice') = 1,
    'UPDATE team_goal_ledger SET kind = ''fact'', status = '''', title = LEFT(CONCAT(CONVERT(X''EFBC88E58E9FE5BE85E5AE9AE586B3E7AD96EFBC89'' USING utf8mb4), title, CONVERT(X''20E2869220'' USING utf8mb4), IF(TRIM(COALESCE(answer, '''')) <> '''', CONCAT(CONVERT(X''E5B7B2E59B9EE7AD94EFBC9A'' USING utf8mb4), TRIM(answer)), CONCAT(CONVERT(X''E68C89E9BB98E8AEA4EFBC9A'' USING utf8mb4), TRIM(COALESCE(default_choice, ''''))))), 512) WHERE kind = ''decision''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'default_choice') = 1,
    'DELETE FROM team_inbox WHERE type = ''goal_decision''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'options_json') = 1,
    'ALTER TABLE team_goal_ledger DROP COLUMN options_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'default_choice') = 1,
    'ALTER TABLE team_goal_ledger DROP COLUMN default_choice',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'answer') = 1,
    'ALTER TABLE team_goal_ledger DROP COLUMN answer',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'answered_by') = 1,
    'ALTER TABLE team_goal_ledger DROP COLUMN answered_by',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_ledger' AND COLUMN_NAME = 'answered_at') = 1,
    'ALTER TABLE team_goal_ledger DROP COLUMN answered_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'achieved_by') = 1,
    'ALTER TABLE team_goals DROP COLUMN achieved_by',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_employees' AND COLUMN_NAME = 'quota_alert_window') = 1,
    'ALTER TABLE team_employees DROP COLUMN quota_alert_window',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- ---- 项目仓库、共享文件夹、SSH 机器
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_vcs_connections' AND COLUMN_NAME = 'repo_namespace') = 0,
    'ALTER TABLE team_vcs_connections ADD COLUMN repo_namespace VARCHAR(512) NOT NULL DEFAULT ''''',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'changes_count') = 0,
    'ALTER TABLE team_pull_requests ADD COLUMN changes_count VARCHAR(16) NOT NULL DEFAULT '''' AFTER conflict_checked_at',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_pull_requests' AND COLUMN_NAME = 'merge_status') = 0,
    'ALTER TABLE team_pull_requests ADD COLUMN merge_status VARCHAR(32) NOT NULL DEFAULT '''' AFTER changes_count',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_runs' AND COLUMN_NAME = 'push_json') = 0,
    'ALTER TABLE team_runs ADD COLUMN push_json JSON NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_runs' AND COLUMN_NAME = 'sync_json') = 0,
    'ALTER TABLE team_runs ADD COLUMN sync_json JSON NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_merge_requests' AND COLUMN_NAME = 'reviewed_sha') = 0,
    'ALTER TABLE team_merge_requests ADD COLUMN reviewed_sha VARCHAR(64) NOT NULL DEFAULT '''' AFTER review_run_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_blobs' AND COLUMN_NAME = 'run_id') = 0,
    'ALTER TABLE team_blobs ADD COLUMN run_id VARCHAR(64) NULL AFTER created_by_id',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_blobs' AND INDEX_NAME = 'idx_team_blobs_run') = 0,
    'ALTER TABLE team_blobs ADD KEY idx_team_blobs_run (run_id)',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_project_resources' AND COLUMN_NAME = 'secret') = 0,
    'ALTER TABLE team_project_resources ADD COLUMN secret TEXT NULL AFTER ref_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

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

-- ---- 聊天工具渠道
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

CREATE TABLE IF NOT EXISTS team_channel_user_bindings (
	installation_id VARCHAR(64) NOT NULL, 
	external_user_id VARCHAR(128) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	user_id VARCHAR(64) NOT NULL, 
	created_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (installation_id, external_user_id)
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

CREATE TABLE IF NOT EXISTS team_channel_inbound_dedup (
	installation_id VARCHAR(64) NOT NULL, 
	message_id VARCHAR(128) NOT NULL, 
	space_id VARCHAR(64) NOT NULL, 
	status VARCHAR(16) NOT NULL, 
	claim_token VARCHAR(64) NOT NULL, 
	claimed_at VARCHAR(40) NOT NULL, 
	PRIMARY KEY (installation_id, message_id)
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

-- ---- 团队空间分享链接：新表，存量为空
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

-- ---- 目标：负责人有事才醒（ADR-0047）
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'wait_json') = 0,
    'ALTER TABLE team_goals ADD COLUMN wait_json JSON NULL AFTER pending_reasons_json',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_iterations' AND COLUMN_NAME = 'next_json') = 0,
    'ALTER TABLE team_goal_iterations ADD COLUMN next_json JSON NULL AFTER ledger_missing',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goals' AND COLUMN_NAME = 'idle_level') = 1,
    'ALTER TABLE team_goals DROP COLUMN idle_level',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- ---- 账号：默认显示名首字母大写（和 CP 启动迁移 _capitalize_default_display_names 同一口径，可重复跑）
UPDATE users
   SET display_name = CONCAT(UPPER(LEFT(username, 1)), SUBSTRING(username, 2))
 WHERE kind = 'human' AND BINARY display_name = BINARY username
   AND BINARY username <> BINARY CONCAT(UPPER(LEFT(username, 1)), SUBSTRING(username, 2));

-- ---- 性能：按空间 / 人 / 任务 / 唤醒规则查的几处补索引（之前是全表扫描）
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_activity' AND INDEX_NAME = 'idx_team_activity_actor') = 0,
    'CREATE INDEX idx_team_activity_actor ON team_activity (space_id, actor_id, action)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_comments' AND INDEX_NAME = 'idx_team_comments_space') = 0,
    'CREATE INDEX idx_team_comments_space ON team_comments (space_id, created_at)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_inbox' AND INDEX_NAME = 'idx_team_inbox_group') = 0,
    'CREATE INDEX idx_team_inbox_group ON team_inbox (recipient_id, space_id, issue_id, created_at)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_inbox' AND INDEX_NAME = 'idx_team_inbox_issue') = 0,
    'CREATE INDEX idx_team_inbox_issue ON team_inbox (issue_id)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_runs' AND INDEX_NAME = 'idx_team_runs_thread') = 0,
    'CREATE INDEX idx_team_runs_thread ON team_runs (comment_thread_id, created_at)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF((SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_wakeups' AND INDEX_NAME = 'idx_team_wakeups_space') = 0,
    'CREATE INDEX idx_team_wakeups_space ON team_wakeups (space_id)', 'DO 0');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- ---- 平台句子的文案 key + 参数（存量为空，启动回填）
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_goal_updates' AND COLUMN_NAME = 'details_json') = 0,
    'ALTER TABLE team_goal_updates ADD COLUMN details_json JSON NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_comments' AND COLUMN_NAME = 'details_json') = 0,
    'ALTER TABLE team_comments ADD COLUMN details_json JSON NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 评论正文加宽：会重建整张表，只在还是 TEXT 时执行，重复跑不会再重建
SET @stmt := IF(
    (SELECT DATA_TYPE FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_comments' AND COLUMN_NAME = 'content') = 'text',
    'ALTER TABLE team_comments MODIFY COLUMN content MEDIUMTEXT NOT NULL',
    'DO 0'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 已归档项目保留历史。旧项目默认活跃。
SET @stmt := IF(
    EXISTS (SELECT 1 FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_projects' AND COLUMN_NAME = 'archived_at'),
    'DO 0', 'ALTER TABLE team_projects ADD COLUMN archived_at VARCHAR(40) NULL'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- 对话发送回执（重试沿用原消息和运行）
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

-- 保留首发回执里的消息和附件。已有回执继续关联原消息。
SET @stmt := IF(
    EXISTS (SELECT 1 FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_chat_submissions' AND COLUMN_NAME = 'message_json'),
    'DO 0', 'ALTER TABLE team_chat_submissions ADD COLUMN message_json JSON'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_inbox_snoozes (
	issue_id VARCHAR(64) NOT NULL,
	recipient_id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	until VARCHAR(40) NOT NULL,
	PRIMARY KEY (issue_id, recipient_id),
	KEY idx_team_inbox_snoozes_until (until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- 保留通知延后开始时间，供到期回收时统计新增动态。
SET @stmt := IF(
    EXISTS (SELECT 1 FROM information_schema.COLUMNS
            WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_inbox_snoozes' AND COLUMN_NAME = 'snoozed_at'),
    'DO 0', 'ALTER TABLE team_inbox_snoozes ADD COLUMN snoozed_at VARCHAR(40) NULL'
);
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

CREATE TABLE IF NOT EXISTS team_project_subscribers (
	project_id VARCHAR(64) NOT NULL,
	user_id VARCHAR(64) NOT NULL,
	space_id VARCHAR(64) NOT NULL,
	created_at VARCHAR(40) NOT NULL,
	PRIMARY KEY (project_id, user_id),
	KEY idx_team_project_subscribers_member (space_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- BEGIN TEAM ISSUE REQUESTERS

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_issues' AND COLUMN_NAME = 'requester_user_id'), 'DO 0', 'ALTER TABLE team_issues ADD COLUMN requester_user_id VARCHAR(64) NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_issues' AND INDEX_NAME = 'idx_team_issues_member_creator'), 'DO 0', 'ALTER TABLE team_issues ADD INDEX idx_team_issues_member_creator (space_id, creator_type, creator_id)');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_issues' AND INDEX_NAME = 'idx_team_issues_requester'), 'DO 0', 'ALTER TABLE team_issues ADD INDEX idx_team_issues_requester (space_id, requester_user_id)');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

UPDATE team_issues
SET requester_user_id = (SELECT r.originator_user_id
    FROM team_runs r
    WHERE r.id = team_issues.origin_id AND r.kind = team_issues.origin_type
      AND r.space_id = team_issues.space_id AND r.employee_id = team_issues.creator_id
      AND (r.kind = 'quick_create' OR EXISTS (
          SELECT 1 FROM team_chats c
          WHERE c.id = r.chat_id AND c.space_id = r.space_id AND c.user_id = r.originator_user_id
            AND (EXISTS (SELECT 1 FROM team_chat_submissions s WHERE s.chat_id = c.id AND s.run_id = r.id)
                 OR (NOT EXISTS (SELECT 1 FROM team_channel_chat_bindings b WHERE b.chat_id = c.id)
                     AND NOT EXISTS (SELECT 1 FROM team_channel_run_deliveries d
                                     WHERE d.run_id IN (r.id, r.retry_of_run_id))))
      )))
WHERE requester_user_id IS NULL AND creator_type = 'employee' AND origin_type IN ('quick_create', 'chat')
  AND (SELECT r.originator_user_id
    FROM team_runs r
    WHERE r.id = team_issues.origin_id AND r.kind = team_issues.origin_type
      AND r.space_id = team_issues.space_id AND r.employee_id = team_issues.creator_id
      AND (r.kind = 'quick_create' OR EXISTS (
          SELECT 1 FROM team_chats c
          WHERE c.id = r.chat_id AND c.space_id = r.space_id AND c.user_id = r.originator_user_id
            AND (EXISTS (SELECT 1 FROM team_chat_submissions s WHERE s.chat_id = c.id AND s.run_id = r.id)
                 OR (NOT EXISTS (SELECT 1 FROM team_channel_chat_bindings b WHERE b.chat_id = c.id)
                     AND NOT EXISTS (SELECT 1 FROM team_channel_run_deliveries d
                                     WHERE d.run_id IN (r.id, r.retry_of_run_id))))
      ))) IS NOT NULL;

-- END TEAM ISSUE REQUESTERS

-- 个人固定常用团队空间，原有成员的 pinned_at 保持 NULL。
SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_members' AND COLUMN_NAME = 'pinned_at'), 'DO 0', 'ALTER TABLE team_members ADD COLUMN pinned_at VARCHAR(40) NULL');
PREPARE schema_stmt FROM @stmt; EXECUTE schema_stmt; DEALLOCATE PREPARE schema_stmt;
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
)CHARSET=utf8mb4 ENGINE=InnoDB;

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
)CHARSET=utf8mb4 ENGINE=InnoDB;

-- BEGIN TEAM IMAGE SIZES

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_blobs' AND COLUMN_NAME = 'image_width'), 'DO 0', 'ALTER TABLE team_blobs ADD COLUMN image_width INTEGER NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_blobs' AND COLUMN_NAME = 'image_height'), 'DO 0', 'ALTER TABLE team_blobs ADD COLUMN image_height INTEGER NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_attachments' AND COLUMN_NAME = 'image_width'), 'DO 0', 'ALTER TABLE team_attachments ADD COLUMN image_width INTEGER NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_attachments' AND COLUMN_NAME = 'image_height'), 'DO 0', 'ALTER TABLE team_attachments ADD COLUMN image_height INTEGER NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

-- END TEAM IMAGE SIZES

INSERT INTO schema_meta(component, version, updated_at)
VALUES ('control-plane', 14, UTC_TIMESTAMP())
ON DUPLICATE KEY UPDATE version = VALUES(version), updated_at = VALUES(updated_at);

-- BEGIN TEAM PROJECT ACCESS

SET @db := DATABASE();

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_projects' AND COLUMN_NAME = 'visibility'), 'DO 0', 'ALTER TABLE team_projects ADD COLUMN visibility VARCHAR(16) NOT NULL DEFAULT ''workspace''');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_blobs' AND COLUMN_NAME = 'project_id'), 'DO 0', 'ALTER TABLE team_blobs ADD COLUMN project_id VARCHAR(64) NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;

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

UPDATE team_project_preferences
SET config_json = JSON_SET(config_json, '$.group', 'none')
WHERE JSON_EXTRACT(config_json, '$.group') = JSON_EXTRACT('{"group":"folder"}', '$.group');

-- END TEAM PROJECT ACCESS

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

-- BEGIN TEAM ISSUE UNREAD RUN
SET @stmt := IF(EXISTS (SELECT 1 FROM information_schema.COLUMNS
                      WHERE TABLE_SCHEMA = @db AND TABLE_NAME = 'team_issue_unread' AND COLUMN_NAME = 'run_id'),
                'DO 0', 'ALTER TABLE team_issue_unread ADD COLUMN run_id VARCHAR(64) NULL');
PREPARE s FROM @stmt; EXECUTE s; DEALLOCATE PREPARE s;
-- END TEAM ISSUE UNREAD RUN
