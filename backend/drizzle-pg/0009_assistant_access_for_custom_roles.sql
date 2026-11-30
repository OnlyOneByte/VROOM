INSERT INTO "role_permissions" ("role_id", "permission")
SELECT DISTINCT "rp"."role_id", 'vehicle.assistant.use'
FROM "role_permissions" "rp"
JOIN "roles" "r" ON "r"."id" = "rp"."role_id"
WHERE "r"."scope" = 'vehicle' AND "r"."built_in" = false AND "rp"."permission" LIKE 'vehicle.expense.%'
ON CONFLICT DO NOTHING;--> statement-breakpoint
INSERT INTO "permission_overrides" ("id", "user_id", "scope", "scope_id", "permission", "effect", "set_by", "created_at")
SELECT 'assist_' || "id", "user_id", 'vehicle', "scope_id", 'vehicle.assistant.use', 'allow', "set_by", "created_at"
FROM "permission_overrides"
WHERE "scope" = 'vehicle' AND "effect" = 'allow' AND "permission" LIKE 'vehicle.expense.%'
ON CONFLICT DO NOTHING;