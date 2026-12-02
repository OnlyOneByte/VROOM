<script lang="ts">
	import { onMount } from 'svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { addVehicleFirstTo } from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import { focusFirstButton } from '#lib/utils/focus.ts';
	import { Upload, LoaderCircle, CircleCheck, CircleAlert } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import CategoryRemapPanel from '#lib/components/expenses/import-expenses/CategoryRemapPanel.svelte';
	import { ImportExpensesForm } from '#lib/components/expenses/import-expenses/import-expenses-form.svelte';
	import PreviewUpdatingOverlay, {
		PREVIEW_UPDATING_LABEL
	} from '#lib/components/expenses/import-expenses/PreviewUpdatingOverlay.svelte';
	import ImportPreviewSample from '#lib/components/expenses/import-expenses/ImportPreviewSample.svelte';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	let vehicles = $state<Vehicle[]>([]);
	let isLoading = $state(true);
	let loadError = $state<string | null>(null);
	let content = $state<HTMLElement | null>(null);
	let dialogOpen = $state(false);

	const form = new ImportExpensesForm(() => vehicles, {
		presetsOnly: true,
		copy: {
			previewFailed: format => `Couldn't read that ${format ? `${format.label} ` : ''}file`,
			detectFailed: "Couldn't read that file",
			done: (imported, format) =>
				`Imported ${imported} ${imported === 1 ? 'entry' : 'entries'} from ${format?.label ?? 'your old app'}`,
			failed: format => `Couldn't import from ${format?.label ?? 'your old app'}`
		}
	});

	let supportedApps = $derived(
		form.formats?.formats.length
			? new Intl.ListFormat('en', { type: 'conjunction' }).format(
					form.formats.formats.map(f => f.label)
				)
			: ''
	);

	let extensions = $derived(form.formats?.accept.filter(type => type.startsWith('.')) ?? []);
	let chooseLabel = $derived(
		`Choose your export file${extensions.length ? ` (${extensions.join(', ')})` : ''}`
	);

	async function loadVehicles() {
		isLoading = true;
		loadError = null;
		try {
			vehicles = await vehicleApi.getVehicles();
		} catch (e) {
			loadError = userFacingErrorMessage(e);
		} finally {
			isLoading = false;
		}
	}

	onMount(loadVehicles);

	async function handleFileChange(event: Event) {
		const input = event.target as HTMLInputElement;
		const file = input.files?.[0];
		if (!file) return;
		// Clear so re-picking the same file after a cancel still fires change.
		input.value = '';
		await form.loadFile(file);
	}

	async function handleCommit() {
		if (await form.commit(() => {})) dialogOpen = false;
	}

	function openDialog() {
		const lastVehicleId = form.targetVehicleId;
		form.reset();
		form.targetVehicleId = vehicles.length === 1 && vehicles[0] ? vehicles[0].id : lastVehicleId;
		void form.loadFormats();
		dialogOpen = true;
	}
</script>

