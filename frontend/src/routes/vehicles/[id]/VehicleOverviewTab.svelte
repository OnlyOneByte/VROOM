<script module lang="ts">
	export const loadCompareCard = () =>
		import('#lib/components/vehicles/CommunityCompareCard.svelte');
	export const loadPhotoCarousel = () =>
		import('#lib/components/vehicles/VehiclePhotoCarousel.svelte');
	export const loadOverviewModules = () =>
		Promise.all([
			import('#lib/components/dashboard/NeedsAttentionCard.svelte'),
			import('#lib/components/dashboard/RecentActivityCard.svelte'),
			import('#lib/components/dashboard/dashboard-data.ts'),
			import('#lib/services/reminder-api.ts'),
			import('#lib/services/insurance-api.ts')
		]);
	export type OverviewModules = Awaited<ReturnType<typeof loadOverviewModules>>;
</script>

<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { resolve } from '$app/paths';
	import { routes, paramRoutes } from '#lib/routes.ts';
	import { Plus, FileText, ChevronRight } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import * as Card from '#lib/components/ui/card/index.ts';
	import VehicleInfoCard from '#lib/components/vehicles/VehicleInfoCard.svelte';
	import CostPerMileHero from '#lib/components/vehicles/CostPerMileHero.svelte';
	import { distanceDriven } from '#lib/utils/cost-per-distance.ts';
	import { lastTwelveMonths } from '#lib/utils/fuel-economy.ts';
	import {
		Collapsible,
		CollapsibleContent,
		CollapsibleTrigger
	} from '#lib/components/ui/collapsible/index.ts';
	import FuelEfficiencyStatsCard from '#lib/components/vehicles/FuelEfficiencyStatsCard.svelte';
	import type { AttentionItem } from '#lib/components/dashboard/dashboard-data.ts';
	import { pendingSyncNote } from '#lib/utils/sync/pending-rows.ts';
	import { stillInView } from '#lib/utils/pending-edits.svelte.ts';
	import type { usePendingRows } from '#lib/utils/sync/pending-rows.svelte.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { getFuelEfficiencyLabel, getElectricEfficiencyLabel } from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { COMMON_MESSAGES } from '#lib/constants/messages.ts';
	import type {
		DistanceUnit,
		Vehicle,
		Expense,
		VehicleStats,
		ExpenseSummary,
		FuelEfficiencyPoint,
		ReminderWithVehicles
	} from '#lib/types/index.ts';
	import { focusTitleIn } from '#lib/utils/focus-recovered.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { CHARTS_LOAD_ERROR } from './VehicleExpensesTab.svelte';
	import type { useVehiclePhotos } from './vehicle-photos.svelte.ts';

	let {
		vehicleId,
		vehicle,
		vehicleDisplayName,
		isOwner,
		savedOnly,
		canWrite,
		canLogMileage,
		distanceUnit,
		addExpenseHref,
		belowFold,
		summary,
		summaryLoadError,
		isLoadingStats,
		hasExpenseData,
		vehicleStatsData,
		isLoadingVehicleStats,
		statsError,
		currentOdometer,
		yearStats,
		fuelEfficiencyPoints,
		isLoadingFuelEfficiency,
		fuelChartTitle,
		fuelChartLoading,
		overviewCards,
		overviewCardsFailed,
		attention,
		vehicleReminders,
		recentList,
		recentTotal,
		recentFailed,
		recentSettled,
		attentionSettled,
		pending,
		syncedRows,
		photos,
		onRetrySummary,
		onRetryDistance,
		onSeeAll,
		onUpload,
		onVehicleUpdated
	}: {
		vehicleId: string;
		vehicle: Vehicle;
		vehicleDisplayName: string;
		isOwner: boolean;
		savedOnly: boolean;
		canWrite: boolean;
		canLogMileage: boolean;
		distanceUnit: DistanceUnit;
		addExpenseHref: string;
		belowFold: boolean;
		summary: ExpenseSummary | null;
		summaryLoadError: string | null;
		isLoadingStats: boolean;
		hasExpenseData: boolean;
		vehicleStatsData: VehicleStats | null;
		isLoadingVehicleStats: boolean;
		statsError: string | null;
		currentOdometer: number | null;
		yearStats: VehicleStats | null;
		fuelEfficiencyPoints: FuelEfficiencyPoint[];
		isLoadingFuelEfficiency: boolean;
		fuelChartTitle: string;
		fuelChartLoading: Promise<
			typeof import('#lib/components/charts/FuelEfficiencyTrendChart.svelte')
		>;
		overviewCards: OverviewModules | null;
		overviewCardsFailed: boolean;
		attention: AttentionItem[];
		vehicleReminders: ReminderWithVehicles[];
		recentList: Expense[];
		recentTotal: number;
		recentFailed: boolean;
		recentSettled: boolean;
		attentionSettled: boolean;
		pending: ReturnType<typeof usePendingRows>;
		syncedRows: Expense[];
		photos: ReturnType<typeof useVehiclePhotos>;
		onRetrySummary: () => unknown;
		onRetryDistance: () => unknown;
		onSeeAll: () => unknown;
		onUpload: () => void;
		onVehicleUpdated: (_updated: Vehicle) => void;
	} = $props();

	const driversCard = lazyChunk(
		() => import('#lib/components/drivers/DriversCard.svelte'),
		"Couldn't load drivers"
	);
	const balancesCard = lazyChunk(
		() => import('#lib/components/drivers/BalancesCard.svelte'),
		"Couldn't load balances"
	);
	const carSharingCard = lazyChunk(
		() => import('#lib/components/drivers/CarSharingCard.svelte'),
		"Couldn't load car sharing"
	);

	let detailsOpen = $state(false);
	let hasOpenedDetails = $state(false);

	const onThisCar = (row: Expense) => row.vehicleId === vehicleId;

	let fuelEfficiencyData = $derived.by(() => {
		return fuelEfficiencyPoints.map(point => ({
			date: new Date(point.date),
			efficiency: point.efficiency,
			mileage: point.mileage
		}));
	});

	let recentFuelEfficiency = $derived(lastTwelveMonths(fuelEfficiencyData));

	const lastMonth = { from: new Date(Date.now() - 30 * 24 * 60 * 60 * 1000), to: new Date() };

	let distanceSoFar = $derived(
		vehicleStatsData ? distanceDriven(currentOdometer, vehicle?.initialMileage) : null
	);

	let showOverviewBody = $derived(
		!(summaryLoadError && !isLoadingStats) && !(summary !== null && !hasExpenseData)
	);

	let fuelChartDescription = $derived.by(() => {
		const units = vehicle?.unitPreferences ?? settingsStore.unitPreferences;
		return `Measured in ${
			vehicle?.vehicleType === 'electric'
				? getElectricEfficiencyLabel(units.distanceUnit, units.chargeUnit)
				: getFuelEfficiencyLabel(units.distanceUnit, units.volumeUnit)
		}`;
	});

	let nextUp = $derived(
		attention.map(item => {
			const reminder = vehicleReminders.find(r => `reminder-${r.reminder.id}` === item.id);
			if (!canWrite || reminder?.reminder.type !== 'notification') return item;
			const params = new URLSearchParams({
				vehicleId,
				category: reminder.reminder.expenseCategory ?? 'maintenance',
				description: reminder.reminder.name,
				returnTo: resolve(paramRoutes.vehicle, { id: vehicleId })
			});
			return {
				...item,
				action: { label: 'Log it', href: `${resolve(routes.expenseNew)}?${params}` }
			};
		})
	);

	let firstExpense = $derived(
		summary !== null &&
			!hasExpenseData &&
			(pending.rows.length > 0 || (!recentSettled && syncedRows.length > 0))
	);
	let recentExpenses = $derived(
		[
			...pending.rows,
			...(recentSettled ? recentList.filter(row => stillInView(row, onThisCar)) : syncedRows)
		]
			.slice(0, 3)
			.map(expense => {
				const sync = pending.states.get(expense.id);
				return {
					id: expense.id,
					amount: expense.amount,
					category: expense.category,
					date: new Date(expense.date),
					description: expense.description,
					location: expense.location,
					...(sync && { syncNote: pendingSyncNote(sync), syncFailed: sync.status === 'failed' })
				};
			})
	);
