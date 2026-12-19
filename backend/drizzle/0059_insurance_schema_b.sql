CREATE TABLE `insurance_coverages` (
	`id` text PRIMARY KEY NOT NULL,
	`term_id` text NOT NULL,
	`vehicle_id` text,
	`code` text NOT NULL,
	`limit_per_person` integer,
	`limit_per_accident` integer,
	`limit_amount` integer,
	`limit_per_day` integer,
	`deductible` integer,
	`label` text,
	`from_before` integer DEFAULT false NOT NULL,
	`created_at` integer,
	`updated_at` integer,
	FOREIGN KEY (`term_id`) REFERENCES `insurance_terms`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `icov_term_idx` ON `insurance_coverages` (`term_id`);--> statement-breakpoint
CREATE INDEX `icov_vehicle_idx` ON `insurance_coverages` (`vehicle_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `icov_term_code_idx` ON `insurance_coverages` (`term_id`,`code`) WHERE "insurance_coverages"."vehicle_id" IS NULL AND "insurance_coverages"."code" <> 'other';--> statement-breakpoint
CREATE UNIQUE INDEX `icov_term_vehicle_code_idx` ON `insurance_coverages` (`term_id`,`vehicle_id`,`code`) WHERE "insurance_coverages"."vehicle_id" IS NOT NULL AND "insurance_coverages"."code" <> 'other';--> statement-breakpoint
CREATE TABLE `insurance_policy_drivers` (
	`id` text PRIMARY KEY NOT NULL,
	`policy_id` text NOT NULL,
	`name` text NOT NULL,
	`relationship` text,
	`excluded` integer DEFAULT false NOT NULL,
	`position` integer DEFAULT 0 NOT NULL,
	`created_at` integer,
	`updated_at` integer,
	FOREIGN KEY (`policy_id`) REFERENCES `insurance_policies`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `ipd_policy_idx` ON `insurance_policy_drivers` (`policy_id`);--> statement-breakpoint
CREATE TABLE `insurance_term_discounts` (
	`id` text PRIMARY KEY NOT NULL,
	`term_id` text NOT NULL,
	`label` text NOT NULL,
	`amount` integer,
	`created_at` integer,
	`updated_at` integer,
	FOREIGN KEY (`term_id`) REFERENCES `insurance_terms`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `itd_term_idx` ON `insurance_term_discounts` (`term_id`);--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `policy_number` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `agent_name` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `agent_phone` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `agent_email` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `claims_phone` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `roadside_phone` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `portal_url` text;--> statement-breakpoint
ALTER TABLE `insurance_policies` ADD `renewal_reminder` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `insurance_term_vehicles` ADD `premium_amount` integer;--> statement-breakpoint
ALTER TABLE `insurance_term_vehicles` ADD `added_on` integer;--> statement-breakpoint
ALTER TABLE `insurance_term_vehicles` ADD `removed_on` integer;--> statement-breakpoint
ALTER TABLE `insurance_term_vehicles` ADD `lienholder` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `status` text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `cancelled_on` integer;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `premium_total` integer;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `payment_plan` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `first_due_date` integer;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `fees_total` integer;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `refund_total` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `policy_number_override` text;--> statement-breakpoint
ALTER TABLE `insurance_terms` ADD `coverage_notes` text;