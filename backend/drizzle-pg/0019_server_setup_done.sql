ALTER TABLE "server_settings" ADD COLUMN "setup_completed_at" bigint;--> statement-breakpoint
INSERT INTO "server_settings" ("id", "setup_completed_at")
SELECT 1, EXTRACT(EPOCH FROM now())::bigint
WHERE EXISTS (SELECT 1 FROM "users" WHERE "id" <> 'demo-garage')
ON CONFLICT ("id") DO UPDATE SET "setup_completed_at" = excluded."setup_completed_at";
