import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/svelte';
import type { Vehicle } from '#lib/types/index.ts';
import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
import type {
	DetectedImportFormat,
	ImportColumnMapping,
	ImportFormatChoices
} from '#lib/types/import-mapping.ts';
import ImportExpensesDialog from '../../ImportExpensesDialog.svelte';

interface DialogCase {
	name: string;
	label: string;
	csv: string;
	devDefaults: ImportFormatChoices;
	devRequest: ImportColumnMapping & { source: string };
	defaults: ImportFormatChoices;
	picks: [string, string][];
	reimportWarning: string | null;
	request: ImportColumnMapping & { source: string };
}

const DIALOG_CASES = JSON.parse(
	readFileSync(
		resolve(
			dirname(fileURLToPath(import.meta.url)),
			'../../../../../../../backend/src/api/expenses/__tests__/fixtures/preset-dialog-requests.json'
		),
		'utf8'
	)
) as DialogCase[];

const mocks = vi.hoisted(() => ({
	detectImportSource: vi.fn(),
	getImportFormats: vi.fn(),
	importExpensesCsv: vi.fn(),
	addNotification: vi.fn(),
	owner: null as string | null
}));

vi.mock('#lib/utils/offline-owner.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/utils/offline-owner.ts')>()),
	currentOfflineQueueOwner: () => mocks.owner
}));

