ALTER TABLE "vehicle_shares" ADD COLUMN "expires_at" bigint;--> statement-breakpoint
UPDATE "vehicle_shares" SET "expires_at" = floor(extract(epoch from now()))::bigint + 604800 WHERE "status" = 'pending';
