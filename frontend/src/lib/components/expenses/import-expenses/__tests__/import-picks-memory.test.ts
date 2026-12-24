import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type { DetectedImportFormat } from '#lib/types/import-mapping.ts';
import { ImportExpensesForm } from '../import-expenses-form.svelte';
import {
	forgetImportPicks,
	importPicksKey,
	rememberedPicksFor,
	type ImportPicks
} from '../import-picks-memory';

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

const LABELLED_METRIC_FUELLY: DetectedImportFormat = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: {
		dateFormat: 'mdy',
		distanceUnit: 'kilometers',
		volumeUnit: 'liters',
		unresolved: ['distanceUnit', 'volumeUnit']
	}
};

const UNLABELLED_VOLUME_FUELLY: DetectedImportFormat = {
	id: 'fuelly',
	label: 'Fuelly',
	defaults: {
		dateFormat: 'mdy',
		distanceUnit: 'miles',
		volumeUnit: 'gallons_us',
		unresolved: ['volumeUnit']
	}
};

const UNLABELLED_VOLUME_CSV = 'Date,Odometer (mi),Fill Amount,Price\n03/25/2026,1000,10,40.00';
const GALLON_LABELLED_CSV = 'Date,Odometer (mi),Fill Amount (gal),Price\n03/26/2026,1100,10,40.00';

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

const METRIC_PICKS: Required<ImportPicks> = {
	dateFormat: 'dmy',
	distanceUnit: 'kilometers',
	volumeUnit: 'liters'
};

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>(settle => (resolve = settle));
	return { promise, resolve };
}

function storedPicks(owner: string) {
	return JSON.parse(localStorage.getItem(importPicksKey(owner)) ?? 'null');
}

async function openReadyForm(): Promise<ImportExpensesForm> {
	const form = await openFile(AMBIGUOUS_FUELLY);
	form.setManualDateFormat(METRIC_PICKS.dateFormat);
	form.setManualDistanceUnit(METRIC_PICKS.distanceUnit);
	form.setManualVolumeUnit(METRIC_PICKS.volumeUnit);
	await flush();
	return form;
}

async function importWithPicks(
	detected: DetectedImportFormat,
	chosen: ImportPicks = {}
): Promise<void> {
	const picks = { ...METRIC_PICKS, ...chosen };
	mocks.detectImportSource.mockResolvedValue(detected);
	const form = new ImportExpensesForm(() => [CAMRY]);
	await form.loadFile(new File([FUEL_CSV], 'fuel.csv'));
	form.setManualDateFormat(picks.dateFormat);
	form.setManualDistanceUnit(picks.distanceUnit);
	form.setManualVolumeUnit(picks.volumeUnit);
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

		expect(storedPicks('user-a')).toEqual({
			fuelly: {
				dateFormat: { pick: 'dmy', fileSaid: 'mdy' },
				distanceUnit: { pick: 'kilometers', fileSaid: 'miles' },
				volumeUnit: { pick: 'liters', fileSaid: 'gallons_us' }
			}
		});

		const next = await openFile(AMBIGUOUS_FUELLY);

		expect(next.manualDateFormat).toBe('dmy');
		expect(next.manualDistanceUnit).toBe('kilometers');
		expect(next.manualVolumeUnit).toBe('liters');
		expect(next.pendingChoices).toEqual(['dateFormat', 'distanceUnit', 'volumeUnit']);
		expect(next.rememberedToConfirm).toEqual(['dateFormat', 'distanceUnit', 'volumeUnit']);
		expect(next.preview).toBeNull();
		mocks.importExpensesCsv.mockClear();

		next.confirmRememberedChoices();
		await flush();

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

	test('a choice the file settles keeps what the file says, and the open one is pre-filled but still asked', async () => {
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
		expect(labelled.pendingChoices).toEqual(['dateFormat']);
		expect(labelled.rememberedToConfirm).toEqual(['dateFormat']);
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
			JSON.stringify({
				fuelly: {
					dateFormat: { pick: 'iso', fileSaid: 'mdy' },
					distanceUnit: { pick: 'kilometers', fileSaid: 'miles' },
					volumeUnit: { pick: 7, fileSaid: 'gallons_us' }
				}
			})
		);

		expect(rememberedPicksFor('fuelly', AMBIGUOUS_FUELLY.defaults!)).toEqual({
			distanceUnit: 'kilometers'
		});
	});
});

