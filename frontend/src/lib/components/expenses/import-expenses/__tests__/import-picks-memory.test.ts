import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type { DetectedImportFormat } from '#lib/types/import-mapping.ts';
import { ImportExpensesForm } from '../import-expenses-form.svelte';
import { importPicksKey, readImportPicks } from '../import-picks-memory';

const mocks = vi.hoisted(() => ({
	detectImportSource: vi.fn(),
	importExpensesCsv: vi.fn(),
	owner: null as string | null
}));

vi.mock('#lib/utils/offline-owner.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/offline-owner.ts')>()),
	currentOfflineQueueOwner: () => mocks.owner
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		detectImportSource: mocks.detectImportSource,
		importExpensesCsv: mocks.importExpensesCsv
	}
}));

vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: vi.fn(), showSuccess: vi.fn() }
}));

type LocalStorageMock = Storage & { __reset: () => void };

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

const AMBIGUOUS_FUELLY: DetectedImportFormat = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: {
		dateFormat: 'mdy',
		distanceUnit: 'miles',
		volumeUnit: 'gallons_us',
		unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit']
	}
};

const FUEL_CSV = 'Date,Odometer,Fill Amount,Price\n04/03/2026,1000,10,40.00';

function previewResult(overrides: Partial<ExpenseImportResult> = {}): ExpenseImportResult {
	return {
		dryRun: true,
		imported: 0,
		readyCount: 1,
		errorCount: 0,
		totalRows: 1,
		rows: [],
		...overrides
	};
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

async function importWithPicks(detected: DetectedImportFormat): Promise<void> {
	mocks.detectImportSource.mockResolvedValue(detected);
	const form = new ImportExpensesForm(() => [CAMRY]);
	await form.loadFile(new File([FUEL_CSV], 'fuel.csv'));
	form.setManualDateFormat('dmy');
	form.setManualDistanceUnit('kilometers');
	form.setManualVolumeUnit('liters');
	await flush();
	mocks.importExpensesCsv.mockResolvedValueOnce(previewResult({ dryRun: false, imported: 1 }));
	expect(await form.commit(vi.fn())).toBe(true);
}

async function openFile(detected: DetectedImportFormat): Promise<ImportExpensesForm> {
	mocks.detectImportSource.mockResolvedValue(detected);
	const form = new ImportExpensesForm(() => [CAMRY]);
	await form.loadFile(new File([FUEL_CSV], 'fuel.csv'));
	return form;
}

beforeEach(() => {
	vi.clearAllMocks();
	(window.localStorage as LocalStorageMock).__reset();
	mocks.importExpensesCsv.mockResolvedValue(previewResult());
	mocks.owner = 'user-a';
});

describe('the date order and units remembered per account and source app', () => {
	test('an import stores its picks for the account and preset, and the next file from that preset starts from them', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY);

		expect(JSON.parse(localStorage.getItem(importPicksKey('user-a')) ?? 'null')).toEqual({
			fuelly: { dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' }
		});

		const next = await openFile(AMBIGUOUS_FUELLY);

		expect(next.manualDateFormat).toBe('dmy');
		expect(next.manualDistanceUnit).toBe('kilometers');
		expect(next.manualVolumeUnit).toBe('liters');
		expect(next.pendingChoices).toEqual([]);
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(FUEL_CSV, true, {
			source: 'fuelly',
			columns: {},
			targetVehicle: 'v1',
			dateFormat: 'dmy',
			distanceUnit: 'kilometers',
			volumeUnit: 'liters',
			categoryMap: {}
		});
	});

	test('the picks stay with the preset and the account they were made for', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY);

		const drivvo = await openFile({ ...AMBIGUOUS_FUELLY, id: 'drivvo', label: 'Drivvo' });
		expect(drivvo.manualDateFormat).toBe('mdy');
		expect(drivvo.pendingChoices).toEqual(['dateFormat', 'distanceUnit', 'volumeUnit']);

		mocks.owner = 'user-b';
		const otherAccount = await openFile(AMBIGUOUS_FUELLY);
		expect(otherAccount.manualDistanceUnit).toBe('miles');
		expect(otherAccount.pendingChoices).toEqual(['dateFormat', 'distanceUnit', 'volumeUnit']);
	});

	test('a choice the file settles keeps what the file says over the remembered pick', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY);

		const labelled = await openFile({
			...AMBIGUOUS_FUELLY,
			defaults: {
				dateFormat: 'mdy',
				distanceUnit: 'miles',
				volumeUnit: 'gallons_us',
				unresolved: ['dateFormat']
			}
		});

		expect(labelled.manualDateFormat).toBe('dmy');
		expect(labelled.manualDistanceUnit).toBe('miles');
		expect(labelled.manualVolumeUnit).toBe('gallons_us');
		expect(labelled.pendingChoices).toEqual([]);
	});

	test('a preview alone or a failed import remembers nothing', async () => {
		const form = await openFile(AMBIGUOUS_FUELLY);
		form.setManualDateFormat('dmy');
		form.setManualDistanceUnit('kilometers');
		form.setManualVolumeUnit('liters');
		await flush();
		mocks.importExpensesCsv.mockRejectedValueOnce(new Error('network down'));

		expect(await form.commit(vi.fn())).toBe(false);

		expect(localStorage.getItem(importPicksKey('user-a'))).toBeNull();
	});

	test('nothing is remembered while signed out', async () => {
		mocks.owner = null;

		await importWithPicks(AMBIGUOUS_FUELLY);

		const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
		expect(keys.filter(key => key?.startsWith('vroom.import.picks'))).toEqual([]);
	});

	test('a stored value that is not a preset date order or a known unit is ignored', () => {
		localStorage.setItem(
			importPicksKey('user-a'),
			JSON.stringify({ fuelly: { dateFormat: 'iso', distanceUnit: 'kilometers', volumeUnit: 7 } })
		);

		expect(readImportPicks('fuelly')).toEqual({ distanceUnit: 'kilometers' });
	});
});
