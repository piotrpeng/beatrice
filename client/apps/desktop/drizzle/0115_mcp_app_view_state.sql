CREATE TABLE `mcp_app_view_states` (
	`message_id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`server_id` text NOT NULL,
	`server_revision` text NOT NULL,
	`resource_uri` text NOT NULL,
	`tool_name` text NOT NULL,
	`state_json` text NOT NULL,
	`byte_length` integer NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_mcp_app_view_states_session` ON `mcp_app_view_states` (`session_id`);
--> statement-breakpoint
CREATE TRIGGER `mcp_app_view_state_delete_message`
AFTER UPDATE OF role ON messages
WHEN NEW.role = 'message_tombstone'
BEGIN
  DELETE FROM mcp_app_view_states WHERE message_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER `mcp_app_view_state_delete_session`
AFTER UPDATE OF status ON sessions
WHEN NEW.status = 'deleted'
BEGIN
  DELETE FROM mcp_app_view_states WHERE session_id = NEW.id;
END;
