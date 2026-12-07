ALTER TABLE "community_collector" ADD COLUMN "added_by" text;--> statement-breakpoint
ALTER TABLE "community_collector" ADD COLUMN "register_failures" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "community_collector_url_by" text;--> statement-breakpoint
ALTER TABLE "server_settings" ADD CONSTRAINT "server_settings_community_collector_url_by_users_id_fk" FOREIGN KEY ("community_collector_url_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;