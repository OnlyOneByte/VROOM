CREATE INDEX `share_notifications_vehicle_idx` ON `share_notifications` (`vehicle_id`);--> statement-breakpoint
CREATE INDEX `vehicle_shares_vehicle_status_idx` ON `vehicle_shares` (`vehicle_id`,`status`);
--> statement-breakpoint
CREATE INDEX `audit_events_action_idx` ON `audit_events` (`action`,`occurred_at`,`id`);--> statement-breakpoint
CREATE INDEX `audit_events_actor_idx` ON `audit_events` (`actor_user_id`,`occurred_at`,`id`);
--> statement-breakpoint
ALTER TABLE `server_settings` ADD `community_stats_mode` text;--> statement-breakpoint
ALTER TABLE `server_settings` ADD `demo_garage` integer;
--> statement-breakpoint
ALTER TABLE `server_settings` ADD `private_network_allowlist` text;
--> statement-breakpoint
ALTER TABLE `vehicles` ADD `archived_at` integer;--> statement-breakpoint
ALTER TABLE `vehicles` ADD `sold_at` integer;--> statement-breakpoint
ALTER TABLE `vehicles` ADD `sale_price` integer;--> statement-breakpoint
ALTER TABLE `vehicles` ADD `archive_note` text;
