ALTER TABLE `server_settings` ADD `setup_completed_at` integer;--> statement-breakpoint
INSERT INTO `server_settings` (`id`, `setup_completed_at`)
SELECT 1, CAST(strftime('%s', 'now') AS INTEGER)
WHERE EXISTS (SELECT 1 FROM `users` WHERE `id` <> 'demo-garage')
ON CONFLICT (`id`) DO UPDATE SET `setup_completed_at` = excluded.`setup_completed_at`;
