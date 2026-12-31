CREATE INDEX IF NOT EXISTS `expenses_paid_by_driver_idx` ON `expenses` (`paid_by_driver_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `odometer_driver_idx` ON `odometer_entries` (`driver_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trip_checkins_vehicle_idx` ON `trip_checkins` (`vehicle_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trip_checkins_user_idx` ON `trip_checkins` (`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trip_checkins_created_by_idx` ON `trip_checkins` (`created_by`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trip_drafts_driver_idx` ON `trip_drafts` (`driver_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `trips_driver_idx` ON `trips` (`driver_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `vehicle_drivers_user_idx` ON `vehicle_drivers` (`user_id`);