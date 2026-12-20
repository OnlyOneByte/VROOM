<script lang="ts">
	import { ChartColumn } from '@lucide/svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { buildChartConfig } from '#lib/utils/chart-colors.ts';
	import type { ExploreSeries } from './explore-data';
	import type { ExploreFormat, RankingChart } from './explore-view';
	import { fitRankingLabels, fullRankingLabel, type RankingName } from './ranking-labels';

	interface Props {
		allSeries: ExploreSeries[];
		cars: Array<{ id: string; name: string; meta?: string | undefined }> | undefined;
		byVehicle: boolean;
		mobile: boolean;
		title: string;
		format: ExploreFormat;
		chart: RankingChart | undefined;
		error: string | null;
		onRetry: () => void;
		onSelect: (_row: Record<string, unknown>) => void;
	}

	let {
		allSeries,
		cars,
		byVehicle,
		mobile,
		title,
		format,
		chart,
		error,
		onRetry,
		onSelect
	}: Props = $props();

	function distinctLabels(labels: string[]): string[] {
		return labels.map((label, i) => {
			if (labels.indexOf(label) === labels.lastIndexOf(label)) return label;
			const count = labels.slice(0, i + 1).filter(other => other === label).length;
			return `${label} (${count})`;
		});
	}

	function byValue(a: { value: number | null }, b: { value: number | null }): number {
		return a.value == null || b.value == null
			? Number(a.value == null) - Number(b.value == null)
			: b.value - a.value;
	}

	let rankingNames = $derived.by((): RankingName[] => {
		const list = cars ?? [];
		const order = allSeries
			.map((s, i) => ({ i, value: s.values[0] ?? null }))
			.sort(byValue)
			.map(row => row.i);
		return allSeries.map((s, i) => {
			const rank = order.indexOf(i) + 1;
			const car = byVehicle ? list.find(c => c.id === s.sourceKey) : undefined;
			if (!car) return { name: s.label, rank };
			const shared = list.filter(c => c.name === car.name).length > 1;
			return { name: car.name, details: shared ? car.meta : undefined, rank };
		});
	});

	let rankingTicks = $derived.by(() => {
		const full = distinctLabels(rankingNames.map(fullRankingLabel));
		const chars = Math.floor((rankingGutter - 12) / 6.5);
		const fitted = fitRankingLabels(rankingNames, chars);
		return full.map((label, i) => ({
			label,
			tick:
				label === fullRankingLabel(rankingNames[i] as RankingName) || label.length > chars
					? fitted[i]
					: undefined
		}));
	});

	let rankingRows = $derived.by(() => {
		return allSeries
			.map((s, i) => ({
				label: rankingTicks[i]?.label ?? s.label,
				value: s.values[0] ?? null,
				sourceKey: s.sourceKey
			}))
			.sort(byValue);
	});
	let rankingSeries = $derived([{ key: 'value', label: title, color: 'var(--chart-1)' }]);
	let rankingGutter = $derived(mobile ? (rankingNames.some(n => n.details) ? 148 : 112) : 232);

	function fitLabel(label: string): string {
		const fitted = rankingTicks.find(t => t.label === label)?.tick;
		if (fitted !== undefined) return fitted;
		const chars = Math.floor((rankingGutter - 12) / 6.5);
		return label.length > chars ? `${label.slice(0, chars - 1).trimEnd()}…` : label;
	}
</script>

{#if error}
	<LoadErrorCard title="Couldn't load this chart" message={error} {onRetry} />
{:else if !chart}
	<div aria-busy="true" aria-label="Loading the chart">
		<Skeleton class="h-[300px] w-full" />
	</div>
{:else}
	{@const AppBarChart = chart}
	<AppBarChart
		level={2}
		{title}
		stateKey="explore:ranking"
		data={rankingRows}
		x="value"
		y="label"
		orientation="horizontal"
		{onSelect}
		series={rankingSeries}
		config={buildChartConfig(rankingSeries)}
		height={Math.max(160, rankingRows.length * 44)}
		padding={{ top: 4, left: rankingGutter, bottom: 24, right: 16 }}
		xAxisProps={{ format: format.axis, ticks: 4 }}
		yAxisFormat={v => fitLabel(String(v))}
		tooltipFormat={format.full}
		tooltipLabelFormat={v => String(v)}
	>
		{#snippet icon()}<ChartColumn class="h-5 w-5 text-primary" />{/snippet}
	</AppBarChart>
{/if}
