CREATE INDEX "share_notifications_vehicle_idx" ON "share_notifications" USING btree ("vehicle_id");--> statement-breakpoint
CREATE INDEX "vehicle_shares_vehicle_status_idx" ON "vehicle_shares" USING btree ("vehicle_id","status");
--> statement-breakpoint
CREATE INDEX "audit_events_action_idx" ON "audit_events" USING btree ("action","occurred_at","id");--> statement-breakpoint
CREATE INDEX "audit_events_actor_idx" ON "audit_events" USING btree ("actor_user_id","occurred_at","id");
--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "community_stats_mode" text;--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "demo_garage" boolean;
--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "private_network_allowlist" text;
--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "archived_at" bigint;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "sold_at" bigint;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "sale_price" bigint;--> statement-breakpoint
ALTER TABLE "vehicles" ADD COLUMN "archive_note" text;