</script>

{#snippet fuelChartPlaceholder(error: string | null)}
	<Card.Root>
		<Card.Header>
			<Card.Title level={3} class="wrap-anywhere">{fuelChartTitle}</Card.Title>
			<Card.Description>{fuelChartDescription}</Card.Description>
		</Card.Header>
		<Card.Content>
			{#if error}
				<div class="flex h-[280px] flex-col items-center justify-center gap-1 text-center">
					<h4 class="font-medium">Couldn't load the chart</h4>
					<p class="text-sm text-muted-foreground">{error}</p>
				</div>
			{:else}
				<Skeleton class="w-full" style="height: 280px" />
			{/if}
		</Card.Content>
	</Card.Root>
{/snippet}

{#if summaryLoadError && !isLoadingStats}
	<LoadErrorCard
		title="Couldn't load the expense summary"
		message={summaryLoadError}
		onRetry={onRetrySummary}
	/>
{:else if firstExpense && !overviewCardsFailed}
	{#if overviewCards}
		{@const [, { default: RecentActivityCard }] = overviewCards}
		<RecentActivityCard
			title="Recent expenses"
			expenses={recentExpenses}
			{onSeeAll}
			currency={vehicle.ownerCurrency}
		/>
	{:else}
		<div class="space-y-1 py-4" data-testid="first-expense-loading">
			<Skeleton class="h-4 w-32" />
			<Skeleton class="h-3 w-48" />
		</div>
	{/if}
{:else if summary && !hasExpenseData}
	<EmptyState>
		{#snippet icon()}
			<FileText class="h-12 w-12 text-muted-foreground mb-4" />
		{/snippet}
		{#snippet title()}
			{COMMON_MESSAGES.NO_EXPENSES}
		{/snippet}
		{#snippet description()}
			Start tracking expenses for this vehicle to see insights and trends
		{/snippet}
		{#snippet action()}
			{#if canWrite}
				<Button href={addExpenseHref}>
					<Plus class="h-4 w-4 mr-2" />
					Add expense
				</Button>
			{/if}
		{/snippet}
	</EmptyState>
{:else}
	<CostPerMileHero
		{summary}
		distance={distanceSoFar}
		distanceLoading={isLoadingVehicleStats && vehicleStatsData === null && !statsError}
		distanceError={vehicleStatsData === null ? statsError : null}
		{onRetryDistance}
		{distanceUnit}
		name={vehicleDisplayName}
		currency={vehicle.ownerCurrency}
		logMileageHref={canLogMileage
			? resolve(paramRoutes.vehicleOdometerNew, { id: vehicleId })
			: undefined}
	/>
{/if}

{#if showOverviewBody}
	<FuelEfficiencyStatsCard
		{vehicleId}
		{vehicleStatsData}
		{isLoadingStats}
		{yearStats}
		trendLoading={isLoadingFuelEfficiency}
		unitPreferences={vehicle?.unitPreferences}
		vehicleType={vehicle?.vehicleType}
		trend={fuelEfficiencyData}
		currency={vehicle?.ownerCurrency}
	>
		{#snippet chart(average: number | null)}
			{#await fuelChartLoading}
				{@render fuelChartPlaceholder(null)}
			{:then { default: FuelEfficiencyTrendChart }}
				<FuelEfficiencyTrendChart
					data={recentFuelEfficiency}
					fuelType={vehicle?.vehicleType || 'gas'}
					unitPreferences={vehicle?.unitPreferences}
					isLoading={isLoadingFuelEfficiency}
					level={3}
					referenceLines={average === null ? [] : [{ value: average, label: '12-month average' }]}
				/>
			{:catch}
				{@render fuelChartPlaceholder(CHARTS_LOAD_ERROR)}
			{/await}
		{/snippet}
	</FuelEfficiencyStatsCard>
{/if}

{#if belowFold}
	{#if overviewCards}
		{@const [{ default: NeedsAttentionCard }, { default: RecentActivityCard }] = overviewCards}
		{#if attentionSettled}
			<NeedsAttentionCard title="Next up" items={nextUp} />
		{/if}
		{#if showOverviewBody && recentExpenses.length > 0}
			<RecentActivityCard
				title="Recent expenses"
				expenses={recentExpenses}
				totalCount={recentSettled ? recentTotal + pending.saving.length : undefined}
				{onSeeAll}
				currency={vehicle.ownerCurrency}
			/>
		{/if}
	{/if}
	{#if overviewCardsFailed}
		<p class="text-sm text-muted-foreground" data-testid="overview-cards-load-error">
			Couldn't load Next up and recent expenses. Reload the page to try again.
		</p>
	{:else if showOverviewBody && recentFailed}
		<p class="text-sm text-muted-foreground" data-testid="recent-expenses-load-error">
			Couldn't load recent expenses. They're on the Expenses tab.
		</p>
	{/if}

	{#if showOverviewBody}
		{#if !savedOnly}
			{#await loadCompareCard() then { default: CommunityCompareCard }}
				<CommunityCompareCard {vehicle} {isOwner} {onVehicleUpdated} />
			{:catch}
				<p class="text-sm text-muted-foreground" data-testid="community-compare-load-error">
					Couldn't load community comparisons. Reload the page to try again.
				</p>
			{/await}
		{/if}
	{/if}

	{#if vehicle.carShare?.enabled}
		{#await driversCard.promise then { default: DriversCard }}
			<DriversCard
				{vehicleId}
				{distanceUnit}
				from={lastMonth.from}
				to={lastMonth.to}
				currency={vehicle.ownerCurrency}
			/>
		{:catch}
			<LoadErrorCard
				compact
				title="Couldn't load drivers"
				message={driversCard.message}
				onRetry={driversCard.retry}
				onRecovered={focusTitleIn}
			/>
		{/await}
		{#await balancesCard.promise then { default: BalancesCard }}
			<BalancesCard
				{vehicleId}
				from={lastMonth.from}
				to={lastMonth.to}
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

	{#if vehicle.carShare?.manage}
		{@const enabled = vehicle.carShare.enabled}
		{#await carSharingCard.promise then { default: CarSharingCard }}
			<CarSharingCard {vehicleId} {enabled} />
		{:catch}
			<LoadErrorCard
				compact
				title="Couldn't load car sharing"
				message={carSharingCard.message}
				onRetry={carSharingCard.retry}
				onRecovered={focusTitleIn}
			/>
		{/await}
	{/if}

	<Collapsible
		bind:open={detailsOpen}
		onOpenChange={open => {
			if (open) hasOpenedDetails = true;
		}}
		class="rounded-xl border bg-card"
	>
		<CollapsibleTrigger
			class="flex min-h-12 w-full items-center gap-2 rounded-xl px-4 text-left text-sm font-semibold outline-none focus-visible:ring-[3px] focus-visible:ring-ring sm:px-6"
		>
			<ChevronRight
				class="h-4 w-4 shrink-0 transition-transform {detailsOpen ? 'rotate-90' : ''}"
				aria-hidden="true"
			/>
			Details and photos
		</CollapsibleTrigger>
		<CollapsibleContent class="space-y-6 border-t p-4 sm:p-6">
			{#if hasOpenedDetails}
				<VehicleInfoCard {vehicle} {isOwner} />
				{#await loadPhotoCarousel()}
					<Skeleton class="h-48 w-full rounded-xl" />
				{:then { default: VehiclePhotoCarousel }}
					<VehiclePhotoCarousel
						{vehicleId}
						photos={photos.photos}
						{isOwner}
						isLoading={photos.isLoading}
						{onUpload}
						onDelete={photos.remove}
						onSetCover={photos.setCover}
					/>
				{:catch}
					<p class="text-sm text-muted-foreground" role="alert">
						Photos couldn't be loaded. Check your connection and reload.
					</p>
				{/await}
			{/if}
		</CollapsibleContent>
	</Collapsible>
{/if}
