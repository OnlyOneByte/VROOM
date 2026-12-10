ALTER TABLE "expenses" ADD COLUMN "lat_e6" bigint;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "lng_e6" bigint;--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN "loc_precision" text;--> statement-breakpoint
ALTER TABLE "odometer_entries" ADD COLUMN "location" text;--> statement-breakpoint
ALTER TABLE "odometer_entries" ADD COLUMN "lat_e6" bigint;--> statement-breakpoint
ALTER TABLE "odometer_entries" ADD COLUMN "lng_e6" bigint;--> statement-breakpoint
ALTER TABLE "odometer_entries" ADD COLUMN "loc_precision" text;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "start_lat_e6" bigint;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "start_lng_e6" bigint;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "end_lat_e6" bigint;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "end_lng_e6" bigint;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "loc_precision" text;--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "location_enabled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "location_consented_at" bigint;--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "location_precision" text DEFAULT 'exact' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "location_auto_tag" boolean DEFAULT false NOT NULL;