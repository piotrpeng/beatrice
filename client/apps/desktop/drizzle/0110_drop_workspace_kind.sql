DROP INDEX `idx_sessions_workspace_kind`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `workspace_kind`;--> statement-breakpoint
ALTER TABLE `schedules` DROP COLUMN `workspace_kind`;