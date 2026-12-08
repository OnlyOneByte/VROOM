<script lang="ts">
	import { snapshot } from '$app/navigation';
	import DriversCard from '#lib/components/drivers/DriversCard.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import LoadErrorScope from '#lib/components/common/LoadErrorScope.svelte';
	import { loadErrorScope } from '#lib/components/common/load-error-scope.ts';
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

	const page = loadErrorScope();
	let failedCards = $state(0);
	$effect(() => {
		if (failedCards < 2) return;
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
		<LoadErrorScope bind:count={failedCards}>
			<DriversCard
				{vehicleId}
				distanceUnit={(vehicle.unitPreferences ?? settingsStore.unitPreferences).distanceUnit}
				{from}
				{to}
				description={rangeText}
				hiddenMessage="You can't see driver figures for this car. Ask its owner for access."
			/>
			{#await balancesCard.promise then { default: BalancesCard }}
				<BalancesCard {vehicleId} {from} {to} description={rangeText} />
			{:catch}
				<LoadErrorCard
					compact
					wholeTab
					title="Couldn't load balances"
					message={balancesCard.message}
					onRetry={balancesCard.retry}
					onRecovered={focusTitleIn}
				/>
			{/await}
		</LoadErrorScope>
	{/if}
</div>
