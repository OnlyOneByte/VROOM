import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Vehicle } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type {
	DetectedImportFormat,
	ImportChoiceField,
	ImportFormatChoices
} from '#lib/types/import-mapping.ts';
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

const ALL_CHOICES: ImportChoiceField[] = ['dateFormat', 'distanceUnit', 'volumeUnit'];

function detected(
	id: string,
	label: string,
	defaults: ImportFormatChoices,
	unresolved: ImportChoiceField[]
): DetectedImportFormat {
	return { id, label, defaults: { ...defaults, unresolved } };
}

const FUELLY_CHOICES: ImportFormatChoices = {
	dateFormat: 'mdy',
	distanceUnit: 'miles',
	volumeUnit: 'gallons_us'
};
const FUELLY_OPEN = detected('fuelly', 'Fuelly', FUELLY_CHOICES, ALL_CHOICES);
const FUELLY_SETTLED = detected('fuelly', 'Fuelly', FUELLY_CHOICES, []);
const FUELLY_DATES_SETTLED = detected('fuelly', 'Fuelly', FUELLY_CHOICES, [
	'distanceUnit',
	'volumeUnit'
]);
const DRIVVO_OPEN = detected(
	'drivvo',
	'Drivvo',
	{ dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' },
	ALL_CHOICES
);

const CSV = 'Date,Odometer,Fill Amount,Price\n04/03/2026,1000,10,40.00';

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

function storedPicks(owner: string) {
	const stored = localStorage.getItem(importPicksKey(owner));
	return stored === null ? null : JSON.parse(stored);
}

function previewResult(): ExpenseImportResult {
	return { dryRun: true, imported: 1, readyCount: 1, errorCount: 0, totalRows: 1, rows: [] };
}

function commitLater(form: ImportExpensesForm) {
	const response = deferred<ExpenseImportResult>();
	mocks.importExpensesCsv.mockReturnValueOnce(response.promise);
	const committed = form.commit(vi.fn());
	return { response, committed };
}

async function detect(preset: DetectedImportFormat) {
	mocks.detectImportSource.mockResolvedValue(preset);
	const form = new ImportExpensesForm(() => [CAMRY]);
	await form.loadFile(new File([CSV], 'log.csv'));
	return form;
}

async function importWithPicks(
	preset: DetectedImportFormat,
	picks: (form: ImportExpensesForm) => void
) {
	const form = await detect(preset);
	picks(form);
	await form.runPreview();
	return form;
}

function pickEuropean(form: ImportExpensesForm) {
	form.setManualDateFormat('dmy');
	form.setManualDistanceUnit('kilometers');
	form.setManualVolumeUnit('liters');
}

async function rememberEuropeanFuelly() {
	const form = await importWithPicks(FUELLY_OPEN, pickEuropean);
	expect(await form.commit(vi.fn())).toBe(true);
}

function lastSentMapping() {
	return mocks.importExpensesCsv.mock.lastCall?.[2];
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
	test('a first import leaves every unresolved choice to pick, with no remembered note', async () => {
		const form = await detect(FUELLY_OPEN);

		expect(form.pendingChoices).toEqual(ALL_CHOICES);
		expect(form.needsChoices).toBe(true);
		expect(form.rememberedChoices).toEqual([]);
		expect(form.rememberedChoiceNote).toBe('');
	});

	test('after a successful import, the next import of the same preset pre-fills those picks as settled choices and sends them', async () => {
		await rememberEuropeanFuelly();

		const next = await detect(FUELLY_OPEN);
		await next.runPreview();

		expect(next.manualDateFormat).toBe('dmy');
		expect(next.manualDistanceUnit).toBe('kilometers');
		expect(next.manualVolumeUnit).toBe('liters');
		expect(next.pendingChoices).toEqual([]);
		expect(next.needsChoices).toBe(false);
		expect(next.rememberedChoiceNote).toBe(
			'The date format, odometer unit, and volume unit start from your last Fuelly import, so change them below if this file differs.'
		);
		expect(lastSentMapping()).toEqual(
			expect.objectContaining({
				source: 'fuelly',
				dateFormat: 'dmy',
				distanceUnit: 'kilometers',
				volumeUnit: 'liters'
			})
		);
		expect(await next.commit(vi.fn())).toBe(true);
	});

	test('a choice the file settles keeps the detected value over the remembered one', async () => {
		await rememberEuropeanFuelly();

		const next = await detect(FUELLY_DATES_SETTLED);

		expect(next.manualDateFormat).toBe('mdy');
		expect(next.manualDistanceUnit).toBe('kilometers');
		expect(next.manualVolumeUnit).toBe('liters');
		expect(next.rememberedChoices).toEqual(['distanceUnit', 'volumeUnit']);
		expect(next.rememberedChoiceNote).toBe(
			'The odometer unit and volume unit start from your last Fuelly import, so change them below if this file differs.'
		);
	});

	test('a file that settles every choice sends the same request as without remembered picks', async () => {
		const fresh = await detect(FUELLY_SETTLED);
		await fresh.runPreview();
		const withoutMemory = lastSentMapping();

		await rememberEuropeanFuelly();
		const next = await detect(FUELLY_SETTLED);
		await next.runPreview();

		expect(lastSentMapping()).toEqual(withoutMemory);
		expect(next.rememberedChoiceNote).toBe('');
	});

	test('a file-settled choice is not remembered over the last one the person picked', async () => {
		await rememberEuropeanFuelly();

		const settled = await detect(FUELLY_SETTLED);
		await settled.runPreview();
		expect(await settled.commit(vi.fn())).toBe(true);

		expect(storedPicks('user-a').fuelly).toEqual({
			dateFormat: 'dmy',
			distanceUnit: 'kilometers',
			volumeUnit: 'liters'
		});
	});

	test('a choice the person changes against what the file settles is remembered', async () => {
		const form = await importWithPicks(FUELLY_SETTLED, f => f.setManualDateFormat('dmy'));
		expect(await form.commit(vi.fn())).toBe(true);

		expect(storedPicks('user-a').fuelly).toEqual({ dateFormat: 'dmy' });
		expect((await detect(FUELLY_OPEN)).pendingChoices).toEqual(['distanceUnit', 'volumeUnit']);
	});

	test('a pre-filled pick the person changes is remembered as changed', async () => {
		await rememberEuropeanFuelly();

		const next = await importWithPicks(FUELLY_OPEN, f => f.setManualVolumeUnit('gallons_uk'));
		expect(await next.commit(vi.fn())).toBe(true);

		expect(storedPicks('user-a').fuelly).toEqual({
			dateFormat: 'dmy',
			distanceUnit: 'kilometers',
			volumeUnit: 'gallons_uk'
		});
	});

	test('picks are not remembered when the import fails or is never committed', async () => {
		await importWithPicks(FUELLY_OPEN, pickEuropean);
		const failed = await importWithPicks(FUELLY_OPEN, pickEuropean);
		mocks.importExpensesCsv.mockRejectedValueOnce(new Error('boom'));
		expect(await failed.commit(vi.fn())).toBe(false);

		expect(localStorage.length).toBe(0);
		expect((await detect(FUELLY_OPEN)).pendingChoices).toEqual(ALL_CHOICES);
	});

	test('picks are kept per preset: Fuelly picks do not pre-fill a Drivvo import', async () => {
		await rememberEuropeanFuelly();

		const drivvo = await detect(DRIVVO_OPEN);
		expect(drivvo.pendingChoices).toEqual(ALL_CHOICES);
		drivvo.setManualDateFormat('mdy');
		drivvo.setManualDistanceUnit('miles');
		drivvo.setManualVolumeUnit('gallons_uk');
		await drivvo.runPreview();
		expect(await drivvo.commit(vi.fn())).toBe(true);

		const fuelly = await detect(FUELLY_OPEN);
		expect(fuelly.manualDateFormat).toBe('dmy');
		expect(fuelly.manualVolumeUnit).toBe('liters');
		const drivvoAgain = await detect(DRIVVO_OPEN);
		expect(drivvoAgain.manualDateFormat).toBe('mdy');
		expect(drivvoAgain.manualDistanceUnit).toBe('miles');
		expect(drivvoAgain.manualVolumeUnit).toBe('gallons_uk');
		expect(drivvoAgain.rememberedChoiceNote).toContain('your last Drivvo import');
	});

	test('another account in the same browser sees no remembered picks', async () => {
		await rememberEuropeanFuelly();

		setOfflineQueueOwner('user-b');
		const other = await detect(FUELLY_OPEN);

		expect(other.pendingChoices).toEqual(ALL_CHOICES);
		expect(other.rememberedChoices).toEqual([]);
		expect(other.manualDateFormat).toBe('mdy');
		expect(localStorage.getItem(importPicksKey('user-b'))).toBeNull();
	});

	test('nothing is remembered without a signed-in account', async () => {
		setOfflineQueueOwner(null);
		await rememberEuropeanFuelly();

		expect(localStorage.length).toBe(0);
		expect((await detect(FUELLY_OPEN)).pendingChoices).toEqual(ALL_CHOICES);
	});

	test('a damaged or foreign stored value is ignored and leaves the choice to pick', async () => {
		localStorage.setItem(
			importPicksKey('user-a'),
			JSON.stringify({
				fuelly: { dateFormat: 'iso', distanceUnit: 'leagues', volumeUnit: 'liters' }
			})
		);

		const next = await detect(FUELLY_OPEN);

		expect(next.pendingChoices).toEqual(['dateFormat', 'distanceUnit']);
		expect(next.manualDateFormat).toBe('mdy');
		expect(next.manualVolumeUnit).toBe('liters');

		localStorage.setItem(importPicksKey('user-a'), '{not json');
		expect((await detect(FUELLY_OPEN)).pendingChoices).toEqual(ALL_CHOICES);
	});

	test('remembers the picks the import was sent with, not ones changed while it was importing', async () => {
		const form = await importWithPicks(FUELLY_OPEN, pickEuropean);
		const { response, committed } = commitLater(form);

		form.setManualDateFormat('mdy');
		form.setManualDistanceUnit('miles');
		form.setManualVolumeUnit('gallons_uk');
		response.resolve({ ...previewResult(), dryRun: false });
		expect(await committed).toBe(true);

		expect(storedPicks('user-a')).toEqual({
			fuelly: { dateFormat: 'dmy', distanceUnit: 'kilometers', volumeUnit: 'liters' }
		});
	});

	test('remembers the picks under the preset the import was sent for, even if another file is loaded meanwhile', async () => {
		const form = await importWithPicks(FUELLY_OPEN, pickEuropean);
		const { response, committed } = commitLater(form);

		mocks.detectImportSource.mockResolvedValue(DRIVVO_OPEN);
		await form.loadFile(new File([CSV], 'drivvo.csv'));
		form.setManualDistanceUnit('miles');
		response.resolve({ ...previewResult(), dryRun: false });
		await committed;

		expect(Object.keys(storedPicks('user-a'))).toEqual(['fuelly']);
		expect(storedPicks('user-a').fuelly.distanceUnit).toBe('kilometers');
	});

	test('a response that lands after switching accounts is kept for the account that sent it', async () => {
		const form = await importWithPicks(FUELLY_OPEN, pickEuropean);
		const { response, committed } = commitLater(form);

		setOfflineQueueOwner('user-b');
		response.resolve({ ...previewResult(), dryRun: false });
		await committed;

		expect(localStorage.getItem(importPicksKey('user-b'))).toBeNull();
		expect((await detect(FUELLY_OPEN)).pendingChoices).toEqual(ALL_CHOICES);
		setOfflineQueueOwner('user-a');
		expect((await detect(FUELLY_OPEN)).manualDistanceUnit).toBe('kilometers');
	});

	test("a response that lands after another tab removed this account's device data remembers nothing", async () => {
		for (const alreadyRemembered of [false, true]) {
			localStorage.clear();
			if (alreadyRemembered) await rememberEuropeanFuelly();
			const form = await importWithPicks(DRIVVO_OPEN, pickEuropean);
			const { response, committed } = commitLater(form);

			localStorage.removeItem(importPicksKey('user-a'));
			response.resolve({ ...previewResult(), dryRun: false });
			expect(await committed).toBe(true);

			expect(localStorage.getItem(importPicksKey('user-a'))).toBeNull();
		}
	});

	test('a failed first import leaves nothing stored', async () => {
		const form = await importWithPicks(FUELLY_OPEN, pickEuropean);
		const { response, committed } = commitLater(form);
		expect(localStorage.getItem(importPicksKey('user-a'))).toBe('{}');

		response.reject(new Error('boom'));
		expect(await committed).toBe(false);

		expect(localStorage.length).toBe(0);
	});
});
