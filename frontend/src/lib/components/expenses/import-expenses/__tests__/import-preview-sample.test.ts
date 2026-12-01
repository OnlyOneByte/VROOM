import { describe, expect, test } from 'vitest';
import { previewSample } from '../import-preview-sample';

const raw = (date: string, amount = '10.00') => ({
	vehicle: 'Civic',
	category: 'fuel',
	amount,
	date
});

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
		expect(sample.range).toEqual({ from: '2026-01-05', to: '2026-04-30' });
	});

	test('a date it cannot read is shown in the rows but left out of the range', () => {
		const sample = previewSample([
			{ row: 2, status: 'ready', raw: raw('next tuesday') },
			{ row: 3, status: 'ready', raw: raw('2026-01-05') }
		]);

		expect(sample.rows.map(r => r.date)).toEqual(['next tuesday', '2026-01-05']);
		expect(sample.range).toEqual({ from: '2026-01-05', to: '2026-01-05' });
	});

	test('with no ready rows, or none carrying their values, there is nothing to sample', () => {
		expect(previewSample([{ row: 2, status: 'error', message: 'x' }])).toEqual({
			rows: [],
			range: null
		});
		expect(previewSample([{ row: 2, status: 'ready' }])).toEqual({ rows: [], range: null });
	});
});
