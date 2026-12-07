CREATE TABLE "trip_checkins" (
	"id" text PRIMARY KEY NOT NULL,
	"vehicle_id" text NOT NULL,
	"user_id" text NOT NULL,
	"created_by" text,
	"trip_id" text NOT NULL,
	"recorded_at" bigint NOT NULL,
	"lat_e6" bigint NOT NULL,
	"lng_e6" bigint NOT NULL,
	"accuracy_m" bigint,
	"loc_precision" text NOT NULL,
	"kind" text NOT NULL,
	"label" text,
	"note" text,
	"client_id" text,
	"created_at" bigint
);
--> statement-breakpoint
ALTER TABLE "user_preferences" ADD COLUMN "location_retention_days" bigint DEFAULT 90;--> statement-breakpoint
ALTER TABLE "trip_checkins" ADD CONSTRAINT "trip_checkins_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_checkins" ADD CONSTRAINT "trip_checkins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "trip_checkins_trip_time_idx" ON "trip_checkins" USING btree ("trip_id","recorded_at");--> statement-breakpoint
CREATE UNIQUE INDEX "trip_checkins_user_client_idx" ON "trip_checkins" USING btree ("user_id","client_id") WHERE "trip_checkins"."client_id" IS NOT NULL;