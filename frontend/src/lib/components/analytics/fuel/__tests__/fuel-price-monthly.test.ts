import { describe, expect, test } from 'vitest';
import type { MonthlyPrice } from '#lib/types/index.ts';
import { monthlyPriceRows, monthlyPriceSeries } from '../FuelCharts.svelte';

function price(month: string, fuelType: string, over: Partial<MonthlyPrice> = {}): MonthlyPrice {
	return {
		month,
		fuelType,
		count: 1,
		minPrice: 0.1,
		maxPrice: 0.1,
		meanPrice: 0.1,
		weightedPrice: 0.1,
		volume: 10,
		lastDate: `${month}-05T00:00:00.000Z`,
		...over
	};
}

function chargingHistory() {
	const history: MonthlyPrice[] = [];
	for (let m = 1; m <= 12; m++) {
		const month = `2025-${String(m).padStart(2, '0')}`;
		history.push(price(month, 'Level 2 (AC)', { count: 8, meanPrice: 0.15 }));
		history.push(price(month, 'DC Fast Charging', { count: 2, meanPrice: 0.42 }));
	}
	return history;
}

describe('monthly price roll-up', () => {
	test('home and fast charging each draw one unbroken line, one point per month', () => {
		const rows = monthlyPriceRows(chargingHistory());
		expect(rows).toHaveLength(12);
		for (const { key, data } of monthlyPriceSeries(rows, ['Level 2 (AC)', 'DC Fast Charging'])) {
			expect(data.length, key).toBe(12);
			expect(
				data.every(row => typeof row[key] === 'number'),
				key
			).toBe(true);
		}
	});

	test('a type missing in some months still connects across them', () => {
		const rows = monthlyPriceRows([
			price('2025-01', 'Home'),
			price('2025-01', 'DC', { meanPrice: 0.4 }),
			price('2025-02', 'Home'),
			price('2025-03', 'Home'),
			price('2025-03', 'DC', { meanPrice: 0.5 })
		]);
		const [, dc] = monthlyPriceSeries(rows, ['Home', 'DC']);
		expect(dc!.data.map(r => r['month'])).toEqual(['2025-01', '2025-03']);
	});

	test('the month comes from the server, which buckets in the user time zone', () => {
		const rows = monthlyPriceRows([
			price('2024-01', 'Regular', { lastDate: '2024-02-01T06:00:00.000Z' })
		]);
		expect(rows.map(r => r['month'])).toEqual(['2024-01']);
	});

	test('each month plots its mean price, with the count and range for the tooltip', () => {
		const rows = monthlyPriceRows([
			price('2025-05', 'Regular', { meanPrice: 3.5, minPrice: 3.5, maxPrice: 3.5 }),
			price('2025-04', 'Regular', { count: 3, meanPrice: 3.6, minPrice: 3.4, maxPrice: 3.8 })
		]);
		expect(rows.map(r => r['month'])).toEqual(['2025-04', '2025-05']);
		expect(rows[0]!['Regular']).toBe(3.6);
		expect(rows[0]!['Regular:stats']).toEqual({ count: 3, min: 3.4, max: 3.8 });
		expect(rows[1]!['Regular']).toBe(3.5);
		expect(rows[0]!['date']).toEqual(new Date(2025, 3, 1));
	});
});
