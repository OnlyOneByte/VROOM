<script lang="ts">
	import { Download } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { tableClasses } from '#lib/components/ui/table/index.ts';
	import { cn } from '#lib/utils.ts';
	import { triggerBlobDownload } from '#lib/utils/download.ts';
	import { EDGE_FADE_CLASS, EDGE_FADE_RING, edgeFade } from '#lib/utils/edge-fade.ts';
	import { numbersCsv, type NumbersTable } from './explore-data';

	interface Props {
		table: NumbersTable;
		firstColumn: string;
		format: (_v: number) => string;
		filename: string;
	}

	let { table, firstColumn, format, filename }: Props = $props();

	const STICKY = 'sticky left-0 bg-background! z-10';
	const CORNER = cn(tableClasses.head, STICKY);
	const COLUMN = cn(tableClasses.head, 'text-right');
	const ROW_HEAD = cn(tableClasses.head, STICKY, 'font-normal');
	const CELL = cn(tableClasses.cell, 'text-right tabular-nums');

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
	<div class={cn('rounded-md', EDGE_FADE_RING)}>
		<div
			class={cn(
				'scroll-px-6 overflow-x-auto rounded-md focus-visible:outline-none [&>[data-slot=table-container]]:overflow-visible',
				EDGE_FADE_CLASS
			)}
			use:edgeFade={{ start: false }}
			role="region"
			aria-label="The numbers table"
			tabindex="0"
		>
			<div data-slot="table-container" class={tableClasses.container}>
				<table class={tableClasses.table}>
					<caption class={cn(tableClasses.caption, 'sr-only')}>
						The numbers, one row per {firstColumn.toLowerCase()}
					</caption>
					<thead class={tableClasses.header}>
						<tr class={tableClasses.row}>
							<th scope="col" class={CORNER}>{firstColumn}</th>
							{#each table.columns as column, c (c)}
								<th scope="col" class={COLUMN}>{column}</th>
							{/each}
						</tr>
					</thead>
					<tbody class={tableClasses.body}>
						{#each table.rows as row, r (r)}
							<tr class={tableClasses.row}>
								<th scope="row" class={ROW_HEAD}>{row.label}</th>
								{#each row.values as value, i (i)}
									<td class={CELL}>{value == null ? '–' : format(value)}</td>
								{/each}
							</tr>
						{/each}
					</tbody>
				</table>
			</div>
		</div>
	</div>
</section>
