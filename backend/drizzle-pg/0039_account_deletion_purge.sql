ALTER TABLE "share_notifications" ALTER COLUMN "vehicle_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "users_deletion_due_idx" ON "users" USING btree ("deletion_due_at","id");