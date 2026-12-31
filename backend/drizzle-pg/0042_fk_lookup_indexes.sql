CREATE INDEX IF NOT EXISTS "expenses_paid_by_driver_idx" ON "expenses" USING btree ("paid_by_driver_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "odometer_driver_idx" ON "odometer_entries" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trip_checkins_vehicle_idx" ON "trip_checkins" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trip_checkins_user_idx" ON "trip_checkins" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trip_checkins_created_by_idx" ON "trip_checkins" USING btree ("created_by");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trip_drafts_driver_idx" ON "trip_drafts" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "trips_driver_idx" ON "trips" USING btree ("driver_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "vehicle_drivers_user_idx" ON "vehicle_drivers" USING btree ("user_id");