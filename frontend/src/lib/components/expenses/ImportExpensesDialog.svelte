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
	import CategoryRemapPanel from './import-expenses/CategoryRemapPanel.svelte';
	import { m } from '#lib/paraglide/messages.js';
	import { getLocale } from '#lib/paraglide/runtime.js';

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

	let description = $derived(
		form.formats?.formats.length
			? m.expi_desc_formats({
					formats: new Intl.ListFormat(getLocale(), { type: 'disjunction' }).format(
						form.formats.formats.map(f => f.label)
					)
				})
			: m.expi_desc()
	);

	let rowCount = $derived(
		form.csvText
			.split('\n')
			.slice(1)
			.filter(line => line.trim()).length
	);

	async function handleCommit() {
		if (await form.commit(onImported)) open = false;
	}
</script>

<Dialog.Root bind:open>
	<Dialog.Content class={form.manualMapping ? 'sm:max-w-2xl' : 'sm:max-w-lg'}>
		<Dialog.Header>
			<Dialog.Title>{m.expi_title()}</Dialog.Title>
			<Dialog.Description>
				{#if form.manualMapping}
					{@const file = form.fileName ?? m.expi_your_file()}
					{rowCount === 1
						? m.expi_manual_desc_one({ file })
						: m.expi_manual_desc({ file, count: rowCount })}
				{:else}
					{description}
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
			>
				{#snippet choices()}
					{@const defaults = form.detectedPreset?.defaults}
					<ImportFormatChoices
						{form}
						idPrefix="preset"
						dateFormats={['mdy', 'dmy']}
						showDate={!!defaults?.dateFormat}
						showDistance={!!defaults?.distanceUnit}
						showVolume={!!defaults?.volumeUnit}
					/>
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
				{m.common_cancel()}
			</Button>
			<Button
				onclick={handleCommit}
				disabled={form.isImporting ||
					form.isPreviewing ||
					!form.preview ||
					form.preview.readyCount === 0}
			>
				{#if form.isImporting}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
					{m.expi_importing()}
				{:else if form.isPreviewing && form.preview}
					{m.expi_updating()}
				{:else}
					{@const ready = form.preview?.readyCount ?? 0}
					{ready === 1 ? m.expi_import_n_one() : m.expi_import_n({ count: ready })}
				{/if}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
