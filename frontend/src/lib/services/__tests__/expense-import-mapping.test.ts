import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ImportColumnMapping } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '../expense-api';

const post = vi.fn();
vi.mock('../api-client', () => ({
	apiClient: { post },
	getApiBaseUrl: () => '',
	withPagination: (path: string) => path
}));

const { expenseApi } = await import('../expense-api');

const NATIVE_RESULT: ExpenseImportResult = {
	dryRun: true,
	imported: 0,
	readyCount: 2,
	errorCount: 0,
	totalRows: 2,
	rows: []
};

beforeEach(() => {
	post.mockReset();
});
afterEach(() => {
	vi.clearAllMocks();
});

describe('expenseApi.importExpensesCsv', () => {
	test("sends the browser time zone so date-only rows land on the user's calendar day", async () => {
		post.mockResolvedValueOnce(NATIVE_RESULT);
		const spy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
			...new Intl.DateTimeFormat().resolvedOptions(),
			timeZone: 'Pacific/Kiritimati'
		});
		try {
			await expenseApi.importExpensesCsv('csv-text', true);
		} finally {
			spy.mockRestore();
		}
		const body = post.mock.calls[0]?.[1] as Record<string, unknown>;
		expect(body['timeZone']).toBe('Pacific/Kiritimati');
	});

	test('native path sends csv, dryRun and the browser time zone — no mapping key', async () => {
		post.mockResolvedValueOnce(NATIVE_RESULT);
		await expenseApi.importExpensesCsv('date,vehicle\n2024-01-01,Civic', true);

		expect(post).toHaveBeenCalledTimes(1);
		const [url, body] = post.mock.calls[0] ?? [];
		expect(url).toBe('/expenses/import');
		expect(body).toEqual({
			csv: 'date,vehicle\n2024-01-01,Civic',
			dryRun: true,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
		});
		expect('mapping' in (body as object)).toBe(false);
	});

	test('dryRun defaults to false when omitted', async () => {
		post.mockResolvedValueOnce({ ...NATIVE_RESULT, dryRun: false, imported: 2 });
		await expenseApi.importExpensesCsv('csv-text');
		const [, body] = post.mock.calls[0] ?? [];
		expect(body).toEqual({
			csv: 'csv-text',
			dryRun: false,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
		});
	});

	test('foreign-tracker path threads the mapping through verbatim and returns unmappedCategories', async () => {
		const mapping: ImportColumnMapping = {
			source: 'fuelly',
			columns: { date: 'Date', amount: 'Cost', vehicle: 'Car' },
			targetVehicle: 'Civic',
			dateFormat: 'mdy',
			distanceUnit: 'miles',
			volumeUnit: 'gallons_us',
			categoryMap: { gas: 'fuel' }
		};
		post.mockResolvedValueOnce({ ...NATIVE_RESULT, unmappedCategories: ['carwash'] });

		const result = await expenseApi.importExpensesCsv('Date,Cost,Car\n…', true, mapping);

		const [url, body] = post.mock.calls[0] ?? [];
		expect(url).toBe('/expenses/import');
		expect(body).toEqual({
			csv: 'Date,Cost,Car\n…',
			dryRun: true,
			timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
			mapping
		});
		expect(result.unmappedCategories).toEqual(['carwash']);
	});

	test('a coded row error is shown in the user’s locale; other rows keep the server text', async () => {
		vi.spyOn(navigator, 'language', 'get').mockReturnValue('de-DE');
		post.mockResolvedValueOnce({
			...NATIVE_RESULT,
			rows: [
				{
					row: 2,
					status: 'error',
					message: 'Odometer must be 10000000 or less',
					messageCode: 'ODOMETER_TOO_HIGH',
					values: { max: 10_000_000 }
				},
				{
					row: 3,
					status: 'error',
					message: 'Amount "12.50" must be a whole number in this currency',
					messageCode: 'AMOUNT_TOO_PRECISE',
					values: { amount: '12.50', decimals: 0 }
				},
				{ row: 4, status: 'error', message: 'Unknown category "tolls"' },
				{ row: 5, status: 'ready' }
			]
		});

		const result = await expenseApi.importExpensesCsv('csv-text', true);

		expect(result.rows.map(r => r.message)).toEqual([
			'Odometer must be 10.000.000 or less',
			'Amount "12.50" must be a whole number in this currency',
			'Unknown category "tolls"',
			undefined
		]);
		vi.restoreAllMocks();
	});
});
