ALTER TABLE `expenses` ADD `created_by_former_member` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `users` ADD `deletion_requested_at` integer;--> statement-breakpoint
CREATE INDEX `users_deletion_due_idx` ON `users` (`deletion_requested_at`,`id`) WHERE "users"."deletion_requested_at" IS NOT NULL;