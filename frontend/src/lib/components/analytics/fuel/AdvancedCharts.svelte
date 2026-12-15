<script lang="ts">
	import '#lib/components/charts/bar-chart-animations.css';
	import {
		formatCountTooltip,
		formatDecimalAxis,
		unitTooltip
	} from '#lib/utils/chart-formatters.ts';
	import { AppBarChart } from '#lib/components/charts/index.ts';
	import { CHART_COLORS, buildChartConfig } from '#lib/utils/chart-colors.ts';
	import type { FuelAdvancedResponse } from '#lib/types/index.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { getFuelEfficiencyLabel } from '#lib/utils/units.ts';

	interface Props {
		fuelAdvanced: FuelAdvancedResponse;
	}

	let { fuelAdvanced }: Props = $props();

	let units = $derived(settingsStore.unitPreferences);
	let efficiencyLabel = $derived(getFuelEfficiencyLabel(units.distanceUnit, units.volumeUnit));

	let seasonalSeries = $derived([
		{ key: 'avgEfficiency', label: `Avg ${efficiencyLabel}`, color: CHART_COLORS[0] as string }
	]);
	let seasonalConfig = $derived(buildChartConfig(seasonalSeries));

	let seasonalData = $derived(
		fuelAdvanced.seasonalEfficiency.some(d => d.fillupCount > 0)
			? fuelAdvanced.seasonalEfficiency
			: []
	);

	const intervalSeries = [{ key: 'count', label: 'Count', color: CHART_COLORS[2] as string }];
	const intervalConfig = buildChartConfig(intervalSeries);
</script>

<div class="grid grid-cols-1 lg:grid-cols-2 gap-4 md:gap-6">
	<AppBarChart
		level={4}
		title="Seasonal efficiency"
		description="Average {efficiencyLabel} by season"
		data={seasonalData}
		x="season"
		y="avgEfficiency"
		series={seasonalSeries}
		config={seasonalConfig}
		yAxisFormat={formatDecimalAxis}
		tooltipFormat={unitTooltip(efficiencyLabel)}
		xAxisProps={{
			ticks: seasonalData.map(d => d.season),
			format: (v: string) => (typeof v === 'string' ? v : String(v))
		}}
	/>
	<AppBarChart
		level={4}
		title="Time between fill-ups"
		description="Distribution of fill-up intervals"
		data={fuelAdvanced.fillupIntervals}
		x="count"
		y="intervalLabel"
		series={intervalSeries}
		config={intervalConfig}
		orientation="horizontal"
		yAxisFormat={_v => String(_v)}
		tooltipFormat={formatCountTooltip}
		xAxisProps={{ format: (_v: number) => String(Math.round(_v)) }}
	/>
</div>
