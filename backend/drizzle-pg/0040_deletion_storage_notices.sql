CREATE TABLE "deletion_storage_notices" (
	"id" text PRIMARY KEY NOT NULL,
	"recipient_id" text NOT NULL,
	"leaver_id" text NOT NULL,
	"photo_count" bigint NOT NULL,
	"due_at" bigint NOT NULL,
	"is_read" boolean DEFAULT false NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deletion_storage_notices" ADD CONSTRAINT "deletion_storage_notices_recipient_id_users_id_fk" FOREIGN KEY ("recipient_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deletion_storage_notices" ADD CONSTRAINT "deletion_storage_notices_leaver_id_users_id_fk" FOREIGN KEY ("leaver_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deletion_storage_notices_once_idx" ON "deletion_storage_notices" USING btree ("recipient_id","leaver_id","due_at");--> statement-breakpoint
CREATE INDEX "deletion_storage_notices_leaver_idx" ON "deletion_storage_notices" USING btree ("leaver_id");