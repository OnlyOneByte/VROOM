<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { onMount } from 'svelte';
	import {
		ArrowRight,
		LoaderCircle,
		Fuel,
		Gauge,
		DollarSign,
		TrendingUp,
		TrendingDown
	} from '@lucide/svelte';
	import { resolve } from '$app/paths';
	import { Button } from '#lib/components/ui/button/index.ts';
	import * as Card from '#lib/components/ui/card/index.ts';
	import * as Table from '#lib/components/ui/table/index.ts';
	import EmptyState from '#lib/components/common/empty-state.svelte';
	import { routes } from '#lib/routes.ts';
	import { gotoWithQuery } from '#lib/utils/navigation.ts';
	import { analyticsApi, getDefaultDateRange } from '#lib/services/analytics-api.ts';
	import { expenseApi } from '#lib/services/expense-api.ts';
	import type {
		AnalyticsQueryCoverage,
		FuelStatsResponse,
		FuelAdvancedResponse
	} from '#lib/types/index.ts';
	import { formatCurrency, formatNumber, formatNumberUpTo } from '#lib/utils/formatters.ts';
	import {
		getDistanceUnitLabel,
		getVolumeUnitLabel,
		getFuelEfficiencyLabel,
		getCostPerDistanceLabel,
		getLongFormLabel,
		getChargeUnitLabel,
		getElectricEfficiencyLabel
	} from '#lib/utils/units.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import FuelCharts from './FuelCharts.svelte';
	import AdvancedCharts from './AdvancedCharts.svelte';
	import ChartGroup from './ChartGroup.svelte';
	import FuelOverview from './FuelOverview.svelte';
	import SharedCurrencyNote from '../SharedCurrencyNote.svelte';
	import StatCardGrid from '#lib/components/charts/StatCardGrid.svelte';
	import type { StatCardChange } from '#lib/components/charts/StatCard.svelte';
	import { buildVehicleColorMap } from '#lib/utils/chart-colors.ts';
	import type { AnalyticsDateRange } from '../analytics-filters';

	let {
		fuelStats: fuelStatsProp = null,
		fuelAdvanced: fuelAdvancedProp = null,
		vehicleColors: vehicleColorsProp,
		filterLabel,
		onClearFilters,
		onCompareCars,
		previousPeriodLabel = 'vs the 12 months before',
		dateRange,
		vehicleIds,
		rangeText = 'Last 12 months',
		coverage
	}: {
		rangeText?: string;
		coverage?: AnalyticsQueryCoverage;
		fuelStats?: FuelStatsResponse | null;
		fuelAdvanced?: FuelAdvancedResponse | null;
		vehicleColors?: Record<string, string>;
		filterLabel?: string;
		onClearFilters?: () => void;
		onCompareCars?: () => void;
		previousPeriodLabel?: string;
		dateRange?: AnalyticsDateRange;
		vehicleIds?: string[];
	} = $props();

	let localFuelStats = $state<FuelStatsResponse | null>(null);
	let localFuelAdvanced = $state<FuelAdvancedResponse | null>(null);
	let internalLoading = $state(true);
	let error = $state<string | null>(null);

	let fuelStats = $derived(fuelStatsProp ?? localFuelStats);
	let fuelAdvanced = $derived(fuelAdvancedProp ?? localFuelAdvanced);
	let isLoading = $derived((!fuelStats || !fuelAdvanced) && internalLoading);

	let units = $derived(fuelStats?.units ?? settingsStore.unitPreferences);
	let distLabelShort = $derived(getDistanceUnitLabel(units.distanceUnit, true));
	let volLabelShort = $derived(getVolumeUnitLabel(units.volumeUnit, true));
	let volLabelLong = $derived(getLongFormLabel(units.volumeUnit));
	let effLabel = $derived(getFuelEfficiencyLabel(units.distanceUnit, units.volumeUnit));
	let costPerDistLabel = $derived(getCostPerDistanceLabel(units.distanceUnit));
	let chargeLabel = $derived(getChargeUnitLabel(units.chargeUnit, true));
	let electricEffLabel = $derived(getElectricEfficiencyLabel(units.distanceUnit, units.chargeUnit));

	let vehicleColors = $derived.by(() => {
		const rows = [
			...(fuelStats?.fillupCostByVehicle ?? []),
			...(fuelStats?.odometerProgression ?? []),
			...(fuelStats?.costPerDistance ?? []),
			...(fuelAdvanced?.vehicleRadar ?? [])
		];
		const fallback = buildVehicleColorMap(rows.map(r => r.vehicleId));
		return Object.fromEntries(
			Object.keys(fallback).map(id => [id, vehicleColorsProp?.[id] ?? (fallback[id] as string)])
		);
	});

	let charging = $derived(fuelStats?.charging);
	let hasChargeData = $derived(
		!!charging && (charging.sessions.currentYear > 0 || charging.sessions.previousYear > 0)
	);
	let hasGasData = $derived(
		!!fuelStats && (fuelStats.fillups.currentYear > 0 || fuelStats.fillups.previousYear > 0)
	);
	let showGasCards = $derived(hasGasData || !hasChargeData);

	function spreadTone(best: number | null, worst: number | null, tone: string): string {
		if (best == null || worst == null) return 'text-foreground';
		return formatNumber(best, 1) === formatNumber(worst, 1) ? 'text-foreground' : tone;
	}

	let costPerDistance = $derived(fuelStats?.averageCost.costPerDistance ?? null);
	let monthlySpend = $derived.by(() => {
		const spend = fuelStats?.monthlySpend;
		const fuel = spend?.fuel ?? null;
		const charging = spend?.charging ?? null;
		const over = spend ? `${spend.months} ${spend.months === 1 ? 'month' : 'months'}` : null;
		const prev = fuelStats?.previous?.monthlySpend;
		if (fuel != null && charging != null) {
			return {
				label: 'Fuel & charging spend per month',
				value: fuel + charging,
				previous: prev ? (prev.fuel ?? 0) + (prev.charging ?? 0) : null,
				subtitle: `Fuel ${formatCurrency(fuel)}, charging ${formatCurrency(charging)}, over ${over}`
			};
		}
		return {
			label:
				charging != null || !showGasCards ? 'Charging spend per month' : 'Fuel spend per month',
			value: fuel ?? charging,
			previous: (fuel != null ? prev?.fuel : prev?.charging) ?? null,
			subtitle: over ? `Averaged over ${over}` : undefined
		};
	});
	let summaryEfficiency = $derived(
		showGasCards
			? (fuelStats?.fuelConsumption.avgEfficiency ?? null)
			: (charging?.efficiency.avgEfficiency ?? null)
	);
	let previousEfficiency = $derived(
		showGasCards
			? (fuelStats?.previous?.avgEfficiency ?? null)
			: (fuelStats?.previous?.chargeAvgEfficiency ?? null)
	);

	function tileChange(
		current: number | null,
		previous: number | null | undefined,
		goodWhen: 'up' | 'down'
	): StatCardChange | null {
		if (current == null || previous == null) return null;
		const percent = pctChange(current, previous);
		return percent == null ? null : { percent, goodWhen, label: previousPeriodLabel };
	}

	let summaryItems = $derived([
		{
			label: `${showGasCards ? 'Fuel' : 'Charging'} cost per ${distLabelShort}`,
			value: costPerDistance != null ? formatCurrency(costPerDistance) : 'N/A',
			change: tileChange(costPerDistance, fuelStats?.previous?.costPerDistance, 'down'),
			icon: DollarSign,
			iconColor: 'chart-1'
		},
		{
			label: monthlySpend.label,
			value: monthlySpend.value != null ? formatCurrency(monthlySpend.value) : 'N/A',
			subtitle: monthlySpend.subtitle,
			change: tileChange(monthlySpend.value, monthlySpend.previous, 'down'),
			icon: Fuel,
			iconColor: 'chart-3'
		},
		{
			label: `Average ${showGasCards ? effLabel : electricEffLabel}`,
			value: summaryEfficiency != null ? formatNumber(summaryEfficiency, 1) : 'N/A',
			change: tileChange(summaryEfficiency, previousEfficiency, 'up'),
			icon: Gauge,
			iconColor: 'chart-2'
		}
	]);

	interface PeriodRow {
		label: string;
		current: number | null;
		previous: number | null;
		decimals: number;
	}

	interface DetailFact {
		label: string;
		value: string;
		tone?: string;
	}

	function amount(value: number | null, unit = '', decimals = 1): string {
		return value != null ? `${formatNumber(value, decimals)}${unit && ` ${unit}`}` : 'N/A';
	}

	function money(value: number | null | undefined, decimals?: number): string {
		return value != null ? formatCurrency(value, undefined, decimals) : 'N/A';
	}

	let periodRows = $derived.by((): PeriodRow[] => {
		if (!fuelStats) return [];
		const rows: PeriodRow[] = [];
		if (showGasCards) {
			const { fillups, volume, fuelConsumption, previous } = fuelStats;
			rows.push(
				{
					label: 'Fill-ups',
					current: fillups.currentYear,
					previous: fillups.previousYear,
					decimals: 0
				},
				{
					label: volLabelLong,
					current: volume.currentYear,
					previous: volume.previousYear,
					decimals: 1
				},
				{
					label: `Average ${effLabel}`,
					current: fuelConsumption.avgEfficiency,
					previous: previous?.avgEfficiency ?? null,
					decimals: 1
				}
			);
		}
		if (charging && hasChargeData) {
			const { sessions, energy, efficiency } = charging;
			rows.push(
				{
					label: 'Charging sessions',
					current: sessions.currentYear,
					previous: sessions.previousYear,
					decimals: 0
				},
				{
					label: `Energy (${chargeLabel})`,
					current: energy.currentYear,
					previous: energy.previousYear,
					decimals: 1
				},
				{
					label: `Average ${electricEffLabel}`,
					current: efficiency.avgEfficiency,
					previous: fuelStats.previous?.chargeAvgEfficiency ?? null,
					decimals: 1
				}
			);
		}
		return rows;
	});

	function spread(label: string, best: number | null, worst: number | null): DetailFact[] {
		return [
			{
				label: `Best ${label}`,
				value: amount(best),
				tone: spreadTone(best, worst, 'text-chart-2')
			},
			{
				label: `Worst ${label}`,
				value: amount(worst),
				tone: spreadTone(best, worst, 'text-destructive')
			}
		];
	}

	let detailFacts = $derived.by((): DetailFact[] => {
		if (!fuelStats) return [];
		const { fuelConsumption, fillupDetails, averageCost, distance } = fuelStats;
		const facts: DetailFact[] = [];
		if (showGasCards) {
			facts.push(
				...spread(effLabel, fuelConsumption.bestEfficiency, fuelConsumption.worstEfficiency),
				{ label: 'Average fill-up', value: amount(fillupDetails.avgVolume, volLabelShort) },
				{ label: 'Smallest fill-up', value: amount(fillupDetails.minVolume, volLabelShort) },
				{ label: 'Largest fill-up', value: amount(fillupDetails.maxVolume, volLabelShort) }
			);
		}
		if (charging && hasChargeData) {
			const { efficiency, sessionDetails, averageCost: chargeCost } = charging;
			facts.push(
				...spread(electricEffLabel, efficiency.bestEfficiency, efficiency.worstEfficiency),
				{ label: 'Average session', value: amount(sessionDetails.avgEnergy, chargeLabel) },
				{ label: 'Smallest session', value: amount(sessionDetails.minEnergy, chargeLabel) },
				{ label: 'Largest session', value: amount(sessionDetails.maxEnergy, chargeLabel) },
				{ label: `Cost per ${chargeLabel}`, value: money(chargeCost.perEnergyUnit, 3) },
				{ label: 'Cost per session', value: money(chargeCost.perSession) }
			);
		}
		if (showGasCards) {
			facts.push({ label: 'Cost per fill-up', value: money(averageCost.perFillup) });
		}
		facts.push(
			{ label: `Best ${costPerDistLabel}`, value: money(averageCost.bestCostPerDistance) },
			{ label: `Worst ${costPerDistLabel}`, value: money(averageCost.worstCostPerDistance) }
		);
		if (averageCost.avgCostPerDay != null) {
			facts.push({ label: 'Cost per day', value: money(averageCost.avgCostPerDay) });
		}
		facts.push(
			{
				label: 'Distance with VROOM',
				value: `${formatNumberUpTo(distance.totalDistance, 1)} ${distLabelShort}`
			},
			{ label: 'Distance per day', value: amount(distance.avgPerDay, distLabelShort) },
			{ label: 'Distance per month', value: amount(distance.avgPerMonth, distLabelShort, 0) }
		);
		return facts;
	});

	let hasFuelData = $derived(
		!!fuelStats &&
			(fuelStats.fillups.currentYear > 0 ||
				fuelStats.fillups.previousYear > 0 ||
				fuelStats.distance.totalDistance > 0 ||
				hasChargeData)
	);

	let hasOlderFuel = $state<boolean | null>(null);
	let filteredEmpty = $derived(!!fuelStats && !hasFuelData && !!filterLabel && !!onClearFilters);
	let checkingFuelHistory = $derived(
		!!fuelStats && !hasFuelData && !filteredEmpty && hasOlderFuel === null
	);

	$effect(() => {
		if (checkingFuelHistory) void checkFuelHistory();
	});

	async function checkFuelHistory() {
		try {
			const result = await expenseApi.getAllExpenses({ category: 'fuel', limit: 1 });
			hasOlderFuel = result.pagination.totalCount > 0;
		} catch {
			hasOlderFuel = true;
		}
	}

	function logFillup() {
		gotoWithQuery(resolve(routes.expenseNew), { category: 'fuel', returnTo: routes.analytics });
	}

	function pctChange(current: number, previous: number): number | null {
		if (previous === 0) return null;
		return Math.round(((current - previous) / previous) * 100);
	}

	async function loadData() {
		try {
			internalLoading = true;
			const range = { ...(dateRange ?? getDefaultDateRange()), vehicleIds };
			const [stats, advanced] = await Promise.all([
				analyticsApi.getFuelStats(range),
				analyticsApi.getFuelAdvanced(range)
			]);
			localFuelStats = stats;
			localFuelAdvanced = advanced;
			error = null;
		} catch (e) {
			error = userFacingErrorMessage(e);
		} finally {
			internalLoading = false;
		}
	}

	onMount(() => {
		if (!fuelStatsProp || !fuelAdvancedProp) {
			loadData();
		}
	});
