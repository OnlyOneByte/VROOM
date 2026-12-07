CREATE TABLE `trip_drafts` (
	`id` text PRIMARY KEY NOT NULL,
	`vehicle_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_by` text,
	`start_odometer` integer NOT NULL,
	`purpose` text NOT NULL,
	`driver_id` text,
	`note` text,
	`start_location` text,
	`start_lat_e6` integer,
	`start_lng_e6` integer,
	`loc_precision` text,
	`started_at` integer NOT NULL,
	`client_id` text,
	`created_at` integer,
	FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`driver_id`) REFERENCES `vehicle_drivers`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `trip_drafts_vehicle_idx` ON `trip_drafts` (`vehicle_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `trip_drafts_user_client_idx` ON `trip_drafts` (`user_id`,`client_id`) WHERE "trip_drafts"."client_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE `trips` ADD `gps_distance_m` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `started_at` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `ended_at` integer;