import type {
	DistanceUnit,
	ExpenseCategory,
	ImportDateFormat,
	NativeImportField,
	Vehicle,
	VolumeUnit
} from '#lib/types/index.ts';
import type {
	DetectedImportFormat,
	ImportChoiceField,
	ImportFormatChoices,
	ImportFormatList
} from '#lib/types/import-mapping.ts';
import { expenseApi, type ExpenseImportResult } from '#lib/services/expense-api.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { handleErrorWithNotification } from '#lib/utils/error-handling.ts';
import { DETECT_SAMPLE_LENGTH, parseCsvHeaders } from '#lib/utils/import-mapping-helpers.ts';
import { serverMessage } from '#lib/utils/server-messages.ts';
import { detectionOutcome } from './import-detection';
import { buildImportMapping, type ManualColumns } from './import-mapping';
import {
	holdImportPicks,
	rememberedPicksFor,
	type ImportPicks,
	type PendingImportPicks
} from './import-picks-memory';

const IMPORT_MAX_BYTES = 5_000_000;

const CHOICE_NAMES: Record<ImportChoiceField, string> = {
	dateFormat: 'date format',
	distanceUnit: 'odometer unit',
	volumeUnit: 'volume unit'
};

function choiceNames(fields: ImportChoiceField[]): string {
	return new Intl.ListFormat('en', { type: 'conjunction' }).format(
		fields.map(field => CHOICE_NAMES[field])
	);
}

export const FILE_TOO_LARGE_MESSAGE =
	'That file is over 5 MB, the most one import can take. Split it into smaller files and import each one.';

function expenses(count: number): string {
	return `${count} expense${count === 1 ? '' : 's'}`;
}

function announceImport(imported: number, duplicates: number): void {
	if (imported === 0 && duplicates > 0) {
		const were = duplicates === 1 ? 'was' : 'were';
		appStore.addNotification({
			type: 'info',
			message: `Nothing new to import: ${expenses(duplicates)} ${were} already imported.`
		});
		return;
	}
	const skipped = duplicates > 0 ? `, skipped ${duplicates} already imported` : '';
	appStore.showSuccess(`Imported ${expenses(imported)}${skipped}`);
}

export class ImportExpensesForm {
	csvText = $state('');
	fileName = $state<string | null>(null);
	preview = $state<ExpenseImportResult | null>(null);
	isPreviewing = $state(false);
	isImporting = $state(false);

	formats = $state<ImportFormatList | null>(null);
	isDetecting = $state(false);
	detectedPreset = $state<DetectedImportFormat | null>(null);
	unrecognized = $state(false);
	targetVehicleId = $state('');

	fileHeaders = $state<string[]>([]);
	manualMapping = $state(false);
	manualColumns = $state<ManualColumns>({});
	manualDateFormat = $state<ImportDateFormat>('iso');
	manualDistanceUnit = $state<DistanceUnit>('miles');
	manualVolumeUnit = $state<VolumeUnit>('gallons_us');
	pendingChoices = $state<ImportChoiceField[]>([]);
	rememberedChoices = $state<ImportChoiceField[]>([]);

	categoryRemap = $state<Record<string, ExpenseCategory>>({});
	unmappedCategories = $state<string[]>([]);

	readonly #getVehicles: () => Vehicle[];
	#detectedText: string | null = null;
	#detectFlow = 0;
	#previewFlow = 0;
	#previewInFlight: Promise<void> | null = null;

