import type { Page } from '@playwright/test';
import { mockApi } from './mock-api';

export const MOCK_NOW = new Date(2026, 11, 1, 12);
export const MOCK_YEAR = MOCK_NOW.getFullYear();
export const AUGUST = `Aug ’${String(MOCK_YEAR).slice(2)}`;

const QUERY_SERIES: Record<string, Array<{ key: string; label: string }>> = {
	category: [
		{ key: 'fuel', label: 'Fuel' },
		{ key: 'maintenance', label: 'Maintenance' }
	],
	vehicle: [
		{ key: 'vehicle-camry', label: '2020 Toyota Camry' },
		{ key: 'vehicle-civic', label: '2019 Honda Civic' }
	],
	none: [{ key: 'total', label: 'Total cost' }]
};

export function queryPayload(params: URLSearchParams) {
	const interval = params.get('interval') ?? 'month';
	const groupBy = params.get('groupBy') ?? 'none';
	const buckets =
		interval === 'none' ? ['total'] : ['08', '09', '10', '11'].map(m => `${MOCK_YEAR}-${m}`);
	const series = (QUERY_SERIES[groupBy] ?? QUERY_SERIES['none'] ?? []).map((s, i) => ({
		...s,
		values: buckets.map((_, b) => 100 * (i + 1) + 10 * b)
	}));
	const total = series.flatMap(s => s.values).reduce((sum, v) => sum + v, 0);
	const period = {
		range: { start: Number(params.get('start') ?? 1), end: Number(params.get('end') ?? 2) },
		buckets,
		bucketShares: buckets.map(() => 1),
		series,
		totals: { value: total, perBucket: total / buckets.length, perDistance: 0.25, distance: 4000 }
	};
	return {
		metric: params.get('metric') ?? 'cost',
		unit: 'USD',
		interval,
		groupBy,
		...period,
		compare: { ...period, totals: { ...period.totals, perBucket: total / buckets.length / 2 } },
		...(params.get('annotations') && {
			annotations: [
				{
					t: Math.floor(new Date(MOCK_YEAR, 7, 15, 12).getTime() / 1000),
					kind: 'service',
					vehicleId: 'vehicle-camry',
					vehicleName: '2020 Toyota Camry',
					label: 'Brake pads',
					amount: 300
				}
			],
			trips: {
				count: buckets.map((_, b) => (b === 1 ? 2 : 0)),
				distance: buckets.map((_, b) => (b === 1 ? 42 : 0))
			}
		})
	};
}

const BUCKET_ITEMS = {
	total: 230,
	count: 4,
	fuel: { total: 100, count: 2 },
	items: [
		{
			id: 'e1',
			date: Math.floor(new Date(MOCK_YEAR, 7, 10, 12).getTime() / 1000),
			category: 'maintenance',
			vehicleId: 'vehicle-camry',
			vehicleName: '2020 Toyota Camry',
			description: 'Brake pads',
			amount: 110
		}
	],
	others: { total: 20, count: 1 },
	categories: ['fuel', 'maintenance', 'regulatory', 'enhancement', 'misc']
};

const INSIGHTS = [
	{
		id: 'repairFree',
		title: 'Repair-free streak',
		value: 150,
		unit: 'days',
		sentence: 'Civic: no repairs since Jul 4, 2025. Oil changes, rotations and washes don’t count.',
		query: { metric: 'cost', per: 'month', split: 'category', range: 'all', cars: 'vehicle-civic' }
	},
	{
		id: 'recordMonth',
		title: 'Record month',
		value: 230,
		unit: 'money',
		sentence: `August ${MOCK_YEAR} had the highest running costs in this period.`,
		query: { metric: 'cost', per: 'month', split: 'category', sel: `${MOCK_YEAR}-08` }
	}
];

export async function mockAnalytics(page: Page, requests: URLSearchParams[] = []) {
	await page.clock.setFixedTime(MOCK_NOW);
	await mockApi(page);
	await page.route(
		url => url.pathname === '/api/v1/analytics/insights',
		route =>
			route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ success: true, data: INSIGHTS })
			})
	);
	await page.route(
		url => url.pathname === '/api/v1/analytics/query/items',
		route =>
			route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ success: true, data: BUCKET_ITEMS })
			})
	);
	await page.route(
		url => url.pathname === '/api/v1/analytics/query',
		route => {
			const params = new URL(route.request().url()).searchParams;
			requests.push(params);
			return route.fulfill({
				status: 200,
				contentType: 'application/json',
				body: JSON.stringify({ success: true, data: queryPayload(params) })
			});
		}
	);
}
