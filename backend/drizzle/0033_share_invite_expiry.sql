ALTER TABLE `vehicle_shares` ADD `expires_at` integer;--> statement-breakpoint
UPDATE `vehicle_shares` SET `expires_at` = CAST(strftime('%s', 'now') AS INTEGER) + 604800 WHERE `status` = 'pending';