	targetVehicle = $derived(this.#findTargetVehicle());
	mapping = $derived(
		buildImportMapping({
			preset: this.detectedPreset,
			targetVehicle: this.targetVehicle,
			manual: {
				enabled: this.manualMapping,
				columns: this.manualColumns,
				dateFormat: this.manualDateFormat,
				distanceUnit: this.manualDistanceUnit,
				volumeUnit: this.manualVolumeUnit
			},
			categoryRemap: this.categoryRemap
		})
	);
	needsTargetVehicle = $derived(!!this.detectedPreset && !this.targetVehicle);
	needsChoices = $derived(!!this.detectedPreset && this.pendingChoices.length > 0);
	rememberedToConfirm = $derived(
		this.pendingChoices.filter(field => this.rememberedChoices.includes(field))
	);
	choicesToPick = $derived(
		this.pendingChoices.filter(field => !this.rememberedChoices.includes(field))
	);
	confirmRememberedLabel = $derived(
		this.rememberedToConfirm.length === 1 ? 'Confirm filled-in choice' : 'Confirm filled-in choices'
	);
	pendingChoiceHint = $derived(this.#pendingChoiceHint());
	needsManualMapping = $derived(this.manualMapping && !this.mapping);
	errorRows = $derived(
		(this.preview?.rows ?? [])
			.filter(r => r.status === 'error')
			.map(r => ({ ...r, message: serverMessage(r) ?? r.message }))
	);
	previewStatus = $derived(this.#previewStatus());

	constructor(getVehicles: () => Vehicle[]) {
		this.#getVehicles = getVehicles;
	}

	reset() {
		this.#detectFlow++;
		this.#previewFlow++;
		this.#detectedText = null;
		this.unrecognized = false;
		this.csvText = '';
		this.fileName = null;
		this.preview = null;
		this.isPreviewing = false;
		this.isImporting = false;
		this.isDetecting = false;
		this.detectedPreset = null;
		this.targetVehicleId = '';
		this.fileHeaders = [];
		this.manualMapping = false;
		this.manualColumns = {};
		this.manualDateFormat = 'iso';
		this.manualDistanceUnit = 'miles';
		this.manualVolumeUnit = 'gallons_us';
		this.pendingChoices = [];
		this.rememberedChoices = [];
		this.categoryRemap = {};
		this.unmappedCategories = [];
	}

	async loadFormats() {
		if (this.formats) return;
		try {
			this.formats = await expenseApi.getImportFormats();
		} catch {
			this.formats = null;
		}
	}

	async loadFile(file: File) {
		if (file.size > IMPORT_MAX_BYTES) {
			appStore.addNotification({ type: 'error', message: FILE_TOO_LARGE_MESSAGE });
			return;
		}
		const flow = ++this.#detectFlow;
		this.#previewFlow++;
		this.preview = null;
		this.isPreviewing = false;
		this.unmappedCategories = [];
		this.categoryRemap = {};
		this.fileName = file.name;
		const text = await file.text();
		if (flow !== this.#detectFlow) return;
		this.csvText = text;
		await this.#detect(flow);
		if (flow === this.#detectFlow) await this.runPreview();
	}

	async handlePasteBlur() {
		if (this.csvText === this.#detectedText) {
			if (!this.preview && !this.isPreviewing && !this.isDetecting) await this.runPreview();
			return;
		}
		const flow = ++this.#detectFlow;
		await this.#detect(flow);
		if (flow === this.#detectFlow) await this.runPreview();
	}

	detectSource() {
		return this.#detect(++this.#detectFlow);
	}

	async runPreview() {
		const flow = ++this.#previewFlow;
		while (this.#previewInFlight) {
			this.isPreviewing = true;
			await this.#previewInFlight.catch(() => undefined);
			if (flow !== this.#previewFlow) return;
		}
		const run = this.#preview(flow);
		this.#previewInFlight = run;
		try {
			await run;
		} finally {
			if (this.#previewInFlight === run) this.#previewInFlight = null;
		}
	}

	async #detect(flow: number) {
		this.#detectedText = this.csvText;
		this.#previewFlow++;
		this.detectedPreset = null;
		this.unrecognized = false;
		this.targetVehicleId = '';
		this.manualMapping = false;
		this.manualColumns = {};
		this.manualDateFormat = 'iso';
		this.manualDistanceUnit = 'miles';
		this.manualVolumeUnit = 'gallons_us';
		this.pendingChoices = [];
		this.rememberedChoices = [];
		this.categoryRemap = {};
		this.unmappedCategories = [];
		this.fileHeaders = [];
		this.preview = null;
		this.isPreviewing = false;
		this.isDetecting = false;
		const sample = this.csvText.slice(0, DETECT_SAMPLE_LENGTH);
		if (!sample.trim()) return;
		const headers = parseCsvHeaders(this.csvText);
		this.fileHeaders = headers;
		this.isDetecting = true;
		try {
			const preset = await expenseApi.detectImportSource(sample);
			if (flow !== this.#detectFlow) return;
			this.detectedPreset = preset;
			this.unrecognized = !preset;
			if (preset?.defaults) this.#seedChoicesFromPreset(preset.id, preset.defaults);
			if (!preset && headers.length === 0) return;
			const outcome = detectionOutcome(
				headers,
				preset,
				this.#getVehicles().map(v => v.id)
			);
			if (outcome.targetVehicleId) {
				this.targetVehicleId = outcome.targetVehicleId;
			}
			if (outcome.manualColumns) {
				this.manualMapping = true;
				this.manualColumns = outcome.manualColumns;
				this.#seedManualUnitsFromTarget();
			}
		} catch {
			if (flow !== this.#detectFlow) return;
			this.#detectedText = null;
			this.detectedPreset = null;
		} finally {
			if (flow === this.#detectFlow) this.isDetecting = false;
		}
	}

	async #preview(flow: number) {
		this.isPreviewing = false;
		const cannotPreview =
			!this.csvText.trim() ||
			this.needsTargetVehicle ||
			this.needsManualMapping ||
			this.needsChoices;
		if (cannotPreview) {
			this.preview = null;
			return;
		}
		this.isPreviewing = true;
		try {
			const preview = await expenseApi.importExpensesCsv(
				this.csvText,
				true,
				this.mapping ?? undefined
			);
			if (flow === this.#previewFlow) {
				this.preview = preview;
				const known = this.unmappedCategories;
				const fresh = (preview.unmappedCategories ?? []).filter(c => !known.includes(c));
				this.unmappedCategories = [...known, ...fresh];
			}
		} catch (err) {
			if (flow === this.#previewFlow) {
				this.preview = null;
				handleErrorWithNotification(err, "Couldn't read that CSV");
			}
		} finally {
			if (flow === this.#previewFlow) this.isPreviewing = false;
		}
	}

	changeTargetVehicle(id: string) {
		this.targetVehicleId = id;
		if (this.manualMapping) this.#seedManualUnitsFromTarget();
		this.runPreview();
	}

	setColumnField(header: string, field: NativeImportField | '') {
		if (!header) return;
		const next: ManualColumns = { ...this.manualColumns };
		for (const key of Object.keys(next) as NativeImportField[]) {
			if (next[key] === header) delete next[key];
		}
		if (field) next[field] = header;
		const categoryChanged = (next.category ?? '') !== (this.manualColumns.category ?? '');
		this.manualColumns = next;
		if (categoryChanged) {
			this.unmappedCategories = [];
			this.categoryRemap = {};
		}
		this.runPreview();
	}

	setManualDateFormat(format: ImportDateFormat) {
		this.manualDateFormat = format;
		this.#settle('dateFormat');
		this.runPreview();
	}

	setManualDistanceUnit(unit: DistanceUnit) {
		this.manualDistanceUnit = unit;
		this.#settle('distanceUnit');
		this.runPreview();
	}

	setManualVolumeUnit(unit: VolumeUnit) {
		this.manualVolumeUnit = unit;
		this.#settle('volumeUnit');
		this.runPreview();
	}

	setCategoryRemap(word: string, category: ExpenseCategory) {
		this.categoryRemap = { ...this.categoryRemap, [word]: category };
		this.runPreview();
	}

	async commit(onImported: () => void): Promise<boolean> {
		const blocked = this.isPreviewing || this.needsChoices;
		if (blocked || !this.preview || this.preview.readyCount === 0) return false;
		this.isImporting = true;
		const picks = this.#holdPicks();
		try {
			const result = await expenseApi.importExpensesCsv(
				this.csvText,
				false,
				this.mapping ?? undefined
			);
			picks?.save();
			announceImport(result.imported, result.duplicates ?? 0);
			onImported();
			return true;
		} catch (err) {
			handleErrorWithNotification(err, "Couldn't import the expenses");
			return false;
		} finally {
			this.isImporting = false;
		}
	}

	confirmRememberedChoices() {
		const confirmed = this.rememberedToConfirm;
		if (confirmed.length === 0) return;
		this.pendingChoices = this.pendingChoices.filter(field => !confirmed.includes(field));
		this.runPreview();
	}

	#pendingChoiceHint(): string {
		if (!this.needsChoices) return '';
		const toPick = choiceNames(this.choicesToPick);
		const toConfirm = choiceNames(this.rememberedToConfirm);
		if (!toConfirm) return `Pick the ${toPick} your file uses to see the preview.`;
		const remembered = `the ${toConfirm} filled in from your last import`;
		if (!toPick) return `Confirm ${remembered}, or pick another, to see the preview.`;
		return `Pick the ${toPick} your file uses, and confirm ${remembered}, to see the preview.`;
	}

	#previewStatus(): string {
		if (!this.preview) return this.pendingChoiceHint;
		if (this.isPreviewing) return 'Updating the preview…';
		const { readyCount, errorCount } = this.preview;
		const errors =
			errorCount > 0
				? `, ${errorCount} ${errorCount === 1 ? 'row needs' : 'rows need'} attention`
				: '';
		return `Preview: ${readyCount} ready${errors}.`;
	}

	#findTargetVehicle(): Vehicle | undefined {
		return this.#getVehicles().find(v => v.id === this.targetVehicleId);
	}

	#seedManualUnitsFromTarget() {
		const prefs = this.targetVehicle?.unitPreferences;
		if (prefs?.distanceUnit) this.manualDistanceUnit = prefs.distanceUnit;
		if (prefs?.volumeUnit) this.manualVolumeUnit = prefs.volumeUnit;
	}

	#seedChoicesFromPreset(presetId: string, defaults: ImportFormatChoices) {
		const open = (defaults.unresolved ?? []).filter(field => !!defaults[field]);
		const remembered = rememberedPicksFor(presetId, { ...defaults, unresolved: open });
		const dateFormat = remembered.dateFormat ?? defaults.dateFormat;
		const distanceUnit = remembered.distanceUnit ?? defaults.distanceUnit;
		const volumeUnit = remembered.volumeUnit ?? defaults.volumeUnit;
		if (dateFormat) this.manualDateFormat = dateFormat;
		if (distanceUnit) this.manualDistanceUnit = distanceUnit;
		if (volumeUnit) this.manualVolumeUnit = volumeUnit;
		this.rememberedChoices = open.filter(field => !!remembered[field]);
		this.pendingChoices = open;
	}

	#holdPicks(): PendingImportPicks | null {
		const preset = this.detectedPreset;
		if (!preset?.defaults) return null;
		const picks: ImportPicks = {
			...(preset.defaults.dateFormat && { dateFormat: this.manualDateFormat }),
			...(preset.defaults.distanceUnit && { distanceUnit: this.manualDistanceUnit }),
			...(preset.defaults.volumeUnit && { volumeUnit: this.manualVolumeUnit })
		};
		return holdImportPicks(preset.id, preset.defaults, picks);
	}

	#settle(field: ImportChoiceField) {
		this.pendingChoices = this.pendingChoices.filter(pending => pending !== field);
		this.rememberedChoices = this.rememberedChoices.filter(remembered => remembered !== field);
	}
}
