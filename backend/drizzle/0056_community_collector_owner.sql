ALTER TABLE `community_collector` ADD `added_by` text REFERENCES users(id) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `community_collector` ADD `register_failures` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `community_collector` ADD `queued_at` integer;--> statement-breakpoint
ALTER TABLE `community_collector` ADD `last_attempt_at` integer;--> statement-breakpoint
ALTER TABLE `server_settings` ADD `community_collector_url_by` text REFERENCES users(id) ON UPDATE no action ON DELETE set null;