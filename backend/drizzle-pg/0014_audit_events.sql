CREATE TABLE "audit_events" (
	"id" text PRIMARY KEY NOT NULL,
	"occurred_at" bigint NOT NULL,
	"actor_user_id" text,
	"actor_kind" text NOT NULL,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"details" text
);
--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_events_occurred_idx" ON "audit_events" USING btree ("occurred_at");--> statement-breakpoint
CREATE INDEX "audit_events_target_idx" ON "audit_events" USING btree ("target_type","target_id");--> statement-breakpoint
CREATE FUNCTION "audit_events_append_only"() RETURNS trigger AS $$
BEGIN
	IF TG_OP = 'UPDATE'
		AND NEW."actor_user_id" IS NULL
		AND NOT EXISTS (SELECT 1 FROM "users" WHERE "id" = OLD."actor_user_id")
		AND NEW."id" = OLD."id"
		AND NEW."occurred_at" = OLD."occurred_at"
		AND NEW."actor_kind" = OLD."actor_kind"
		AND NEW."action" = OLD."action"
		AND NEW."target_type" IS NOT DISTINCT FROM OLD."target_type"
		AND NEW."target_id" IS NOT DISTINCT FROM OLD."target_id"
		AND NEW."details" IS NOT DISTINCT FROM OLD."details" THEN
		RETURN NEW;
	END IF;
	RAISE EXCEPTION 'audit events are append-only';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "audit_events_append_only" BEFORE UPDATE OR DELETE ON "audit_events"
FOR EACH ROW EXECUTE FUNCTION "audit_events_append_only"();--> statement-breakpoint
CREATE FUNCTION "audit_events_no_truncate"() RETURNS trigger AS $$
BEGIN
	RAISE EXCEPTION 'audit events are append-only';
END;
$$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER "audit_events_no_truncate" BEFORE TRUNCATE ON "audit_events"
FOR EACH STATEMENT EXECUTE FUNCTION "audit_events_no_truncate"();
