<script lang="ts">
	import { CircleAlert, CircleCheck, FileText, LoaderCircle } from '@lucide/svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
	import PreviewUpdatingOverlay from './PreviewUpdatingOverlay.svelte';
	import ImportPreviewSample from './ImportPreviewSample.svelte';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		sourceLabel?: string | undefined;
		isPreviewing: boolean;
		preview: ExpenseImportResult | null;
		errorRows: ExpenseImportResult['rows'];
		status: string;
		needsTargetVehicle: boolean;
		needsManualMapping: boolean;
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
		hasCsv,
		vehicleColumn
	}: Props = $props();
</script>

{#if isPreviewing && !preview}
	<div class="flex items-center justify-center gap-2 py-4 text-sm text-muted-foreground">
		<LoaderCircle class="h-4 w-4 animate-spin" />
		{m.expi_checking()}
	</div>
{:else if preview}
	<div class="relative rounded-lg border bg-card p-4">
		{#if isPreviewing}
			<PreviewUpdatingOverlay />
		{/if}
		<div class="flex items-center gap-4 text-sm">
			<span class="flex items-center gap-1.5 font-medium text-foreground">
				<CircleCheck class="h-4 w-4 text-chart-2" />
				{m.expi_ready({ count: preview.readyCount })}
			</span>
			{#if preview.errorCount > 0}
				<span class="flex items-center gap-1.5 font-medium text-foreground">
					<CircleAlert class="h-4 w-4 text-destructive" />
					{preview.errorCount === 1
						? m.expi_need_attention_one()
						: m.expi_need_attention({ count: preview.errorCount })}
				</span>
			{/if}
		</div>

		<ImportPreviewSample {preview} {sourceLabel} />

		{#if preview.currencyWarning}
			<Alert variant="warning" role="status" class="mt-3" data-testid="import-currency-warning">
				<AlertDescription>{preview.currencyWarning}</AlertDescription>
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
						<span class="shrink-0 font-medium text-muted-foreground">{m.expi_row({ row: row.row })}</span>
						<span class="min-w-0 text-foreground">
							{row.message}
							{#if found}
								<span class="block break-words text-muted-foreground">{found}</span>
							{/if}
						</span>
					</div>
				{/each}
			</div>
		{/if}

		{#if preview.errorCount > 0 && preview.readyCount > 0}
			<p class="mt-3 text-xs text-muted-foreground">
				{preview.readyCount === 1
					? m.expi_errors_skipped_one()
					: m.expi_errors_skipped({ count: preview.readyCount })}
			</p>
		{/if}
	</div>
{:else if needsTargetVehicle}
	<p class="flex items-center gap-2 text-sm text-muted-foreground">
		<FileText class="h-4 w-4 shrink-0" />
		{vehicleColumn ? m.expi_choose_vehicle_one_car() : m.expi_choose_vehicle()}
	</p>
{:else if needsManualMapping}
	<p class="flex items-center gap-2 text-sm text-muted-foreground">
		<FileText class="h-4 w-4" />
		{m.expi_map_required()}
	</p>
{:else if hasCsv}
	<p class="flex items-center gap-2 text-sm text-muted-foreground">
		<FileText class="h-4 w-4" />
		{m.expi_click_outside()}
	</p>
{/if}

<p class="sr-only" role="status">{status}</p>