</script>

{#snippet changeBadge(current: number, previous: number)}
	{@const change = pctChange(current, previous)}
	{#if change != null}
		<!-- Tinted percentage text fails WCAG AA; only the icon takes the direction colour. -->
		<span class="inline-flex items-center gap-1 text-xs font-medium text-foreground">
			{#if change >= 0}
				<TrendingUp class="h-3 w-3 text-chart-2" />
			{:else}
				<TrendingDown class="h-3 w-3 text-destructive" />
			{/if}
			{change > 0 ? '+' : ''}{change}%
		</span>
	{/if}
{/snippet}

{#if !isLoading && !error && !checkingFuelHistory}
	<SharedCurrencyNote {coverage} class="mb-4" />
{/if}

{#if (isLoading && !error) || checkingFuelHistory}
	<div class="flex justify-center p-12">
		<LoaderCircle class="h-8 w-8 animate-spin text-muted-foreground" />
	</div>
{:else if error}
	<LoadErrorCard
		wholeTab
		title="Couldn't load fuel statistics"
		message={error}
		onRetry={loadData}
	/>
{:else if filteredEmpty}
	<EmptyState level={3}>
		{#snippet icon()}
			<div class="mb-4 rounded-full bg-muted p-4">
				<Fuel class="h-8 w-8 text-muted-foreground" aria-hidden="true" />
			</div>
		{/snippet}
		{#snippet title()}No fill-ups or charging for {filterLabel}{/snippet}
		{#snippet description()}
			Try a longer date range or more cars. Your other fill-ups are still in your expenses.
		{/snippet}
		{#snippet action()}
			<Button variant="outline" size="lg" onclick={onClearFilters}>Clear filters</Button>
		{/snippet}
	</EmptyState>
{:else if fuelStats && !hasFuelData}
	<EmptyState>
		{#snippet icon()}
			<div class="mb-4 rounded-full bg-muted p-4">
				<Fuel class="h-8 w-8 text-muted-foreground" />
			</div>
		{/snippet}
		{#snippet title()}
			{#if hasOlderFuel}
				No fill-ups in the last 12 months
			{:else}
				No fuel data yet
			{/if}
		{/snippet}
		{#snippet description()}
			{#if hasOlderFuel}
				Fuel and charging stats cover the last 12 months. Any older fill-ups or charging sessions
				are still in your expenses.
			{:else}
				Log a fill-up to unlock fuel efficiency, cost, and consumption insights — your fill-up stats
				and trend charts will appear here once you have data.
			{/if}
		{/snippet}
		{#snippet action()}
			{#if hasOlderFuel}
				<div class="flex flex-col gap-3 sm:flex-row">
					<Button variant="outline" size="lg" href={resolve(routes.expenses)}>View expenses</Button>
					<Button size="lg" onclick={logFillup}>
						<Fuel class="mr-2 h-4 w-4" />
						Log a fill-up
					</Button>
				</div>
			{:else}
				<Button size="lg" onclick={logFillup}>
					<Fuel class="mr-2 h-4 w-4" />
					Log a fill-up
				</Button>
			{/if}
		{/snippet}
	</EmptyState>
{:else if fuelStats}
	<div class="space-y-6">
		<FuelOverview
			{fuelStats}
			{fuelAdvanced}
			{vehicleColors}
			{rangeText}
			volumeUnit={volLabelShort}
			volumeLabel={volLabelLong}
			chargeUnit={chargeLabel}
			efficiencyUnit={effLabel}
			electricEfficiencyUnit={electricEffLabel}
			showCharging={hasChargeData}
		/>
		<ChartGroup
			title="More detail"
			description="Spending tiles, price and cost charts, fill-up details and patterns"
		>
			<div class="space-y-6">
				<StatCardGrid items={summaryItems} columns={3} />

				<FuelCharts
					{fuelStats}
					dayOfWeekPatterns={fuelAdvanced?.dayOfWeekPatterns}
					showGasCharts={showGasCards}
					{vehicleColors}
					group="primary"
				/>

				<ChartGroup
					level={3}
					collapsed
					title="Fill-up details"
					description="Counts, volume, efficiency, cost and distance against the period before"
				>
					<Card.Root class="py-0">
						<Card.Content class="space-y-6 p-4 sm:p-6">
							<section class="space-y-2" aria-labelledby="fuel-period-heading">
								<h4 id="fuel-period-heading" class="font-semibold text-foreground">
									Compared with the period before
								</h4>
								<Table.Root aria-labelledby="fuel-period-heading">
									<Table.Header>
										<Table.Row>
											<Table.Head scope="col" class="text-muted-foreground">Metric</Table.Head>
											<Table.Head scope="col" class="text-right text-muted-foreground">
												This period
											</Table.Head>
											<Table.Head scope="col" class="text-right text-muted-foreground">
												Last period
											</Table.Head>
											<Table.Head scope="col" class="text-right text-muted-foreground">
												Change
											</Table.Head>
										</Table.Row>
									</Table.Header>
									<Table.Body>
										{#each periodRows as row (row.label)}
											<Table.Row>
												<Table.Head
													scope="row"
													class="font-normal whitespace-normal text-foreground"
												>
													{row.label}
												</Table.Head>
												<Table.Cell class="text-right font-semibold tabular-nums">
													{amount(row.current, '', row.decimals)}
												</Table.Cell>
												<Table.Cell class="text-right tabular-nums text-muted-foreground">
													{amount(row.previous, '', row.decimals)}
												</Table.Cell>
												<Table.Cell class="text-right">
													{#if row.current != null && row.previous != null && pctChange(row.current, row.previous) != null}
														{@render changeBadge(row.current, row.previous)}
													{:else}
														<span aria-hidden="true" class="text-muted-foreground">–</span>
														<span class="sr-only">No comparison</span>
													{/if}
												</Table.Cell>
											</Table.Row>
										{/each}
									</Table.Body>
								</Table.Root>
							</section>

							<section class="space-y-2" aria-labelledby="fuel-facts-heading">
								<h4 id="fuel-facts-heading" class="font-semibold text-foreground">
									Averages and ranges
								</h4>
								<dl class="grid grid-cols-1 gap-x-8 lg:grid-cols-2">
									{#each detailFacts as fact (fact.label)}
										<div class="flex items-baseline justify-between gap-4 border-b py-2 text-sm">
											<dt class="text-muted-foreground">{fact.label}</dt>
											<dd class="font-semibold tabular-nums {fact.tone ?? ''}">{fact.value}</dd>
										</div>
									{/each}
								</dl>
							</section>
						</Card.Content>
					</Card.Root>
				</ChartGroup>

				{#if showGasCards || fuelAdvanced}
					<ChartGroup
						level={3}
						collapsed
						title="Patterns"
						description="When you fill up: by day of the week, by season and how often"
					>
						<div class="space-y-4 md:space-y-6">
							<FuelCharts
								{fuelStats}
								dayOfWeekPatterns={fuelAdvanced?.dayOfWeekPatterns}
								showGasCharts={showGasCards}
								{vehicleColors}
								group="patterns"
							/>
							{#if fuelAdvanced}
								<AdvancedCharts {fuelAdvanced} />
							{/if}
						</div>
					</ChartGroup>
				{/if}

				{#if onCompareCars && Object.keys(vehicleColors).length > 1}
					<Button variant="link" class="h-auto px-0" onclick={onCompareCars}>
						Compare cars in Cross-vehicle
						<ArrowRight class="h-4 w-4" aria-hidden="true" />
					</Button>
				{/if}
			</div>
		</ChartGroup>
	</div>
{/if}
