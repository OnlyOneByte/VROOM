CREATE TABLE `photo_hand_overs` (
	`ref_id` text PRIMARY KEY NOT NULL,
	`transfer_id` text NOT NULL,
	`created_at` integer,
	FOREIGN KEY (`ref_id`) REFERENCES `photo_refs`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`transfer_id`) REFERENCES `vehicle_transfers`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `photo_hand_overs_transfer_idx` ON `photo_hand_overs` (`transfer_id`);