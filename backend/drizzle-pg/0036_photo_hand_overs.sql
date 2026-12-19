CREATE TABLE "photo_hand_overs" (
	"ref_id" text PRIMARY KEY NOT NULL,
	"transfer_id" text NOT NULL,
	"created_at" bigint
);
--> statement-breakpoint
ALTER TABLE "photo_hand_overs" ADD CONSTRAINT "photo_hand_overs_ref_id_photo_refs_id_fk" FOREIGN KEY ("ref_id") REFERENCES "public"."photo_refs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "photo_hand_overs" ADD CONSTRAINT "photo_hand_overs_transfer_id_vehicle_transfers_id_fk" FOREIGN KEY ("transfer_id") REFERENCES "public"."vehicle_transfers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "photo_hand_overs_transfer_idx" ON "photo_hand_overs" USING btree ("transfer_id");