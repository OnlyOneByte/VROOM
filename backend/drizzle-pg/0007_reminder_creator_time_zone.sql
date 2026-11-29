UPDATE "reminders" SET "time_zone" = (SELECT "time_zone" FROM "users" WHERE "users"."id" = COALESCE("reminders"."created_by", "reminders"."user_id"))
WHERE "created_by" IS NOT NULL
  AND "time_zone" IS NOT DISTINCT FROM (SELECT "time_zone" FROM "users" WHERE "users"."id" = "reminders"."user_id")
  AND (SELECT "time_zone" FROM "users" WHERE "users"."id" = "reminders"."created_by") IS NOT NULL;