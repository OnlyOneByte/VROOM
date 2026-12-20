<script lang="ts">
	import { ChartColumn } from '@lucide/svelte';
	import type { AnalyticsQueryInterval, AnalyticsQueryResponse } from '#lib/types/index.ts';
	import { buildChartConfig } from '#lib/utils/chart-colors.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import { getDistanceUnitLabel } from '#lib/utils/units.ts';
	import { exploreAnnotations, type ExploreSeries } from './explore-data';
	import type { BarChartModule, ExploreFormat, LineChart } from './explore-view';
	import type { ChartForm } from './query-state';

	type Row = Record<string, unknown>;

	interface Props {
		form: ChartForm;
		barChart: BarChartModule['PlainBarChart'];
		lineChart: LineChart;
		response: AnalyticsQueryResponse;
		per: AnalyticsQueryInterval;
		distanceUnit: Parameters<typeof getDistanceUnitLabel>[0];
		title: string;
		format: ExploreFormat;
		allSeries: ExploreSeries[];
		visibleSeries: ExploreSeries[];
		hiddenKeys: string[];
		labels: string[];
		partialIndex: number;
		intervalTitle: string;
		barRows: Array<Record<string, string | number | null>>;
		lineRows: Array<Record<string, Date | number | null>>;
		bandTicks: string[];
		xAxis: { ticks: number; format: (_v: Date) => string };
		dateLabel: (_v: unknown) => string;
		onToggleSeries: (_key: string) => void;
		onSelectBar: (_row: Row, _seriesKey: string | null) => void;
		onSelectLine: (_row: Row, _seriesKey: string | null) => void;
	}

	let {
		form,
		barChart: PlainBarChart,
		lineChart: AppLineChart,
		response,
		per,
		distanceUnit,
		title,
		format,
		allSeries,
		visibleSeries,
		hiddenKeys,
		labels,
		partialIndex,
		intervalTitle,
		barRows,
		lineRows,
		bandTicks,
		xAxis,
		dateLabel,
		onToggleSeries,
		onSelectBar,
		onSelectLine
	}: Props = $props();

	let annotationOptions = $derived({
		money: formatCurrency,
		distanceUnit: getDistanceUnitLabel(distanceUnit, true)
	});
	let lineAnnotations = $derived(
		exploreAnnotations(response, per, { ...annotationOptions, atFor: i => lineRows[i]?.['date'] })
	);
	let barAnnotations = $derived(
		exploreAnnotations(response, per, { ...annotationOptions, atFor: i => labels[i] })
	);
</script>

{#if form === 'line'}
	<AppLineChart
		level={2}
		{title}
		stateKey="explore:line"
		data={lineRows}
		annotations={lineAnnotations}
		x="date"
		y={visibleSeries.map(s => s.key)}
		onSelect={onSelectLine}
		series={allSeries}
		{hiddenKeys}
		{onToggleSeries}
		config={buildChartConfig(allSeries)}
		xAxisProps={xAxis}
		yAxisFormat={format.axis}
		tooltipFormat={format.full}
		tooltipLabelFormat={dateLabel}
	/>
{:else}
	<PlainBarChart
		level={2}
		{title}
		stateKey="explore:bar"
		data={barRows}
		x="label"
		categoryLabel={intervalTitle}
		onSelect={onSelectBar}
		annotations={barAnnotations}
		series={allSeries}
		{hiddenKeys}
		{onToggleSeries}
		config={buildChartConfig(allSeries)}
		seriesLayout={form === 'stacked' ? 'stack' : form === 'grouped' ? 'group' : undefined}
		partial={labels[partialIndex]}
		partialName={per === 'week' && partialIndex >= 0
			? `The week of ${labels[partialIndex]}`
			: undefined}
		fitTicks
		xAxisProps={{ ticks: bandTicks }}
		yAxisFormat={format.axis}
		tooltipFormat={format.full}
		tooltipLabelFormat={v => String(v)}
	>
		{#snippet icon()}<ChartColumn class="h-5 w-5 text-primary" />{/snippet}
	</PlainBarChart>
{/if}
