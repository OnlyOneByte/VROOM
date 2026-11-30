WITH "term_dates" AS (
	SELECT
		"t"."id" AS "term_id",
		"p"."user_id" AS "user_id",
		"t"."monthly_cost" AS "monthly_cost",
		to_timestamp("t"."start_date") AT TIME ZONE 'UTC' AS "starts",
		to_timestamp("t"."end_date") AT TIME ZONE 'UTC' AS "ends"
	FROM "insurance_terms" "t"
	JOIN "insurance_policies" "p" ON "p"."id" = "t"."policy_id"
	WHERE "t"."monthly_cost" > 0 AND COALESCE("t"."total_cost", 0) = 0
),
"term_months" AS (
	SELECT
		"term_id",
		"user_id",
		"monthly_cost",
		(EXTRACT(YEAR FROM "ends")::int - EXTRACT(YEAR FROM "starts")::int) * 12
			+ (EXTRACT(MONTH FROM "ends")::int - EXTRACT(MONTH FROM "starts")::int) AS "whole_months",
		CASE
			WHEN LEAST(
				EXTRACT(DAY FROM "starts")::int,
				EXTRACT(DAY FROM date_trunc('month', "ends") + INTERVAL '1 month' - INTERVAL '1 day')::int
			) < EXTRACT(DAY FROM "ends")::int
			THEN 1 ELSE 0
		END AS "extra_month"
	FROM "term_dates"
),
"term_totals" AS (
	SELECT
		"term_id",
		"user_id",
		"monthly_cost" * GREATEST(0, "whole_months" + 1) AS "overcounted",
		"monthly_cost" * GREATEST(1, "whole_months" + "extra_month") AS "corrected"
	FROM "term_months"
),
"term_legs" AS (
	SELECT "e".*, "tt"."overcounted", "tt"."corrected"
	FROM "expenses" "e"
	JOIN "term_totals" "tt"
		ON "e"."source_type" = 'insurance_term'
		AND "e"."source_id" = "tt"."term_id"
		AND "e"."user_id" = "tt"."user_id"
	WHERE "tt"."overcounted" <> "tt"."corrected"
),
"eligible" AS (
	SELECT
		"l"."source_id" AS "term_id",
		MIN("l"."group_id") AS "group_id",
		MAX("l"."corrected") AS "corrected",
		COUNT(*) AS "leg_count",
		COALESCE(MAX("l"."updated_at"), 0) AS "last_update"
	FROM "term_legs" "l"
	GROUP BY "l"."source_id"
	HAVING bool_and("l"."group_id" IS NOT NULL)
		AND COUNT(DISTINCT "l"."group_id") = 1
		AND bool_and(COALESCE("l"."split_method", '') = 'even')
		AND bool_and(COALESCE("l"."group_total", -1) = "l"."overcounted")
		AND SUM("l"."expense_amount") = MAX("l"."overcounted")
		AND COUNT(DISTINCT "l"."vehicle_id") = COUNT(*)
		AND COUNT(*) = (SELECT COUNT(*) FROM "insurance_term_vehicles" "v" WHERE "v"."term_id" = "l"."source_id")
		AND bool_and(EXISTS (
			SELECT 1 FROM "insurance_term_vehicles" "v"
			WHERE "v"."term_id" = "l"."source_id" AND "v"."vehicle_id" = "l"."vehicle_id"
		))
),
"allocations" AS (
	SELECT
		"el"."term_id",
		"el"."group_id",
		"v"."vehicle_id",
		"el"."corrected",
		"el"."corrected" / "el"."leg_count"
			+ CASE
				WHEN ROW_NUMBER() OVER (PARTITION BY "v"."term_id" ORDER BY "v"."position", "v"."vehicle_id") - 1
					< "el"."corrected" - ("el"."corrected" / "el"."leg_count") * "el"."leg_count"
				THEN 1 ELSE 0
			END AS "amount",
		GREATEST(EXTRACT(EPOCH FROM now())::bigint, "el"."last_update" + 1) AS "stamp"
	FROM "insurance_term_vehicles" "v"
	JOIN "eligible" "el" ON "el"."term_id" = "v"."term_id"
)
UPDATE "expenses" "e"
SET
	"expense_amount" = "a"."amount",
	"group_total" = "a"."corrected",
	"split_method" = 'even',
	"updated_at" = "a"."stamp"
FROM "allocations" "a"
WHERE "e"."source_type" = 'insurance_term'
	AND "a"."term_id" = "e"."source_id"
	AND "a"."group_id" = "e"."group_id"
	AND "a"."vehicle_id" = "e"."vehicle_id";
