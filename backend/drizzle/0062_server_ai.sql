CREATE TABLE `server_ai_usage` (
	`user_id` text NOT NULL,
	`month` text NOT NULL,
	`requests` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `month`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `server_settings` ADD `ai_llm_provider_id` text REFERENCES user_providers(id) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `server_settings` ADD `ai_vision_provider_id` text REFERENCES user_providers(id) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `server_settings` ADD `ai_monthly_cap` integer;