<div bind:this={content} class="py-3 outline-none" tabindex="-1">
	{#if loadError}
		<p class="mb-2 font-medium">Import CSV</p>
		<LoadErrorCard
			compact
			data-testid="migrate-error"
			title="Couldn't load your vehicles"
			message={loadError}
			onRetry={loadVehicles}
			onRecovered={() => focusFirstButton(content)}
		/>
	{:else}
		<div class="flex items-center justify-between gap-4">
			<div class="min-w-0">
				<p class="font-medium">Import CSV</p>
				{#if !isLoading && vehicles.length === 0}
					<p class="text-sm text-muted-foreground" data-testid="migrate-no-vehicle">
						{addVehicleFirstTo('import your history')}
					</p>
				{:else}
					<p class="text-sm text-muted-foreground">
						Your history from another app's export. Running it again won't create duplicates. Import
						CSV on Expenses does the same, and also takes VROOM's own CSV or lets you match any
						CSV's columns by hand.
					</p>
				{/if}
			</div>
			{#if isLoading}
				<LoaderCircle
					class="h-5 w-5 animate-spin text-muted-foreground"
					aria-hidden="true"
					data-testid="migrate-loading"
				/>
			{:else if vehicles.length > 0}
				<div class="shrink-0" data-testid="migrate-card">
					<Button variant="outline" onclick={openDialog} data-testid="migrate-open">Import</Button>
				</div>
			{/if}
		</div>
	{/if}
</div>

<Dialog.Root bind:open={dialogOpen}>
	<Dialog.Content class="sm:max-w-lg">
		<Dialog.Header>
			<Dialog.Title>Import CSV</Dialog.Title>
			<Dialog.Description>
				{#if supportedApps}Works with exports from {supportedApps}.{/if}
				Pick the vehicle to import into, then upload the export file from your old app. You'll see a preview
				before anything is saved. Units are converted to your vehicle's units automatically, and amounts
				import in your configured currency.
			</Dialog.Description>
		</Dialog.Header>

		<div class="space-y-4">
			<div class="space-y-1.5">
				<label for="migrate-vehicle" class="text-xs font-medium text-foreground">
					Import into vehicle *
				</label>
				<Select.Root
					type="single"
					value={form.targetVehicleId}
					onValueChange={id => form.changeTargetVehicle(id)}
				>
					<Select.Trigger id="migrate-vehicle" class="w-full" data-testid="migrate-vehicle">
						{form.targetVehicle ? getVehicleDisplayName(form.targetVehicle) : 'Select a vehicle'}
					</Select.Trigger>
					<Select.Content>
						{#each vehicles as v (v.id)}
							<Select.Item value={v.id} label={getVehicleDisplayName(v)}>
								{getVehicleDisplayName(v)}
							</Select.Item>
						{/each}
					</Select.Content>
				</Select.Root>
			</div>

			<div class="space-y-2">
				<label
					for="migrate-file"
					class="flex cursor-pointer items-center justify-center gap-2 rounded-md border border-dashed border-border bg-muted/30 px-4 py-6 text-sm text-muted-foreground transition-colors hover:bg-muted/50"
				>
					<Upload class="h-5 w-5" />
					<span>{form.fileName ?? chooseLabel}</span>
				</label>
				<input
					id="migrate-file"
					type="file"
					accept={form.formats?.accept.join(',')}
					class="sr-only"
					data-testid="migrate-file"
					onchange={handleFileChange}
				/>
			</div>

			{#if form.isDetecting || (form.isPreviewing && !form.preview)}
				<div class="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
					<LoaderCircle class="h-4 w-4 animate-spin" />
					Reading your file…
				</div>
			{:else if form.preview}
				{@const preview = form.preview}
				<div class="relative rounded-lg border bg-card p-4" data-testid="migrate-preview">
					{#if form.isPreviewing}
						<PreviewUpdatingOverlay />
					{/if}
					<div class="flex items-center gap-4 text-sm">
						<span class="flex items-center gap-1.5 font-medium text-foreground">
							<CircleCheck class="h-4 w-4 text-chart-2" />
							{preview.readyCount} ready
						</span>
						{#if preview.errorCount > 0}
							<span class="flex items-center gap-1.5 font-medium text-foreground">
								<CircleAlert class="h-4 w-4 text-destructive" />
								{preview.errorCount}
								{preview.errorCount === 1 ? 'row needs' : 'rows need'} attention
							</span>
						{/if}
					</div>

					<ImportPreviewSample {preview} sourceLabel={form.detectedPreset?.label} />

					{#if form.errorRows.length > 0}
						<div class="mt-3 max-h-40 space-y-1.5 overflow-y-auto border-t pt-3">
							{#each form.errorRows as row (row.row)}
								<div class="flex gap-2 text-xs">
									<span class="shrink-0 font-medium text-muted-foreground">Row {row.row}</span>
									<span class="text-foreground">{row.message}</span>
								</div>
							{/each}
						</div>
					{/if}
				</div>
			{:else if form.unrecognized}
				<p class="text-sm text-destructive" role="alert" data-testid="migrate-unrecognized">
					We don't recognize this file. Check that it's the export file from your old app and try
					again.
				</p>
			{:else if form.csvText.trim() && form.needsTargetVehicle}
				{#if form.detectedPreset?.vehicleColumn}
					<p class="text-xs text-muted-foreground" data-testid="migrate-per-car-note">
						Columns, units, and date format are mapped automatically. If the file has more than one
						car, each row goes to the car whose nickname, or year, make and model, matches its
						{form.detectedPreset.vehicleColumn}, and rows with no match are listed in the preview.
						For a file with one car, choose which vehicle its entries belong to.
					</p>
					<p class="text-sm text-muted-foreground">
						Choose a vehicle above to preview. It is used only if the file has one car.
					</p>
				{:else}
					<p class="text-sm text-muted-foreground">Choose a vehicle above to preview.</p>
				{/if}
			{/if}

			<p class="sr-only" role="status">{form.previewStatus}</p>

			<CategoryRemapPanel
				unmappedCategories={form.unmappedCategories}
				categoryRemap={form.categoryRemap}
				onRemap={(word, category) => form.setCategoryRemap(word, category)}
			/>
		</div>

		<Dialog.Footer>
			<Button variant="outline" onclick={() => (dialogOpen = false)} disabled={form.isImporting}>
				Cancel
			</Button>
			<Button
				onclick={handleCommit}
				disabled={form.isImporting ||
					form.isPreviewing ||
					!form.preview ||
					form.preview.readyCount === 0}
				data-testid="migrate-commit"
			>
				{#if form.isImporting}
					<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
					Importing…
				{:else if form.isPreviewing && form.preview}
					{PREVIEW_UPDATING_LABEL}
				{:else}
					Import {form.preview?.readyCount ?? 0}
					{(form.preview?.readyCount ?? 0) === 1 ? 'entry' : 'entries'}
				{/if}
			</Button>
		</Dialog.Footer>
	</Dialog.Content>
</Dialog.Root>
