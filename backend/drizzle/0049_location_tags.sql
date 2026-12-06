ALTER TABLE `expenses` ADD `lat_e6` integer;--> statement-breakpoint
ALTER TABLE `expenses` ADD `lng_e6` integer;--> statement-breakpoint
ALTER TABLE `expenses` ADD `loc_precision` text;--> statement-breakpoint
ALTER TABLE `odometer_entries` ADD `location` text;--> statement-breakpoint
ALTER TABLE `odometer_entries` ADD `lat_e6` integer;--> statement-breakpoint
ALTER TABLE `odometer_entries` ADD `lng_e6` integer;--> statement-breakpoint
ALTER TABLE `odometer_entries` ADD `loc_precision` text;--> statement-breakpoint
ALTER TABLE `trips` ADD `start_lat_e6` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `start_lng_e6` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `end_lat_e6` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `end_lng_e6` integer;--> statement-breakpoint
ALTER TABLE `trips` ADD `loc_precision` text;--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `location_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `location_consented_at` integer;--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `location_precision` text DEFAULT 'exact' NOT NULL;--> statement-breakpoint
ALTER TABLE `user_preferences` ADD `location_auto_tag` integer DEFAULT false NOT NULL;