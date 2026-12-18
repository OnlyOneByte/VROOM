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
	appStore: {
		addNotification: mocks.addNotification,
		showSuccess: (message: string) => mocks.addNotification({ type: 'success', message })
	}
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

const FOREIGN_CSV = 'Transaction Date,Spent,Kind\n2026-01-02,40,gas';

function result(overrides: Partial<ExpenseImportResult> = {}): ExpenseImportResult {
	return {
		dryRun: true,
		imported: 0,
		readyCount: 3,
		errorCount: 0,
		totalRows: 3,
		rows: [],
		...overrides
	};
}

function messages(): string[] {
	return mocks.addNotification.mock.calls.map(([n]) => (n as { message: string }).message);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.detectImportSource.mockResolvedValue(null);
	mocks.importExpensesCsv.mockResolvedValue(result());
});

describe('the import form keeps your work', () => {
	test('leaving the paste box without changing the text keeps the column mapping', async () => {
		const form = new ImportExpensesForm(() => [CAMRY]);
		form.csvText = FOREIGN_CSV;
		await form.handlePasteBlur();
		form.setColumnField('Kind', 'category');

		await form.handlePasteBlur();

		expect(form.manualColumns).toMatchObject({ category: 'Kind', amount: 'Spent' });
		expect(mocks.detectImportSource).toHaveBeenCalledTimes(1);
	});

	test('changing the pasted text detects the source again', async () => {
		const form = new ImportExpensesForm(() => [CAMRY]);
		form.csvText = FOREIGN_CSV;
		await form.handlePasteBlur();

		form.csvText = `${FOREIGN_CSV}\n2026-01-03,12,oil`;
		await form.handlePasteBlur();

		expect(mocks.detectImportSource).toHaveBeenCalledTimes(2);
	});

	test('after a failed detection, leaving the paste box again tries again', async () => {
		mocks.detectImportSource.mockRejectedValueOnce(new Error('offline'));
		const form = new ImportExpensesForm(() => [CAMRY]);
		form.csvText = FOREIGN_CSV;
		await form.handlePasteBlur();

		await form.handlePasteBlur();

		expect(mocks.detectImportSource).toHaveBeenCalledTimes(2);
		expect(form.manualColumns).toMatchObject({ amount: 'Spent' });
	});

	test('after a failed preview, leaving the paste box again previews again', async () => {
		mocks.importExpensesCsv.mockRejectedValueOnce(new Error('offline'));
		const form = new ImportExpensesForm(() => [CAMRY]);
		form.csvText = FOREIGN_CSV;
		await form.handlePasteBlur();
		expect(form.preview).toBeNull();
		form.setColumnField('Kind', 'category');
		await Promise.resolve();
		mocks.importExpensesCsv.mockRejectedValueOnce(new Error('offline'));
		await form.runPreview();
		expect(form.preview).toBeNull();

		await form.handlePasteBlur();

		expect(form.preview).not.toBeNull();
		expect(form.manualColumns).toMatchObject({ category: 'Kind' });
		expect(mocks.detectImportSource).toHaveBeenCalledTimes(1);
	});

	test('a file over the size limit is refused before it is read', async () => {
		const form = new ImportExpensesForm(() => [CAMRY]);
		const text = vi.fn(() => Promise.resolve(''));
		const huge = { name: 'huge.csv', size: 6_000_000, text } as unknown as File;

		await form.loadFile(huge);

		expect(text).not.toHaveBeenCalled();
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		expect(form.fileName).toBeNull();
		expect(mocks.addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'error', message: expect.stringMatching(/5 MB/) })
		);
	});
});

describe('the import result names skipped duplicates', () => {
	async function commitWith(imported: number, duplicates: number): Promise<void> {
		const form = new ImportExpensesForm(() => [CAMRY]);
		form.csvText = 'date,vehicle,category,amount\n2026-01-02,Camry,fuel,40';
		await form.handlePasteBlur();
		mocks.importExpensesCsv.mockResolvedValueOnce(result({ dryRun: false, imported, duplicates }));
		await form.commit(() => {});
	}

	test('every row already imported says so instead of "Imported 0"', async () => {
		await commitWith(0, 3);

		expect(messages()).toContain('Nothing new to import: 3 expenses were already imported.');
		expect(messages().join(' ')).not.toMatch(/Imported 0/);
	});

	test('a partial import counts both the new and the skipped rows', async () => {
		await commitWith(2, 1);

		expect(messages()).toContain('Imported 2 expenses, skipped 1 already imported');
	});

	test('with no duplicates the message is unchanged', async () => {
		await commitWith(3, 0);

		expect(messages()).toContain('Imported 3 expenses');
	});
});
