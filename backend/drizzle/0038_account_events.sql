CREATE TABLE `account_events` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`kind` text NOT NULL,
	`occurred_at` integer NOT NULL,
	`device` text,
	`network` text,
	`sign_in_method` text,
	`count` integer,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_events_user_time_idx` ON `account_events` (`user_id`,`occurred_at`);--> statement-breakpoint
ALTER TABLE `sessions` ADD `installed_app` integer DEFAULT false NOT NULL;