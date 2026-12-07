DROP INDEX `trip_drafts_user_client_idx`;--> statement-breakpoint
ALTER TABLE `trips` ADD `client_id` text;