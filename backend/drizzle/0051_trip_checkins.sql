CREATE TABLE `trip_checkins` (
	`id` text PRIMARY KEY NOT NULL,
	`vehicle_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_by` text,
	`trip_id` text NOT NULL,
	`recorded_at` integer NOT NULL,
	`lat_e6` integer NOT NULL,
	`lng_e6` integer NOT NULL,
	`accuracy_m` integer,
	`loc_precision` text NOT NULL,
	`kind` text NOT NULL,
	`label` text,
	`note` text,
	`client_id` text,
	`created_at` integer,
	FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `trip_checkins_trip_time_idx` ON `trip_checkins` (`trip_id`,`recorded_at`);--> statement-breakpoint
CREATE UNIQUE INDEX `trip_checkins_trip_client_idx` ON `trip_checkins` (`trip_id`,`client_id`) WHERE "trip_checkins"."client_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `location_retention_days` integer DEFAULT 90;