describe('remembered picks never override what the next file says', () => {
	test('a file whose labels contradict the remembered units keeps its own units and asks again', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY, { distanceUnit: 'miles', volumeUnit: 'gallons_us' });

		const metric = await openFile(LABELLED_METRIC_FUELLY);

		expect(metric.manualDistanceUnit).toBe('kilometers');
		expect(metric.manualVolumeUnit).toBe('liters');
		expect(metric.pendingChoices).toEqual(['distanceUnit', 'volumeUnit']);
		expect(metric.rememberedChoices).toEqual([]);
		expect(metric.preview).toBeNull();
	});

	test('a date order the file reads differently from the remembered file asks again', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY);

		const provedDmy = await openFile({
			...AMBIGUOUS_FUELLY,
			defaults: { ...AMBIGUOUS_FUELLY.defaults, dateFormat: 'dmy' }
		});

		expect(provedDmy.manualDateFormat).toBe('dmy');
		expect(provedDmy.pendingChoices).toContain('dateFormat');
		expect(provedDmy.rememberedChoices).not.toContain('dateFormat');
	});

	test('a remembered pick on a file with conflicting evidence is pre-selected and still waits for confirmation', async () => {
		mocks.detectImportSource.mockResolvedValue(UNLABELLED_VOLUME_FUELLY);
		const first = new ImportExpensesForm(() => [CAMRY]);
		await first.loadFile(new File([UNLABELLED_VOLUME_CSV], 'fuel.csv'));
		first.setManualVolumeUnit('liters');
		await flush();
		mocks.importExpensesCsv.mockResolvedValueOnce(previewResult({ dryRun: false, imported: 1 }));
		expect(await first.commit(vi.fn())).toBe(true);
		mocks.importExpensesCsv.mockClear();

		mocks.detectImportSource.mockResolvedValue(UNLABELLED_VOLUME_FUELLY);
		const gallons = new ImportExpensesForm(() => [CAMRY]);
		await gallons.loadFile(new File([GALLON_LABELLED_CSV], 'fuel.csv'));
		await flush();

		expect(gallons.manualVolumeUnit).toBe('liters');
		expect(gallons.pendingChoices).toEqual(['volumeUnit']);
		expect(gallons.rememberedToConfirm).toEqual(['volumeUnit']);
		expect(gallons.needsChoices).toBe(true);
		expect(gallons.preview).toBeNull();
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		expect(await gallons.commit(vi.fn())).toBe(false);

		gallons.setManualVolumeUnit('gallons_us');
		await flush();

		expect(gallons.needsChoices).toBe(false);
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
			GALLON_LABELLED_CSV,
			true,
			expect.objectContaining({ volumeUnit: 'gallons_us' })
		);
	});

	test('the fields filled from the last import are named until the user changes them', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY);
		const next = await openFile(AMBIGUOUS_FUELLY);

		expect(next.rememberedChoices).toEqual(['dateFormat', 'distanceUnit', 'volumeUnit']);
		next.setManualVolumeUnit('gallons_uk');
		expect(next.rememberedChoices).toEqual(['dateFormat', 'distanceUnit']);
	});
});

describe('the picks saved belong to the import that was sent', () => {
	test('changing a pick while the import is in flight saves the picks that were sent', async () => {
		const form = await openReadyForm();
		const commit = deferred<ExpenseImportResult>();
		mocks.importExpensesCsv.mockReturnValueOnce(commit.promise);

		const committing = form.commit(vi.fn());
		form.setManualVolumeUnit('gallons_uk');
		commit.resolve(previewResult({ dryRun: false, imported: 1 }));
		expect(await committing).toBe(true);

		expect(storedPicks('user-a')?.fuelly?.volumeUnit).toEqual({
			pick: 'liters',
			fileSaid: 'gallons_us'
		});
	});

	test('closing the dialog while the import is in flight still saves its picks', async () => {
		const form = await openReadyForm();
		const commit = deferred<ExpenseImportResult>();
		mocks.importExpensesCsv.mockReturnValueOnce(commit.promise);

		const committing = form.commit(vi.fn());
		form.reset();
		commit.resolve(previewResult({ dryRun: false, imported: 1 }));
		expect(await committing).toBe(true);

		expect(storedPicks('user-a')?.fuelly?.dateFormat).toEqual({ pick: 'dmy', fileSaid: 'mdy' });
	});

	test('an import that finishes after the session changed accounts saves nothing for either', async () => {
		const form = await openReadyForm();
		const commit = deferred<ExpenseImportResult>();
		mocks.importExpensesCsv.mockReturnValueOnce(commit.promise);

		const committing = form.commit(vi.fn());
		mocks.owner = 'user-b';
		commit.resolve(previewResult({ dryRun: false, imported: 1 }));
		expect(await committing).toBe(true);

		expect(storedPicks('user-a')).toBeNull();
		expect(storedPicks('user-b')).toBeNull();
	});

	test('an import that finishes after sign-out cleared the picks does not write them back', async () => {
		await importWithPicks(AMBIGUOUS_FUELLY);
		const form = await openReadyForm();
		const commit = deferred<ExpenseImportResult>();
		mocks.importExpensesCsv.mockReturnValueOnce(commit.promise);

		const committing = form.commit(vi.fn());
		forgetImportPicks('user-a');
		commit.resolve(previewResult({ dryRun: false, imported: 1 }));
		expect(await committing).toBe(true);

		expect(storedPicks('user-a')).toBeNull();
	});

	test('a sign-out in another tab, while this tab still has the account, also stops the write', async () => {
		const form = await openReadyForm();
		const commit = deferred<ExpenseImportResult>();
		mocks.importExpensesCsv.mockReturnValueOnce(commit.promise);

		const committing = form.commit(vi.fn());
		localStorage.setItem('vroom.import.picks.signed-out', 'other-tab');
		commit.resolve(previewResult({ dryRun: false, imported: 1 }));
		expect(await committing).toBe(true);

		expect(mocks.owner).toBe('user-a');
		expect(storedPicks('user-a')).toBeNull();
	});
});
