ALTER TABLE `insurance_term_vehicles` ADD `added_day` text;--> statement-breakpoint
ALTER TABLE `insurance_term_vehicles` ADD `removed_day` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `start_day` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `end_day` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `cancelled_day` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `first_due_day` text;--> statement-breakpoint
CREATE INDEX `it_policy_end_day_idx` ON `insurance_terms` (`policy_id`,`end_day`);