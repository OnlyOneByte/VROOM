<script lang="ts">
	import {
		amountStep,
		formatCurrency,
		formatNumber,
		fromMinor,
		toMinor
	} from '#lib/utils/formatters.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import {
		evenSplitAmounts,
		splitAmountsMatchTotal,
		splitPercentageBasisPoints,
		splitPercentagesTotal100
	} from '#lib/utils/split-allocations.ts';
	import type { SplitAllocationDraft as Allocation } from '#lib/utils/expense-helpers.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import type { Vehicle } from '#lib/types/index.ts';

	type SplitMethod = 'even' | 'absolute' | 'percentage';

	interface Props {
		vehicles: Vehicle[];
		totalAmount: number;
		splitMethod: SplitMethod;
		allocations: Allocation[];
		onMethodChange?: (_method: SplitMethod) => void;
		onAllocationsChange?: (_allocations: Allocation[]) => void;
	}

	let {
		vehicles,
		totalAmount,
		splitMethod,
		allocations,
		onMethodChange,
		onAllocationsChange
	}: Props = $props();

	const currency = $derived(vehicles[0]?.ownerCurrency);

	function vehicleLabel(v: Vehicle): string {
		return getVehicleDisplayName(v);
	}

	let evenAmounts = $derived.by(() => {
		const amounts = evenSplitAmounts(totalAmount, vehicles.length, currency);
		return vehicles.map((v, i) => ({ vehicleId: v.id, amount: amounts[i] ?? 0 }));
	});

	let absoluteSum = $derived(allocations.reduce((sum, a) => sum + (a.amount ?? 0), 0));
	let remaining = $derived(
		fromMinor(toMinor(totalAmount, currency) - toMinor(absoluteSum, currency), currency)
	);
	let percentageSumBasisPoints = $derived(splitPercentageBasisPoints(allocations));
	let percentageSumLabel = $derived(`${formatNumber(percentageSumBasisPoints / 100, 2)}%`);

	let absoluteError = $derived(
		splitMethod === 'absolute' && !splitAmountsMatchTotal(allocations, totalAmount, currency)
			? `Sum (${formatCurrency(absoluteSum, currency)}) must equal total (${formatCurrency(totalAmount, currency)})`
			: undefined
	);

	let percentageError = $derived(
		splitMethod === 'percentage' && !splitPercentagesTotal100(allocations)
			? `Sum (${percentageSumLabel}) must equal 100%`
			: undefined
	);

	function updateAllocation(vehicleId: string, field: 'amount' | 'percentage', value: number) {
		const updated = allocations.map(a =>
			a.vehicleId === vehicleId ? { ...a, [field]: value } : a
		);
		onAllocationsChange?.(updated);
	}

	const methods: { value: SplitMethod; label: string }[] = [
		{ value: 'even', label: 'Even' },
		{ value: 'absolute', label: 'Fixed $' },
		{ value: 'percentage', label: '%' }
	];
</script>

<div class="space-y-3">
	{#if onMethodChange}
		<div class="flex gap-2 rounded-lg border border-input p-0.5">
			{#each methods as m (m.value)}
				<Button
					type="button"
					variant={splitMethod === m.value ? 'default' : 'ghost'}
					size="sm"
					class="h-10 flex-1 rounded-md text-xs {splitMethod === m.value
						? ''
						: 'text-muted-foreground'}"
					onclick={() => onMethodChange(m.value)}
				>
					{m.label}
				</Button>
			{/each}
		</div>
	{/if}

	<div class="space-y-2">
		{#each vehicles as vehicle (vehicle.id)}
			<div class="flex items-center gap-2 text-sm">
				<span class="min-w-0 flex-1 truncate text-foreground">
					{vehicleLabel(vehicle)}
				</span>

				{#if splitMethod === 'even'}
					{@const entry = evenAmounts.find(e => e.vehicleId === vehicle.id)}
					<span class="font-medium text-muted-foreground">
						{formatCurrency(entry?.amount ?? 0, currency)}
					</span>
				{:else if splitMethod === 'absolute'}
					{@const alloc = allocations.find(a => a.vehicleId === vehicle.id)}
					<div class="w-24">
						<Input
							type="number"
							inputmode="decimal"
							step={amountStep(currency)}
							min="0"
							value={alloc?.amount?.toString() ?? ''}
							oninput={e => {
								const target = e.currentTarget as HTMLInputElement;
								updateAllocation(vehicle.id, 'amount', parseFloat(target.value) || 0);
							}}
							class="text-sm {absoluteError ? 'border-destructive' : ''}"
							aria-label="Amount for {vehicleLabel(vehicle)}"
						/>
					</div>
				{:else if splitMethod === 'percentage'}
					{@const alloc = allocations.find(a => a.vehicleId === vehicle.id)}
					<div class="flex w-24 items-center gap-1">
						<Input
							type="number"
							inputmode="decimal"
							step={0.01}
							min="0"
							max="100"
							value={alloc?.percentage?.toString() ?? ''}
							oninput={e => {
								const target = e.currentTarget as HTMLInputElement;
								updateAllocation(vehicle.id, 'percentage', parseFloat(target.value) || 0);
							}}
							class="text-sm {percentageError ? 'border-destructive' : ''}"
							aria-label="Percentage for {vehicleLabel(vehicle)}"
						/>
						<span class="text-xs text-muted-foreground">%</span>
					</div>
				{/if}
			</div>
		{/each}
	</div>

	<div class="flex items-center justify-between border-t border-border pt-2 text-sm">
		<span class="font-medium text-foreground">Total</span>
		{#if splitMethod === 'even'}
			<span class="font-medium text-foreground">{formatCurrency(totalAmount, currency)}</span>
		{:else if splitMethod === 'absolute'}
			<span class="font-medium {absoluteError ? 'text-destructive' : 'text-foreground'}">
				{formatCurrency(absoluteSum, currency)} / {formatCurrency(totalAmount, currency)}
			</span>
		{:else}
			<span class="font-medium {percentageError ? 'text-destructive' : 'text-foreground'}">
				{percentageSumLabel} / 100%
			</span>
		{/if}
	</div>

	{#if splitMethod === 'absolute'}
		<div class="flex items-center justify-between text-sm" data-testid="split-remaining">
			<span class="text-muted-foreground">{remaining < 0 ? 'Over by' : 'Remaining'}</span>
			<span
				class="font-medium tabular-nums {remaining === 0 ? 'text-foreground' : 'text-destructive'}"
			>
				{formatCurrency(Math.abs(remaining), currency)}
			</span>
		</div>
	{/if}

	{#if absoluteError}
		<p class="text-xs text-destructive">{absoluteError}</p>
	{/if}
	{#if percentageError}
		<p class="text-xs text-destructive">{percentageError}</p>
	{/if}
</div>
