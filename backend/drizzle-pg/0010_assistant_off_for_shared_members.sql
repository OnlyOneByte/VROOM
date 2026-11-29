DELETE FROM "role_permissions"
WHERE "permission" = 'vehicle.assistant.use'
  AND "role_id" IN (SELECT "id" FROM "roles" WHERE "scope" = 'vehicle' AND "built_in" = false);--> statement-breakpoint
DELETE FROM "permission_overrides"
WHERE "id" LIKE 'assist\_%' ESCAPE '\'
  AND "permission" = 'vehicle.assistant.use'
  AND "effect" = 'allow';
