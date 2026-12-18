CREATE TABLE "vehicle_transfers" (
	"id" text PRIMARY KEY NOT NULL,
	"vehicle_id" text,
	"vehicle_name" text NOT NULL,
	"from_user_id" text,
	"to_user_id" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"old_owner_stays" boolean DEFAULT false NOT NULL,
	"copy_roles" boolean DEFAULT true NOT NULL,
	"reminders" text DEFAULT 'copy' NOT NULL,
	"copy_insurance_costs" boolean DEFAULT false NOT NULL,
	"copy_photos" boolean DEFAULT false NOT NULL,
	"expires_at" bigint NOT NULL,
	"decided_at" bigint,
	"created_at" bigint
);
--> statement-breakpoint
ALTER TABLE "vehicle_transfers" ADD CONSTRAINT "vehicle_transfers_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_transfers" ADD CONSTRAINT "vehicle_transfers_from_user_id_users_id_fk" FOREIGN KEY ("from_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "vehicle_transfers" ADD CONSTRAINT "vehicle_transfers_to_user_id_users_id_fk" FOREIGN KEY ("to_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "vehicle_transfers_pending_idx" ON "vehicle_transfers" USING btree ("vehicle_id") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "vehicle_transfers_to_idx" ON "vehicle_transfers" USING btree ("to_user_id","status");--> statement-breakpoint
CREATE INDEX "vehicle_transfers_from_idx" ON "vehicle_transfers" USING btree ("from_user_id","status");