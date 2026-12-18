import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import { ImportExpensesForm } from '../import-expenses-form.svelte';

const mocks = vi.hoisted(() => ({
	detectImportSource: vi.fn(),
	importExpensesCsv: vi.fn(),
	addNotification: vi.fn()
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		detectImportSource: mocks.detectImportSource,
		importExpensesCsv: mocks.importExpensesCsv
	}
}));

vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: mocks.addNotification, showSuccess: vi.fn() }
}));

const CAMRY: Vehicle = {
	id: 'v1',
	year: 2020,
	make: 'Toyota',
	model: 'Camry',
	vehicleType: 'gas',
	trackFuel: true,
	trackCharging: false,
	createdAt: '2026-01-01T00:00:00Z',
	updatedAt: '2026-01-01T00:00:00Z'
};

function result(readyCount: number): ExpenseImportResult {
	return { dryRun: true, imported: 0, readyCount, errorCount: 0, totalRows: readyCount, rows: [] };
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.detectImportSource.mockResolvedValue(null);
});

describe('import previews run one at a time', () => {
	test('quick changes wait for the running preview, then send only the latest', async () => {
		let inFlight = 0;
		let most = 0;
		const replies: Array<() => void> = [];
		mocks.importExpensesCsv.mockImplementation(() => {
			inFlight++;
			most = Math.max(most, inFlight);
			const count = mocks.importExpensesCsv.mock.calls.length;
			return new Promise(resolve =>
				replies.push(() => {
					inFlight--;
					resolve(result(count));
				})
			);
		});
		const form = new ImportExpensesForm(() => [CAMRY]);
		form.csvText = 'Transaction Date,Spent,Kind\n2026-01-02,40,gas';
		const first = form.handlePasteBlur();
		await vi.waitFor(() => expect(replies).toHaveLength(1));

		const changes = [
			form.setManualDateFormat('mdy'),
			form.setManualDateFormat('dmy'),
			form.setManualDateFormat('iso')
		];
		expect(form.isPreviewing).toBe(true);
		replies.shift()?.();
		await vi.waitFor(() => expect(replies).toHaveLength(1));
		replies.shift()?.();
		await Promise.all([first, ...changes]);

		expect(most).toBe(1);
		expect(mocks.importExpensesCsv).toHaveBeenCalledTimes(2);
		expect(form.preview?.readyCount).toBe(2);
		expect(form.isPreviewing).toBe(false);
		expect(mocks.addNotification).not.toHaveBeenCalled();
	});
});
