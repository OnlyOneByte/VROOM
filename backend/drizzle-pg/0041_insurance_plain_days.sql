ALTER TABLE "insurance_term_vehicles" ADD COLUMN "added_day" text;--> statement-breakpoint
ALTER TABLE "insurance_term_vehicles" ADD COLUMN "removed_day" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "start_day" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "end_day" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "cancelled_day" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "first_due_day" text;--> statement-breakpoint
CREATE INDEX "it_policy_end_day_idx" ON "insurance_terms" USING btree ("policy_id","end_day");