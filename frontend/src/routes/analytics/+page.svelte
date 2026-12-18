<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import LoadErrorScope from '#lib/components/common/LoadErrorScope.svelte';
	import { seesFinancials } from '#lib/utils/vehicle-rules.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { logLoadFailure, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { COMMON_MESSAGES } from '#lib/constants/messages.ts';
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { cachedReads } from '#lib/stores/offline.svelte.ts';
	import { replaceQuery, replaceUrl } from '#lib/utils/url-state.ts';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { Archive, ChartColumn, LoaderCircle, Plus } from '@lucide/svelte';
	import NoVehiclesEmptyState from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { routes } from '#lib/routes.ts';
	import * as Tabs from '#lib/components/ui/tabs/index.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import AnalyticsFilterBar from '#lib/components/analytics/AnalyticsFilterBar.svelte';
	import {
		DEFAULT_RANGE,
		carChipNames,
		carsLabel,
		filterDateRange,
		isDefaultFilters,
		parseAnalyticsFilters,
		previousPeriodLabel,
		rangeLabel,
		vehicleOptionMeta,
		writeAnalyticsFilters,
		type AnalyticsFilters
	} from '#lib/components/analytics/analytics-filters.ts';
	import {
		cancelPrefetch,
		chartKind,
		exploreRequest,
		parseExplore,
		prefetchExplore,
		queryCache,
		writeExplore,
		type ExploreQuery
	} from '#lib/components/analytics/explore/query-state.ts';
	import { analyticsApi } from '#lib/services/analytics-api.ts';
	import { formatDate } from '#lib/utils/formatters.ts';
	import { buildVehicleColorMap } from '#lib/utils/chart-colors.ts';
	import type { AnalyticsSummaryResponse, Vehicle } from '#lib/types/index.ts';

	let summary = $state<AnalyticsSummaryResponse | null>(null);
	let isLoading = $state(true);
	let error = $state<string | null>(null);
	const TABS = ['explore', 'fuel-stats', 'cross-vehicle', 'per-vehicle', 'year-end', 'drivers'];
	const tabFrom = (tab: string | null) => (tab && TABS.includes(tab) ? tab : 'explore');
	let tabInUrl = untrack(() => page.url.searchParams.get('tab'));
	let activeTab = $state(tabFrom(tabInUrl));
	$effect.pre(() => {
		const tab = page.url.searchParams.get('tab');
		if (tab === tabInUrl) return;
		tabInUrl = tab;
		untrack(() => (activeTab = tabFrom(tab)));
	});

	function setTab(tab: string) {
		void replaceQuery({ tab: tab === 'explore' ? null : tab }, page.url);
	}

	async function compareCars() {
		await replaceQuery({ tab: 'cross-vehicle' }, page.url);
		await tick();
		document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
	}
	let vehicles = $state<Vehicle[]>([]);
	let vehiclesLoaded = $state(false);
	let vehiclesError = $state<string | null>(null);
	let ownExpenseCount = $state<number | null | undefined>(undefined);
	let summaryRequest = 0;

	let filters = $derived(parseAnalyticsFilters(page.url.searchParams));
	let dateRange = $derived(filterDateRange(filters));
	let archivedCount = $derived(vehicles.filter(v => v.archivedAt).length);
	let listedVehicles = $derived(filters.archived ? vehicles : vehicles.filter(v => !v.archivedAt));
	let vehicleIds = $derived.by(() => {
		if (filters.cars.length === 0) {
			return filters.archived && archivedCount > 0 ? vehicles.map(v => v.id) : undefined;
		}
		if (vehicles.length === 0) return filters.cars;
		const known = filters.cars.filter(id => listedVehicles.some(v => v.id === id));
		return known.length > 0 ? known : undefined;
	});
	let sharedCars = $derived(vehicles.filter(v => v.carShare?.enabled));
	let hiddenFinancials = $derived(new Set(vehicles.filter(v => !seesFinancials(v)).map(v => v.id)));
	let filtered = $derived(!isDefaultFilters(filters));
	let nonDefaultRange = $derived(filters.range !== DEFAULT_RANGE);
	let vehicleOptions = $derived(
		listedVehicles.map(v => ({
			id: v.id,
			name: getVehicleDisplayName(v),
			meta: vehicleOptionMeta(v)
		}))
	);
	let carNames = $derived(carChipNames(vehicleOptions));
	let carsText = $derived(
		filters.archived && filters.cars.length === 0
			? 'All, with archived'
			: carsLabel(filters.cars, carNames)
	);
	let filterLabel = $derived(
		`${rangeLabel(filters, d => formatDate(d))}, ${carsText.toLowerCase()}`
	);
	let vehicleColors = $derived(buildVehicleColorMap(vehicles.map(v => v.id)));

	function setFilters(requested: AnalyticsFilters) {
		const listed = new Set(vehicles.filter(v => !v.archivedAt).map(v => v.id));
		const next =
			requested.archived || vehicles.length === 0
				? requested
				: { ...requested, cars: requested.cars.filter(id => listed.has(id)) };
		const url = writeExplore(writeAnalyticsFilters(page.url, next), {
			...explore,
			sel: undefined,
			seg: undefined
		});
		void replaceUrl(url);
	}

	$effect(() => {
		if (!vehiclesLoaded || vehicles.length === 0 || filters.cars.length === 0) return;
		if (filters.cars.some(id => listedVehicles.some(v => v.id === id))) return;
		const url = writeAnalyticsFilters(page.url, { ...filters, cars: [] });
		void replaceUrl(url);
	});

	let explore = $derived(parseExplore(page.url.searchParams));

	function applyInsight(insightQuery: Record<string, string>) {
		const withFilters = writeAnalyticsFilters(page.url, {
			...filters,
			...(insightQuery['range'] === 'all' && { range: 'all', from: undefined, to: undefined }),
			cars: insightQuery['cars'] ? [insightQuery['cars']] : filters.cars
		});
		const url = writeExplore(withFilters, parseExplore(new URLSearchParams(insightQuery)));
		void replaceUrl(url);
	}

	function setExplore(next: ExploreQuery) {
		const url = writeExplore(page.url, next);
		void replaceUrl(url);
	}

	function onlyCar(id: string) {
		const withCar = writeAnalyticsFilters(page.url, { ...filters, cars: [id] });
		const url = writeExplore(withCar, { ...explore, sel: undefined, seg: undefined, hide: [] });
		void replaceUrl(url);
	}

	async function clearFilters() {
		setFilters({ range: DEFAULT_RANGE, cars: [] });
		await tick();
		document.querySelector<HTMLElement>('[aria-label="Analytics filters"] button')?.focus();
	}

	async function loadVehicles() {
		try {
			const { vehicleApi } = await import('#lib/services/vehicle-api.ts');
			vehicles = await vehicleApi.getVehicles({ includeShared: true, includeArchived: true });
			vehiclesError = null;
		} catch (e) {
			vehicles = [];
			vehiclesError = userFacingErrorMessage(e);
		} finally {
			vehiclesLoaded = true;
		}
	}

	async function loadOwnExpenseCount() {
		try {
			const { expenseApi } = await import('#lib/services/expense-api.ts');
			ownExpenseCount = await expenseApi.getExpenseCount();
		} catch (e) {
			logLoadFailure(e, "Couldn't load the expense count");
			ownExpenseCount = null;
		}
	}

	async function loadSummary() {
		const request = ++summaryRequest;
		try {
			isLoading = true;
			const result = await analyticsApi.getSummary({
				...dateRange,
				ytdStart: nonDefaultRange ? dateRange.startDate : dateRange.ytdStart,
				vehicleIds
			});
			if (request !== summaryRequest) return;
			if (result.quickStats.vehicleCount === 0) cancelPrefetch();
			summary = result;
			error = null;
		} catch (e) {
			if (request !== summaryRequest) return;
			error = userFacingErrorMessage(e);
		} finally {
			if (request === summaryRequest) isLoading = false;
		}
	}

	$effect(() => {
		void dateRange.startDate;
		void dateRange.endDate;
		void vehicleIds;
		if ((filters.cars.length > 0 || filters.archived) && !vehiclesLoaded) return;
		void loadSummary();
	});

	let quickStats = $derived(summary?.quickStats ?? null);
	let noVehicles = $derived(!isLoading && !error && quickStats?.vehicleCount === 0 && !vehicleIds);
	let onlyOwnCars = $derived(!vehiclesError && vehicles.every(v => !v.sharedAccess));
	let nothingLogged = $derived(
		!noVehicles && vehiclesLoaded && vehicles.length > 0 && onlyOwnCars && ownExpenseCount === 0
	);
	let checkingForExpenses = $derived(
		!noVehicles &&
			onlyOwnCars &&
			(ownExpenseCount === undefined || (ownExpenseCount === 0 && !vehiclesLoaded))
	);
	let showTabs = $derived(quickStats ? quickStats.vehicleCount > 0 || !!vehicleIds : !!error);
	let tabErrors = $state(0);
	let outage = $derived(!!error && tabErrors > 0);
	let retries = $state(0);
	let cachedSince = $derived(summary && !error ? cachedReads.since : null);
	cachedReads.reset();
	onDestroy(cachedReads.show());
	async function retryAll() {
		cachedReads.reset();
		await loadSummary();
		if (!error) retries += 1;
	}
	let fuelStats = $derived(summary?.fuelStats ?? null);
	let fuelAdvanced = $derived(summary?.fuelAdvanced ?? null);

	onMount(() => {
		queryCache.clear();
		prefetchExplore(exploreRequest(explore, dateRange, vehicleIds));
		void loadVehicles();
		void loadOwnExpenseCount();
		const kind = chartKind(explore);
		const timer = setTimeout(() => {
			import('#lib/components/analytics/explore/ExploreTab.svelte').catch(() => {});
			(kind === 'line'
				? import('#lib/components/analytics/explore/explore-line-chart.ts')
				: import('#lib/components/analytics/explore/explore-bar-chart.ts')
			).catch(() => {});
		});
		return () => clearTimeout(timer);
	});
