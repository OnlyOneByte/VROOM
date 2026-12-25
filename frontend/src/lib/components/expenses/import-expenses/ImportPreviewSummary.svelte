<script lang="ts">
	import { CircleAlert, CircleCheck, FileText, LoaderCircle } from '@lucide/svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
	import PreviewUpdatingOverlay from './PreviewUpdatingOverlay.svelte';
	import ImportPreviewSample from './ImportPreviewSample.svelte';

	interface Props {
		sourceLabel?: string | undefined;
		isPreviewing: boolean;
		preview: ExpenseImportResult | null;
		errorRows: ExpenseImportResult['rows'];
		status: string;
		needsTargetVehicle: boolean;
		needsManualMapping: boolean;
		needsChoices?: boolean;
		hasCsv: boolean;
		vehicleColumn?: string;
	}

	let {
		sourceLabel,
		isPreviewing,
		preview,
		errorRows,
		status,
		needsTargetVehicle,
		needsManualMapping,
		needsChoices = false,
		hasCsv,
		vehicleColumn
	}: Props = $props();
</script>

{#if isPreviewing && !preview}
	<div class="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
		<LoaderCircle class="h-4 w-4 animate-spin" />
		Checking your file…
	</div>
{:else if preview}
	<div class="relative rounded-lg border bg-card p-4">
		{#if isPreviewing}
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

		<ImportPreviewSample {preview} {sourceLabel} />

		{#if preview.currencyWarning}
			<Alert variant="warning" role="status" class="mt-3" data-testid="import-currency-warning">
				<AlertDescription>{preview.currencyWarning}</AlertDescription>
			</Alert>
		{/if}

		{#if preview.reimportWarning}
			<Alert variant="warning" role="status" class="mt-3" data-testid="import-reimport-warning">
				<AlertDescription>{preview.reimportWarning}</AlertDescription>
			</Alert>
		{/if}

		{#if preview.notices?.length}
			<Alert role="status" class="mt-3" data-testid="import-notices">
				<AlertDescription>
					<ul class="space-y-1">
						{#each preview.notices as notice, index (index)}
							<li>{notice}</li>
						{/each}
					</ul>
				</AlertDescription>
			</Alert>
		{/if}

		{#if errorRows.length > 0}
			<div class="mt-3 max-h-40 space-y-1.5 overflow-y-auto border-t pt-3">
				{#each errorRows as row (row.row)}
					{@const found = [row.raw?.date, row.raw?.amount].filter(Boolean).join(' · ')}
					<div class="flex gap-2 text-xs" data-testid="import-error-row">
						<span class="shrink-0 font-medium text-muted-foreground">Row {row.row}</span>
						<span class="min-w-0 text-foreground">
							{row.message}
							{#if found}
								<span class="block wrap-break-word text-muted-foreground">{found}</span>
							{/if}
						</span>
					</div>
				{/each}
			</div>
		{/if}

		{#if preview.errorCount > 0 && preview.readyCount > 0}
			<p class="mt-3 text-xs text-muted-foreground">
				Rows with errors are skipped — only the {preview.readyCount} ready
				{preview.readyCount === 1 ? 'row' : 'rows'} will be imported.
			</p>
		{/if}
	</div>
{:else if needsTargetVehicle}
	<p class="flex items-center gap-2 text-sm text-muted-foreground">
		<FileText class="h-4 w-4 shrink-0" />
		{vehicleColumn
			? 'Choose a vehicle above to preview the import. It is used only if the file has one car.'
			: 'Choose a vehicle above to preview the import.'}
	</p>
{:else if needsManualMapping}
	<p class="flex items-center gap-2 text-sm text-muted-foreground">
		<FileText class="h-4 w-4" />
		Map Date, Amount, and a vehicle above to preview the import.
	</p>
{:else if hasCsv && !needsChoices}
	<p class="flex items-center gap-2 text-sm text-muted-foreground">
		<FileText class="h-4 w-4" />
		Click outside the box to preview.
	</p>
{/if}

<p class="sr-only" role="status">{status}</p>
