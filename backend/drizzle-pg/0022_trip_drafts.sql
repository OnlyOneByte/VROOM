CREATE TABLE "trip_drafts" (
	"id" text PRIMARY KEY NOT NULL,
	"vehicle_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_by" text,
	"start_odometer" bigint NOT NULL,
	"purpose" text NOT NULL,
	"driver_id" text,
	"note" text,
	"start_location" text,
	"start_lat_e6" bigint,
	"start_lng_e6" bigint,
	"loc_precision" text,
	"started_at" bigint NOT NULL,
	"client_id" text,
	"created_at" bigint
);
--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "gps_distance_m" bigint;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "started_at" bigint;--> statement-breakpoint
ALTER TABLE "trips" ADD COLUMN "ended_at" bigint;--> statement-breakpoint
ALTER TABLE "trip_drafts" ADD CONSTRAINT "trip_drafts_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_drafts" ADD CONSTRAINT "trip_drafts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_drafts" ADD CONSTRAINT "trip_drafts_driver_id_vehicle_drivers_id_fk" FOREIGN KEY ("driver_id") REFERENCES "public"."vehicle_drivers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "trip_drafts_vehicle_idx" ON "trip_drafts" USING btree ("vehicle_id");--> statement-breakpoint
CREATE UNIQUE INDEX "trip_drafts_user_client_idx" ON "trip_drafts" USING btree ("user_id","client_id") WHERE "trip_drafts"."client_id" IS NOT NULL;