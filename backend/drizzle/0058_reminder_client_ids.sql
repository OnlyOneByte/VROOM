ALTER TABLE `reminders` ADD `client_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `reminders_user_client_idx` ON `reminders` (`user_id`,`client_id`) WHERE "reminders"."client_id" IS NOT NULL;