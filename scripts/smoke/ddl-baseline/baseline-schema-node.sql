/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `compliance_daily` (
  `id` varchar(64) NOT NULL,
  `day` varchar(10) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `engine` varchar(64) NOT NULL DEFAULT 'claude',
  `category` varchar(64) NOT NULL,
  `hits` int NOT NULL DEFAULT '0',
  `last_hit_at` varchar(32) NOT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_compliance_daily_day_op` (`day`,`operator_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `compliance_hits` (
  `id` varchar(64) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `session_id` varchar(64) NOT NULL,
  `engine` varchar(64) NOT NULL DEFAULT 'claude',
  `category` varchar(64) NOT NULL,
  `explanation` text,
  `model` varchar(128) DEFAULT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ch_op_created` (`operator_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `operators` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `display_name` varchar(256) NOT NULL,
  `personal_root` text NOT NULL,
  `created_at` varchar(32) NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `unix_user` varchar(128) DEFAULT NULL,
  `unix_uid` bigint DEFAULT NULL,
  `unix_gid` bigint DEFAULT NULL,
  `home_dir` text,
  `credential_mode` varchar(32) NOT NULL DEFAULT 'inherit',
  `lifecycle` varchar(32) NOT NULL DEFAULT 'active',
  `created_unix` tinyint(1) NOT NULL DEFAULT '0',
  `workspace_quota_bytes` bigint DEFAULT NULL,
  `token_quota_5h` bigint DEFAULT NULL,
  `updated_at` varchar(32) DEFAULT NULL,
  `model_group_id` varchar(64) DEFAULT NULL,
  `kind` varchar(16) NOT NULL DEFAULT 'human',
  `usage_send_bucket_id` varchar(64) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_operators_name` (`name`),
  UNIQUE KEY `uq_operators_unix_uid` (`unix_uid`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `platform_settings` (
  `setting_key` varchar(128) NOT NULL,
  `value_json` mediumtext NOT NULL,
  `updated_at` varchar(32) NOT NULL,
  `updated_by` varchar(128) DEFAULT NULL,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `schema_meta` (
  `component` varchar(64) NOT NULL,
  `version` int NOT NULL,
  `updated_at` varchar(32) NOT NULL,
  PRIMARY KEY (`component`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `sessions` (
  `id` varchar(64) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `workspace_id` varchar(64) NOT NULL,
  `title` varchar(512) NOT NULL DEFAULT '',
  `engine` varchar(64) NOT NULL DEFAULT 'claude',
  `resume_id` varchar(256) DEFAULT NULL,
  `status` varchar(32) NOT NULL DEFAULT 'idle',
  `created_at` varchar(32) NOT NULL,
  `updated_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_sess_op` (`operator_id`),
  KEY `idx_sess_ws` (`workspace_id`),
  CONSTRAINT `fk_sess_op` FOREIGN KEY (`operator_id`) REFERENCES `operators` (`id`),
  CONSTRAINT `fk_sess_ws` FOREIGN KEY (`workspace_id`) REFERENCES `workspaces` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `turns` (
  `id` varchar(64) NOT NULL,
  `session_id` varchar(64) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `status` varchar(32) NOT NULL,
  `note` text,
  `created_at` varchar(32) NOT NULL,
  `finished_at` varchar(32) DEFAULT NULL,
  `input_tokens` bigint DEFAULT NULL,
  `output_tokens` bigint DEFAULT NULL,
  `cache_read_tokens` bigint DEFAULT NULL,
  `cache_creation_tokens` bigint DEFAULT NULL,
  `total_cost_usd` double DEFAULT NULL,
  `model` varchar(128) DEFAULT NULL,
  `turn_group` varchar(64) DEFAULT NULL,
  `engine` varchar(64) NOT NULL DEFAULT 'claude',
  `auth_mode` varchar(32) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_turn_created` (`created_at`),
  KEY `idx_turn_op` (`operator_id`),
  KEY `idx_turn_op_created` (`operator_id`,`created_at`),
  KEY `idx_turn_sess` (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `usage_bindings` (
  `operator_id` varchar(64) NOT NULL,
  `engine` varchar(64) NOT NULL,
  `engine_session_id` varchar(256) NOT NULL,
  `session_id` varchar(64) NOT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`operator_id`,`engine`,`engine_session_id`),
  KEY `idx_usage_binding_sess` (`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `usage_daily` (
  `id` varchar(64) NOT NULL,
  `day` varchar(10) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `engine` varchar(64) NOT NULL DEFAULT 'claude',
  `model` varchar(128) NOT NULL DEFAULT 'unknown',
  `input_tokens` bigint NOT NULL DEFAULT '0',
  `output_tokens` bigint NOT NULL DEFAULT '0',
  `cache_read_tokens` bigint NOT NULL DEFAULT '0',
  `cache_creation_tokens` bigint NOT NULL DEFAULT '0',
  `total_cost_usd` double NOT NULL DEFAULT '0',
  `turns` int NOT NULL DEFAULT '0',
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_usage_daily_day_op` (`day`,`operator_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `usage_meter_applied` (
  `record_key` varchar(64) NOT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`record_key`),
  KEY `idx_usage_meter_applied_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `usage_session_days` (
  `id` varchar(64) NOT NULL,
  `day` varchar(10) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `session_id` varchar(64) NOT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_usage_sess_day_op` (`day`,`operator_id`),
  UNIQUE KEY `uq_usage_sess_day` (`day`,`operator_id`,`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `usage_turn_bindings` (
  `operator_id` varchar(64) NOT NULL,
  `engine` varchar(64) NOT NULL,
  `turn_id` varchar(256) NOT NULL,
  `session_id` varchar(64) NOT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`operator_id`,`engine`,`turn_id`),
  KEY `idx_usage_turn_binding_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `usage_turn_group_days` (
  `id` varchar(64) NOT NULL,
  `day` varchar(10) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `turn_group` varchar(64) NOT NULL,
  `with_usage` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_usage_tgd_day_op` (`day`,`operator_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `workspaces` (
  `id` varchar(64) NOT NULL,
  `operator_id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `path` text NOT NULL,
  `created_at` varchar(32) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_ws_op` (`operator_id`),
  UNIQUE KEY `uq_ws_op_name` (`operator_id`,`name`),
  CONSTRAINT `fk_ws_op` FOREIGN KEY (`operator_id`) REFERENCES `operators` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
