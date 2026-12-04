/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `feedback_updates` (
  `id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `project_key` varchar(64) NOT NULL,
  `issue_number` bigint NOT NULL,
  `kind` varchar(16) NOT NULL,
  `note_id` bigint DEFAULT NULL,
  `occurred_at` varchar(40) NOT NULL,
  `read_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_feedback_updates_unread` (`user_id`,`project_key`,`read_at`,`occurred_at`),
  CONSTRAINT `feedback_updates_ibfk_1` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_group_models` (
  `group_id` varchar(64) NOT NULL,
  `engine` varchar(16) NOT NULL,
  `model_id` varchar(190) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`group_id`,`engine`,`model_id`),
  KEY `idx_control_model_group_models_model` (`model_id`),
  CONSTRAINT `fk_control_group_models_group` FOREIGN KEY (`group_id`) REFERENCES `model_groups` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_groups` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `description` varchar(512) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_control_model_groups_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `model_overrides` (
  `engine` varchar(16) NOT NULL,
  `model_id` varchar(190) NOT NULL,
  `display_name_override` varchar(128) DEFAULT NULL,
  `context_window` int DEFAULT NULL,
  `is_oneshot` tinyint(1) NOT NULL DEFAULT '0',
  `is_manual` tinyint(1) NOT NULL DEFAULT '0',
  `custom_efforts` json DEFAULT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`engine`,`model_id`),
  KEY `idx_control_model_overrides_oneshot` (`engine`,`is_oneshot`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `node_credentials` (
  `id` varchar(64) NOT NULL,
  `node_id` varchar(64) NOT NULL,
  `credential_hash` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `last_used_at` varchar(40) DEFAULT NULL,
  `revoked_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_control_node_credentials_node` (`node_id`),
  UNIQUE KEY `uq_control_node_credential_hash` (`credential_hash`),
  CONSTRAINT `fk_control_credential_node` FOREIGN KEY (`node_id`) REFERENCES `nodes` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `node_registrations` (
  `node_id` varchar(64) NOT NULL,
  `reason` varchar(32) NOT NULL,
  `status` varchar(32) NOT NULL DEFAULT 'pending',
  `name` varchar(128) NOT NULL,
  `public_url` varchar(2048) NOT NULL,
  `management_url` varchar(2048) DEFAULT NULL,
  `server_version` varchar(128) DEFAULT NULL,
  `credential_hash` varchar(64) NOT NULL,
  `source_ip` varchar(64) DEFAULT NULL,
  `attempts` int NOT NULL DEFAULT '1',
  `first_seen_at` varchar(40) NOT NULL,
  `last_seen_at` varchar(40) NOT NULL,
  PRIMARY KEY (`node_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `nodes` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `public_url` varchar(2048) NOT NULL,
  `status` varchar(32) NOT NULL DEFAULT 'offline',
  `server_version` varchar(128) DEFAULT NULL,
  `last_heartbeat_at` varchar(40) DEFAULT NULL,
  `metadata_json` json DEFAULT NULL,
  `desired_config_revision` bigint NOT NULL DEFAULT '0',
  `applied_config_revision` bigint NOT NULL DEFAULT '0',
  `config_sync_status` varchar(32) NOT NULL DEFAULT 'pending',
  `config_sync_error` text,
  `config_applied_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_control_nodes_name` (`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `operator_migrations` (
  `id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `source_node_id` varchar(64) NOT NULL,
  `target_node_id` varchar(64) NOT NULL,
  `state` varchar(32) NOT NULL DEFAULT 'running',
  `phase` varchar(32) NOT NULL DEFAULT 'preflight',
  `flipped` tinyint(1) NOT NULL DEFAULT '0',
  `error_text` text,
  `bytes_total` bigint DEFAULT NULL,
  `bytes_done` bigint DEFAULT NULL,
  `files_total` bigint DEFAULT NULL,
  `cancel_requested` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  `finished_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_control_migrations_state` (`state`),
  KEY `idx_control_migrations_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `platform_settings` (
  `setting_key` varchar(128) NOT NULL,
  `value_json` mediumtext NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  `updated_by` varchar(128) DEFAULT NULL,
  PRIMARY KEY (`setting_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `schema_meta` (
  `component` varchar(64) NOT NULL,
  `version` int NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`component`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `solo_webhook_deliveries` (
  `webhook_id` varchar(36) NOT NULL,
  `delivery_id` varchar(64) NOT NULL,
  `event` varchar(129) NOT NULL,
  `received_at` bigint NOT NULL,
  `state` varchar(16) NOT NULL,
  `run_id` varchar(36) DEFAULT NULL,
  PRIMARY KEY (`webhook_id`,`delivery_id`),
  KEY `ix_solo_webhook_delivery_history` (`webhook_id`,`received_at`),
  KEY `ix_solo_webhook_delivery_queue` (`webhook_id`,`state`,`received_at`),
  CONSTRAINT `solo_webhook_deliveries_ibfk_1` FOREIGN KEY (`webhook_id`) REFERENCES `solo_webhooks` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `solo_webhooks` (
  `id` varchar(36) NOT NULL,
  `address` varchar(36) NOT NULL,
  `owner_id` varchar(64) NOT NULL,
  `device_id` varchar(64) NOT NULL,
  `schedule_id` varchar(36) NOT NULL,
  `connection_id` varchar(36) NOT NULL,
  `revision` bigint NOT NULL,
  `source` varchar(16) NOT NULL,
  `events` json NOT NULL,
  `enabled` tinyint(1) NOT NULL,
  `last_dispatch_at` bigint NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `address` (`address`),
  UNIQUE KEY `uq_solo_webhook_schedule` (`owner_id`,`device_id`,`schedule_id`),
  CONSTRAINT `solo_webhooks_ibfk_1` FOREIGN KEY (`owner_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `space_cleanup_orders` (
  `id` varchar(64) NOT NULL,
  `source` varchar(16) NOT NULL,
  `rule_id` varchar(128) DEFAULT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'running',
  `targets_json` json NOT NULL,
  `results_json` json DEFAULT NULL,
  `freed_bytes` bigint NOT NULL DEFAULT '0',
  `cancel_requested` tinyint(1) NOT NULL DEFAULT '0',
  `error_text` text,
  `client_ip` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `finished_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_space_orders_created` (`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_activity` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `actor_type` varchar(16) NOT NULL,
  `actor_id` varchar(64) NOT NULL,
  `action` varchar(64) NOT NULL,
  `details_json` json NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_activity_actor` (`space_id`,`actor_id`,`action`),
  KEY `idx_team_activity_issue` (`issue_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_attachments` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `blob_id` varchar(64) NOT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `comment_id` varchar(64) DEFAULT NULL,
  `chat_message_id` varchar(64) DEFAULT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `uploader_type` varchar(16) NOT NULL,
  `uploader_id` varchar(64) NOT NULL,
  `filename` varchar(512) NOT NULL,
  `content_type` varchar(256) NOT NULL,
  `size_bytes` bigint NOT NULL,
  `image_width` int DEFAULT NULL,
  `image_height` int DEFAULT NULL,
  `embedded` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_attachments_chat_message` (`chat_message_id`),
  KEY `idx_team_attachments_comment` (`comment_id`),
  KEY `idx_team_attachments_issue` (`issue_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_autopilot_runs` (
  `id` varchar(64) NOT NULL,
  `autopilot_id` varchar(64) NOT NULL,
  `trigger_id` varchar(64) DEFAULT NULL,
  `source` varchar(16) NOT NULL,
  `status` varchar(16) NOT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `planned_at` varchar(40) DEFAULT NULL,
  `dedupe_key` varchar(256) DEFAULT NULL,
  `event` varchar(256) NOT NULL,
  `trigger_payload_json` json DEFAULT NULL,
  `failure_reason` varchar(256) DEFAULT NULL,
  `replayed_from_id` varchar(64) DEFAULT NULL,
  `signature_status` varchar(16) DEFAULT NULL,
  `selected_headers_json` json DEFAULT NULL,
  `raw_body` mediumtext,
  `response_status` int DEFAULT NULL,
  `response_body` text,
  `attempt_count` int DEFAULT NULL,
  `last_received_at` varchar(40) DEFAULT NULL,
  `triggered_at` varchar(40) NOT NULL,
  `completed_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_autopilot_runs_ap` (`autopilot_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_autopilot_triggers` (
  `id` varchar(64) NOT NULL,
  `autopilot_id` varchar(64) NOT NULL,
  `kind` varchar(16) NOT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT '1',
  `label` varchar(128) NOT NULL,
  `cron_expression` varchar(128) NOT NULL,
  `timezone` varchar(64) NOT NULL,
  `next_run_at` varchar(40) DEFAULT NULL,
  `last_planned_at` varchar(40) DEFAULT NULL,
  `webhook_token_hash` varchar(64) DEFAULT NULL,
  `webhook_token_hint` varchar(16) NOT NULL,
  `signing_secret` varchar(256) NOT NULL,
  `event_filters_json` json NOT NULL,
  `created_by` varchar(64) NOT NULL,
  `last_fired_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_autopilot_triggers_ap` (`autopilot_id`),
  KEY `idx_team_autopilot_triggers_token` (`webhook_token_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_autopilots` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `title` varchar(256) NOT NULL,
  `description` text NOT NULL,
  `assignee_type` varchar(16) NOT NULL,
  `assignee_id` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL,
  `execution_mode` varchar(16) NOT NULL,
  `issue_title_template` varchar(256) NOT NULL,
  `project_id` varchar(64) DEFAULT NULL,
  `pause_reason` varchar(64) DEFAULT NULL,
  `subscriber_ids_json` json NOT NULL,
  `collaborator_ids_json` json NOT NULL,
  `created_by` varchar(64) NOT NULL,
  `last_run_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_autopilots_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_blobs` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `project_id` varchar(64) DEFAULT NULL,
  `filename` varchar(512) NOT NULL,
  `content_type` varchar(256) NOT NULL,
  `size_bytes` bigint NOT NULL DEFAULT '0',
  `image_width` int DEFAULT NULL,
  `image_height` int DEFAULT NULL,
  `sha256` varchar(64) NOT NULL,
  `created_by_type` varchar(16) NOT NULL,
  `created_by_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_blobs_run` (`run_id`),
  KEY `idx_team_blobs_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_binding_tokens` (
  `token_hash` varchar(64) NOT NULL,
  `installation_id` varchar(64) NOT NULL,
  `external_user_id` varchar(128) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `expires_at` varchar(40) NOT NULL,
  `used_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`token_hash`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_chat_bindings` (
  `id` varchar(64) NOT NULL,
  `installation_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `external_chat_id` varchar(128) NOT NULL,
  `thread_id` varchar(128) NOT NULL,
  `chat_type` varchar(8) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `pending_fresh` tinyint(1) NOT NULL DEFAULT '0',
  `context_since` varchar(40) DEFAULT NULL,
  `context_start_message_id` varchar(128) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_channel_chat_binding` (`installation_id`,`external_chat_id`,`thread_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_group_presence` (
  `installation_id` varchar(64) NOT NULL,
  `conversation_id` varchar(128) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `title` varchar(256) NOT NULL,
  `last_active_at` varchar(40) DEFAULT NULL,
  `mention_count` int NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`installation_id`,`conversation_id`),
  KEY `idx_team_channel_group_activity` (`installation_id`,`last_active_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_inbound_audit` (
  `id` varchar(64) NOT NULL,
  `installation_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `message_id` varchar(128) NOT NULL,
  `external_user_id` varchar(128) NOT NULL,
  `reason` varchar(32) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_channel_audit_inst` (`installation_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_inbound_dedup` (
  `installation_id` varchar(64) NOT NULL,
  `message_id` varchar(128) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL,
  `claim_token` varchar(64) NOT NULL,
  `claimed_at` varchar(40) NOT NULL,
  PRIMARY KEY (`installation_id`,`message_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_installations` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `channel_type` varchar(16) NOT NULL,
  `app_id` varchar(128) NOT NULL,
  `config_json` json NOT NULL,
  `secrets_json` json NOT NULL,
  `bot_name` varchar(256) NOT NULL,
  `bot_identity_issue` varchar(64) NOT NULL,
  `installer_id` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  `revoked_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_channel_inst_app` (`channel_type`,`app_id`),
  KEY `idx_team_channel_inst_employee` (`employee_id`,`channel_type`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_issue_origins` (
  `issue_id` varchar(64) NOT NULL,
  `installation_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `external_chat_id` varchar(128) NOT NULL,
  `thread_id` varchar(128) NOT NULL,
  `chat_type` varchar(16) NOT NULL,
  `sender_id` varchar(128) NOT NULL,
  `sender_name` varchar(128) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`issue_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_run_deliveries` (
  `run_id` varchar(64) NOT NULL,
  `installation_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `external_chat_id` varchar(128) NOT NULL,
  `thread_id` varchar(128) NOT NULL,
  `reply_to` varchar(128) NOT NULL,
  `chat_type` varchar(16) NOT NULL,
  `sender_id` varchar(128) NOT NULL,
  `sender_name` varchar(128) NOT NULL,
  `quote` varchar(256) NOT NULL,
  `status` varchar(16) NOT NULL,
  `error` text,
  `created_at` varchar(40) NOT NULL,
  `sent_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_channel_user_bindings` (
  `installation_id` varchar(64) NOT NULL,
  `external_user_id` varchar(128) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`installation_id`,`external_user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_commands` (
  `id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `node_id` varchar(64) NOT NULL,
  `request_id` varchar(256) NOT NULL,
  `generation` varchar(64) NOT NULL,
  `revision` int NOT NULL,
  `type` varchar(32) NOT NULL,
  `body_json` json NOT NULL,
  `status` varchar(16) NOT NULL,
  `result_json` json DEFAULT NULL,
  `error` text,
  `created_at` varchar(40) NOT NULL,
  `completed_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_chat_commands_node` (`node_id`,`status`),
  UNIQUE KEY `uq_team_chat_command_request` (`chat_id`,`request_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_draft_restores` (
  `id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `content` text NOT NULL,
  `attachments_json` json DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_chat_draft_restores_chat` (`chat_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_event_batches` (
  `chat_id` varchar(64) NOT NULL,
  `first_seq` bigint NOT NULL,
  `last_seq` bigint NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `first_run_seq` int NOT NULL,
  `last_run_seq` int NOT NULL,
  `object_key` varchar(512) NOT NULL,
  `visible_output` tinyint(1) NOT NULL,
  `compacted` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`chat_id`,`first_seq`),
  KEY `idx_team_chat_batches_run` (`run_id`,`last_run_seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_event_trash` (
  `id` varchar(64) NOT NULL,
  `object_key` varchar(512) NOT NULL,
  `delete_after` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_chat_event_trash_due` (`delete_after`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_guidance` (
  `message_id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `author_id` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`message_id`),
  KEY `idx_team_chat_guidance_chat` (`chat_id`,`status`),
  KEY `idx_team_chat_guidance_due` (`status`,`updated_at`),
  KEY `idx_team_chat_guidance_run` (`run_id`,`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_interactions` (
  `id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `generation` varchar(64) NOT NULL,
  `request_key` varchar(512) NOT NULL,
  `request_id_json` json NOT NULL,
  `kind` varchar(64) NOT NULL,
  `request_json` json NOT NULL,
  `status` varchar(16) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_chat_interaction_request` (`run_id`,`request_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_messages` (
  `id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `role` varchar(16) NOT NULL,
  `content` text NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `failure_reason` varchar(64) DEFAULT NULL,
  `failure_dismissed_at` varchar(40) DEFAULT NULL,
  `elapsed_ms` bigint DEFAULT NULL,
  `quick_actions_json` json DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_chat_messages_chat` (`chat_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_pinned_employees` (
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `position` double NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`space_id`,`user_id`,`employee_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_submissions` (
  `chat_id` varchar(64) NOT NULL,
  `request_id` varchar(64) NOT NULL,
  `request_hash` varchar(64) NOT NULL,
  `message_id` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `queued` tinyint(1) NOT NULL,
  `message_json` json DEFAULT NULL,
  PRIMARY KEY (`chat_id`,`request_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chat_wakeups` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `chat_id` varchar(64) NOT NULL,
  `requester_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `source_run_id` varchar(64) NOT NULL,
  `source_message_id` varchar(64) DEFAULT NULL,
  `last_run_id` varchar(64) DEFAULT NULL,
  `generation` varchar(64) NOT NULL,
  `kind` varchar(16) NOT NULL,
  `status` varchar(16) NOT NULL,
  `title` varchar(120) NOT NULL,
  `instruction` text NOT NULL,
  `condition_json` json DEFAULT NULL,
  `expires_at` varchar(40) NOT NULL,
  `next_eval_at` varchar(40) NOT NULL,
  `interval_seconds` int DEFAULT NULL,
  `check_count` int NOT NULL DEFAULT '0',
  `end_reason` varchar(48) DEFAULT NULL,
  `last_note` varchar(500) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_chat_wakeups_chat` (`chat_id`,`status`),
  KEY `idx_team_chat_wakeups_due` (`status`,`next_eval_at`),
  KEY `idx_team_chat_wakeups_requester` (`space_id`,`requester_id`,`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_chats` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `title` varchar(256) NOT NULL,
  `project_id` varchar(64) DEFAULT NULL,
  `session_id` varchar(256) DEFAULT NULL,
  `generation` varchar(64) NOT NULL DEFAULT '',
  `revision` int NOT NULL DEFAULT '1',
  `high_watermark` bigint NOT NULL DEFAULT '0',
  `raw_migrated` tinyint(1) NOT NULL DEFAULT '0',
  `chat_temp_dir` varchar(1024) DEFAULT NULL,
  `resume_anchor_json` json DEFAULT NULL,
  `work_dir` varchar(1024) DEFAULT NULL,
  `status` varchar(16) NOT NULL,
  `pinned_at` varchar(40) DEFAULT NULL,
  `last_read_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_chats_user` (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_comments` (
  `id` varchar(64) NOT NULL,
  `issue_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `author_type` varchar(16) NOT NULL,
  `author_id` varchar(64) NOT NULL,
  `content` mediumtext NOT NULL,
  `type` varchar(32) NOT NULL,
  `parent_id` varchar(64) DEFAULT NULL,
  `thread_root_id` varchar(64) NOT NULL,
  `resolved_at` varchar(40) DEFAULT NULL,
  `resolved_by_type` varchar(16) DEFAULT NULL,
  `resolved_by_id` varchar(64) DEFAULT NULL,
  `conclusion_comment_id` varchar(64) DEFAULT NULL,
  `source_run_id` varchar(64) DEFAULT NULL,
  `quick_action_id` varchar(64) DEFAULT NULL,
  `suppressed_employee_ids_json` json NOT NULL,
  `details_json` json DEFAULT NULL,
  `revision` bigint NOT NULL DEFAULT '1',
  `deleted_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_comments_issue` (`issue_id`,`created_at`),
  KEY `idx_team_comments_parent` (`parent_id`),
  KEY `idx_team_comments_space` (`space_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_employee_draft_sessions` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `engine` varchar(16) NOT NULL,
  `messages_json` json NOT NULL,
  `draft_json` json NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_employee_draft_sessions_user` (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_employee_mcp_servers` (
  `employee_id` varchar(64) NOT NULL,
  `server_id` varchar(64) NOT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`employee_id`,`server_id`),
  KEY `idx_team_employee_mcp_servers_server` (`server_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_employee_revisions` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `actor_type` varchar(16) NOT NULL,
  `actor_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `action` varchar(32) NOT NULL,
  `field` varchar(64) NOT NULL,
  `old_json` json DEFAULT NULL,
  `new_json` json DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_employee_revisions_emp` (`employee_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_employee_skills` (
  `employee_id` varchar(64) NOT NULL,
  `skill_id` varchar(64) NOT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`employee_id`,`skill_id`),
  KEY `idx_team_employee_skills_skill` (`skill_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_employees` (
  `user_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `owner_id` varchar(64) NOT NULL,
  `number` int NOT NULL DEFAULT '0',
  `name` varchar(128) NOT NULL,
  `avatar` text NOT NULL,
  `description` text NOT NULL,
  `instructions` text NOT NULL,
  `starters_json` json NOT NULL,
  `engine` varchar(16) NOT NULL,
  `model` varchar(256) NOT NULL,
  `effort` varchar(32) NOT NULL,
  `access` varchar(16) NOT NULL,
  `access_members_json` json NOT NULL,
  `memory_enabled` tinyint(1) NOT NULL DEFAULT '1',
  `ssh_enabled` tinyint(1) NOT NULL DEFAULT '1',
  `docs_enabled` tinyint(1) NOT NULL DEFAULT '1',
  `max_concurrent` int NOT NULL DEFAULT '6',
  `allow_manage_employees` tinyint(1) NOT NULL DEFAULT '0',
  `custom_env_json` json NOT NULL,
  `mcp_config_json` json NOT NULL,
  `disabled_runtime_skills_json` json NOT NULL,
  `system_key` varchar(32) DEFAULT NULL,
  `archived_at` varchar(40) DEFAULT NULL,
  `archived_by` varchar(64) DEFAULT NULL,
  `deleted_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`user_id`),
  KEY `idx_team_employees_owner` (`owner_id`),
  KEY `idx_team_employees_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_goal_iterations` (
  `id` varchar(64) NOT NULL,
  `goal_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `seq` int NOT NULL,
  `role` varchar(16) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `reasons_json` json NOT NULL,
  `phase` varchar(16) NOT NULL,
  `submission` text NOT NULL,
  `evaluation_run_id` varchar(64) DEFAULT NULL,
  `verdict_json` json DEFAULT NULL,
  `passed` int DEFAULT NULL,
  `total` int DEFAULT NULL,
  `progress` tinyint(1) DEFAULT NULL,
  `ladder_level` int NOT NULL DEFAULT '0',
  `ledger_missing` tinyint(1) NOT NULL DEFAULT '0',
  `next_json` json DEFAULT NULL,
  `tokens` bigint NOT NULL DEFAULT '0',
  `started_at` varchar(40) NOT NULL,
  `finished_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_goal_iterations_goal` (`goal_id`,`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_goal_ledger` (
  `id` varchar(64) NOT NULL,
  `goal_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `kind` varchar(16) NOT NULL,
  `title` varchar(512) NOT NULL,
  `detail` text NOT NULL,
  `status` varchar(16) NOT NULL,
  `parent_id` varchar(64) DEFAULT NULL,
  `position` double NOT NULL DEFAULT '0',
  `iteration_id` varchar(64) DEFAULT NULL,
  `author_type` varchar(16) NOT NULL,
  `author_id` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_goal_ledger_goal` (`goal_id`,`kind`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_goal_updates` (
  `id` varchar(64) NOT NULL,
  `goal_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `kind` varchar(16) NOT NULL,
  `author_type` varchar(16) NOT NULL,
  `author_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `content` text NOT NULL,
  `event` varchar(32) NOT NULL,
  `details_json` json DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_goal_updates_goal` (`goal_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_goals` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `title` varchar(512) NOT NULL,
  `description` text NOT NULL,
  `scope` text NOT NULL,
  `constraints` text NOT NULL,
  `done_when` text NOT NULL,
  `stop_if` text NOT NULL,
  `status` varchar(16) NOT NULL,
  `owner_type` varchar(16) NOT NULL,
  `owner_id` varchar(64) NOT NULL,
  `proposer_id` varchar(64) NOT NULL,
  `created_by_type` varchar(16) NOT NULL,
  `created_by_id` varchar(64) NOT NULL,
  `due_date` varchar(10) DEFAULT NULL,
  `stall_threshold` int NOT NULL DEFAULT '3',
  `ladder_level` int NOT NULL DEFAULT '0',
  `no_progress` int NOT NULL DEFAULT '0',
  `best_passed` int NOT NULL DEFAULT '0',
  `evaluation_streak` int NOT NULL DEFAULT '0',
  `next_iteration_at` varchar(40) DEFAULT NULL,
  `pending_reasons_json` json NOT NULL,
  `wait_json` json DEFAULT NULL,
  `last_digest_at` varchar(40) DEFAULT NULL,
  `budget_warned_at` varchar(40) DEFAULT NULL,
  `achieved_at` varchar(40) DEFAULT NULL,
  `cancelled_at` varchar(40) DEFAULT NULL,
  `cancelled_by` varchar(64) DEFAULT NULL,
  `revision` bigint NOT NULL DEFAULT '1',
  `token_budget` bigint DEFAULT NULL,
  `paused_at` varchar(40) DEFAULT NULL,
  `pause_reason` varchar(32) DEFAULT NULL,
  `pause_detail_json` json DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_goals_loop` (`status`,`next_iteration_at`),
  KEY `idx_team_goals_space` (`space_id`,`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_inbox` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `recipient_id` varchar(64) NOT NULL,
  `type` varchar(32) NOT NULL,
  `severity` varchar(16) NOT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `title` varchar(512) NOT NULL,
  `body` text NOT NULL,
  `actor_type` varchar(16) DEFAULT NULL,
  `actor_id` varchar(64) DEFAULT NULL,
  `details_json` json NOT NULL,
  `read` tinyint(1) NOT NULL DEFAULT '0',
  `archived` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_inbox_group` (`recipient_id`,`space_id`,`issue_id`,`created_at`),
  KEY `idx_team_inbox_issue` (`issue_id`),
  KEY `idx_team_inbox_recipient` (`recipient_id`,`archived`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_inbox_snoozes` (
  `issue_id` varchar(64) NOT NULL,
  `recipient_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `until` varchar(40) NOT NULL,
  `snoozed_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`issue_id`,`recipient_id`),
  KEY `idx_team_inbox_snoozes_until` (`until`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_issue_labels` (
  `issue_id` varchar(64) NOT NULL,
  `label_id` varchar(64) NOT NULL,
  PRIMARY KEY (`issue_id`,`label_id`),
  KEY `idx_team_issue_labels_label` (`label_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_issue_pull_requests` (
  `issue_id` varchar(64) NOT NULL,
  `pull_request_id` varchar(64) NOT NULL,
  `linked_by_type` varchar(16) NOT NULL,
  `linked_by_id` varchar(64) NOT NULL,
  `close_intent` tinyint(1) NOT NULL DEFAULT '0',
  `excluded` tinyint(1) NOT NULL DEFAULT '0',
  `linked_at` varchar(40) NOT NULL,
  PRIMARY KEY (`issue_id`,`pull_request_id`),
  KEY `idx_team_issue_prs_pr` (`pull_request_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_issue_source_contexts` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `origin_run_id` varchar(64) DEFAULT NULL,
  `source_issue_id` varchar(64) NOT NULL,
  `anchor_comment_id` varchar(64) NOT NULL,
  `captured_by_user_id` varchar(64) NOT NULL,
  `snapshot_version` int NOT NULL DEFAULT '1',
  `snapshot_json` json NOT NULL,
  `capture_digest` varchar(64) NOT NULL,
  `state` varchar(16) NOT NULL,
  `captured_at` varchar(40) NOT NULL,
  `attached_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_isc_issue` (`issue_id`),
  KEY `idx_team_isc_origin_run` (`origin_run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_issue_unread` (
  `user_id` varchar(64) NOT NULL,
  `issue_id` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  PRIMARY KEY (`user_id`,`issue_id`),
  KEY `idx_team_issue_unread_issue` (`issue_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_issue_views` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `shared` tinyint(1) NOT NULL DEFAULT '0',
  `config_json` json NOT NULL,
  `position` double NOT NULL DEFAULT '0',
  `revision` int NOT NULL DEFAULT '1',
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_issue_views_space` (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_issues` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `number` int NOT NULL,
  `title` varchar(512) NOT NULL,
  `description` text NOT NULL,
  `status` varchar(32) NOT NULL,
  `priority` varchar(16) NOT NULL,
  `assignee_type` varchar(16) DEFAULT NULL,
  `assignee_id` varchar(64) DEFAULT NULL,
  `creator_type` varchar(16) NOT NULL,
  `creator_id` varchar(64) NOT NULL,
  `requester_user_id` varchar(64) DEFAULT NULL,
  `parent_id` varchar(64) DEFAULT NULL,
  `stage` int DEFAULT NULL,
  `project_id` varchar(64) DEFAULT NULL,
  `position` double NOT NULL DEFAULT '0',
  `start_date` varchar(10) DEFAULT NULL,
  `due_date` varchar(10) DEFAULT NULL,
  `properties_json` json NOT NULL,
  `metadata_json` json NOT NULL,
  `origin_type` varchar(16) DEFAULT NULL,
  `origin_id` varchar(64) DEFAULT NULL,
  `revision` bigint NOT NULL DEFAULT '1',
  `duplicate_of_issue_id` varchar(64) DEFAULT NULL,
  `goal_id` varchar(64) DEFAULT NULL,
  `unblock_json` json DEFAULT NULL,
  `pr_auto_complete_disabled` tinyint(1) NOT NULL DEFAULT '0',
  `archived_at` varchar(40) DEFAULT NULL,
  `first_executed_at` varchar(40) DEFAULT NULL,
  `last_activity_at` varchar(40) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_issues_assignee` (`assignee_type`,`assignee_id`),
  KEY `idx_team_issues_goal` (`goal_id`),
  KEY `idx_team_issues_member_creator` (`space_id`,`creator_type`,`creator_id`),
  KEY `idx_team_issues_parent` (`parent_id`),
  KEY `idx_team_issues_project` (`project_id`),
  KEY `idx_team_issues_requester` (`space_id`,`requester_user_id`),
  UNIQUE KEY `uq_team_issues_number` (`space_id`,`number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_labels` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `resource_type` varchar(16) NOT NULL DEFAULT 'issue',
  `name` varchar(64) NOT NULL,
  `color` varchar(16) NOT NULL,
  `description` varchar(256) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_labels_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_mcp_servers` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `config_json` json NOT NULL,
  `created_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_mcp_servers_name` (`space_id`,`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_members` (
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `role` varchar(16) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `pinned_at` varchar(40) DEFAULT NULL,
  PRIMARY KEY (`space_id`,`user_id`),
  KEY `idx_team_members_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_merge_requests` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `goal_id` varchar(64) DEFAULT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `project_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `connection_id` varchar(64) NOT NULL,
  `repo` varchar(512) NOT NULL,
  `source_branch` varchar(256) NOT NULL,
  `target_branch` varchar(256) NOT NULL,
  `title` varchar(512) NOT NULL,
  `description` text NOT NULL,
  `mr_iid` int DEFAULT NULL,
  `mr_url` varchar(2048) NOT NULL,
  `state` varchar(16) NOT NULL,
  `review_run_id` varchar(64) DEFAULT NULL,
  `reviewed_sha` varchar(64) NOT NULL DEFAULT '',
  `error` text NOT NULL,
  `reason` text NOT NULL,
  `decided_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_merge_requests_goal` (`goal_id`),
  KEY `idx_team_merge_requests_issue` (`issue_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_notification_prefs` (
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `prefs_json` json NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_pins` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `item_type` varchar(16) NOT NULL,
  `item_id` varchar(64) NOT NULL,
  `position` double NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_pins` (`space_id`,`user_id`,`item_type`,`item_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_project_file_versions` (
  `id` varchar(64) NOT NULL,
  `resource_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `path` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `action` varchar(16) NOT NULL,
  `sha256` varchar(64) NOT NULL,
  `size_bytes` bigint NOT NULL DEFAULT '0',
  `object_key` varchar(256) NOT NULL,
  `actor_type` varchar(16) NOT NULL,
  `actor_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_project_file_versions_created` (`created_at`),
  KEY `idx_team_project_file_versions_path` (`resource_id`,`path`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_project_files` (
  `id` varchar(64) NOT NULL,
  `resource_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `path` varchar(512) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
  `kind` varchar(8) NOT NULL,
  `sha256` varchar(64) NOT NULL,
  `size_bytes` bigint NOT NULL DEFAULT '0',
  `object_key` varchar(256) NOT NULL,
  `conflict_of` varchar(512) NOT NULL,
  `updated_by_type` varchar(16) NOT NULL,
  `updated_by_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_project_files_space` (`space_id`),
  UNIQUE KEY `uq_team_project_files_path` (`resource_id`,`path`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_project_members` (
  `project_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `added_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`project_id`,`user_id`),
  KEY `idx_team_project_members_user` (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_project_preferences` (
  `space_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `config_json` json NOT NULL,
  PRIMARY KEY (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_project_resources` (
  `id` varchar(64) NOT NULL,
  `project_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `kind` varchar(16) NOT NULL,
  `ref_json` json NOT NULL,
  `secret` text,
  `label` varchar(256) NOT NULL,
  `position` int NOT NULL DEFAULT '0',
  `created_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_project_resources_project` (`project_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_project_subscribers` (
  `project_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`project_id`,`user_id`),
  KEY `idx_team_project_subscribers_member` (`space_id`,`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_projects` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `title` varchar(256) NOT NULL,
  `description` text NOT NULL,
  `icon` varchar(256) NOT NULL,
  `status` varchar(16) NOT NULL,
  `priority` varchar(16) NOT NULL,
  `lead_type` varchar(16) DEFAULT NULL,
  `lead_id` varchar(64) DEFAULT NULL,
  `start_date` varchar(10) DEFAULT NULL,
  `due_date` varchar(10) DEFAULT NULL,
  `workflow_id` varchar(64) DEFAULT NULL,
  `visibility` varchar(16) NOT NULL DEFAULT 'workspace',
  `archived_at` varchar(40) DEFAULT NULL,
  `created_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_projects_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_properties` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `name` varchar(64) NOT NULL,
  `type` varchar(16) NOT NULL,
  `description` varchar(256) NOT NULL,
  `config_json` json NOT NULL,
  `position` double NOT NULL DEFAULT '0',
  `archived_at` varchar(40) DEFAULT NULL,
  `deleted_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_properties_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_pull_requests` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `connection_id` varchar(64) NOT NULL,
  `repo` varchar(512) NOT NULL,
  `number` int NOT NULL,
  `title` varchar(1024) NOT NULL,
  `body` text NOT NULL,
  `state` varchar(16) NOT NULL,
  `html_url` varchar(2048) NOT NULL,
  `branch` varchar(512) NOT NULL,
  `head_sha` varchar(64) NOT NULL,
  `author_login` varchar(256) NOT NULL,
  `ci_state` varchar(16) NOT NULL,
  `ci_url` varchar(2048) NOT NULL,
  `ci_sha` varchar(64) NOT NULL,
  `ci_updated_at` varchar(40) DEFAULT NULL,
  `conflicted` tinyint(1) NOT NULL DEFAULT '0',
  `conflict_sha` varchar(64) DEFAULT NULL,
  `conflict_checked_at` varchar(40) DEFAULT NULL,
  `changes_count` varchar(16) NOT NULL DEFAULT '',
  `merge_status` varchar(32) NOT NULL DEFAULT '',
  `merged_at` varchar(40) DEFAULT NULL,
  `pr_updated_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_pull_requests` (`connection_id`,`repo`,`number`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_quick_actions` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `name` varchar(32) NOT NULL,
  `description` varchar(200) NOT NULL,
  `target_type` varchar(16) NOT NULL,
  `target_id` varchar(64) DEFAULT NULL,
  `prompt` text NOT NULL,
  `visibility` varchar(16) NOT NULL,
  `status` varchar(16) NOT NULL,
  `use_count` bigint NOT NULL DEFAULT '0',
  `last_used_at` varchar(40) DEFAULT NULL,
  `created_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_quick_actions_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_reactions` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `target_type` varchar(16) NOT NULL,
  `target_id` varchar(64) NOT NULL,
  `actor_type` varchar(16) NOT NULL,
  `actor_id` varchar(64) NOT NULL,
  `emoji` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_reactions_target` (`target_type`,`target_id`),
  UNIQUE KEY `uq_team_reactions` (`target_type`,`target_id`,`actor_type`,`actor_id`,`emoji`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_run_messages` (
  `run_id` varchar(64) NOT NULL,
  `seq` int NOT NULL,
  `type` varchar(32) NOT NULL,
  `tool` varchar(256) NOT NULL,
  `call_id` varchar(256) NOT NULL,
  `content` text NOT NULL,
  `input_json` json DEFAULT NULL,
  `output` text NOT NULL,
  `output_truncated` tinyint(1) NOT NULL DEFAULT '0',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`run_id`,`seq`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_run_supplements` (
  `id` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `comment_id` varchar(64) NOT NULL,
  `author_id` varchar(64) NOT NULL,
  `author_name` varchar(256) NOT NULL,
  `content` text NOT NULL,
  `status` varchar(16) NOT NULL,
  `failure_reason` varchar(64) DEFAULT NULL,
  `attempt_count` int NOT NULL DEFAULT '0',
  `delivered_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_run_supplements_run` (`run_id`,`status`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_run_tokens` (
  `token_hash` varchar(64) NOT NULL,
  `run_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `expires_at` varchar(40) NOT NULL,
  `revoked_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`token_hash`),
  KEY `idx_team_run_tokens_run` (`run_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_runs` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) NOT NULL,
  `kind` varchar(16) NOT NULL,
  `issue_id` varchar(64) DEFAULT NULL,
  `chat_id` varchar(64) DEFAULT NULL,
  `autopilot_run_id` varchar(64) DEFAULT NULL,
  `status` varchar(32) NOT NULL,
  `goal_id` varchar(64) DEFAULT NULL,
  `handoff_source_run_id` varchar(64) DEFAULT NULL,
  `delegated_from_run_id` varchar(64) DEFAULT NULL,
  `skill_versions_json` json NOT NULL,
  `priority` int NOT NULL DEFAULT '0',
  `trigger_source` varchar(32) NOT NULL,
  `trigger_comment_id` varchar(64) DEFAULT NULL,
  `coalesced_comment_ids_json` json NOT NULL,
  `delivered_comment_ids_json` json NOT NULL,
  `comment_thread_id` varchar(64) NOT NULL,
  `trigger_summary` varchar(512) NOT NULL,
  `handoff_note` text NOT NULL,
  `context_json` json NOT NULL,
  `is_leader` tinyint(1) NOT NULL DEFAULT '0',
  `squad_id` varchar(64) DEFAULT NULL,
  `originator_user_id` varchar(64) DEFAULT NULL,
  `attempt` int NOT NULL DEFAULT '1',
  `max_attempts` int NOT NULL DEFAULT '2',
  `parent_run_id` varchar(64) DEFAULT NULL,
  `retry_of_run_id` varchar(64) DEFAULT NULL,
  `rerun_of_run_id` varchar(64) DEFAULT NULL,
  `force_fresh_session` tinyint(1) NOT NULL DEFAULT '0',
  `engine` varchar(16) NOT NULL,
  `model` varchar(256) NOT NULL,
  `node_id` varchar(64) DEFAULT NULL,
  `node_session_id` varchar(64) DEFAULT NULL,
  `session_id` varchar(256) DEFAULT NULL,
  `retired_session_id` varchar(256) DEFAULT NULL,
  `work_dir` varchar(1024) DEFAULT NULL,
  `branch_name` varchar(256) DEFAULT NULL,
  `changed_files_json` json DEFAULT NULL,
  `push_json` json DEFAULT NULL,
  `sync_json` json DEFAULT NULL,
  `lock_key` varchar(256) DEFAULT NULL,
  `wait_reason` varchar(256) DEFAULT NULL,
  `workflow_step` varchar(32) DEFAULT NULL,
  `issue_snapshot_json` json NOT NULL,
  `result_output` text NOT NULL,
  `failure_reason` varchar(64) DEFAULT NULL,
  `error` text,
  `cancelled_by_type` varchar(16) DEFAULT NULL,
  `cancelled_by_id` varchar(64) DEFAULT NULL,
  `input_tokens` bigint NOT NULL DEFAULT '0',
  `output_tokens` bigint NOT NULL DEFAULT '0',
  `cache_read_tokens` bigint NOT NULL DEFAULT '0',
  `cache_creation_tokens` bigint NOT NULL DEFAULT '0',
  `fire_at` varchar(40) DEFAULT NULL,
  `dispatched_at` varchar(40) DEFAULT NULL,
  `started_at` varchar(40) DEFAULT NULL,
  `completed_at` varchar(40) DEFAULT NULL,
  `last_seen_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_runs_chat` (`chat_id`),
  KEY `idx_team_runs_delegated` (`delegated_from_run_id`),
  KEY `idx_team_runs_employee_status` (`employee_id`,`status`),
  KEY `idx_team_runs_goal` (`goal_id`),
  KEY `idx_team_runs_handoff` (`handoff_source_run_id`),
  KEY `idx_team_runs_issue` (`issue_id`,`created_at`),
  KEY `idx_team_runs_space_completed` (`space_id`,`completed_at`),
  KEY `idx_team_runs_space_created` (`space_id`,`created_at`),
  KEY `idx_team_runs_status` (`status`,`node_id`),
  KEY `idx_team_runs_thread` (`comment_thread_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_share_links` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `code` varchar(64) NOT NULL,
  `created_by` varchar(64) NOT NULL,
  `role` varchar(16) NOT NULL,
  `expires_at` varchar(40) DEFAULT NULL,
  `use_count` int NOT NULL DEFAULT '0',
  `is_active` tinyint(1) NOT NULL DEFAULT '1',
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_share_links_space` (`space_id`),
  UNIQUE KEY `uq_team_share_links_code` (`code`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_skill_files` (
  `id` varchar(64) NOT NULL,
  `skill_id` varchar(64) NOT NULL,
  `path` varchar(512) NOT NULL,
  `content` mediumtext NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_skill_files` (`skill_id`,`path`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_skill_labels` (
  `skill_id` varchar(64) NOT NULL,
  `label_id` varchar(64) NOT NULL,
  PRIMARY KEY (`skill_id`,`label_id`),
  KEY `idx_team_skill_labels_label` (`label_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_skill_versions` (
  `id` varchar(64) NOT NULL,
  `skill_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `version` int NOT NULL,
  `name` varchar(128) NOT NULL,
  `description` text NOT NULL,
  `content` mediumtext NOT NULL,
  `files_json` json NOT NULL,
  `config_json` json NOT NULL,
  `created_by_type` varchar(16) NOT NULL,
  `created_by_id` varchar(64) NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `restored_from_version` int DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_skill_versions` (`skill_id`,`version`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_skills` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `description` text NOT NULL,
  `content` mediumtext NOT NULL,
  `config_json` json NOT NULL,
  `version` int NOT NULL DEFAULT '1',
  `created_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_skills_name` (`space_id`,`name`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_solo_tokens` (
  `token_hash` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `session_id` varchar(128) NOT NULL,
  `expires_at` varchar(40) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`token_hash`),
  UNIQUE KEY `uq_team_solo_tokens_session` (`user_id`,`session_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_spaces` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `slug` varchar(64) NOT NULL,
  `description` text NOT NULL,
  `context` text NOT NULL,
  `icon` varchar(256) NOT NULL,
  `issue_prefix` varchar(16) NOT NULL,
  `issue_counter` int NOT NULL DEFAULT '0',
  `employee_counter` int NOT NULL DEFAULT '0',
  `settings_json` json NOT NULL,
  `created_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_spaces_slug` (`slug`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_squad_members` (
  `squad_id` varchar(64) NOT NULL,
  `member_type` varchar(16) NOT NULL,
  `member_id` varchar(64) NOT NULL,
  `role` varchar(256) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`squad_id`,`member_type`,`member_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_squads` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `description` text NOT NULL,
  `leader_id` varchar(64) NOT NULL,
  `instructions` text NOT NULL,
  `avatar` text NOT NULL,
  `creator_id` varchar(64) NOT NULL,
  `archived_at` varchar(40) DEFAULT NULL,
  `archived_by` varchar(64) DEFAULT NULL,
  `deleted_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_squads_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_statuses` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `key` varchar(32) NOT NULL,
  `name` varchar(64) NOT NULL,
  `description` varchar(256) NOT NULL,
  `category` varchar(16) NOT NULL,
  `color` varchar(16) NOT NULL,
  `icon` varchar(64) NOT NULL,
  `is_system` tinyint(1) NOT NULL DEFAULT '0',
  `position` double NOT NULL DEFAULT '0',
  `archived_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_team_statuses_key` (`space_id`,`key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_subscribers` (
  `issue_id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `reason` varchar(16) NOT NULL,
  `unsubscribed_at` varchar(40) DEFAULT NULL,
  `opt_out_scope` varchar(16) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`issue_id`,`user_id`),
  KEY `idx_team_subscribers_user` (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_template_installs` (
  `id` varchar(64) NOT NULL,
  `template_id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `installed_by` varchar(64) NOT NULL,
  `template_version` int NOT NULL DEFAULT '1',
  `created_json` json NOT NULL,
  `status` varchar(16) NOT NULL DEFAULT 'installed',
  `undone_at` varchar(40) DEFAULT NULL,
  `undone_by` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_template_installs_tpl` (`template_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_templates` (
  `id` varchar(64) NOT NULL,
  `name` varchar(128) NOT NULL,
  `description` text NOT NULL,
  `source_space_id` varchar(64) NOT NULL,
  `published_by` varchar(64) NOT NULL,
  `status` varchar(16) NOT NULL,
  `content_json` json NOT NULL,
  `summary_json` json NOT NULL,
  `install_count` int NOT NULL DEFAULT '0',
  `version` int NOT NULL DEFAULT '1',
  `source_ids_json` json DEFAULT NULL,
  `withdrawn_at` varchar(40) DEFAULT NULL,
  `withdrawn_by` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_templates_status` (`status`,`updated_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_user_profiles` (
  `user_id` varchar(64) NOT NULL,
  `profile_description` text NOT NULL,
  `timezone` varchar(64) NOT NULL,
  `onboarded_at` varchar(40) DEFAULT NULL,
  `solo_team_tools` tinyint(1) NOT NULL DEFAULT '1',
  `solo_quota_auto_resume` tinyint(1) NOT NULL DEFAULT '1',
  `team_quota_auto_retry` tinyint(1) NOT NULL DEFAULT '1',
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`user_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_vcs_connections` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `provider` varchar(16) NOT NULL,
  `instance_url` varchar(1024) NOT NULL,
  `account_login` varchar(256) NOT NULL,
  `access_token` text NOT NULL,
  `webhook_secret_hash` varchar(64) NOT NULL,
  `repo_namespace` varchar(512) NOT NULL,
  `connected_by` varchar(64) NOT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_vcs_connections_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_wakeup_receipts` (
  `id` varchar(64) NOT NULL,
  `wakeup_id` varchar(64) NOT NULL,
  `revision` bigint NOT NULL,
  `event_type` varchar(64) NOT NULL,
  `coalesced_count` int NOT NULL DEFAULT '1',
  `payload_json` json NOT NULL,
  `run_id` varchar(64) DEFAULT NULL,
  `processed_at` varchar(40) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_wakeup_receipts_pending` (`wakeup_id`,`processed_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_wakeups` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `issue_id` varchar(64) NOT NULL,
  `employee_id` varchar(64) DEFAULT NULL,
  `created_by` varchar(64) DEFAULT NULL,
  `source_run_id` varchar(64) DEFAULT NULL,
  `parent_comment_id` varchar(64) DEFAULT NULL,
  `instruction` text NOT NULL,
  `kind` varchar(16) NOT NULL,
  `mode` varchar(16) NOT NULL,
  `event_types_json` json NOT NULL,
  `filter_actor_type` varchar(16) DEFAULT NULL,
  `filter_actor_id` varchar(64) DEFAULT NULL,
  `filter_employee_id` varchar(64) DEFAULT NULL,
  `filter_run_id` varchar(64) DEFAULT NULL,
  `interval_seconds` bigint DEFAULT NULL,
  `cron_expression` varchar(128) DEFAULT NULL,
  `timezone` varchar(64) NOT NULL,
  `next_fire_at` varchar(40) DEFAULT NULL,
  `condition_json` json DEFAULT NULL,
  `condition_state` varchar(256) NOT NULL,
  `enabled` tinyint(1) NOT NULL DEFAULT '1',
  `disabled_at` varchar(40) DEFAULT NULL,
  `expires_at` varchar(40) DEFAULT NULL,
  `expiry_seconds` bigint DEFAULT NULL,
  `on_timeout` varchar(8) DEFAULT NULL,
  `timed_out_at` varchar(40) DEFAULT NULL,
  `system_rule` varchar(32) DEFAULT NULL,
  `max_fires` int DEFAULT NULL,
  `fire_count` int NOT NULL DEFAULT '0',
  `paused_reason` varchar(16) DEFAULT NULL,
  `revision` bigint NOT NULL DEFAULT '1',
  `last_run_id` varchar(64) DEFAULT NULL,
  `last_error` text,
  `last_checkin_note` varchar(512) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_wakeups_due` (`enabled`,`next_fire_at`),
  KEY `idx_team_wakeups_issue` (`issue_id`),
  KEY `idx_team_wakeups_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `team_workflows` (
  `id` varchar(64) NOT NULL,
  `space_id` varchar(64) NOT NULL,
  `name` varchar(64) NOT NULL,
  `description` varchar(256) NOT NULL,
  `initial_status_key` varchar(32) NOT NULL,
  `steps_json` json NOT NULL,
  `is_default` tinyint(1) NOT NULL DEFAULT '0',
  `owner_id` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_team_workflows_space` (`space_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `token_quota_resets` (
  `id` varchar(64) NOT NULL,
  `user_id` varchar(64) NOT NULL,
  `username` varchar(128) NOT NULL,
  `node_id` varchar(64) NOT NULL,
  `used_before` bigint NOT NULL,
  `limit_tokens` bigint DEFAULT NULL,
  `window_start` varchar(40) DEFAULT NULL,
  `resets_at` bigint DEFAULT NULL,
  `client_ip` varchar(64) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_token_quota_resets_created` (`created_at`),
  KEY `idx_token_quota_resets_user` (`user_id`,`created_at`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `user_node_assignments` (
  `user_id` varchar(64) NOT NULL,
  `node_id` varchar(64) NOT NULL,
  `revision` bigint NOT NULL DEFAULT '1',
  `assigned_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`user_id`),
  KEY `idx_control_assignments_node` (`node_id`),
  CONSTRAINT `fk_control_assignment_node` FOREIGN KEY (`node_id`) REFERENCES `nodes` (`id`),
  CONSTRAINT `fk_control_assignment_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
/*!40101 SET @saved_cs_client     = @@character_set_client */;
/*!50503 SET character_set_client = utf8mb4 */;
CREATE TABLE `users` (
  `id` varchar(64) NOT NULL,
  `username` varchar(128) NOT NULL,
  `display_name` varchar(256) NOT NULL,
  `password_hash` varchar(256) NOT NULL,
  `active` tinyint(1) NOT NULL DEFAULT '1',
  `lifecycle` varchar(32) NOT NULL DEFAULT 'active',
  `kind` varchar(16) NOT NULL DEFAULT 'human',
  `avatar` mediumtext,
  `model_group_id` varchar(64) DEFAULT NULL,
  `session_epoch` bigint NOT NULL DEFAULT '1',
  `last_login_at` varchar(40) DEFAULT NULL,
  `ldap_username` varchar(128) DEFAULT NULL,
  `created_at` varchar(40) NOT NULL,
  `updated_at` varchar(40) NOT NULL,
  PRIMARY KEY (`id`),
  KEY `idx_control_users_model_group` (`model_group_id`),
  UNIQUE KEY `uq_control_users_ldap_username` (`ldap_username`),
  UNIQUE KEY `uq_control_users_username` (`username`),
  CONSTRAINT `fk_control_users_model_group` FOREIGN KEY (`model_group_id`) REFERENCES `model_groups` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
/*!40101 SET character_set_client = @saved_cs_client */;