vi.mock('#lib/services/expense-api.ts', () => ({
	expenseApi: {
		detectImportSource: mocks.detectImportSource,
		getImportFormats: mocks.getImportFormats,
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
	label: 'Fuelly'
};

const FUEL_CSV = 'Date,Cost\n01/02/2026,40.00\n01/09/2026,42.50';
const FOREIGN_CSV = 'Transaction Date,Spent,Kind\n2026-01-02,40,gas';

function previewResult(overrides: Partial<ExpenseImportResult> = {}): ExpenseImportResult {
	return {
		dryRun: true,
		imported: 0,
		readyCount: 2,
		errorCount: 0,
		totalRows: 2,
		rows: [],
		...overrides
	};
}

function renderDialog(vehicles: Vehicle[] = [CAMRY]) {
	const onImported = vi.fn();
	const view = render(ImportExpensesDialog, { open: true, vehicles, onImported });
	return { ...view, onImported };
}

async function chooseFile(content: string, name: string): Promise<void> {
	const input = document.getElementById('import-csv-file') as HTMLInputElement;
	Object.defineProperty(input, 'files', {
		value: [new File([content], name, { type: 'text/csv' })],
		configurable: true
	});
	await fireEvent.change(input);
}

async function pick(label: string, option: string): Promise<void> {
	const trigger = screen.getByLabelText(label);
	await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
	await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
	const item = await screen.findByRole('option', { name: option });
	await fireEvent.pointerUp(item, { button: 0, pointerType: 'mouse' });
	await fireEvent.click(item);
}

function importButton(): HTMLButtonElement {
	return screen.getByRole('button', {
		name: /^Import \d+ expenses?$|Importing|Updating/
	}) as HTMLButtonElement;
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.owner = null;
	localStorage.clear();
	mocks.detectImportSource.mockResolvedValue(null);
	mocks.getImportFormats.mockResolvedValue({
		formats: [
			{ id: 'fuelio', label: 'Fuelio' },
			{ id: 'fuelly', label: 'Fuelly' }
		],
		accept: ['.csv', 'text/csv']
	});
	mocks.importExpensesCsv.mockResolvedValue(previewResult());
});

describe('ImportExpensesDialog', () => {
	test('Import is off while a re-preview updates the result, and the new result is announced', async () => {
		let land: (value: ExpenseImportResult) => void = () => {};
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		mocks.importExpensesCsv
			.mockResolvedValueOnce(previewResult({ unmappedCategories: ['Tolls'] }))
			.mockReturnValue(new Promise(resolve => (land = resolve)));
		renderDialog();
		await chooseFile(FUEL_CSV, 'fuel.csv');
		await waitFor(() => expect(importButton()).toBeEnabled());

		const trigger = await screen.findByLabelText('Category for Tolls');
		await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
		const option = await screen.findByRole('option', { name: 'Maintenance' });
		await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
		await fireEvent.click(option);
		await waitFor(() =>
			expect(screen.getByRole('status')).toHaveTextContent('Updating the preview…')
		);

		expect(screen.getByText('2 ready')).toBeInTheDocument();
		expect(importButton()).toBeDisabled();
		expect(importButton()).toHaveTextContent('Updating…');

		land(previewResult({ readyCount: 1, errorCount: 1, totalRows: 2 }));
		await waitFor(() =>
			expect(screen.getByRole('status')).toHaveTextContent(
				'Preview: 1 ready, 1 row needs attention.'
			)
		);
		expect(importButton()).toHaveTextContent('Import 1 expense');
		expect(importButton()).toBeEnabled();
	});

	test('a re-preview with the same counts announces the result once and clears Updating…', async () => {
		let land: (value: ExpenseImportResult) => void = () => {};
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		mocks.importExpensesCsv
			.mockResolvedValueOnce(previewResult({ unmappedCategories: ['Tolls'] }))
			.mockReturnValue(new Promise(resolve => (land = resolve)));
		renderDialog();
		await chooseFile(FUEL_CSV, 'fuel.csv');
		await waitFor(() => expect(importButton()).toBeEnabled());
		const status = screen.getByRole('status');

		const trigger = await screen.findByLabelText('Category for Tolls');
		await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
		const option = await screen.findByRole('option', { name: 'Maintenance' });
		await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
		await fireEvent.click(option);
		await waitFor(() => expect(status).toHaveTextContent('Updating the preview…'));
		expect(screen.getByTestId('preview-updating')).toBeInTheDocument();

		const announced: string[] = [];
		new MutationObserver(() => announced.push(status.textContent?.trim() ?? '')).observe(status, {
			childList: true,
			characterData: true,
			subtree: true
		});
		land(previewResult());

		await waitFor(() => expect(status).toHaveTextContent('Preview: 2 ready.'));
		await new Promise(resolve => setTimeout(resolve, 50));
		expect(announced.filter(text => text === 'Preview: 2 ready.')).toHaveLength(1);
		expect(screen.queryByTestId('preview-updating')).toBeNull();
		expect(importButton()).toHaveTextContent('Import 2 expenses');
		expect(importButton()).toBeEnabled();
	});

	test('a category remap keeps its row and keyboard focus through the re-preview', async () => {
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		mocks.importExpensesCsv
			.mockResolvedValueOnce(previewResult({ unmappedCategories: ['Tolls'] }))
			.mockResolvedValue(previewResult({ unmappedCategories: [] }));
		renderDialog();
		await chooseFile(FUEL_CSV, 'fuel.csv');

		const trigger = await screen.findByLabelText('Category for Tolls');
		trigger.focus();
		await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
		const option = await screen.findByRole('option', { name: 'Maintenance' });
		await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
		await fireEvent.click(option);
		await waitFor(() => expect(mocks.importExpensesCsv).toHaveBeenCalledTimes(2));

		expect(screen.getByLabelText('Category for Tolls')).toBe(trigger);
		expect(trigger).toHaveTextContent('Maintenance');
		expect(document.activeElement).toBe(trigger);
	});

	test('names the formats and file types the server lists', async () => {
		renderDialog();

		await waitFor(() =>
			expect(
				screen.getByText(/a fuel log from another app such as Fuelio or Fuelly/)
			).toBeInTheDocument()
		);
		expect(screen.getByText('Choose a .csv file')).toBeInTheDocument();
		expect(mocks.getImportFormats).toHaveBeenCalledTimes(1);
	});

	test('still opens when the format list cannot load', async () => {
		mocks.getImportFormats.mockRejectedValue(new Error('offline'));
		renderDialog();

		await waitFor(() => expect(screen.getByText('Choose a file')).toBeInTheDocument());
		expect(screen.getByText(/a fuel log from another app —/)).toBeInTheDocument();
	});

	test('starts with nothing to import and the import button disabled', () => {
		renderDialog();

		expect(screen.getByText('Import CSV')).toBeInTheDocument();
		expect(importButton()).toHaveTextContent('Import 0 expenses');
		expect(importButton()).toBeDisabled();
	});

	test('a detected fuel log previews and imports its ready rows, then closes', async () => {
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		const { onImported } = renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		await waitFor(() => expect(importButton()).toHaveTextContent('Import 2 expenses'));
		expect(screen.getByText('Fuelly')).toBeInTheDocument();
		expect(screen.getByText('2 ready')).toBeInTheDocument();
		expect(importButton()).toBeEnabled();

		mocks.importExpensesCsv.mockResolvedValueOnce(previewResult({ dryRun: false, imported: 2 }));
		await fireEvent.click(importButton());

		await waitFor(() => expect(onImported).toHaveBeenCalledOnce());
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
			FUEL_CSV,
			false,
			expect.objectContaining({ source: 'fuelly' })
		);
		await waitFor(() => expect(screen.queryByText('Import CSV')).toBeNull());
	});

	test('the preview names the detected app, its dates and its first rows', async () => {
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		const raw = (day: number, amount: string) => ({
			vehicle: '',
			category: 'fuel',
			amount,
			date: new Date(2026, 0, day, 12).toISOString()
		});
		mocks.importExpensesCsv.mockResolvedValue(
			previewResult({
				rows: [
					{ row: 2, status: 'ready', raw: raw(2, '40') },
					{ row: 3, status: 'ready', raw: raw(9, '42.5') }
				]
			})
		);
		renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		const sample = await screen.findByTestId('import-preview-sample');
		expect(sample).toHaveTextContent('From Fuelly · Jan 2, 2026 to Jan 9, 2026');
		expect(sample).toHaveTextContent('Jan 9, 2026 Fuel & charging $42.50');
	});

	test('a single ready row is labelled in the singular', async () => {
		mocks.importExpensesCsv.mockResolvedValue(previewResult({ readyCount: 1, totalRows: 1 }));
		renderDialog();

		await chooseFile('date,vehicle,category,amount\n2026-01-02,Camry,fuel,40', 'vroom.csv');

		await waitFor(() => expect(importButton()).toHaveTextContent('Import 1 expense'));
	});

	test('a re-import warning shows as a warning, and ordinary import notes stay neutral', async () => {
		const note = 'This file lists 1 photo. Photos are not imported.';
		const warning = 'Rows imported from this file before may be imported again.';
		mocks.importExpensesCsv.mockResolvedValue(
			previewResult({ notices: [note], reimportWarning: warning })
		);
		renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		const shown = await screen.findByTestId('import-reimport-warning');
		expect(shown).toHaveTextContent(warning);
		expect(shown).toHaveClass('text-warning');
		const notes = screen.getByTestId('import-notices');
		expect(notes).toHaveTextContent(note);
		expect(notes).not.toHaveTextContent(warning);
		expect(notes).not.toHaveClass('text-warning');
		expect(notes).toHaveClass('text-card-foreground');
	});

	test("a detected preset shows its date order and unit pickers, pre-filled with the file's defaults", async () => {
		mocks.detectImportSource.mockResolvedValue({
			...FUELLY,
			defaults: { dateFormat: 'dmy', distanceUnit: 'miles', volumeUnit: 'gallons_us' }
		});
		renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		await waitFor(() => expect(screen.getByTestId('preset-format-choices')).toBeInTheDocument());
		expect(screen.getByLabelText('Date format')).toHaveTextContent('EU (DD/MM/YYYY)');
		expect(screen.getByLabelText('Odometer unit')).toHaveTextContent('Miles');
		expect(screen.getByLabelText('Volume unit')).toHaveTextContent('Gallons (US)');
		expect(screen.queryByTestId('column-mapping')).toBeNull();

		const trigger = screen.getByLabelText('Date format');
		await fireEvent.pointerDown(trigger, { button: 0, pointerType: 'mouse' });
		await fireEvent.pointerUp(trigger, { button: 0, pointerType: 'mouse' });
		expect(screen.queryByRole('option', { name: 'ISO (YYYY-MM-DD)' })).toBeNull();
		const option = await screen.findByRole('option', { name: 'US (MM/DD/YYYY)' });
		await fireEvent.pointerUp(option, { button: 0, pointerType: 'mouse' });
		await fireEvent.click(option);

		await waitFor(() =>
			expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
				FUEL_CSV,
				true,
				expect.objectContaining({ source: 'fuelly', dateFormat: 'mdy' })
			)
		);
	});

	for (const dialogCase of DIALOG_CASES) {
		test(`${dialogCase.name}: dev's detected choices, accepted, send dev's request`, async () => {
			mocks.detectImportSource.mockResolvedValue({
				id: dialogCase.devRequest.source,
				label: dialogCase.label,
				defaults: dialogCase.devDefaults
			});
			renderDialog();

			await chooseFile(dialogCase.csv, 'export.csv');
			await waitFor(() => expect(importButton()).toBeEnabled());
			expect(screen.queryByTestId('preset-choices-needed')).toBeNull();
			expect(mocks.importExpensesCsv).toHaveBeenCalledTimes(1);
			expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
				dialogCase.csv,
				true,
				dialogCase.devRequest
			);
		});
	}

	for (const dialogCase of DIALOG_CASES) {
		const dateOpen = dialogCase.defaults.unresolved?.includes('dateFormat') ?? false;
		test(`${dialogCase.name}: the dialog sends the request the backend replay test imports`, async () => {
			mocks.detectImportSource.mockResolvedValue({
				id: dialogCase.request.source,
				label: dialogCase.label,
				defaults: dialogCase.defaults
			});
			mocks.importExpensesCsv.mockResolvedValue(
				previewResult(
					dialogCase.reimportWarning ? { reimportWarning: dialogCase.reimportWarning } : {}
				)
			);
			const { onImported } = renderDialog();

			await chooseFile(dialogCase.csv, 'export.csv');
			await waitFor(() => expect(screen.getByLabelText('Date format')).toBeInTheDocument());
			if (dateOpen) {
				expect(screen.getByLabelText('Date format')).toHaveTextContent('Choose…');
				expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent('date format');
			} else {
				expect(screen.getByLabelText('Date format')).not.toHaveTextContent('Choose…');
			}
			for (const [label, option] of dialogCase.picks) {
				expect(importButton()).toBeDisabled();
				expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
				await pick(label, option);
			}
			await waitFor(() => expect(importButton()).toBeEnabled());
			if (dialogCase.reimportWarning) {
				const warning = screen.getByTestId('import-reimport-warning');
				expect(warning).toHaveTextContent(dialogCase.reimportWarning);
				expect(warning).toHaveClass('text-warning');
			} else {
				expect(screen.queryByTestId('import-reimport-warning')).toBeNull();
			}
			expect(screen.queryByTestId('import-notices')).toBeNull();

			mocks.importExpensesCsv.mockResolvedValueOnce(previewResult({ dryRun: false, imported: 2 }));
			await fireEvent.click(importButton());
			await waitFor(() => expect(onImported).toHaveBeenCalledOnce());

			for (const [, dryRun, request] of mocks.importExpensesCsv.mock.calls) {
				expect(request, `dry run ${dryRun}`).toEqual(dialogCase.request);
			}
			expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
				dialogCase.csv,
				false,
				dialogCase.request
			);
		});
	}

	test('a remembered date order that differs from the preset default still shows the re-import notice', async () => {
		const dialogCase = DIALOG_CASES.find(c => c.name === 'drivvo-ambiguous');
		if (!dialogCase?.reimportWarning) throw new Error('expected the drivvo-ambiguous dialog case');
		const { csv, defaults, label, request, reimportWarning } = dialogCase;
		expect(request.dateFormat).not.toBe(defaults.dateFormat);
		mocks.owner = 'user-a';
		mocks.detectImportSource.mockResolvedValue({ id: request.source, label, defaults });
		mocks.importExpensesCsv.mockImplementation(
			async (_csv: string, dryRun: boolean, mapping: ImportColumnMapping) =>
				previewResult({
					dryRun,
					...(dryRun ? {} : { imported: 2 }),
					...(mapping.dateFormat !== defaults.dateFormat && { reimportWarning })
				})
		);
		const first = renderDialog();
		await chooseFile(csv, 'export.csv');
		await waitFor(() => expect(screen.getByLabelText('Date format')).toBeInTheDocument());
		expect(screen.getByText(/they show Choose… below/)).toBeInTheDocument();
		expect(screen.queryByText(/from your last Drivvo import/)).toBeNull();
		for (const [choice, option] of dialogCase.picks) await pick(choice, option);
		await waitFor(() => expect(importButton()).toBeEnabled());
		await fireEvent.click(importButton());
		await waitFor(() => expect(first.onImported).toHaveBeenCalledOnce());
		first.unmount();
		mocks.importExpensesCsv.mockClear();

		renderDialog();
		await chooseFile(csv, 'export.csv');

		await waitFor(() =>
			expect(screen.getByLabelText('Date format')).toHaveTextContent('US (MM/DD/YYYY)')
		);
		expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent(
			'Confirm the date format, odometer unit, and volume unit filled in from your last import, or pick another, to see the preview.'
		);
		expect(importButton()).toBeDisabled();
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		const filledNote =
			'Columns are mapped automatically. Units come from the column headers and the date order from the dates. The date order, odometer unit, and volume unit are filled in from your last Drivvo import.';
		const confirmInstruction =
			"This file doesn't settle them on its own, so confirm them below or pick another; the preview waits until you do.";
		const vehicleNote =
			'This file has no vehicle column, so choose which vehicle these entries belong to.';
		expect(
			screen.getByText(`${filledNote} ${confirmInstruction} ${vehicleNote}`)
		).toBeInTheDocument();
		const confirmButton = screen.getByRole('button', { name: 'Confirm filled-in choices' });
		expect(confirmButton).toHaveAccessibleDescription(
			'Confirm the date format, odometer unit, and volume unit filled in from your last import, or pick another, to see the preview.'
		);

		await fireEvent.click(confirmButton);

		await waitFor(() => expect(importButton()).toBeEnabled());
		expect(screen.queryByTestId('confirm-remembered-choices')).toBeNull();
		expect(screen.queryByTestId('preset-choices-needed')).toBeNull();
		expect(mocks.importExpensesCsv).toHaveBeenCalledOnce();
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(csv, true, request);
		const warning = screen.getByTestId('import-reimport-warning');
		expect(warning).toHaveTextContent(reimportWarning);
		expect(warning).toHaveClass('text-warning');
		expect(screen.getByText(`${filledNote} ${vehicleNote}`)).toBeInTheDocument();
		expect(screen.queryByText(/confirm them below/)).toBeNull();
		expect(screen.queryByText(/Choose…/)).toBeNull();
	});

	test('remembered units do not replace the units a later file names, and the card asks again', async () => {
		const agreed = DIALOG_CASES.find(c => c.name === 'fuelly-month-first-agrees');
		const metric = DIALOG_CASES.find(c => c.name === 'fuelly-labelled-metric-agrees');
		if (!agreed || !metric) throw new Error('expected the Fuelly dialog cases');
		mocks.owner = 'user-a';
		mocks.detectImportSource.mockResolvedValue({ ...FUELLY, defaults: agreed.defaults });
		mocks.importExpensesCsv.mockImplementation(async (_csv: string, dryRun: boolean) =>
			previewResult({ dryRun, ...(dryRun ? {} : { imported: 2 }) })
		);
		const first = renderDialog();
		await chooseFile(agreed.csv, 'export.csv');
		for (const [choice, option] of agreed.picks) await pick(choice, option);
		await waitFor(() => expect(importButton()).toBeEnabled());
		await fireEvent.click(importButton());
		await waitFor(() => expect(first.onImported).toHaveBeenCalledOnce());
		first.unmount();
		mocks.importExpensesCsv.mockClear();

		mocks.detectImportSource.mockResolvedValue({ ...FUELLY, defaults: metric.defaults });
		renderDialog();
		await chooseFile(metric.csv, 'export.csv');

		await waitFor(() =>
			expect(screen.getByLabelText('Odometer unit')).toHaveTextContent('Choose…')
		);
		expect(screen.getByLabelText('Volume unit')).toHaveTextContent('Choose…');
		expect(screen.getByText(/they show Choose… below/)).toBeInTheDocument();
		expect(screen.queryByText(/from your last Fuelly import/)).toBeNull();
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		expect(importButton()).toBeDisabled();
	});

	test('the card names the remembered picks and still asks for the ones the new file reads differently', async () => {
		const ambiguous = DIALOG_CASES.find(c => c.name === 'drivvo-ambiguous');
		if (!ambiguous) throw new Error('expected the drivvo-ambiguous dialog case');
		const drivvo = { id: 'drivvo', label: 'Drivvo' };
		mocks.owner = 'user-a';
		mocks.detectImportSource.mockResolvedValue({ ...drivvo, defaults: ambiguous.defaults });
		mocks.importExpensesCsv.mockImplementation(async (_csv: string, dryRun: boolean) =>
			previewResult({ dryRun, ...(dryRun ? {} : { imported: 2 }) })
		);
		const first = renderDialog();
		await chooseFile(ambiguous.csv, 'export.csv');
		for (const [choice, option] of ambiguous.picks) await pick(choice, option);
		await waitFor(() => expect(importButton()).toBeEnabled());
		await fireEvent.click(importButton());
		await waitFor(() => expect(first.onImported).toHaveBeenCalledOnce());
		first.unmount();

		mocks.detectImportSource.mockResolvedValue({
			...drivvo,
			defaults: { ...ambiguous.defaults, distanceUnit: 'miles' }
		});
		renderDialog();
		await chooseFile(ambiguous.csv, 'export.csv');

		await waitFor(() =>
			expect(screen.getByLabelText('Odometer unit')).toHaveTextContent('Choose…')
		);
		expect(screen.getByLabelText('Date format')).toHaveTextContent('US (MM/DD/YYYY)');
		expect(
			screen.getByText(
				"Columns are mapped automatically. Units come from the column headers and the date order from the dates. The date order and volume unit are filled in from your last Drivvo import. This file doesn't settle them on its own, so confirm them below or pick another; the preview waits until you do. Other choices this file leaves open show Choose… below. This file has no vehicle column, so choose which vehicle these entries belong to."
			)
		).toBeInTheDocument();
		expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent(
			'Pick the odometer unit your file uses, and confirm the date format and volume unit filled in from your last import, to see the preview.'
		);
		expect(importButton()).toBeDisabled();

		await fireEvent.click(screen.getByRole('button', { name: 'Confirm filled-in choices' }));

		expect(
			screen.getByText(
				'Columns are mapped automatically. Units come from the column headers and the date order from the dates. The date order and volume unit are filled in from your last Drivvo import. Other choices this file leaves open show Choose… below. This file has no vehicle column, so choose which vehicle these entries belong to.'
			)
		).toBeInTheDocument();

		expect(screen.getByLabelText('Odometer unit')).toHaveTextContent('Choose…');
		expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent(
			'Pick the odometer unit your file uses to see the preview.'
		);
		expect(importButton()).toBeDisabled();
	});

	test('a remembered unit on a file whose evidence conflicts is pre-selected and the card still asks for it', async () => {
		const unlabelled = 'Date,Odometer (mi),Fill Amount,Price\n03/25/2026,1000,10,40.00';
		const gallons = 'Date,Odometer (mi),Fill Amount (gal),Price\n03/26/2026,1100,10,40.00';
		mocks.owner = 'user-a';
		mocks.detectImportSource.mockResolvedValue({
			...FUELLY,
			defaults: {
				dateFormat: 'mdy',
				distanceUnit: 'miles',
				volumeUnit: 'gallons_us',
				unresolved: ['volumeUnit']
			}
		});
		mocks.importExpensesCsv.mockImplementation(async (_csv: string, dryRun: boolean) =>
			previewResult({ dryRun, ...(dryRun ? {} : { imported: 2 }) })
		);
		const first = renderDialog();
		await chooseFile(unlabelled, 'export.csv');
		await waitFor(() => expect(screen.getByLabelText('Volume unit')).toBeInTheDocument());
		await pick('Volume unit', 'Liters');
		await waitFor(() => expect(importButton()).toBeEnabled());
		await fireEvent.click(importButton());
		await waitFor(() => expect(first.onImported).toHaveBeenCalledOnce());
		first.unmount();
		mocks.importExpensesCsv.mockClear();

		renderDialog();
		await chooseFile(gallons, 'export.csv');

		await waitFor(() => expect(screen.getByLabelText('Volume unit')).toHaveTextContent('Liters'));
		expect(screen.getByLabelText('Volume unit')).toHaveAttribute('aria-required', 'true');
		expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent(
			'Confirm the volume unit filled in from your last import, or pick another, to see the preview.'
		);
		expect(
			screen.getByRole('button', { name: 'Confirm filled-in choice' })
		).toHaveAccessibleDescription(
			'Confirm the volume unit filled in from your last import, or pick another, to see the preview.'
		);
		expect(importButton()).toBeDisabled();
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();

		await pick('Volume unit', 'Gallons (US)');

		await waitFor(() => expect(importButton()).toBeEnabled());
		expect(screen.queryByTestId('preset-choices-needed')).toBeNull();
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
			gallons,
			true,
			expect.objectContaining({ volumeUnit: 'gallons_us' })
		);
	});

	test('picking the pre-selected remembered unit from its list confirms it', async () => {
		const csv = 'Date,Odometer (mi),Fill Amount,Price\n03/25/2026,1000,10,40.00';
		mocks.owner = 'user-a';
		mocks.detectImportSource.mockResolvedValue({
			...FUELLY,
			defaults: {
				dateFormat: 'mdy',
				distanceUnit: 'miles',
				volumeUnit: 'gallons_us',
				unresolved: ['volumeUnit']
			}
		});
		mocks.importExpensesCsv.mockImplementation(async (_csv: string, dryRun: boolean) =>
			previewResult({ dryRun, ...(dryRun ? {} : { imported: 2 }) })
		);
		const first = renderDialog();
		await chooseFile(csv, 'export.csv');
		await waitFor(() => expect(screen.getByLabelText('Volume unit')).toBeInTheDocument());
		await pick('Volume unit', 'Liters');
		await waitFor(() => expect(importButton()).toBeEnabled());
		await fireEvent.click(importButton());
		await waitFor(() => expect(first.onImported).toHaveBeenCalledOnce());
		first.unmount();
		mocks.importExpensesCsv.mockClear();

		renderDialog();
		await chooseFile(csv, 'export.csv');
		await waitFor(() => expect(screen.getByLabelText('Volume unit')).toHaveTextContent('Liters'));
		expect(importButton()).toBeDisabled();

		await pick('Volume unit', 'Liters');

		await waitFor(() => expect(importButton()).toBeEnabled());
		expect(screen.queryByTestId('preset-choices-needed')).toBeNull();
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
			csv,
			true,
			expect.objectContaining({ volumeUnit: 'liters' })
		);
	});

	test('a detected format accepted unchanged sends the request it always sent', async () => {
		mocks.detectImportSource.mockResolvedValue({
			...FUELLY,
			defaults: { dateFormat: 'dmy', distanceUnit: 'miles', volumeUnit: 'gallons_us' }
		});
		renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		await waitFor(() =>
			expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(FUEL_CSV, true, {
				source: 'fuelly',
				columns: {},
				targetVehicle: 'v1',
				dateFormat: 'dmy',
				distanceUnit: 'miles',
				volumeUnit: 'gallons_us',
				categoryMap: {}
			})
		);
	});

	test('a new file forgets the date format picked for the last one', async () => {
		mocks.detectImportSource.mockResolvedValue({
			...FUELLY,
			defaults: {
				dateFormat: 'dmy',
				distanceUnit: 'miles',
				volumeUnit: 'gallons_us',
				unresolved: ['dateFormat']
			}
		});
		renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');
		await waitFor(() => expect(screen.getByLabelText('Date format')).toHaveTextContent('Choose…'));
		await pick('Date format', 'US (MM/DD/YYYY)');
		await waitFor(() =>
			expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(
				FUEL_CSV,
				true,
				expect.objectContaining({ dateFormat: 'mdy' })
			)
		);
		const calls = mocks.importExpensesCsv.mock.calls.length;

		const next = `${FUEL_CSV}\n01/10/2026,41.00`;
		await chooseFile(next, 'next.csv');
		await waitFor(() => expect(screen.getByLabelText('Date format')).toHaveTextContent('Choose…'));
		expect(mocks.importExpensesCsv).toHaveBeenCalledTimes(calls);
		expect(importButton()).toBeDisabled();
	});

	test('choices the file leaves open block the preview and Import until each one is picked', async () => {
		mocks.detectImportSource.mockResolvedValue({
			...FUELLY,
			defaults: {
				dateFormat: 'mdy',
				distanceUnit: 'miles',
				volumeUnit: 'gallons_us',
				unresolved: ['dateFormat', 'distanceUnit', 'volumeUnit']
			}
		});
		const { onImported } = renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		const hint =
			'Pick the date format, odometer unit, and volume unit your file uses to see the preview.';
		await waitFor(() =>
			expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent(hint)
		);
		expect(screen.getByRole('status')).toHaveTextContent(hint);
		expect(screen.queryByText('Click outside the box to preview.')).toBeNull();
		for (const label of ['Date format', 'Odometer unit', 'Volume unit']) {
			const trigger = screen.getByLabelText(label);
			expect(trigger).toHaveTextContent('Choose…');
			expect(trigger).toHaveAttribute('aria-required', 'true');
			expect(trigger).toHaveAccessibleDescription(hint);
		}
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		expect(importButton()).toBeDisabled();

		await pick('Date format', 'EU (DD/MM/YYYY)');
		await pick('Volume unit', 'Liters');
		const lastHint = 'Pick the odometer unit your file uses to see the preview.';
		expect(screen.getByTestId('preset-choices-needed')).toHaveTextContent(lastHint);
		expect(screen.getByRole('status')).toHaveTextContent(lastHint);
		expect(screen.getByLabelText('Volume unit')).not.toHaveAttribute('aria-required');
		expect(screen.getByLabelText('Odometer unit')).toHaveTextContent('Choose…');
		expect(screen.queryByText('Click outside the box to preview.')).toBeNull();
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		expect(importButton()).toBeDisabled();
		await fireEvent.click(importButton());
		expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
		expect(onImported).not.toHaveBeenCalled();

		await pick('Odometer unit', 'Kilometers');

		await waitFor(() => expect(importButton()).toBeEnabled());
		expect(screen.queryByTestId('preset-choices-needed')).toBeNull();
		const picked = {
			source: 'fuelly',
			columns: {},
			targetVehicle: 'v1',
			dateFormat: 'dmy',
			distanceUnit: 'kilometers',
			volumeUnit: 'liters',
			categoryMap: {}
		};
		expect(mocks.importExpensesCsv).toHaveBeenCalledTimes(1);
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(FUEL_CSV, true, picked);

		mocks.importExpensesCsv.mockResolvedValueOnce(previewResult({ dryRun: false, imported: 2 }));
		await fireEvent.click(importButton());

		await waitFor(() => expect(onImported).toHaveBeenCalledOnce());
		expect(mocks.importExpensesCsv).toHaveBeenLastCalledWith(FUEL_CSV, false, picked);
	});

	const CARD_COPY =
		"Columns are mapped automatically. Units come from the column headers and the date order from the dates. When your file's date order or units differ from what Fuelly uses, can't be told apart, or may have been read another way by an earlier import, they show Choose… below, and the preview waits until you pick them.";

	for (const [reason, name] of [
		['the dates settle on the other order', 'fuelly-day-first-disagrees'],
		["the dates can't be told apart", 'fuelly-impossible-date-ambiguous'],
		['the headers name units Fuelly does not use', 'fuelly-labelled-metric-agrees'],
		[
			'an earlier import read the dates the other way',
			'fuelly-dev-read-day-first-from-an-invalid-clock'
		]
	] as const) {
		test(`the detected-import card explains the Choose… pickers when ${reason}`, async () => {
			const dialogCase = DIALOG_CASES.find(c => c.name === name);
			if (!dialogCase) throw new Error(`expected the ${name} fixture`);
			mocks.detectImportSource.mockResolvedValue({
				...FUELLY,
				defaults: dialogCase.defaults
			});
			renderDialog();

			await chooseFile(dialogCase.csv, 'export.csv');

			await waitFor(() =>
				expect(screen.getByText(/they show Choose… below/)).toHaveTextContent(CARD_COPY)
			);
			const open = dialogCase.defaults.unresolved ?? [];
			expect(open.length).toBeGreaterThan(0);
			const labels = {
				dateFormat: 'Date format',
				distanceUnit: 'Odometer unit',
				volumeUnit: 'Volume unit'
			} as const;
			for (const field of open) {
				expect(screen.getByLabelText(labels[field])).toHaveTextContent('Choose…');
			}
			expect(mocks.importExpensesCsv).not.toHaveBeenCalled();
			expect(importButton()).toBeDisabled();
		});
	}

	test('a preset with no defaults shows no format pickers', async () => {
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		renderDialog();

		await chooseFile(FUEL_CSV, 'fuel.csv');

		await waitFor(() => expect(importButton()).toBeEnabled());
		expect(screen.queryByTestId('preset-format-choices')).toBeNull();
		expect(screen.queryByLabelText('Date format')).toBeNull();
	});

	test('an unrecognized file opens the manual column mapping panel', async () => {
		renderDialog();

		await chooseFile(FOREIGN_CSV, 'bank.csv');

		await waitFor(() => expect(screen.getByTestId('column-mapping')).toBeInTheDocument());
		expect(
			screen.getByText('bank.csv · 1 row. Match each column to a VROOM field.')
		).toBeInTheDocument();
		expect(screen.getByLabelText('Spent')).toHaveTextContent('Amount *');
	});

	test('the row count skips blank lines and the trailing newline', async () => {
		renderDialog();

		await chooseFile(`${FOREIGN_CSV}\r\n\r\n2026-01-03,12,toll\r\n`, 'bank.csv');

		await waitFor(() =>
			expect(
				screen.getByText('bank.csv · 2 rows. Match each column to a VROOM field.')
			).toBeInTheDocument()
		);
	});

	test('a failed import keeps the dialog open and does not report success', async () => {
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		const { onImported } = renderDialog();
		await chooseFile(FUEL_CSV, 'fuel.csv');
		await waitFor(() => expect(importButton()).toBeEnabled());

		mocks.importExpensesCsv.mockRejectedValueOnce(new Error('server down'));
		await fireEvent.click(importButton());

		await waitFor(() =>
			expect(mocks.addNotification).toHaveBeenCalledWith(expect.objectContaining({ type: 'error' }))
		);
		expect(onImported).not.toHaveBeenCalled();
		expect(screen.getByText('Import CSV')).toBeInTheDocument();
	});

	test('cancel closes the dialog and discards the loaded file', async () => {
		mocks.detectImportSource.mockResolvedValue(FUELLY);
		const { rerender } = renderDialog();
		await chooseFile(FUEL_CSV, 'fuel.csv');
		await waitFor(() => expect(screen.getByText('fuel.csv')).toBeInTheDocument());

		await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		await waitFor(() => expect(screen.queryByText('Import CSV')).toBeNull());

		await rerender({ open: true });

		await waitFor(() => expect(screen.getByText('Choose a .csv file')).toBeInTheDocument());
		expect(importButton()).toHaveTextContent('Import 0 expenses');
	});
});
