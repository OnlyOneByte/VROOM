<script lang="ts">
	import type { ExpenseImportResult } from '#lib/services/expense-api.ts';
	import { getCategoryLabel } from '#lib/utils/chart-colors.ts';
	import { previewSample } from './import-preview-sample';
	import { m } from '#lib/paraglide/messages.js';

	interface Props {
		preview: ExpenseImportResult;
		sourceLabel?: string | undefined;
	}

	let { preview, sourceLabel }: Props = $props();

	let sample = $derived(previewSample(preview.rows));
	let summary = $derived(
		[
			sourceLabel ? m.expi_from_source({ source: sourceLabel }) : null,
			sample.range ? m.expi_range({ from: sample.range.from, to: sample.range.to }) : null
		]
			.filter(Boolean)
			.join(' · ')
	);
</script>

{#if summary || sample.rows.length > 0}
	<div class="mt-3 space-y-2 border-t pt-3 text-xs" data-testid="import-preview-sample">
		{#if summary}
			<p class="text-muted-foreground">{summary}</p>
		{/if}
		{#if sample.rows.length > 0}
			<ul class="space-y-1" aria-label={m.expi_first_rows()}>
				{#each sample.rows as row (row.row)}
					<li class="flex flex-wrap gap-x-2 text-foreground">
						<span class="tabular-nums">{row.date}</span>
						<span class="text-muted-foreground">{getCategoryLabel(row.category)}</span>
						<span class="ml-auto tabular-nums">{row.amount}</span>
					</li>
				{/each}
			</ul>
		{/if}
	</div>
{/if}
