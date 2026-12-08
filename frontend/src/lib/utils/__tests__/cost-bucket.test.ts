import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { EXPENSE_CATEGORIES } from '#lib/constants/expense-categories.ts';
import { THEME_REGISTRY } from '#lib/theme/theme-registry.ts';
import { COST_BUCKETS, COST_BUCKET_COLOR_TOKENS, bucketAmounts, costBucket } from '../cost-bucket';

const SHARED_COST_GROUPS = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../../backend/src/shared-cost-groups.json'
		),
		'utf8'
	)
) as Record<string, { dashboard: string; tco: string }>;

describe('costBucket', () => {
	test.each([...EXPENSE_CATEGORIES])('%s has a bucket', category => {
		expect(COST_BUCKETS).toContain(costBucket(category));
	});

	test('ownership is the financial and registration and tax categories', () => {
		expect(EXPENSE_CATEGORIES.filter(category => costBucket(category) === 'ownership')).toEqual([
			'financial',
			'regulatory'
		]);
		expect(costBucket('fuel')).toBe('energy');
	});

	test.each([...EXPENSE_CATEGORIES])(
		'%s lands where the shared cost-group table says',
		category => {
			expect(costBucket(category)).toBe(SHARED_COST_GROUPS[category]?.dashboard);
		}
	);

	test('the shared cost-group table names exactly the expense categories', () => {
		expect(Object.keys(SHARED_COST_GROUPS)).toEqual([...EXPENSE_CATEGORIES]);
	});

	test('every bucket has at least one category', () => {
		const used = new Set(EXPENSE_CATEGORIES.map(costBucket));
		expect([...used].sort()).toEqual([...COST_BUCKETS].sort());
	});
});

describe('cost bucket colours', () => {
	test('each bucket has its own fixed chart token', () => {
		expect(COST_BUCKET_COLOR_TOKENS).toEqual({
			ownership: 'chart-3',
			energy: 'chart-1',
			upkeep: 'chart-2'
		});
		expect(new Set(Object.values(COST_BUCKET_COLOR_TOKENS)).size).toBe(COST_BUCKETS.length);
	});

	test('every theme defines the bucket tokens the chart contrast gate checks', () => {
		for (const theme of Object.values(THEME_REGISTRY)) {
			for (const variant of ['light', 'dark'] as const) {
				for (const token of Object.values(COST_BUCKET_COLOR_TOKENS)) {
					expect(theme[variant][token], `${theme.id}.${variant}.${token}`).toMatch(/^oklch\(/);
				}
			}
		}
	});
});

describe('bucketAmounts', () => {
	test('the split groups categories into ownership, fuel and charging, and upkeep', () => {
		expect(
			bucketAmounts([
				{ category: 'financial', amount: 300, count: 1 },
				{ category: 'regulatory', amount: 60, count: 1 },
				{ category: 'fuel', amount: 45, count: 1 },
				{ category: 'maintenance', amount: 20, count: 1 },
				{ category: 'misc', amount: 5, count: 1 }
			])
		).toEqual({ ownership: 360, energy: 45, upkeep: 25 });
	});

	test('skips a category it does not know', () => {
		expect(bucketAmounts([{ category: 'tolls', amount: 9, count: 1 }])).toEqual({
			ownership: 0,
			energy: 0,
			upkeep: 0
		});
	});
});