</script>

<svelte:head>
	<title>Analytics - VROOM Car Tracker</title>
	<meta name="description" content="Analyze your vehicle expenses and trends" />
</svelte:head>

{#snippet filterChips(inline: boolean)}
	<AnalyticsFilterBar
		{filters}
		vehicles={vehicleOptions}
		onChange={setFilters}
		{vehiclesError}
		onRetryVehicles={loadVehicles}
		{inline}
		showRange={activeTab !== 'year-end'}
		{archivedCount}
	/>
{/snippet}

{#snippet exploreFilterChips()}
	{@render filterChips(true)}
{/snippet}

{#snippet explorePlaceholder()}
	<div class="flex min-h-[480px] justify-center p-8" aria-busy="true">
		<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
	</div>
{/snippet}

{#snippet tabLoadError(name: string)}
	<LoadErrorCard
		wholeTab
		title="Couldn't load {name}"
		message="Check your connection, then reload the page."
		onRetry={() => location.reload()}
	/>
{/snippet}

{#snippet tab(value: string, label: string)}
	<Tabs.Trigger
		{value}
		class="shrink-0"
		disabled={outage && value !== activeTab}
		aria-describedby={outage ? 'analytics-error' : undefined}
	>
		{label}
	</Tabs.Trigger>
{/snippet}

{#snippet pageSkeleton()}
	<div class="space-y-4 md:space-y-6" aria-busy="true" data-testid="analytics-loading">
		<Skeleton class="h-10 w-full rounded-full sm:w-[640px]" />
		<div class="flex gap-3">
			<Skeleton class="h-10 w-36 rounded-full" />
			<Skeleton class="h-10 w-32 rounded-full" />
		</div>
		<div class="space-y-2">
			<Skeleton class="h-5 w-full max-w-xl" />
			<Skeleton class="h-5 w-2/3 max-w-sm" />
		</div>
		<Skeleton class="h-[420px] w-full rounded-lg" />
	</div>
{/snippet}

<div class="space-y-4 md:space-y-6">
	<PageHeader title="Analytics" variant="display" />

	{#if cachedSince !== null}
		{#await import('#lib/components/sync/CachedDataNotice.svelte') then { default: CachedDataNotice }}
			<CachedDataNotice savedAt={cachedSince} onRetry={retryAll} />
		{:catch}{/await}
	{/if}

	{#if isLoading && !error && !summary}
		{@render pageSkeleton()}
	{:else if error}
		<LoadErrorCard
			title="Couldn't load analytics"
			message={error}
			onRetry={retryAll}
			alertId="analytics-error"
		/>
	{:else if noVehicles && !vehiclesLoaded}
		<Skeleton class="h-10 w-full rounded-full" />
	{:else if noVehicles && vehiclesError}
		<LoadErrorCard title="Couldn't load your cars" message={vehiclesError} onRetry={loadVehicles} />
	{:else if noVehicles && archivedCount > 0}
		<EmptyState level={2}>
			{#snippet icon()}
				<Archive class="mb-4 h-12 w-12 text-muted-foreground" aria-hidden="true" />
			{/snippet}
			{#snippet title()}Every car is archived{/snippet}
			{#snippet description()}
				Analytics show active cars. Include your {archivedCount === 1
					? 'archived car to look back at what it'
					: 'archived cars to look back at what they'} cost.
			{/snippet}
			{#snippet action()}
				<Button size="lg" onclick={() => setFilters({ ...filters, archived: true })}>
					Include archived cars
				</Button>
			{/snippet}
		</EmptyState>
	{:else if noVehicles}
		<NoVehiclesEmptyState
			description="Analytics compare what your vehicles cost over time. Add one and log a few expenses to see them."
		/>
	{/if}

	{#if showTabs}
		<Tabs.Root bind:value={activeTab} onValueChange={setTab} class="space-y-4 md:space-y-6">
			<Tabs.List class="flex w-full max-w-full justify-start overflow-x-auto sm:w-fit">
				{@render tab('explore', 'Explore')}
				{@render tab('fuel-stats', 'Fuel & charging')}
				{@render tab('cross-vehicle', 'Cross-vehicle')}
				{@render tab('per-vehicle', 'Per-vehicle')}
				{@render tab('year-end', 'Year in review')}
				{#if sharedCars.length > 0}
					{@render tab('drivers', 'Drivers')}
				{/if}
			</Tabs.List>

			<LoadErrorScope bind:count={tabErrors}>
				<div class="space-y-4 md:space-y-6" hidden={outage} data-testid="analytics-tab-area">
					{#key retries}
						{#if !noVehicles && activeTab !== 'explore' && activeTab !== 'year-end'}
							{@render filterChips(false)}
						{/if}

						{#if activeTab === 'explore'}
							<Tabs.Content value="explore">
								{#if nothingLogged}
									<EmptyState level={2}>
										{#snippet icon()}
											<ChartColumn
												class="mb-4 h-12 w-12 text-muted-foreground"
												aria-hidden="true"
											/>
										{/snippet}
										{#snippet title()}Nothing to explore yet{/snippet}
										{#snippet description()}
											Log a fill-up or an expense and your costs show up here, by month, category
											and car.
										{/snippet}
										{#snippet action()}
											<Button size="lg" href={resolve(routes.expenseNew)}>
												<Plus class="mr-2 h-4 w-4" aria-hidden="true" />
												{COMMON_MESSAGES.ADD_FIRST_EXPENSE}
											</Button>
										{/snippet}
									</EmptyState>
								{:else if checkingForExpenses}
									{@render explorePlaceholder()}
								{:else}
									{#await import('#lib/components/analytics/explore/ExploreTab.svelte')}
										{@render explorePlaceholder()}
									{:then { default: ExploreTab }}
										<ExploreTab
											query={explore}
											onQueryChange={setExplore}
											rangeText={rangeLabel(filters, d => formatDate(d))}
											carsText={carsLabel(filters.cars, carNames)}
											onOnlyCar={onlyCar}
											onAllCars={() => setFilters({ ...filters, cars: [] })}
											{dateRange}
											{vehicleIds}
											{vehicleColors}
											cars={vehicleOptions}
											filterLabel={filtered ? filterLabel : undefined}
											onClearFilters={filtered ? clearFilters : undefined}
											onApplyInsight={applyInsight}
											driverSplit={sharedCars.some(v => !v.sharedAccess)}
											filters={exploreFilterChips}
											carCount={vehiclesLoaded && !vehiclesError
												? listedVehicles.length
												: undefined}
										/>
									{:catch}
										{@render filterChips(false)}
										{@render tabLoadError('Explore')}
									{/await}
								{/if}
							</Tabs.Content>
						{:else if activeTab === 'fuel-stats'}
							<Tabs.Content value="fuel-stats">
								{#await import('#lib/components/analytics/fuel/FuelStatsTab.svelte')}
									<div class="flex justify-center p-8">
										<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
									</div>
								{:then { default: FuelStatsTab }}
									<FuelStatsTab
										{fuelStats}
										{fuelAdvanced}
										coverage={summary?.coverage}
										{vehicleColors}
										previousPeriodLabel={previousPeriodLabel(filters)}
										rangeText={rangeLabel(filters, d => formatDate(d))}
										{dateRange}
										{vehicleIds}
										filterLabel={filtered ? filterLabel : undefined}
										onClearFilters={filtered ? clearFilters : undefined}
										onCompareCars={compareCars}
									/>
								{:catch}
									{@render tabLoadError('Fuel & charging')}
								{/await}
							</Tabs.Content>
						{:else if activeTab === 'cross-vehicle'}
							<Tabs.Content value="cross-vehicle">
								{#await import('#lib/components/analytics/CrossVehicleTab.svelte')}
									<div class="flex justify-center p-8">
										<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
									</div>
								{:then { default: CrossVehicleTab }}
									<CrossVehicleTab
										{dateRange}
										{vehicleIds}
										{vehicleColors}
										{hiddenFinancials}
										rangeText={rangeLabel(filters, d => formatDate(d))}
										filterLabel={filtered ? filterLabel : undefined}
										onClearFilters={filtered ? clearFilters : undefined}
									/>
								{:catch}
									{@render tabLoadError('Cross-vehicle')}
								{/await}
							</Tabs.Content>
						{:else if activeTab === 'per-vehicle'}
							<Tabs.Content value="per-vehicle">
								{#await import('#lib/components/analytics/PerVehicleTab.svelte')}
									<div class="flex justify-center p-8">
										<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
									</div>
								{:then { default: PerVehicleTab }}
									<PerVehicleTab
										{dateRange}
										preferredVehicleId={vehicleIds?.[0]}
										includeArchived={filters.archived === true}
										{vehicleColors}
										{hiddenFinancials}
										rangeText={rangeLabel(filters, d => formatDate(d))}
										filterLabel={filtered ? filterLabel : undefined}
										onClearFilters={filtered ? clearFilters : undefined}
									/>
								{:catch}
									{@render tabLoadError('Per-vehicle')}
								{/await}
							</Tabs.Content>
						{:else if activeTab === 'year-end'}
							<Tabs.Content value="year-end">
								{#await import('#lib/components/analytics/YearEndTab.svelte')}
									{#if !noVehicles}{@render filterChips(false)}{/if}
									<div class="flex justify-center p-8">
										<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
									</div>
								{:then { default: YearEndTab }}
									<YearEndTab
										filters={noVehicles ? undefined : exploreFilterChips}
										{vehicleIds}
										ownVehicleIds={vehicles.filter(v => !v.sharedAccess).map(v => v.id)}
									/>
								{:catch}
									{#if !noVehicles}{@render filterChips(false)}{/if}
									{@render tabLoadError('Year in review')}
								{/await}
							</Tabs.Content>
						{:else if activeTab === 'drivers'}
							<Tabs.Content value="drivers">
								{#await import('#lib/components/analytics/DriversTab.svelte')}
									<div class="flex justify-center p-8">
										<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
									</div>
								{:then { default: DriversTab }}
									<DriversTab
										vehicles={sharedCars}
										{dateRange}
										rangeText={rangeLabel(filters, d => formatDate(d))}
										preferredVehicleId={vehicleIds?.[0]}
									/>
								{:catch}
									{@render tabLoadError('Drivers')}
								{/await}
							</Tabs.Content>
						{/if}
					{/key}
				</div>
			</LoadErrorScope>
		</Tabs.Root>
	{/if}
</div>
