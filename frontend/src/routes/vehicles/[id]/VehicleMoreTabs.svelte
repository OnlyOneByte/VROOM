<script module lang="ts">
	export const loadOdometerTab = () => import('#lib/components/vehicles/OdometerTab.svelte');
	export const loadFinanceTab = () => import('#lib/components/vehicles/FinanceTab.svelte');
	export const loadInsuranceTab = () => import('#lib/components/insurance/InsuranceTab.svelte');
	const loadTripsTab = () => import('#lib/components/vehicles/VehicleTripsTab.svelte');
	const loadPeopleTab = () => import('#lib/components/vehicles/PeopleTab.svelte');
</script>

<script lang="ts">
	import type { Snippet } from 'svelte';
	import { goto } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { TabsContent } from '#lib/components/ui/tabs/index.ts';
	import { canOnVehicle, seesFinancials } from '#lib/utils/vehicle-rules.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import type { DistanceUnit, Vehicle, VehicleStats } from '#lib/types/index.ts';

	let {
		visitedTabs,
		vehicle,
		vehicleId,
		vehicleDisplayName,
		isOwner,
		canLogMileage,
		managesSharing,
		distanceUnit,
		shareOpen,
		vehicleStatsData,
		onShare,
		onVehicleUpdated,
		loading,
		loadError
	}: {
		visitedTabs: Record<string, boolean>;
		vehicle: Vehicle;
		vehicleId: string;
		vehicleDisplayName: string;
		isOwner: boolean;
		canLogMileage: boolean;
		managesSharing: boolean;
		distanceUnit: DistanceUnit;
		shareOpen: boolean;
		vehicleStatsData: VehicleStats | null;
		onShare: () => void;
		onVehicleUpdated: (_updated: Vehicle) => void;
		loading: Snippet;
		loadError: Snippet;
	} = $props();

	async function refreshVehicle() {
		try {
			onVehicleUpdated(await vehicleApi.getVehicle(vehicleId));
		} catch (error) {
			appStore.showError(`Couldn't refresh this car. ${userFacingErrorMessage(error)}`);
		}
	}
</script>

<TabsContent value="odometer" class="space-y-6">
	{#if visitedTabs['odometer']}
		{#await loadOdometerTab()}
			{@render loading()}
		{:then { default: OdometerTab }}
			<OdometerTab
				{vehicleId}
				canWrite={canLogMileage}
				unitPreferences={vehicle?.unitPreferences}
			/>
		{:catch}
			{@render loadError()}
		{/await}
	{/if}
</TabsContent>

<TabsContent value="insurance" class="space-y-6">
	{#if visitedTabs['insurance']}
		{#await loadInsuranceTab()}
			{@render loading()}
		{:then { default: InsuranceTab }}
			<InsuranceTab {vehicleId} readOnly={!isOwner} currency={vehicle.ownerCurrency} />
		{:catch}
			{@render loadError()}
		{/await}
	{/if}
</TabsContent>

<TabsContent value="trips" class="space-y-6">
	{#if visitedTabs['trips']}
		{#await loadTripsTab()}
			{@render loading()}
		{:then { default: VehicleTripsTab }}
			<VehicleTripsTab {vehicleId} {distanceUnit} />
		{:catch}
			{@render loadError()}
		{/await}
	{/if}
</TabsContent>

<TabsContent value="people" class="space-y-6">
	{#if visitedTabs['people']}
		{#await loadPeopleTab()}
			{@render loading()}
		{:then { default: PeopleTab }}
			<PeopleTab
				{vehicleId}
				vehicleName={vehicleDisplayName}
				sharedAccess={vehicle.sharedAccess}
				{managesSharing}
				seesFinancials={seesFinancials(vehicle)}
				{onShare}
				{shareOpen}
				onLeft={() => goto(resolve(routes.vehicles))}
				onOwnerChanged={refreshVehicle}
				archived={!!vehicle.archivedAt}
			/>
		{:catch}
			{@render loadError()}
		{/await}
	{/if}
</TabsContent>

<TabsContent value="loan" class="space-y-4 sm:space-y-6">
	{#if visitedTabs['loan']}
		{#await loadFinanceTab()}
			{@render loading()}
		{:then { default: FinanceTab }}
			<FinanceTab
				{vehicle}
				{vehicleId}
				isOwner={canOnVehicle(vehicle, 'vehicle.financing.write')}
				{vehicleStatsData}
				{onVehicleUpdated}
			/>
		{:catch}
			{@render loadError()}
		{/await}
	{/if}
</TabsContent>
