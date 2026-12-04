CREATE TABLE `session_manual_pr_refs` (
	`session_id` text NOT NULL,
	`identity` text NOT NULL,
	`url` text NOT NULL,
	`added_at` integer NOT NULL,
	PRIMARY KEY(`session_id`, `identity`),
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE cascade
);
