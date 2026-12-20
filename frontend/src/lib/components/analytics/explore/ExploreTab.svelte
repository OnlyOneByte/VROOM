<script lang="ts">
	import { tick, untrack, type Snippet } from 'svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { IsMobile } from '#lib/hooks/is-mobile.svelte.ts';
	import { analyticsApi } from '#lib/services/analytics-api.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
	import {
		handleErrorWithNotification,
		userFacingErrorMessage
	} from '#lib/utils/error-handling.ts';
	import type { AnalyticsDateRange } from '../analytics-filters';
	import InsightCards from './InsightCards.svelte';
	import NumbersTable from './NumbersTable.svelte';
	import QueryBar from './QueryBar.svelte';
	import SharedCurrencyNote from '../SharedCurrencyNote.svelte';
	import ExploreCompare from './ExploreCompare.svelte';
	import ExploreDrill from './ExploreDrill.svelte';
	import ExploreDrillPath from './ExploreDrillPath.svelte';
	import ExploreEmpty from './ExploreEmpty.svelte';
	import ExplorePanels from './ExplorePanels.svelte';
	import ExploreHero from './ExploreHero.svelte';
	import ExploreRanking from './ExploreRanking.svelte';
	import ExploreTrend from './ExploreTrend.svelte';
	import { exploreActions } from './explore-actions';
	import { trackCarTotals } from './explore-car-totals.svelte';
	import { ExploreCharts } from './explore-charts.svelte';
	import {
		barRowsFor,
		dateBucketKey,
		exploreNumbers,
		heroFigure,
		lineRowsFor,
		numbersFileName,
		partialIndexFor
	} from './explore-view';
	import {
		DEFAULT_EXPLORE,
		EXPLORE_INTERVALS,
		chartForm,
		chartKind,
		exploreRequest,
		queryCache,
		takePrefetched,
		describeQuery,
		metricLabel,
		type ExploreQuery
	} from './query-state';
	import {
		bucketLabel,
		emptyBuckets,
		hasData,
		heroSentence,
		isAdditive,
		kpis,
		seriesFor,
		valueFormatter,
		weeksNeedYear
	} from './explore-data';

	interface Props {
		query: ExploreQuery;
		onQueryChange: (_query: ExploreQuery) => void;
		dateRange: AnalyticsDateRange;
		vehicleIds?: string[];
		vehicleColors?: Record<string, string>;
		filterLabel?: string;
		onClearFilters?: () => void;
		rangeText?: string;
		carsText?: string;
		onOnlyCar?: (_id: string) => void;
		onAllCars?: () => void;
		onApplyInsight?: (_query: Record<string, string>) => void;
		driverSplit?: boolean;
		filters?: Snippet;
		carCount?: number;
		cars?: Array<{ id: string; name: string; meta?: string | undefined }>;
	}

	let {
		query,
		onQueryChange,
		dateRange,
		vehicleIds,
		vehicleColors,
		filterLabel,
		onClearFilters,
		rangeText = 'Last 12 months',
		carsText = 'All cars',
		onOnlyCar,
		onAllCars,
		onApplyInsight,
		driverSplit = false,
		filters,
		carCount,
		cars
	}: Props = $props();

	let root = $state<HTMLElement | null>(null);

	function applyInsight(insightQuery: Record<string, string>) {
		onApplyInsight?.(insightQuery);
		root?.scrollIntoView({ block: 'start' });
	}

	let response = $state<AnalyticsQueryResponse | null>(null);
	let shown = $state<ExploreQuery>(untrack(() => query));
	let shownScope = $state(untrack(() => ({ range: rangeText, cars: carsText })));
	let isLoading = $state(true);
	let error = $state<string | null>(null);
	let controller: AbortController | null = null;

	let request = $derived(exploreRequest(query, dateRange, vehicleIds));
	let requestKey = $derived(JSON.stringify(request));

	async function load(params: typeof request, key: string, asked: ExploreQuery) {
		const scope = untrack(() => ({ range: rangeText, cars: carsText }));
		controller?.abort();
		const cached = queryCache.get(key);
		if (cached) {
			response = cached;
			shown = asked;
			shownScope = scope;
			isLoading = false;
			error = null;
			return;
		}
		const current = new AbortController();
		controller = current;
		isLoading = true;
		try {
			const result = await (takePrefetched(key) ??
				analyticsApi.query(params, { signal: current.signal }));
			if (current.signal.aborted) return;
			queryCache.set(key, result);
			response = result;
			shown = asked;
			shownScope = scope;
			error = null;
		} catch (e) {
			if (current.signal.aborted) return;
			error = userFacingErrorMessage(e);
		} finally {
			if (!current.signal.aborted) isLoading = false;
		}
	}

	const charts = new ExploreCharts();

	async function loadDrillPanel(): Promise<void> {
		try {
			await charts.importDrillPanel();
		} catch (e) {
			handleErrorWithNotification(e, "Couldn't open the details");
			actions.closeSelection();
		}
	}

	let chartReady = $state(false);
	$effect(() => {
		if (!response || chartReady) return;
		const frame = requestAnimationFrame(() => setTimeout(() => (chartReady = true)));
		return () => cancelAnimationFrame(frame);
	});

	$effect(() => {
		const asked = untrack(() => query);
		void load(request, requestKey, asked);
		return () => controller?.abort();
	});

	let units = $derived(settingsStore.unitPreferences);
	let distanceWord = $derived(units.distanceUnit === 'kilometers' ? 'km' : 'mile');
	let format = $derived(valueFormatter(shown, units));
	let form = $derived(chartForm(shown));
	let allSeries = $derived(
		response
			? seriesFor(response, vehicleColors, metricLabel(shown.metric, distanceWord, shown.inc))
			: []
	);
	let hidden = $derived.by(() => {
		const keys = new Set(query.hide);
		const everything = allSeries.length > 0 && allSeries.every(s => keys.has(s.sourceKey));
		return everything ? new Set<string>() : keys;
	});
	let visibleSeries = $derived(allSeries.filter(s => !hidden.has(s.sourceKey)));
	let visibleKeys = $derived(new Set(visibleSeries.map(s => s.sourceKey)));
	let hiddenSeriesKeys = $derived(allSeries.filter(s => hidden.has(s.sourceKey)).map(s => s.key));
	let summary = $derived(
		response ? kpis({ ...shown, hide: query.hide }, response, visibleKeys) : null
	);
	let intervalLabel = $derived(
		EXPLORE_INTERVALS.find(i => i.value === shown.per)?.label.toLowerCase() ?? 'bucket'
	);
	let intervalTitle = $derived(intervalLabel.replace(/^./, c => c.toUpperCase()));
	let kind = $derived(chartKind(shown));
	let chartLoaded = $derived(kind === 'line' ? !!charts.lineChart : !!charts.barChart);

	let chartError = $derived(charts.chartsError?.kind === kind ? charts.chartsError.message : null);

	$effect(() => {
		if (!chartLoaded && !chartError) untrack(() => charts.loadChart(kind));
	});

	$effect(() => {
		if (form === 'ranking' && !charts.rankingChart && !charts.rankingError)
			untrack(() => charts.loadRanking());
	});

	$effect(() => {
		const node = root;
		if (!node || !chartLoaded) return;
		const preload = () => {
			stop();
			charts.importChart('bar').catch(() => {});
			charts.importChart('line').catch(() => {});
			charts.importRanking().catch(() => {});
			charts.importDrillPanel().catch(() => {});
		};
		const stop = () => {
			node.removeEventListener('pointerdown', preload);
			node.removeEventListener('focusin', preload);
		};
		node.addEventListener('pointerdown', preload);
		node.addEventListener('focusin', preload);
		return stop;
	});
	let compareLabel = $derived(
		shown.compare === 'prevYear' ? 'the year before' : 'the period before'
	);

	let heroValue = $derived(heroFigure(summary?.total, shown.metric, format));
	let heroText = $derived(
		summary
			? heroSentence({
					query: shown,
					summary,
					series: visibleSeries,
					format: v => (shown.metric === 'cost' && v >= 100 ? format.axis(v) : format.full(v)),
					rangeText: shownScope.range,
					carsText: shownScope.cars,
					interval: intervalLabel,
					compareLabel,
					distanceWord,
					carCount
				})
			: ''
	);

	let withYear = $derived(weeksNeedYear(shown.per, response?.buckets.length ?? 0));
	function labelOf(key: string): string {
		return bucketLabel(key, shown.per, withYear);
	}
	let labels = $derived(response ? response.buckets.map(labelOf) : []);
	let partialIndex = $derived(partialIndexFor(response, shown.per));
	const isMobile = new IsMobile();
	let maxTicks = $derived(isMobile.current ? 4 : 6);
	let tickStep = $derived(Math.max(1, Math.ceil(labels.length / maxTicks)));
	let bandTicks = $derived(labels.filter((_, i) => i % tickStep === 0));

	let empty = $derived(emptyBuckets(allSeries, labels.length, isAdditive(shown)));

	let barRows = $derived(barRowsFor(labels, allSeries, empty));

	const carTotals = trackCarTotals(
		() => query,
		() => request
	);

	let lineRows = $derived(lineRowsFor(response?.buckets ?? [], allSeries, empty));

	let chartTitle = $derived(describeQuery(shown, distanceWord));
	let numbers = $derived(
		exploreNumbers(response, form, shown, visibleSeries, labels, partialIndex)
	);
	let numbersFile = $derived(numbersFileName(shown, distanceWord, response, dateRange.endDate));
	let lineXAxis = $derived({
		ticks: Math.min(maxTicks, lineRows.length),
		format: (v: Date) => (v instanceof Date ? labelOf(keyFor(v)) : '')
	});

	function keyFor(date: Date): string {
		return dateBucketKey(date, shown.per);
	}

	function dateLabel(v: unknown): string {
		return v instanceof Date ? labelOf(keyFor(v)) : '';
	}

	let selectedSeries = $derived(
		query.seg === undefined ? undefined : allSeries.find(s => s.sourceKey === query.seg)
	);
	let selectedIndex = $derived(response && query.sel ? response.buckets.indexOf(query.sel) : -1);
	let selectionTitle = $derived(
		response && selectedIndex >= 0
			? `${labelOf(response.buckets[selectedIndex] ?? '')}${selectedSeries ? ` · ${selectedSeries.label}` : ''}`
			: ''
	);
	const actions = exploreActions({
		query: () => query,
		shown: () => shown,
		allSeries: () => allSeries,
		buckets: () => response?.buckets,
		labels: () => labels,
		hidden: () => hidden,
		keyFor,
		onQueryChange: q => onQueryChange(q)
	});

	async function resetChart() {
		onQueryChange(DEFAULT_EXPLORE);
		await tick();
		root?.querySelector<HTMLElement>('[role="group"][aria-label="Chart options"] button')?.focus();
	}

	let drillOpen = $derived(!!query.sel && selectedIndex >= 0);

	$effect(() => {
		if (drillOpen && !charts.drillPanel) untrack(() => loadDrillPanel());
	});
