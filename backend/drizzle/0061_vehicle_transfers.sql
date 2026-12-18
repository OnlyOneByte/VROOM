CREATE TABLE `vehicle_transfers` (
	`id` text PRIMARY KEY NOT NULL,
	`vehicle_id` text,
	`vehicle_name` text NOT NULL,
	`from_user_id` text,
	`to_user_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`old_owner_stays` integer DEFAULT false NOT NULL,
	`copy_roles` integer DEFAULT true NOT NULL,
	`reminders` text DEFAULT 'copy' NOT NULL,
	`copy_insurance_costs` integer DEFAULT false NOT NULL,
	`copy_photos` integer DEFAULT false NOT NULL,
	`expires_at` integer NOT NULL,
	`decided_at` integer,
	`created_at` integer,
	FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`from_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`to_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `vehicle_transfers_pending_idx` ON `vehicle_transfers` (`vehicle_id`) WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX `vehicle_transfers_to_idx` ON `vehicle_transfers` (`to_user_id`,`status`);--> statement-breakpoint
CREATE INDEX `vehicle_transfers_from_idx` ON `vehicle_transfers` (`from_user_id`,`status`);