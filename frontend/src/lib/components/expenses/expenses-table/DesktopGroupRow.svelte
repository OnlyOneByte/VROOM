<script lang="ts">
	import { Car, ChevronRight, Pencil, Trash2 } from '@lucide/svelte';
	import { Badge } from '#lib/components/ui/badge/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { TableCell, TableRow } from '#lib/components/ui/table/index.ts';
	import SplitExpenseBadge from '../split/SplitExpenseBadge.svelte';
	import type { Vehicle } from '#lib/types/index.ts';
	import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
	import {
		categoryLabels,
		getCategoryBadgeClasses,
		getCategoryIcon
	} from '#lib/utils/expense-helpers.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import {
		INSURANCE_DELETE_BLOCKED,
		blockedReasonId,
		expenseEditHref,
		isInsuranceLinked
	} from './expense-table-actions';
	import { rowTitle, tagsBesideCategory, type GroupRow } from './expense-table-rows';
	import PendingSyncNote from './PendingSyncNote.svelte';
	import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';

	interface Props {
		pending?: PendingRowState | undefined;
		row: GroupRow;
		vehicleMap: ReadonlyMap<string, Vehicle>;
		showVehicleColumn: boolean;
		canWrite: boolean;
		canDelete: boolean;
		returnTo: string;
		isExpanded: boolean;
		onToggle: (_groupId: string) => void;
		onDelete: (_row: GroupRow) => void;
	}

	let {
		row,
		vehicleMap,
		showVehicleColumn,
		canWrite,
		canDelete,
		returnTo,
		isExpanded,
		onToggle,
		onDelete,
		pending
	}: Props = $props();
	let shownTags = $derived(tagsBesideCategory(row.tags, row.category));

	let IconComponent = $derived(getCategoryIcon(row.category));
	let heading = $derived(rowTitle(row.description, row.category));
	let insuranceLinked = $derived(isInsuranceLinked(row.tags));
	let blockedId = $derived(blockedReasonId(row.groupId));
</script>

<TableRow class="group cursor-pointer hover:bg-muted/50" onclick={() => onToggle(row.groupId)}>
	<TableCell class="max-w-[240px]">
		<div class="flex items-center gap-1.5">
			<Button
				variant="ghost"
				size="icon-sm"
				class="-ml-1.5 text-muted-foreground"
				aria-label={`Split expense portions: ${heading.title}`}
				aria-expanded={isExpanded}
				onclick={e => {
					e.stopPropagation();
					onToggle(row.groupId);
				}}
			>
				<ChevronRight
					class="h-4 w-4 transition-transform duration-200 {isExpanded ? 'rotate-90' : ''}"
				/>
			</Button>
			<span class="truncate font-medium text-foreground" title={heading.title}>
				{heading.title}
			</span>
		</div>
		{#if pending}
			<PendingSyncNote
				{pending}
				{canWrite}
				entryId={row.children[0]?.id ?? row.groupId}
				deleteKey={row.groupId}
				{returnTo}
				label="{formatCurrency(row.totalAmount)} {heading.title}"
			/>
		{/if}
	</TableCell>
	<TableCell class="whitespace-nowrap text-muted-foreground">
		{formatDate(new Date(row.date))}
	</TableCell>
	{#if showVehicleColumn}
		<TableCell>
			<div class="flex items-center gap-2">
				<Car class="h-4 w-4 text-muted-foreground flex-shrink-0" />
				<span class="truncate text-sm">
					{row.vehicleNames.join(', ')}
				</span>
			</div>
		</TableCell>
	{/if}
	<TableCell>
		<div class="flex items-center gap-2">
			<div class="p-1.5 rounded-lg {getCategoryBadgeClasses(row.category)} flex-shrink-0">
				<IconComponent class="h-4 w-4" />
			</div>
			<span class="whitespace-nowrap">{categoryLabels[row.category]}</span>
		</div>
	</TableCell>
	<TableCell>
		<div class="flex flex-wrap gap-1">
			{#each shownTags as tag (tag)}
				<Badge variant="secondary" class="font-normal">{tag}</Badge>
			{/each}
		</div>
	</TableCell>
	<TableCell></TableCell>
	<TableCell class="text-right font-semibold whitespace-nowrap">
		<div class="flex items-center justify-end gap-1.5">
			{formatCurrency(row.totalAmount)}
			<SplitExpenseBadge />
		</div>
	</TableCell>
	<TableCell class="text-right">
		<div
			class="flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100"
		>
			{#if canWrite}
				<Button
					variant="ghost"
					size="icon"
					class="h-8 w-8"
					href={expenseEditHref(row.children[0]?.id ?? '', returnTo)}
					aria-label="Edit split expense"
					title="Edit split expense"
					onclick={e => e.stopPropagation()}
				>
					<Pencil class="h-4 w-4" />
				</Button>
			{/if}
			{#if canDelete}
				<!-- disabled drops the control from the tab order and swallows hover, so use aria-disabled. -->
				<Button
					variant="ghost"
					size="icon"
					class="h-8 w-8 {insuranceLinked
						? 'cursor-not-allowed aria-disabled:pointer-events-auto'
						: 'text-destructive hover:text-destructive hover:bg-destructive/10'}"
					onclick={e => {
						e.stopPropagation();
						onDelete(row);
					}}
					aria-label="Delete expense"
					aria-disabled={insuranceLinked ? true : undefined}
					aria-describedby={insuranceLinked ? blockedId : undefined}
					title={insuranceLinked ? INSURANCE_DELETE_BLOCKED : 'Delete expense'}
				>
					<Trash2 class="h-4 w-4" />
				</Button>
				{#if insuranceLinked}
					<span id={blockedId} class="sr-only">{INSURANCE_DELETE_BLOCKED}</span>
				{/if}
			{/if}
		</div>
	</TableCell>
</TableRow>
{#if isExpanded}
	{#each row.children as child (child.id)}
		{@const childVehicle = vehicleMap.get(child.vehicleId)}
		<TableRow class="bg-muted/30">
			<TableCell></TableCell>
			<TableCell class="text-xs text-muted-foreground">
				{formatDate(new Date(child.date))}
			</TableCell>
			{#if showVehicleColumn}
				<TableCell>
					<div class="flex items-center gap-2 pl-4">
						<Car class="h-3.5 w-3.5 text-muted-foreground flex-shrink-0" />
						<span class="truncate text-sm text-muted-foreground">
							{childVehicle ? getVehicleDisplayName(childVehicle) : 'Unknown'}
						</span>
					</div>
				</TableCell>
			{/if}
			<TableCell></TableCell>
			<TableCell></TableCell>
			<TableCell></TableCell>
			<TableCell class="text-right text-sm text-muted-foreground whitespace-nowrap">
				{formatCurrency(child.amount)}
			</TableCell>
			<TableCell></TableCell>
		</TableRow>
	{/each}
{/if}