</script>

<div class="space-y-4 md:space-y-6" bind:this={root}>
	{#if response && hasData(response)}
		<ExploreHero value={heroValue} text={heroText} dim={isLoading || !!error} />
	{:else if !response && !error}
		<Skeleton class="h-48 w-full max-w-xl md:h-28" />
	{/if}

	<QueryBar {query} onChange={onQueryChange} {driverSplit} {filters} />

	<SharedCurrencyNote
		coverage={response?.coverage}
		currency={shown.metric === 'cost' || shown.metric === 'costPerDistance' ? undefined : null}
	/>

	{#if error && !response}
		<LoadErrorCard
			wholeTab
			title="Couldn't load this chart"
			message={error}
			onRetry={() => load(request, requestKey, query)}
		/>
	{:else if chartError && response && hasData(response)}
		<LoadErrorCard
			title="Couldn't load this chart"
			message={chartError}
			onRetry={() => charts.loadChart(kind)}
		/>
	{:else if !response || (hasData(response) && (!chartReady || !chartLoaded))}
		<div aria-busy="true" aria-label="Loading the chart">
			<Skeleton class="h-[300px] w-full" />
		</div>
	{:else if !hasData(response)}
		<ExploreEmpty {chartTitle} {filterLabel} {onClearFilters} onReset={resetChart} />
	{:else}
		{@const { PlainBarChart } = charts.barChart ?? ({} as NonNullable<typeof charts.barChart>)}
		{@const AppLineChart = charts.lineChart!}
		{#if error}
			<LoadErrorCard
				title="Couldn't update the chart"
				message={`It still shows ${chartTitle.toLowerCase()}. ${error}`}
				onRetry={() => load(request, requestKey, query)}
			/>
		{/if}
		<div
			class="space-y-4 transition-opacity md:space-y-6"
			class:opacity-60={isLoading || !!error}
			aria-busy={isLoading}
		>
			<ExploreDrillPath
				{carsText}
				{rangeText}
				selected={selectedIndex >= 0}
				{selectionTitle}
				{onAllCars}
			/>

			{#if form === 'ranking'}
				<ExploreRanking
					{allSeries}
					{cars}
					byVehicle={response?.groupBy === 'vehicle'}
					mobile={isMobile.current}
					title={chartTitle}
					{format}
					chart={charts.rankingChart}
					error={charts.rankingError}
					onRetry={charts.loadRanking}
					onSelect={actions.selectRanking}
				/>
			{:else if form === 'compare'}
				<ExploreCompare
					chart={AppLineChart}
					{response}
					{visibleSeries}
					{visibleKeys}
					compare={shown.compare}
					additive={isAdditive(shown)}
					{compareLabel}
					title={chartTitle}
					{format}
					xAxis={lineXAxis}
					{dateLabel}
				/>
			{:else if form === 'panels'}
				<ExplorePanels
					barChart={PlainBarChart}
					lineChart={AppLineChart}
					{allSeries}
					additive={isAdditive(shown)}
					fleet={response?.totals.value ?? null}
					carTotals={carTotals.totals}
					carTotalsError={carTotals.error}
					onRetryTotals={carTotals.retry}
					{empty}
					{intervalLabel}
					{intervalTitle}
					title={chartTitle}
					{format}
					{barRows}
					{lineRows}
					{bandTicks}
					xAxis={lineXAxis}
					{dateLabel}
					onSelectBar={actions.selectBarPanel}
					onSelectLine={actions.selectPanel}
				/>
			{:else}
				<ExploreTrend
					{form}
					barChart={PlainBarChart}
					lineChart={AppLineChart}
					{response}
					per={shown.per}
					distanceUnit={units.distanceUnit}
					title={chartTitle}
					{format}
					{allSeries}
					{visibleSeries}
					hiddenKeys={hiddenSeriesKeys}
					{labels}
					{partialIndex}
					{intervalTitle}
					{barRows}
					{lineRows}
					{bandTicks}
					xAxis={lineXAxis}
					{dateLabel}
					onToggleSeries={actions.toggleSeries}
					onSelectBar={actions.selectBar}
					onSelectLine={actions.selectLine}
				/>
			{/if}
			{#if numbers}
				<NumbersTable
					table={numbers}
					firstColumn={intervalTitle}
					format={shown.metric === 'cost' ? format.axis : format.full}
					filename={numbersFile}
				/>
			{/if}
		</div>
	{/if}
	{#if charts.drillPanel}
		<ExploreDrill
			panel={charts.drillPanel}
			open={drillOpen}
			{query}
			{shown}
			{response}
			{allSeries}
			{visibleSeries}
			{selectedSeries}
			{selectedIndex}
			title={selectionTitle}
			{summary}
			{intervalLabel}
			{vehicleIds}
			{format}
			{form}
			{labelOf}
			{onOnlyCar}
			{onQueryChange}
			onClose={actions.closeSelection}
		/>
	{/if}

	<InsightCards {dateRange} {vehicleIds} onApply={applyInsight} />
</div>
