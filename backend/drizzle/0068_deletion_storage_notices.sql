CREATE TABLE `deletion_storage_notices` (
	`id` text PRIMARY KEY NOT NULL,
	`recipient_id` text NOT NULL,
	`leaver_id` text NOT NULL,
	`photo_count` integer NOT NULL,
	`due_at` integer NOT NULL,
	`is_read` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`recipient_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`leaver_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `deletion_storage_notices_once_idx` ON `deletion_storage_notices` (`recipient_id`,`leaver_id`,`due_at`);--> statement-breakpoint
CREATE INDEX `deletion_storage_notices_leaver_idx` ON `deletion_storage_notices` (`leaver_id`);