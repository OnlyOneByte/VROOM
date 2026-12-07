CREATE TABLE `community_collector` (
	`id` integer PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`private_key` text NOT NULL,
	`key_id` text NOT NULL,
	`last_created` integer DEFAULT 0 NOT NULL,
	`registered_at` integer,
	`next_upload_at` integer,
	`last_upload_at` integer,
	`last_upload_status` text,
	`stats_etag` text,
	`stats_body` text,
	`stats_fetched_at` integer
);
--> statement-breakpoint
ALTER TABLE `server_settings` ADD `community_collector_enabled` integer;--> statement-breakpoint
ALTER TABLE `server_settings` ADD `community_collector_url` text;