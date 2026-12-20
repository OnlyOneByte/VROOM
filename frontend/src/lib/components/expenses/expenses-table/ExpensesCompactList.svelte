<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';
	import type { Expense, Vehicle } from '#lib/types/index.ts';
	import CompactStandaloneRow from './CompactStandaloneRow.svelte';
	import CompactGroupRow from './CompactGroupRow.svelte';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import {
		monthLabel,
		monthSections,
		rowKey,
		sharedCurrency,
		type DisplayRow,
		type GroupRow,
		type SortField
	} from './expense-table-rows';

	interface Props {
		rows: DisplayRow[];
		vehicleMap: ReadonlyMap<string, Vehicle>;
		showVehicleColumn: boolean;
		canEdit: (_entries: Expense[]) => boolean;
		canDelete: (_entries: Expense[]) => boolean;
		returnTo: string;
		sortBy: SortField;
		selectedRowId: string | null;
		onSelect: (_id: string) => void;
		onDeleteExpense: (_expense: Expense) => void;
		onDeleteGroup: (_row: GroupRow) => void;
		monthTotals?: ReadonlyMap<string, number> | undefined;
		pendingStates?: ReadonlyMap<string, PendingRowState> | undefined;
		monthHeadingLevel?: 2 | 3 | 4;
	}

	let {
		rows,
		vehicleMap,
		showVehicleColumn,
		canEdit,
		canDelete,
		returnTo,
		sortBy,
		selectedRowId,
		onSelect,
		onDeleteExpense,
		onDeleteGroup,
		monthTotals,
		pendingStates,
		monthHeadingLevel = 2
	}: Props = $props();

	let totalCurrency = $derived(
		sharedCurrency(
			rows.flatMap(row =>
				row.type === 'standalone'
					? [row.expense.vehicleId]
					: row.children.map(child => child.vehicleId)
			),
			vehicleMap
		)
	);
	let byMonth = $derived(sortBy === 'date' && !!monthTotals);
	let sections = $derived(byMonth ? monthSections(rows) : [{ month: '', rows }]);
</script>

{#snippet row(row: DisplayRow)}
	{#if row.type === 'standalone'}
		<CompactStandaloneRow
			expense={row.expense}
			{vehicleMap}
			{showVehicleColumn}
			canWrite={canEdit([row.expense])}
			canDelete={canDelete([row.expense])}
			{returnTo}
			isSelected={selectedRowId === row.expense.id}
			{onSelect}
			onDelete={onDeleteExpense}
			pending={pendingStates?.get(row.expense.id)}
			underMonth={byMonth}
		/>
	{:else}
		<CompactGroupRow
			{row}
			{vehicleMap}
			{showVehicleColumn}
			canWrite={canEdit(row.children)}
			canDelete={canDelete(row.children)}
			{returnTo}
			isSelected={selectedRowId === row.groupId}
			{onSelect}
			onDelete={onDeleteGroup}
			pending={pendingStates?.get(row.children[0]?.id ?? '')}
			underMonth={byMonth}
		/>
	{/if}
{/snippet}

{#snippet monthTotal(month: string)}
	{@const total = monthTotals?.get(month)}
	{#if total !== undefined}
		<span class="sr-only">{m.exp_month_total()}</span>
		{formatCurrency(total, totalCurrency)}
	{/if}
{/snippet}

<div class="space-y-8" data-testid="expense-ledger">
	{#each sections as section (section.month)}
		<section>
			{#if section.month}
				<svelte:element
					this={`h${monthHeadingLevel}`}
					class="sticky top-[calc(4rem+env(safe-area-inset-top))] short:top-0 lg:top-0 z-10 flex items-baseline justify-between gap-3 border-b-2 border-foreground bg-background pt-2 pb-1.5"
				>
					<span
						class="font-(family-name:--font-fig) text-2xl leading-none font-bold uppercase lg:text-3xl"
					>
						{monthLabel(section.month)}
					</span>
					<span class="text-base font-semibold tabular-nums">
						{@render monthTotal(section.month)}
					</span>
				</svelte:element>
			{/if}
			<div class="divide-y border-b">
				{#each section.rows as item (rowKey(item))}
					{@render row(item)}
				{/each}
			</div>
		</section>
	{/each}
</div>
