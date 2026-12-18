<script lang="ts">
	import { snapshot } from '$app/navigation';
	import DriversCard from '#lib/components/drivers/DriversCard.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { loadErrorScope } from '#lib/components/common/load-error-scope.ts';
	import type { CardPhase } from '#lib/utils/driver-helpers.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { focusTitleIn } from '#lib/utils/focus-recovered.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { Vehicle } from '#lib/types/index.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import type { AnalyticsDateRange } from './analytics-filters';

	interface Props {
		vehicles: Vehicle[];
		dateRange: AnalyticsDateRange;
		rangeText: string;
		preferredVehicleId?: string;
	}

	let { vehicles, dateRange, rangeText, preferredVehicleId }: Props = $props();

	const balancesCard = lazyChunk(
		() => import('#lib/components/drivers/BalancesCard.svelte'),
		"Couldn't load balances"
	);

	let picked = $state('');
	snapshot({ capture: () => picked, restore: id => (picked = id) });
	let vehicleId = $derived(
		vehicles.find(v => v.id === picked)?.id ||
			vehicles.find(v => v.id === preferredVehicleId)?.id ||
			vehicles[0]?.id ||
			''
	);
	let vehicle = $derived(vehicles.find(v => v.id === vehicleId));
	let from = $derived(new Date(dateRange.startDate * 1000));
	let to = $derived(new Date(dateRange.endDate * 1000));

	let driversPhase = $state<CardPhase>('loading');
	let balancesPhase = $state<CardPhase>('loading');
	let balancesChunkFailed = $state(false);
	$effect(() => {
		let current = true;
		balancesCard.promise.then(
			() => current && (balancesChunkFailed = false),
			() => current && (balancesChunkFailed = true)
		);
		return () => (current = false);
	});
	let phases = $derived([driversPhase, balancesChunkFailed ? 'error' : balancesPhase]);
	let tabFailed = $derived(phases.includes('error') && !phases.includes('ready'));

	const page = loadErrorScope();
	$effect(() => {
		if (!tabFailed) return;
		page?.add();
		return () => page?.remove();
	});
</script>

<div class="space-y-4">
	{#if vehicles.length > 1}
		<div class="flex items-center gap-3">
			<Label for="drivers-vehicle">Vehicle</Label>
			<Select.Root type="single" value={vehicleId} onValueChange={v => (picked = v)}>
				<Select.Trigger id="drivers-vehicle" class="w-auto">
					{getVehicleDisplayName(vehicle)}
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
	{/if}
	{#if vehicle}
		<DriversCard
			bind:phase={driversPhase}
			{vehicleId}
			distanceUnit={(vehicle.unitPreferences ?? settingsStore.unitPreferences).distanceUnit}
			{from}
			{to}
			description={rangeText}
			hiddenMessage="You can't see driver figures for this car. Ask its owner for access."
			currency={vehicle.ownerCurrency}
		/>
		{#await balancesCard.promise then { default: BalancesCard }}
			<BalancesCard
				bind:phase={balancesPhase}
				{vehicleId}
				{from}
				{to}
				description={rangeText}
				currency={vehicle.ownerCurrency}
			/>
		{:catch}
			<LoadErrorCard
				compact
				title="Couldn't load balances"
				message={balancesCard.message}
				onRetry={balancesCard.retry}
				onRecovered={focusTitleIn}
			/>
		{/await}
	{/if}
</div>
