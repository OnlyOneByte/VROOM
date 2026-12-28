<script lang="ts">
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { LoaderCircle } from '@lucide/svelte';
	import type { Vehicle } from '#lib/types/index.ts';
	import { ImportExpensesForm } from './import-expenses/import-expenses-form.svelte';
	import ImportCsvSource from './import-expenses/ImportCsvSource.svelte';
	import ImportSourceDetection from './import-expenses/ImportSourceDetection.svelte';
	import ImportFormatChoices from './import-expenses/ImportFormatChoices.svelte';
	import ManualMappingPanel from './import-expenses/ManualMappingPanel.svelte';
	import ImportPreviewSummary from './import-expenses/ImportPreviewSummary.svelte';
	import { PREVIEW_UPDATING_LABEL } from './import-expenses/PreviewUpdatingOverlay.svelte';
	import CategoryRemapPanel from './import-expenses/CategoryRemapPanel.svelte';

	interface Props {
		open: boolean;
		vehicles: Vehicle[];
		onImported: () => void;
	}

	let { open = $bindable(), vehicles, onImported }: Props = $props();

	const form = new ImportExpensesForm(() => vehicles);

	$effect(() => {
		if (open) void form.loadFormats();
		else form.reset();
	});

	let formatNames = $derived(
		form.formats?.formats.length
			? ` such as ${new Intl.ListFormat('en', { type: 'disjunction' }).format(form.formats.formats.map(f => f.label))}`
			: ''
	);

	let rowCount = $derived(
		form.csvText
			.split('\n')
			.slice(1)
			.filter(line => line.trim()).length
	);

	const PENDING_HINT_ID = 'preset-choices-needed';

	async function handleCommit() {
		if (await form.commit(onImported)) open = false;
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class={form.manualMapping ? 'sm:max-w-2xl' : 'sm:max-w-lg'}>
		<Dialog.Header>
			<Dialog.Title>Import CSV</Dialog.Title>
			<Dialog.Description>
				{#if form.manualMapping}
					{form.fileName ?? 'Your file'} · {rowCount}
					{rowCount === 1 ? 'row' : 'rows'}. Match each column to a VROOM field.
				{:else}
					Upload a VROOM CSV export, or a fuel log from another app{formatNames} — we'll detect the format
					automatically. You'll see a preview before anything is saved.
				{/if}
			</Dialog.Description>
		</Dialog.Header>

		<div class="space-y-4">
			<ImportCsvSource
				bind:csvText={form.csvText}
				fileName={form.fileName}
				accept={form.formats?.accept}
				onFileChange={file => form.loadFile(file)}
				onPasteBlur={() => form.handlePasteBlur()}
			/>

			<ImportSourceDetection
				isDetecting={form.isDetecting}
				preset={form.detectedPreset}
				{vehicles}
				targetVehicleId={form.targetVehicleId}
				onVehicleChange={id => form.changeTargetVehicle(id)}
				remembered={form.rememberedChoices}
				confirming={form.rememberedToConfirm.length > 0}
				awaitingChoices={form.choicesToPick.length > 0}
			>
				{#snippet choices()}
					{@const defaults = form.detectedPreset?.defaults}
					<ImportFormatChoices
						{form}
						idPrefix="preset"
						pendingHintId={form.needsChoices ? PENDING_HINT_ID : undefined}
						dateFormats={['mdy', 'dmy']}
						showDate={!!defaults?.dateFormat}
						showDistance={!!defaults?.distanceUnit}
						showVolume={!!defaults?.volumeUnit}
					/>
					{#if form.needsChoices}
						<p
							id={PENDING_HINT_ID}
							class="text-sm font-medium text-foreground"
							data-testid="preset-choices-needed"
						>
							{form.pendingChoiceHint}
						</p>
						{#if form.rememberedToConfirm.length > 0}
							<Button
								variant="outline"
								size="sm"
								class="h-10"
								data-testid="confirm-remembered-choices"
								aria-describedby={PENDING_HINT_ID}
								onclick={() => form.confirmRememberedChoices()}
							>
								{form.confirmRememberedLabel}
							</Button>
						{/if}
					{/if}
				{/snippet}
			</ImportSourceDetection>

			{#if form.manualMapping}
				<ManualMappingPanel {form} {vehicles} />
			{/if}

			<ImportPreviewSummary
				sourceLabel={form.detectedPreset?.label}
				isPreviewing={form.isPreviewing}
				preview={form.preview}
				errorRows={form.errorRows}
				status={form.previewStatus}
				needsTargetVehicle={form.needsTargetVehicle}
				needsManualMapping={form.needsManualMapping}
				needsChoices={form.needsChoices}
				hasCsv={!!form.csvText.trim()}
				vehicleColumn={form.detectedPreset?.vehicleColumn}
			/>

			<CategoryRemapPanel
				unmappedCategories={form.unmappedCategories}
				categoryRemap={form.categoryRemap}
				onRemap={(word, category) => form.setCategoryRemap(word, category)}
			/>
		</div>

		<Dialog.Footer>
			<Button variant="outline" onclick={() => (open = false)} disabled={form.isImporting}>
				Cancel
			</Button>
			<Button
				onclick={handleCommit}
				disabled={form.isImporting ||
					form.isPreviewing ||
					form.needsChoices ||
					!form.preview ||
					form.preview.readyCount === 0}
			>
				{#if form.isImporting}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
					Importing…
				{:else if form.isPreviewing && form.preview}
					{PREVIEW_UPDATING_LABEL}
				{:else}
					Import {form.preview?.readyCount ?? 0}
					{(form.preview?.readyCount ?? 0) === 1 ? 'expense' : 'expenses'}
				{/if}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
