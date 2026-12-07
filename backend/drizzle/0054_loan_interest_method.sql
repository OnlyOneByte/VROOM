ALTER TABLE `vehicle_financing` ADD `interest_method` text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE `vehicle_financing` ADD `first_payment_date` integer;