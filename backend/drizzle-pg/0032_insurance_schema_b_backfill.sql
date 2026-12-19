UPDATE "insurance_terms"
SET
	"premium_total" = COALESCE(
		(
			SELECT SUM("e"."expense_amount")::bigint
			FROM "expenses" "e"
			JOIN "insurance_policies" "p" ON "p"."id" = "insurance_terms"."policy_id"
			WHERE "e"."source_type" = 'insurance_term'
				AND "e"."source_id" = "insurance_terms"."id"
				AND "e"."user_id" = "p"."user_id"
		),
		"total_cost"
	),
	"payment_plan" = CASE LOWER(TRIM(COALESCE("premium_frequency", '')))
		WHEN 'monthly' THEN 'monthly'
		WHEN 'quarterly' THEN 'quarterly'
		WHEN 'annual' THEN 'full'
		WHEN 'one-time' THEN 'full'
		WHEN 'semi-annual' THEN CASE WHEN "end_date" - "start_date" > 200 * 86400 THEN 'two_pay' ELSE 'full' END
		ELSE NULL
	END,
	"first_due_date" = "start_date",
	"coverage_notes" = "coverage_description";
--> statement-breakpoint
UPDATE "insurance_term_vehicles"
SET "premium_amount" = (
	SELECT SUM("e"."expense_amount")::bigint
	FROM "expenses" "e", "insurance_terms" "t", "insurance_policies" "p"
	WHERE "t"."id" = "insurance_term_vehicles"."term_id"
		AND "p"."id" = "t"."policy_id"
		AND "e"."source_type" = 'insurance_term'
		AND "e"."source_id" = "insurance_term_vehicles"."term_id"
		AND "e"."vehicle_id" = "insurance_term_vehicles"."vehicle_id"
		AND "e"."user_id" = "p"."user_id"
);
--> statement-breakpoint
UPDATE "insurance_policies"
SET
	"policy_number" = (
		SELECT "t"."policy_number" FROM "insurance_terms" "t"
		WHERE "t"."policy_id" = "insurance_policies"."id" AND COALESCE("t"."policy_number", '') <> ''
		ORDER BY "t"."end_date" DESC, "t"."id" DESC LIMIT 1
	),
	"agent_name" = (
		SELECT "t"."agent_name" FROM "insurance_terms" "t"
		WHERE "t"."policy_id" = "insurance_policies"."id" AND COALESCE("t"."agent_name", '') <> ''
		ORDER BY "t"."end_date" DESC, "t"."id" DESC LIMIT 1
	),
	"agent_phone" = (
		SELECT "t"."agent_phone" FROM "insurance_terms" "t"
		WHERE "t"."policy_id" = "insurance_policies"."id" AND COALESCE("t"."agent_phone", '') <> ''
		ORDER BY "t"."end_date" DESC, "t"."id" DESC LIMIT 1
	),
	"agent_email" = (
		SELECT "t"."agent_email" FROM "insurance_terms" "t"
		WHERE "t"."policy_id" = "insurance_policies"."id" AND COALESCE("t"."agent_email", '') <> ''
		ORDER BY "t"."end_date" DESC, "t"."id" DESC LIMIT 1
	);
--> statement-breakpoint
UPDATE "insurance_terms"
SET "policy_number_override" = CASE
	WHEN COALESCE("policy_number", '') <> ''
		AND "policy_number" <> (SELECT "p"."policy_number" FROM "insurance_policies" "p" WHERE "p"."id" = "insurance_terms"."policy_id")
	THEN "policy_number"
	ELSE NULL
END;
--> statement-breakpoint
DELETE FROM "insurance_coverages"
WHERE "from_before" = true
	AND (
		("id" = 'legacy-ded-' || "term_id" AND "term_id" IN (SELECT "id" FROM "insurance_terms" WHERE "deductible_amount" IS NULL))
		OR ("id" = 'legacy-lim-' || "term_id" AND "term_id" IN (SELECT "id" FROM "insurance_terms" WHERE "coverage_limit" IS NULL))
	);
--> statement-breakpoint
INSERT INTO "insurance_coverages" ("id", "term_id", "vehicle_id", "code", "deductible", "label", "from_before", "created_at", "updated_at")
SELECT 'legacy-ded-' || "id", "id", NULL, 'other', "deductible_amount", 'Deductible (from before)', true, "created_at", "updated_at"
FROM "insurance_terms"
WHERE "deductible_amount" IS NOT NULL
ON CONFLICT ("id") DO UPDATE SET "deductible" = EXCLUDED."deductible"
WHERE "insurance_coverages"."from_before" = true;
--> statement-breakpoint
INSERT INTO "insurance_coverages" ("id", "term_id", "vehicle_id", "code", "limit_amount", "label", "from_before", "created_at", "updated_at")
SELECT 'legacy-lim-' || "id", "id", NULL, 'other', "coverage_limit", 'Coverage limit (from before)', true, "created_at", "updated_at"
FROM "insurance_terms"
WHERE "coverage_limit" IS NOT NULL
ON CONFLICT ("id") DO UPDATE SET "limit_amount" = EXCLUDED."limit_amount"
WHERE "insurance_coverages"."from_before" = true;
