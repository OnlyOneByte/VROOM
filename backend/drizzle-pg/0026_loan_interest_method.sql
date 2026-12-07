ALTER TABLE "vehicle_financing" ADD COLUMN "interest_method" text DEFAULT 'monthly' NOT NULL;--> statement-breakpoint
ALTER TABLE "vehicle_financing" ADD COLUMN "first_payment_date" bigint;