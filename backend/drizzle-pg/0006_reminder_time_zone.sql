ALTER TABLE "reminders" ADD COLUMN "time_zone" text;--> statement-breakpoint
UPDATE "reminders" SET "time_zone" = (SELECT "time_zone" FROM "users" WHERE "users"."id" = "reminders"."user_id");