import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ExpenseSummary, Vehicle } from '#lib/types/index.ts';

const getExpenseSummary = vi.fn();
vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: { getExpenseSummary: (...args: unknown[]) => getExpenseSummary(...args) }
}));
vi.mock('#lib/services/analytics-api.ts', () => ({
	analyticsApi: { query: () => Promise.resolve(null) }
}));

import { sharedSummaries } from '../period-spend.ts';
import { ownerCurrencyMoved, summaryCurrencies, withReloaded } from '../dashboard-data.ts';
import { periodSpendIn } from '../period-data.ts';

function fuel(vehicleId: string, amount: number, currency?: string): ExpenseSummary {
	return {
		totalAmount: amount,
		expenseCount: 1,
		monthlyAverage: amount,
		recentAmount: amount,
		categoryBreakdown: [{ category: 'fuel', amount, count: 1 }],
		monthlyTrend: [],
		costBuckets: {
			ownershipTotal: 0,
			runningTotal: amount,
			previous: null,
			byVehicle: [{ vehicleId, ownershipTotal: 0, runningTotal: amount, previous: null }]
		},
		...(currency ? { currency } : {})
	};
}

const STAMP = '2024-01-01T12:00:00.000Z';

function sharedCar(id: string, ownerCurrency: string): Vehicle {
	return {
		id,
		userId: 'owner-sam',
		make: 'Ford',
		model: 'Transit',
		year: 2021,
		vehicleType: 'gas',
		trackFuel: true,
		trackCharging: false,
		ownerCurrency,
		sharedAccess: { level: 'viewer', sharedBy: 'Sam', shareId: `share-${id}` },
		createdAt: STAMP,
		updatedAt: STAMP
	} satisfies Vehicle;
}

function answer(byVehicle: Record<string, ExpenseSummary>) {
	getExpenseSummary.mockImplementation(({ vehicleId }: { vehicleId: string }) =>
		Promise.resolve(byVehicle[vehicleId])
	);
}

beforeEach(() => {
	getExpenseSummary.mockReset();
});

describe('shared car summaries', () => {
	test("an owner currency change between two period loads labels the new summary in the summary's currency and keeps it out of the total", async () => {
		const listed = [sharedCar('van', 'USD')];
		const own = fuel('own', 100);

		answer({ van: fuel('van', 40, 'USD') });
		const first = await sharedSummaries('30d', listed);
		const before = periodSpendIn({ summaries: [own], shared: first }, 'USD');

		answer({ van: fuel('van', 90, 'EUR') });
		const second = await sharedSummaries('7d', listed);
		const after = periodSpendIn({ summaries: [own], shared: second }, 'USD');

		expect(first).toEqual([{ vehicleId: 'van', currency: 'USD', summary: fuel('van', 40, 'USD') }]);
		expect(before.total).toBe(140);
		expect(before.keptApart).toEqual([]);
		expect(second[0]?.currency).toBe('EUR');
		expect(after.total).toBe(100);
		expect(after.keptApart).toEqual([{ currency: 'EUR', amount: 90 }]);
		expect(after.byVehicle.get('van')).toBe(90);
	});

	test("a summary that moves into the viewer's currency joins the total, though the list still says the old one", async () => {
		answer({ kei: fuel('kei', 25, 'USD') });
		const rows = await sharedSummaries('30d', [sharedCar('kei', 'JPY')]);
		const spend = periodSpendIn({ summaries: [fuel('own', 100)], shared: rows }, 'USD');

		expect(rows[0]?.currency).toBe('USD');
		expect(spend.total).toBe(125);
		expect(spend.keptApart).toEqual([]);
	});

	test("same-currency rows still add into the viewer's total", async () => {
		answer({ van: fuel('van', 7, 'USD'), kei: fuel('kei', 5000, 'JPY') });
		const rows = await sharedSummaries('30d', [sharedCar('van', 'USD'), sharedCar('kei', 'JPY')]);
		const spend = periodSpendIn({ summaries: [fuel('own', 100)], shared: rows }, 'USD');

		expect(spend.total).toBe(107);
		expect(spend.keptApart).toEqual([{ currency: 'JPY', amount: 5000 }]);
	});

	test("a summary without a currency field, from an older backend, falls back to the car's owner currency", async () => {
		answer({ kei: fuel('kei', 5000), van: fuel('van', 7) });
		const rows = await sharedSummaries('30d', [sharedCar('kei', 'JPY'), sharedCar('van', 'USD')]);
		const spend = periodSpendIn({ summaries: [fuel('own', 100)], shared: rows }, 'USD');

		expect(Object.fromEntries(rows.map(row => [row.vehicleId, row.currency]))).toEqual({
			kei: 'JPY',
			van: 'USD'
		});
		expect(spend.total).toBe(107);
		expect(spend.keptApart).toEqual([{ currency: 'JPY', amount: 5000 }]);
	});

	test('a car whose summary fails is left out', async () => {
		getExpenseSummary.mockImplementation(({ vehicleId }: { vehicleId: string }) =>
			vehicleId === 'van' ? Promise.reject(new Error('offline')) : Promise.resolve(fuel('kei', 5))
		);
		const rows = await sharedSummaries('30d', [sharedCar('van', 'USD'), sharedCar('kei', 'JPY')]);

		expect(rows.map(row => row.vehicleId)).toEqual(['kei']);
	});
});

describe('owner currency moved', () => {
	const listed = [sharedCar('van', 'USD'), sharedCar('kei', 'JPY')];

	test('is false while every summary reports the currency the list has', () => {
		expect(
			ownerCurrencyMoved(listed, [
				{ vehicleId: 'van', currency: 'USD', summary: fuel('van', 7) },
				{ vehicleId: 'kei', currency: 'JPY', summary: fuel('kei', 5000) }
			])
		).toBe(false);
	});

	test('is true once one summary reports another currency than the list', () => {
		expect(
			ownerCurrencyMoved(listed, [
				{ vehicleId: 'van', currency: 'USD', summary: fuel('van', 7) },
				{ vehicleId: 'kei', currency: 'EUR', summary: fuel('kei', 50) }
			])
		).toBe(true);
	});
});

describe('summary currencies', () => {
	test('map each car to the currency its own summary reports, skipping rows without one', () => {
		const currencies = summaryCurrencies([
			{ vehicleId: 'van', currency: 'USD', summary: fuel('van', 7) },
			{ vehicleId: 'kei', currency: 'EUR', summary: fuel('kei', 50) },
			{ vehicleId: 'old', currency: undefined, summary: fuel('old', 3) }
		]);

		expect(Object.fromEntries(currencies)).toEqual({ van: 'USD', kei: 'EUR' });
	});
});

describe('with reloaded', () => {
	test('updates the cars already shown and neither adds nor drops any', () => {
		const shown = [sharedCar('van', 'USD'), sharedCar('kei', 'JPY')];
		const merged = withReloaded(shown, [sharedCar('van', 'EUR'), sharedCar('truck', 'USD')]);

		expect(merged.map(v => [v.id, v.ownerCurrency])).toEqual([
			['van', 'EUR'],
			['kei', 'JPY']
		]);
	});
});
