<script lang="ts">
	import { Download } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { triggerBlobDownload } from '#lib/utils/download.ts';
	import { numbersCsv, type NumbersTable } from './explore-data';

	interface Props {
		table: NumbersTable;
		firstColumn: string;
		format: (_v: number) => string;
		filename: string;
	}

	let { table, firstColumn, format, filename }: Props = $props();

	const ROW =
		'hover:[&,&>svelte-css-wrapper]:[&>th,td]:bg-muted/50 border-b transition-colors';
	const HEAD = 'h-10 whitespace-nowrap bg-clip-padding px-2 align-middle text-foreground';
	const CELL = 'whitespace-nowrap bg-clip-padding p-2 align-middle text-right tabular-nums';

	function download() {
		const csv = '\uFEFF' + numbersCsv(table, firstColumn);
		triggerBlobDownload(new Blob([csv], { type: 'text/csv;charset=utf-8' }), filename);
	}
</script>

<section aria-labelledby="explore-numbers-title" class="space-y-2">
	<div class="flex items-center justify-between gap-3">
		<h2 id="explore-numbers-title" class="text-base font-semibold">The numbers</h2>
		<Button variant="ghost" size="sm" onclick={download}>
			<Download class="mr-1 h-4 w-4" aria-hidden="true" />
			Download CSV
		</Button>
	</div>
	<div
		class="overflow-x-auto rounded-md focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none [&>[data-slot=table-container]]:overflow-visible"
		role="region"
		aria-label="The numbers table"
		tabindex="0"
	>
		<div data-slot="table-container" class="relative w-full overflow-x-auto">
			<table class="w-full caption-bottom text-sm">
				<caption class="sr-only">The numbers, one row per {firstColumn.toLowerCase()}</caption>
				<thead class="[&_tr]:border-b">
					<tr class={ROW}>
						<th scope="col" class="{HEAD} sticky left-0 z-10 bg-background! text-left font-medium">
							{firstColumn}
						</th>
						{#each table.columns as column, c (c)}
							<th scope="col" class="{HEAD} text-right font-medium">{column}</th>
						{/each}
					</tr>
				</thead>
				<tbody class="[&_tr:last-child]:border-0">
					{#each table.rows as row, r (r)}
						<tr class={ROW}>
							<th scope="row" class="{HEAD} sticky left-0 z-10 bg-background! text-left font-normal">
								{row.label}
							</th>
							{#each row.values as value, i (i)}
								<td class={CELL}>{value == null ? '–' : format(value)}</td>
							{/each}
						</tr>
					{/each}
				</tbody>
			</table>
		</div>
	</div>
</section>
