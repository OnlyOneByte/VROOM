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
		splitPercentagesTotal100,
		type SplitAllocationDraft as Allocation
	} from '#lib/utils/split-allocations.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import type { Vehicle } from '#lib/types/index.ts';
	import { m } from '#lib/paraglide/messages.js';

	type SplitMethod = 'even' | 'absolute' | 'percentage';

	interface Props {
		vehicles: Vehicle[];
		totalAmount: number;
		splitMethod: SplitMethod;
		allocations: Allocation[];
		shares?: Array<{ vehicleId: string; amount: number }>;
		totalLabel?: string;
		onMethodChange?: (_method: SplitMethod) => void;
		onAllocationsChange?: (_allocations: Allocation[]) => void;
	}

	let {
		vehicles,
		totalAmount,
		splitMethod,
		allocations,
		shares,
		totalLabel,
		onMethodChange,
		onAllocationsChange
	}: Props = $props();

	const currency = $derived(vehicles[0]?.ownerCurrency);
	const uid = $props.id();
	const remainingId = `${uid}-remaining`;

	function vehicleLabel(v: Vehicle): string {
		return getVehicleDisplayName(v);
	}

	let evenAmounts = $derived.by(() => {
		const stored = new Map(shares?.map(share => [share.vehicleId, share.amount]));
		if (vehicles.length > 0 && vehicles.every(v => stored.has(v.id))) {
			return vehicles.map(v => ({ vehicleId: v.id, amount: stored.get(v.id) ?? 0 }));
		}
		const amounts = evenSplitAmounts(totalAmount, vehicles.length, currency);
		return vehicles.map((v, i) => ({ vehicleId: v.id, amount: amounts[i] ?? 0 }));
	});

	let absoluteSum = $derived(allocations.reduce((sum, a) => sum + (a.amount ?? 0), 0));
	let remaining = $derived(
		fromMinor(toMinor(totalAmount, currency) - toMinor(absoluteSum, currency), currency)
	);
	let percentageSumBasisPoints = $derived(splitPercentageBasisPoints(allocations));
	let percentageSumLabel = $derived(`${formatNumber(percentageSumBasisPoints / 100, 2)}%`);

	let absoluteMismatch = $derived(
		splitMethod === 'absolute' && !splitAmountsMatchTotal(allocations, totalAmount, currency)
	);

	let percentageError = $derived(
		splitMethod === 'percentage' && !splitPercentagesTotal100(allocations)
			? m.expf_split_sum_100({ sum: percentageSumLabel })
			: undefined
	);

	function updateAllocation(vehicleId: string, field: 'amount' | 'percentage', value: number) {
		const updated = allocations.map(a =>
			a.vehicleId === vehicleId ? { ...a, [field]: value } : a
		);
		onAllocationsChange?.(updated);
	}

	const methods: { value: SplitMethod; label: string }[] = [
		{ value: 'even', label: m.expf_split_even() },
		{ value: 'absolute', label: m.expf_split_fixed() },
		{ value: 'percentage', label: '%' }
	];
</script>

<div class="space-y-3">
	{#if onMethodChange}
		<div class="flex gap-2 rounded-lg border border-input p-0.5">
			{#each methods as method (method.value)}
				<Button
					type="button"
					variant={splitMethod === method.value ? 'default' : 'ghost'}
					size="sm"
					class="h-10 flex-1 rounded-md text-sm {splitMethod === method.value
						? ''
						: 'text-muted-foreground'}"
					onclick={() => onMethodChange(method.value)}
				>
					{method.label}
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
							class="text-sm"
							aria-label={m.expf_split_amount_for({ vehicle: vehicleLabel(vehicle) })}
							aria-invalid={absoluteMismatch || undefined}
							aria-describedby={absoluteMismatch ? remainingId : undefined}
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
							aria-label={m.expf_split_percentage_for({ vehicle: vehicleLabel(vehicle) })}
						/>
						<span class="text-xs text-muted-foreground">%</span>
					</div>
				{/if}
			</div>
		{/each}
	</div>

	<div class="flex items-center justify-between border-t border-border pt-2 text-sm">
		<span class="font-medium text-foreground">{totalLabel ?? m.expf_split_total()}</span>
		{#if splitMethod === 'even'}
			<span class="font-medium text-foreground">{formatCurrency(totalAmount, currency)}</span>
		{:else if splitMethod === 'absolute'}
			<span class="font-medium text-foreground">
				{formatCurrency(absoluteSum, currency)} / {formatCurrency(totalAmount, currency)}
			</span>
		{:else}
			<span class="font-medium {percentageError ? 'text-destructive' : 'text-foreground'}">
				{percentageSumLabel} / 100%
			</span>
		{/if}
	</div>

	{#if splitMethod === 'absolute'}
		<div
			id={remainingId}
			class="flex items-center justify-between text-sm"
			data-testid="split-remaining"
		>
			<span class={absoluteMismatch ? 'text-destructive' : 'text-muted-foreground'}>
				{remaining < 0 ? m.expf_split_over_by() : m.expf_split_remaining()}
			</span>
			<span
				class="font-medium tabular-nums {absoluteMismatch ? 'text-destructive' : 'text-foreground'}"
			>
				{formatCurrency(Math.abs(remaining), currency)}
			</span>
		</div>
	{/if}
	{#if percentageError}
		<p class="text-xs text-destructive">{percentageError}</p>
	{/if}
</div>
