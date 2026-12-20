<script lang="ts">
	import type { AnalyticsQueryResponse } from '#lib/types/index.ts';
	import { buildChartConfig } from '#lib/utils/chart-colors.ts';
	import {
		bucketDate,
		bucketTotals,
		emptyBuckets,
		percentChange,
		type ExploreSeries
	} from './explore-data';
	import type { ExploreFormat, LineChart } from './explore-view';
	import { EXPLORE_COMPARES, type ExploreCompare } from './query-state';

	interface Props {
		chart: LineChart;
		response: AnalyticsQueryResponse;
		visibleSeries: ExploreSeries[];
		visibleKeys: Set<string>;
		compare: ExploreCompare;
		additive: boolean;
		compareLabel: string;
		title: string;
		format: ExploreFormat;
		xAxis: { ticks: number; format: (_v: Date) => string };
		dateLabel: (_v: unknown) => string;
	}

	let {
		chart: AppLineChart,
		response,
		visibleSeries,
		visibleKeys,
		compare,
		additive,
		compareLabel,
		title,
		format,
		xAxis,
		dateLabel
	}: Props = $props();

	let compareSeriesAll = $derived([
		{ key: 'current', label: 'This period', color: 'var(--chart-1)' },
		{
			key: 'previous',
			label: EXPLORE_COMPARES.find(c => c.value === compare)?.label ?? 'Before',
			color: 'var(--chart-4)'
		}
	]);
	let hasPrevious = $derived(
		!!response.compare?.series.some(s => s.values.some(v => v != null && v !== 0))
	);
	let compareSeries = $derived(hasPrevious ? compareSeriesAll : compareSeriesAll.slice(0, 1));
	let compareRows = $derived.by(() => {
		const length = response.buckets.length;
		const previousSeries = (response.compare?.series ?? []).filter(s => visibleKeys.has(s.key));
		const current = bucketTotals(visibleSeries, length);
		const previous = bucketTotals(previousSeries, length);
		const currentEmpty = emptyBuckets(visibleSeries, length, additive);
		const previousEmpty = emptyBuckets(previousSeries, length, additive);
		return response.buckets.map((bucket, i) => ({
			date: bucketDate(bucket),
			current: currentEmpty[i] ? null : (current[i] ?? 0),
			previous: !hasPrevious || previousEmpty[i] ? null : (previous[i] ?? 0)
		}));
	});

	function compareTooltip(value: number, key: string, row?: Record<string, unknown>): string {
		const text = format.full(value);
		const previous = row?.['previous'];
		if (key !== 'current' || typeof previous !== 'number') return text;
		const change = percentChange(value, previous);
		return change == null
			? text
			: `${text} (${change > 0 ? '▲' : change < 0 ? '▼' : '='}\u00a0${Math.abs(change)}%)`;
	}
</script>

{#if !hasPrevious}
	<p class="text-sm text-muted-foreground">
		There is no data for {compareLabel} in this range, so only this period is drawn.
	</p>
{/if}
<AppLineChart
	level={2}
	{title}
	stateKey="explore:compare"
	data={compareRows}
	x="date"
	y={compareSeries.map(c => c.key)}
	series={compareSeries}
	config={buildChartConfig(compareSeries)}
	band={hasPrevious ? { from: 'previous', to: 'current' } : undefined}
	xAxisProps={xAxis}
	yAxisFormat={format.axis}
	tooltipFormat={compareTooltip}
	tooltipLabelFormat={dateLabel}
/>
