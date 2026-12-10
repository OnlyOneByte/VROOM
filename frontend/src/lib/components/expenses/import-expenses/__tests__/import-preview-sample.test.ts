import { describe, expect, test } from 'vitest';
import { previewSample } from '../import-preview-sample';

const raw = (date: string, amount = '10.00', category = 'fuel') => ({
	vehicle: 'Civic',
	category,
	amount,
	date
});

const localNoon = (year: number, month: number, day: number) =>
	new Date(year, month - 1, day, 12).toISOString();

describe('previewSample', () => {
	test('takes the first three ready rows and the date range of every ready row', () => {
		const sample = previewSample([
			{ row: 2, status: 'ready', raw: raw('2026-02-01') },
			{ row: 3, status: 'error', message: 'Bad amount', raw: raw('2020-01-01') },
			{ row: 4, status: 'ready', raw: raw('2026-01-05') },
			{ row: 5, status: 'ready', raw: raw('2026-03-09') },
			{ row: 6, status: 'ready', raw: raw('2026-04-30') }
		]);

		expect(sample.rows.map(r => r.row)).toEqual([2, 4, 5]);
		expect(sample.range).toEqual({ from: 'Jan 5, 2026', to: 'Apr 30, 2026' });
	});

	test('timestamps from another app show as the local calendar day', () => {
		const sample = previewSample([
			{ row: 2, status: 'ready', raw: raw(localNoon(2025, 11, 2)) },
			{ row: 3, status: 'ready', raw: raw(localNoon(2025, 12, 31)) }
		]);

		expect(sample.rows.map(r => r.date)).toEqual(['Nov 2, 2025', 'Dec 31, 2025']);
		expect(sample.range).toEqual({ from: 'Nov 2, 2025', to: 'Dec 31, 2025' });
	});

	test('amounts are shown as money, whichever decimal mark the file used', () => {
		const sample = previewSample([
			{ row: 2, status: 'ready', raw: raw('2026-01-05', '41.1') },
			{ row: 3, status: 'ready', raw: raw('2026-01-06', '41,10') },
			{ row: 4, status: 'ready', raw: raw('2026-01-07', '1200') }
		]);

		expect(sample.rows.map(r => r.amount)).toEqual(['$41.10', '$41.10', '$1,200.00']);
	});

	test('category names are matched without regard to case', () => {
		const sample = previewSample([
			{ row: 2, status: 'ready', raw: raw('2026-01-05', '5', 'Fuel') }
		]);

		expect(sample.rows[0]?.category).toBe('fuel');
	});

	test('a date it cannot read is shown as written and left out of the range', () => {
		const sample = previewSample([
			{ row: 2, status: 'ready', raw: raw('next tuesday') },
			{ row: 3, status: 'ready', raw: raw('2026-01-05') }
		]);

		expect(sample.rows.map(r => r.date)).toEqual(['next tuesday', 'Jan 5, 2026']);
		expect(sample.range).toEqual({ from: 'Jan 5, 2026', to: 'Jan 5, 2026' });
	});

	test('with no ready rows, or none carrying their values, there is nothing to sample', () => {
		expect(previewSample([{ row: 2, status: 'error', message: 'x' }])).toEqual({
			rows: [],
			range: null
		});
		expect(previewSample([{ row: 2, status: 'ready' }])).toEqual({ rows: [], range: null });
	});
});
