WITH `term_dates` AS (
	SELECT
		`t`.`id` AS `term_id`,
		`p`.`user_id` AS `user_id`,
		`t`.`monthly_cost` AS `monthly_cost`,
		CAST(strftime('%Y', `t`.`start_date`, 'unixepoch') AS INTEGER) AS `start_year`,
		CAST(strftime('%m', `t`.`start_date`, 'unixepoch') AS INTEGER) AS `start_month`,
		CAST(strftime('%d', `t`.`start_date`, 'unixepoch') AS INTEGER) AS `start_day`,
		CAST(strftime('%Y', `t`.`end_date`, 'unixepoch') AS INTEGER) AS `end_year`,
		CAST(strftime('%m', `t`.`end_date`, 'unixepoch') AS INTEGER) AS `end_month`,
		CAST(strftime('%d', `t`.`end_date`, 'unixepoch') AS INTEGER) AS `end_day`,
		CAST(strftime('%d', `t`.`end_date`, 'unixepoch', 'start of month', '+1 month', '-1 day') AS INTEGER) AS `end_month_days`
	FROM `insurance_terms` `t`
	JOIN `insurance_policies` `p` ON `p`.`id` = `t`.`policy_id`
	WHERE `t`.`monthly_cost` > 0 AND COALESCE(`t`.`total_cost`, 0) = 0
),
`term_months` AS (
	SELECT
		`term_id`,
		`user_id`,
		`monthly_cost`,
		(`end_year` - `start_year`) * 12 + (`end_month` - `start_month`) AS `whole_months`,
		CASE WHEN MIN(`start_day`, `end_month_days`) < `end_day` THEN 1 ELSE 0 END AS `extra_month`
	FROM `term_dates`
),
`term_totals` AS (
	SELECT
		`term_id`,
		`user_id`,
		`monthly_cost` * MAX(0, `whole_months` + 1) AS `overcounted`,
		`monthly_cost` * MAX(1, `whole_months` + `extra_month`) AS `corrected`
	FROM `term_months`
),
`term_legs` AS (
	SELECT `e`.*, `tt`.`overcounted`, `tt`.`corrected`
	FROM `expenses` `e`
	JOIN `term_totals` `tt`
		ON `e`.`source_type` = 'insurance_term'
		AND `e`.`source_id` = `tt`.`term_id`
		AND `e`.`user_id` = `tt`.`user_id`
	WHERE `tt`.`overcounted` <> `tt`.`corrected`
),
`eligible` AS (
	SELECT
		`l`.`source_id` AS `term_id`,
		MIN(`l`.`group_id`) AS `group_id`,
		MAX(`l`.`corrected`) AS `corrected`,
		COUNT(*) AS `leg_count`,
		COALESCE(MAX(`l`.`updated_at`), 0) AS `last_update`
	FROM `term_legs` `l`
	GROUP BY `l`.`source_id`
	HAVING SUM(`l`.`group_id` IS NULL) = 0
		AND COUNT(DISTINCT `l`.`group_id`) = 1
		AND MIN(COALESCE(`l`.`split_method`, '') = 'even') = 1
		AND MIN(COALESCE(`l`.`group_total`, -1) = `l`.`overcounted`) = 1
		AND SUM(`l`.`expense_amount`) = MAX(`l`.`overcounted`)
		AND COUNT(DISTINCT `l`.`vehicle_id`) = COUNT(*)
		AND COUNT(*) = (SELECT COUNT(*) FROM `insurance_term_vehicles` `v` WHERE `v`.`term_id` = `l`.`source_id`)
		AND SUM(EXISTS (
			SELECT 1 FROM `insurance_term_vehicles` `v`
			WHERE `v`.`term_id` = `l`.`source_id` AND `v`.`vehicle_id` = `l`.`vehicle_id`
		)) = COUNT(*)
),
`allocations` AS (
	SELECT
		`el`.`term_id`,
		`el`.`group_id`,
		`v`.`vehicle_id`,
		`el`.`corrected`,
		`el`.`corrected` / `el`.`leg_count`
			+ CASE
				WHEN ROW_NUMBER() OVER (PARTITION BY `v`.`term_id` ORDER BY `v`.`position`, `v`.`vehicle_id`) - 1
					< `el`.`corrected` - (`el`.`corrected` / `el`.`leg_count`) * `el`.`leg_count`
				THEN 1 ELSE 0
			END AS `amount`,
		MAX(CAST(strftime('%s', 'now') AS INTEGER), `el`.`last_update` + 1) AS `stamp`
	FROM `insurance_term_vehicles` `v`
	JOIN `eligible` `el` ON `el`.`term_id` = `v`.`term_id`
)
UPDATE `expenses`
SET
	`expense_amount` = (SELECT `a`.`amount` FROM `allocations` `a` WHERE `a`.`term_id` = `expenses`.`source_id` AND `a`.`group_id` = `expenses`.`group_id` AND `a`.`vehicle_id` = `expenses`.`vehicle_id`),
	`group_total` = (SELECT `a`.`corrected` FROM `allocations` `a` WHERE `a`.`term_id` = `expenses`.`source_id` AND `a`.`group_id` = `expenses`.`group_id` AND `a`.`vehicle_id` = `expenses`.`vehicle_id`),
	`split_method` = 'even',
	`updated_at` = (SELECT `a`.`stamp` FROM `allocations` `a` WHERE `a`.`term_id` = `expenses`.`source_id` AND `a`.`group_id` = `expenses`.`group_id` AND `a`.`vehicle_id` = `expenses`.`vehicle_id`)
WHERE `source_type` = 'insurance_term'
	AND EXISTS (SELECT 1 FROM `allocations` `a` WHERE `a`.`term_id` = `expenses`.`source_id` AND `a`.`group_id` = `expenses`.`group_id` AND `a`.`vehicle_id` = `expenses`.`vehicle_id`);
