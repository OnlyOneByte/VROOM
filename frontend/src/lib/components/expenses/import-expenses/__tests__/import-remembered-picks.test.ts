import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type { DetectedImportFormat } from '#lib/types/import-mapping.ts';
import { setOfflineQueueOwner } from '#lib/utils/offline-owner.ts';
import { ImportExpensesForm } from '../import-expenses-form.svelte';
import { importPicksKey } from '../import-picks-memory';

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

const FUELLY: DetectedImportFormat = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: { dateFormat: 'mdy', distanceUnit: 'miles', volumeUnit: 'gallons_us' }
};
const DRIVVO: DetectedImportFormat = {
	id: 'drivvo',
	label: 'Drivvo',
	defaults: { dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' }
};

const AMBIGUOUS_CSV = 'Date,Odometer,Fill Amount,Price\n04/03/2026,1000,10,40.00';
const MONTH_FIRST_CSV = 'Date,Odometer,Fill Amount,Price\n03/25/2026,1000,10,40.00';

function previewResult(): ExpenseImportResult {
	return { dryRun: true, imported: 1, readyCount: 1, errorCount: 0, totalRows: 1, rows: [] };
}

async function importWithPicks(
	preset: DetectedImportFormat,
	picks: (form: ImportExpensesForm) => void
) {
	mocks.detectImportSource.mockResolvedValue(preset);
	const form = new ImportExpensesForm(() => [CAMRY]);
	await form.loadFile(new File([AMBIGUOUS_CSV], 'log.csv'));
	picks(form);
	await form.runPreview();
	return form;
}

async function nextImport(preset: DetectedImportFormat, csv = AMBIGUOUS_CSV) {
	mocks.detectImportSource.mockResolvedValue(preset);
	const form = new ImportExpensesForm(() => [CAMRY]);
	await form.loadFile(new File([csv], 'log.csv'));
	return form;
}

function pickEuropean(form: ImportExpensesForm) {
	form.setManualDateFormat('dmy');
	form.setManualDistanceUnit('kilometers');
	form.setManualVolumeUnit('liters');
}

beforeEach(() => {
	localStorage.clear();
	vi.clearAllMocks();
	mocks.importExpensesCsv.mockResolvedValue(previewResult());
	setOfflineQueueOwner('user-a');
});

afterEach(() => {
	setOfflineQueueOwner(null);
});

describe('remembered import picks', () => {
	test('after a successful import, the next import of the same preset starts from those picks and sends them', async () => {
		const first = await importWithPicks(FUELLY, pickEuropean);
		expect(await first.commit(vi.fn())).toBe(true);

		const next = await nextImport(FUELLY);

		expect(next.manualDateFormat).toBe('dmy');
		expect(next.manualDistanceUnit).toBe('kilometers');
		expect(next.manualVolumeUnit).toBe('liters');
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
			AMBIGUOUS_CSV,
			true,
			expect.objectContaining({
				source: 'fuelly',
				dateFormat: 'dmy',
				distanceUnit: 'kilometers',
				volumeUnit: 'liters'
			})
		);
	});

	test('picks are not remembered when the import fails or is never committed', async () => {
		const abandoned = await importWithPicks(FUELLY, pickEuropean);
		expect(abandoned.manualDateFormat).toBe('dmy');
		const failed = await importWithPicks(FUELLY, pickEuropean);
		mocks.importExpensesCsv.mockRejectedValueOnce(new Error('boom'));
		expect(await failed.commit(vi.fn())).toBe(false);

		const next = await nextImport(FUELLY);

		expect(next.manualDateFormat).toBe('mdy');
		expect(next.manualDistanceUnit).toBe('miles');
		expect(next.manualVolumeUnit).toBe('gallons_us');
	});

	test('a file whose dates settle the order overrides the remembered order, but not the remembered units', async () => {
		const first = await importWithPicks(FUELLY, pickEuropean);
		await first.commit(vi.fn());

		const next = await nextImport(FUELLY, MONTH_FIRST_CSV);

		expect(next.manualDateFormat).toBe('mdy');
		expect(next.manualDistanceUnit).toBe('kilometers');
		expect(next.manualVolumeUnit).toBe('liters');
	});

	test('picks are kept per preset: Fuelly picks do not pre-fill a Drivvo import', async () => {
		const first = await importWithPicks(FUELLY, pickEuropean);
		await first.commit(vi.fn());

		const drivvo = await nextImport(DRIVVO);
		expect(drivvo.manualDateFormat).toBe('dmy');
		expect(drivvo.manualDistanceUnit).toBe('kilometers');
		drivvo.setManualDateFormat('mdy');
		drivvo.setManualDistanceUnit('miles');
		drivvo.setManualVolumeUnit('gallons_uk');
		await drivvo.runPreview();
		await drivvo.commit(vi.fn());

		const fuelly = await nextImport(FUELLY);
		expect(fuelly.manualDateFormat).toBe('dmy');
		expect(fuelly.manualVolumeUnit).toBe('liters');
		const drivvoAgain = await nextImport(DRIVVO);
		expect(drivvoAgain.manualDateFormat).toBe('mdy');
		expect(drivvoAgain.manualDistanceUnit).toBe('miles');
		expect(drivvoAgain.manualVolumeUnit).toBe('gallons_uk');
	});

	test('another account in the same browser sees no remembered picks', async () => {
		const first = await importWithPicks(FUELLY, pickEuropean);
		await first.commit(vi.fn());

		setOfflineQueueOwner('user-b');
		const other = await nextImport(FUELLY);

		expect(other.manualDateFormat).toBe('mdy');
		expect(other.manualDistanceUnit).toBe('miles');
		expect(other.manualVolumeUnit).toBe('gallons_us');
		expect(localStorage.getItem(importPicksKey('user-b'))).toBeNull();
	});

	test('nothing is remembered without a signed-in account', async () => {
		setOfflineQueueOwner(null);
		const first = await importWithPicks(FUELLY, pickEuropean);
		await first.commit(vi.fn());

		expect(localStorage.length).toBe(0);
		expect((await nextImport(FUELLY)).manualDateFormat).toBe('mdy');
	});

	test('a damaged or foreign stored value is ignored', async () => {
		localStorage.setItem(
			importPicksKey('user-a'),
			JSON.stringify({
				fuelly: { dateFormat: 'ymd', distanceUnit: 'leagues', volumeUnit: 'liters' }
			})
		);

		const next = await nextImport(FUELLY);

		expect(next.manualDateFormat).toBe('mdy');
		expect(next.manualDistanceUnit).toBe('miles');
		expect(next.manualVolumeUnit).toBe('liters');

		localStorage.setItem(importPicksKey('user-a'), '{not json');
		expect((await nextImport(FUELLY)).manualVolumeUnit).toBe('gallons_us');
	});
});
