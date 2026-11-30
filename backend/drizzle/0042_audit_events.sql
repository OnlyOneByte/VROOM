CREATE TABLE `audit_events` (
	`id` text PRIMARY KEY NOT NULL,
	`occurred_at` integer NOT NULL,
	`actor_user_id` text,
	`actor_kind` text NOT NULL,
	`action` text NOT NULL,
	`target_type` text,
	`target_id` text,
	`details` text,
	FOREIGN KEY (`actor_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE INDEX `audit_events_occurred_idx` ON `audit_events` (`occurred_at`);--> statement-breakpoint
CREATE INDEX `audit_events_target_idx` ON `audit_events` (`target_type`,`target_id`);--> statement-breakpoint
CREATE TRIGGER `audit_events_no_delete` BEFORE DELETE ON `audit_events`
BEGIN
	SELECT RAISE(ABORT, 'audit events are append-only');
END;--> statement-breakpoint
CREATE TRIGGER `audit_events_no_replace` BEFORE INSERT ON `audit_events`
WHEN EXISTS (SELECT 1 FROM `audit_events` WHERE `id` = NEW.`id`)
BEGIN
	SELECT RAISE(ABORT, 'audit events are append-only');
END;--> statement-breakpoint
CREATE TRIGGER `audit_events_no_update` BEFORE UPDATE ON `audit_events`
WHEN NOT (
	NEW.`actor_user_id` IS NULL
	AND NOT EXISTS (SELECT 1 FROM `users` WHERE `id` = OLD.`actor_user_id`)
	AND NEW.`id` = OLD.`id`
	AND NEW.`occurred_at` = OLD.`occurred_at`
	AND NEW.`actor_kind` = OLD.`actor_kind`
	AND NEW.`action` = OLD.`action`
	AND NEW.`target_type` IS OLD.`target_type`
	AND NEW.`target_id` IS OLD.`target_id`
	AND NEW.`details` IS OLD.`details`
)
BEGIN
	SELECT RAISE(ABORT, 'audit events are append-only');
END;
