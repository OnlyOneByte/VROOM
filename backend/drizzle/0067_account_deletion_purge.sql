PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_share_notifications` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`vehicle_id` text,
	`kind` text NOT NULL,
	`vehicle_name` text NOT NULL,
	`person_id` text,
	`level` text,
	`is_read` integer DEFAULT false NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`person_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
INSERT INTO `__new_share_notifications`("id", "user_id", "vehicle_id", "kind", "vehicle_name", "person_id", "level", "is_read", "created_at") SELECT "id", "user_id", "vehicle_id", "kind", "vehicle_name", "person_id", "level", "is_read", "created_at" FROM `share_notifications`;--> statement-breakpoint
DROP TABLE `share_notifications`;--> statement-breakpoint
ALTER TABLE `__new_share_notifications` RENAME TO `share_notifications`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `share_notifications_user_unread_idx` ON `share_notifications` (`user_id`,`is_read`);--> statement-breakpoint
CREATE INDEX `share_notifications_vehicle_idx` ON `share_notifications` (`vehicle_id`);--> statement-breakpoint
CREATE INDEX `users_deletion_due_idx` ON `users` (`deletion_due_at`,`id`);