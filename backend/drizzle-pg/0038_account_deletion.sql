ALTER TABLE "expenses" ADD COLUMN "created_by_former_member" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deletion_requested_at" bigint;--> statement-breakpoint
CREATE INDEX "users_deletion_due_idx" ON "users" USING btree ("deletion_requested_at","id") WHERE "users"."deletion_requested_at" IS NOT NULL;