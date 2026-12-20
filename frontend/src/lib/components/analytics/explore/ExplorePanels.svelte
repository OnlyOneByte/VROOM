<script lang="ts">
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { buildChartConfig } from '#lib/utils/chart-colors.ts';
	import { carPanels, type ExploreSeries } from './explore-data';
	import type { BarChartModule, ExploreFormat, LineChart } from './explore-view';

	interface Props {
		barChart: BarChartModule['PlainBarChart'];
		lineChart: LineChart;
		allSeries: ExploreSeries[];
		additive: boolean;
		fleet: number | null;
		carTotals: Record<string, number | null> | null;
		carTotalsError: string | null;
		onRetryTotals: () => Promise<void>;
		empty: boolean[];
		intervalLabel: string;
		intervalTitle: string;
		title: string;
		format: ExploreFormat;
		barRows: Array<Record<string, string | number | null>>;
		lineRows: Array<Record<string, Date | number | null>>;
		bandTicks: string[];
		xAxis: { ticks: number; format: (_v: Date) => string };
		dateLabel: (_v: unknown) => string;
		onSelectBar: (_row: Record<string, unknown>, _car: string) => void;
		onSelectLine: (_row: Record<string, unknown>, _car: string) => void;
	}

	let {
		barChart: PlainBarChart,
		lineChart: AppLineChart,
		allSeries,
		additive,
		fleet,
		carTotals,
		carTotalsError,
		onRetryTotals,
		empty,
		intervalLabel,
		intervalTitle,
		title,
		format,
		barRows,
		lineRows,
		bandTicks,
		xAxis,
		dateLabel,
		onSelectBar,
		onSelectLine
	}: Props = $props();

	let panels = $derived(
		carPanels(allSeries, additive ? undefined : { fleet, cars: carTotals ?? {} }, empty)
	);
	let panelPer = $derived(additive ? ` per ${intervalLabel}` : '');

	function panelTotalText(series: { values: Array<number | null> }): string {
		const total = series.values.reduce<number>((sum, v) => sum + (v ?? 0), 0);
		return `${format.axis(total)} in all`;
	}
</script>

<section aria-labelledby="explore-panels-title" class="space-y-3">
	<h2 id="explore-panels-title" tabindex="-1" class="text-lg font-semibold outline-none">
		{title}
	</h2>
	<p class="text-sm text-muted-foreground">
		One {format.axis(panels.yDomain[0])} – {format.axis(panels.yDomain[1])} scale for every car. The dashed
		line is the fleet average{panels.fleetMean != null
			? ` (${format.full(panels.fleetMean)}${panelPer})`
			: ''}.
	</p>
	{#if carTotalsError}
		<LoadErrorCard
			compact
			title="Couldn't work out each car's average"
			message={carTotalsError}
			onRetry={onRetryTotals}
			onRecovered={() => document.getElementById('explore-panels-title')?.focus()}
		/>
	{/if}
	<div
		class="grid grid-cols-1 gap-4 {additive ? 'lg:grid-cols-2 xl:grid-cols-3' : 'lg:grid-cols-2'}"
	>
		{#each panels.panels as panel (panel.series.key)}
			{#if additive}
				<PlainBarChart
					class="min-w-0"
					level={3}
					title={panel.series.label}
					stateKey="explore:panel:{panel.series.sourceKey}"
					description={panelTotalText(panel.series)}
					onSelect={row => onSelectBar(row, panel.series.sourceKey)}
					data={barRows}
					x="label"
					categoryLabel={intervalTitle}
					series={[panel.series]}
					config={buildChartConfig([panel.series])}
					height={200}
					yDomain={panels.yDomain}
					referenceLines={panels.fleetMean != null
						? [{ value: panels.fleetMean, label: 'Fleet average' }]
						: []}
					fitTicks
					xAxisProps={{ ticks: bandTicks }}
					yAxisFormat={format.axis}
					tooltipFormat={format.full}
					tooltipLabelFormat={v => String(v)}
				/>
			{:else}
				<AppLineChart
					class="min-w-0"
					level={3}
					title={panel.series.label}
					stateKey="explore:panel:{panel.series.sourceKey}"
					description={panel.mean != null
						? `Average ${format.full(panel.mean)}${panelPer}`
						: carTotalsError
							? 'Average not available'
							: !additive && carTotals === null
								? 'Working out the average'
								: 'No data in this range'}
					onSelect={row => onSelectLine(row, panel.series.sourceKey)}
					data={lineRows}
					x="date"
					y={[panel.series.key]}
					series={[panel.series]}
					config={buildChartConfig([panel.series])}
					height={200}
					yDomain={panels.yDomain}
					referenceLines={panels.fleetMean != null
						? [{ value: panels.fleetMean, label: 'Fleet average' }]
						: []}
					xAxisProps={xAxis}
					yAxisFormat={format.axis}
					tooltipFormat={format.full}
					tooltipLabelFormat={dateLabel}
				/>
			{/if}
		{/each}
	</div>
</section>
