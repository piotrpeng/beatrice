ALTER TABLE `sessions` ADD `hidden_at` integer;
ALTER TABLE `sessions` ADD `notifications_muted` integer DEFAULT false NOT NULL;
