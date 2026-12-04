CREATE TABLE `workspace_terminal_tabs` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_key` text NOT NULL,
	`position` integer NOT NULL,
	`is_active` integer DEFAULT false NOT NULL,
	`state` text DEFAULT '{}' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `workspace_terminal_tabs_workspace_idx` ON `workspace_terminal_tabs` (`workspace_key`,`position`);