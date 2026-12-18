CREATE TABLE "insurance_coverages" (
	"id" text PRIMARY KEY NOT NULL,
	"term_id" text NOT NULL,
	"vehicle_id" text,
	"code" text NOT NULL,
	"limit_per_person" bigint,
	"limit_per_accident" bigint,
	"limit_amount" bigint,
	"limit_per_day" bigint,
	"deductible" bigint,
	"label" text,
	"from_before" boolean DEFAULT false NOT NULL,
	"created_at" bigint,
	"updated_at" bigint
);
--> statement-breakpoint
CREATE TABLE "insurance_policy_drivers" (
	"id" text PRIMARY KEY NOT NULL,
	"policy_id" text NOT NULL,
	"name" text NOT NULL,
	"relationship" text,
	"excluded" boolean DEFAULT false NOT NULL,
	"position" bigint DEFAULT 0 NOT NULL,
	"created_at" bigint,
	"updated_at" bigint
);
--> statement-breakpoint
CREATE TABLE "insurance_term_discounts" (
	"id" text PRIMARY KEY NOT NULL,
	"term_id" text NOT NULL,
	"label" text NOT NULL,
	"amount" bigint,
	"created_at" bigint,
	"updated_at" bigint
);
--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "policy_number" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "agent_name" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "agent_phone" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "agent_email" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "claims_phone" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "roadside_phone" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "portal_url" text;--> statement-breakpoint
ALTER TABLE "insurance_policies" ADD COLUMN "renewal_reminder" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "insurance_term_vehicles" ADD COLUMN "premium_amount" bigint;--> statement-breakpoint
ALTER TABLE "insurance_term_vehicles" ADD COLUMN "added_on" bigint;--> statement-breakpoint
ALTER TABLE "insurance_term_vehicles" ADD COLUMN "removed_on" bigint;--> statement-breakpoint
ALTER TABLE "insurance_term_vehicles" ADD COLUMN "lienholder" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "cancelled_on" bigint;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "premium_total" bigint;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "payment_plan" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "first_due_date" bigint;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "fees_total" bigint;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "refund_total" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "policy_number_override" text;--> statement-breakpoint
ALTER TABLE "insurance_terms" ADD COLUMN "coverage_notes" text;--> statement-breakpoint
ALTER TABLE "insurance_coverages" ADD CONSTRAINT "insurance_coverages_term_id_insurance_terms_id_fk" FOREIGN KEY ("term_id") REFERENCES "public"."insurance_terms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insurance_coverages" ADD CONSTRAINT "insurance_coverages_vehicle_id_vehicles_id_fk" FOREIGN KEY ("vehicle_id") REFERENCES "public"."vehicles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insurance_policy_drivers" ADD CONSTRAINT "insurance_policy_drivers_policy_id_insurance_policies_id_fk" FOREIGN KEY ("policy_id") REFERENCES "public"."insurance_policies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "insurance_term_discounts" ADD CONSTRAINT "insurance_term_discounts_term_id_insurance_terms_id_fk" FOREIGN KEY ("term_id") REFERENCES "public"."insurance_terms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "icov_term_idx" ON "insurance_coverages" USING btree ("term_id");--> statement-breakpoint
CREATE INDEX "icov_vehicle_idx" ON "insurance_coverages" USING btree ("vehicle_id");--> statement-breakpoint
CREATE UNIQUE INDEX "icov_term_code_idx" ON "insurance_coverages" USING btree ("term_id","code") WHERE "insurance_coverages"."vehicle_id" IS NULL AND "insurance_coverages"."code" <> 'other';--> statement-breakpoint
CREATE UNIQUE INDEX "icov_term_vehicle_code_idx" ON "insurance_coverages" USING btree ("term_id","vehicle_id","code") WHERE "insurance_coverages"."vehicle_id" IS NOT NULL AND "insurance_coverages"."code" <> 'other';--> statement-breakpoint
CREATE INDEX "ipd_policy_idx" ON "insurance_policy_drivers" USING btree ("policy_id");--> statement-breakpoint
CREATE INDEX "itd_term_idx" ON "insurance_term_discounts" USING btree ("term_id");