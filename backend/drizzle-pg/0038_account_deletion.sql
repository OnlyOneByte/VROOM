ALTER TABLE "expenses" ADD COLUMN "created_by_deleted_at" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deletion_requested_at" bigint;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deletion_due_at" bigint;