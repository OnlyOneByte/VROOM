CREATE TABLE "server_ai_usage" (
	"user_id" text NOT NULL,
	"month" text NOT NULL,
	"requests" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "server_ai_usage_user_id_month_pk" PRIMARY KEY("user_id","month")
);
--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "ai_llm_provider_id" text;--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "ai_vision_provider_id" text;--> statement-breakpoint
ALTER TABLE "server_settings" ADD COLUMN "ai_monthly_cap" bigint;--> statement-breakpoint
ALTER TABLE "server_ai_usage" ADD CONSTRAINT "server_ai_usage_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_settings" ADD CONSTRAINT "server_settings_ai_llm_provider_id_user_providers_id_fk" FOREIGN KEY ("ai_llm_provider_id") REFERENCES "public"."user_providers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "server_settings" ADD CONSTRAINT "server_settings_ai_vision_provider_id_user_providers_id_fk" FOREIGN KEY ("ai_vision_provider_id") REFERENCES "public"."user_providers"("id") ON DELETE set null ON UPDATE no action;