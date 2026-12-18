<script lang="ts">
	import { PieChart } from 'layerchart';
	import * as Chart from '#lib/components/ui/chart/index.ts';
	import ChartCard from './ChartCard.svelte';
	import ChartPlot from './ChartPlot.svelte';
	import { createVisibilityWatch } from '#lib/utils/visibility-watch.svelte.ts';
	import { formatCurrency, formatNumber } from '#lib/utils/formatters.ts';
	import { formatCurrencyTooltip, type TooltipValueFormat } from '#lib/utils/chart-formatters.ts';
	import { prefersReducedMotion } from 'svelte/motion';
	import type { Snippet } from 'svelte';
	import type { ChartState } from 'layerchart';
	import { chartSummary, type ChartA11y, type ChartA11yRow } from './chart-a11y.ts';

	interface PieDataItem {
		key: string;
		label: string;
		value: number;
		color: string;
		percentage?: number;
	}

	interface Props {
		title: string;
		level?: 2 | 3 | 4;
		description?: string;
		data: PieDataItem[];
		isLoading?: boolean;
		error?: string | null;
		icon?: Snippet;
		showLegend?: boolean;
		legendLabel?: string;
		formatLegendValue?: (_item: PieDataItem) => string;
		tooltipFormat?: TooltipValueFormat;
		class?: string;
	}

	let {
		title,
		level,
		description,
		data,
		isLoading = false,
		error = null,
		icon,
		showLegend = true,
		legendLabel = 'Categories',
		formatLegendValue = item => formatCurrency(item.value),
		tooltipFormat = formatCurrencyTooltip,
		class: className
	}: Props = $props();

	let isEmpty = $derived(data.length === 0);

	let chartConfig = $derived.by(() => {
		const config: Chart.ChartConfig = {};
		for (const item of data) {
			config[item.key] = { label: item.label, color: item.color };
		}
		return config;
	});

	// Tween starts at mount, so mount only once the container is visible.
	let pieGate = createVisibilityWatch(0);

	let context = $state<ChartState<PieDataItem>>();
	let activeKey = $state<string | null>(null);

	function cellFor(item: PieDataItem): string {
		const share = item.percentage == null ? '' : `, ${formatNumber(item.percentage, 1)}%`;
		return `${formatLegendValue(item)}${share}`;
	}

	let a11y = $derived.by((): ChartA11y => {
		const columns = [{ key: 'value', label: 'Value' }];
		const rows: ChartA11yRow[] = data.map(item => ({
			label: item.label,
			values: [item.value],
			cells: [cellFor(item)],
			datum: item
		}));
		return {
			caption: description ? `${title}. ${description}` : title,
			categoryLabel: legendLabel,
			columns,
			rows,
			summary: chartSummary(title, columns, rows, false)
		};
	});

	function showSlice(index: number | null) {
		const item = index === null ? undefined : data[index];
		activeKey = item?.key ?? null;
		if (item) context?.tooltip.show({ data: item });
		else context?.tooltip.hide();
	}
</script>

<ChartCard
	{title}
	{level}
	{description}
	{isLoading}
	{error}
	{isEmpty}
	{icon}
	table={a11y}
	class={className}
>
	<div class="flex flex-col md:flex-row gap-6">
		<div class="flex-1 flex items-center justify-center overflow-hidden" bind:this={pieGate.el}>
			<ChartPlot
				{a11y}
				onStep={showSlice}
				class="mx-auto w-full max-w-[250px] focus-visible:ring-inset"
			>
				<div class="mx-auto aspect-square max-h-[250px] w-full max-w-[250px]">
					{#if pieGate.visible}
						<Chart.Container
							config={chartConfig}
							class="aspect-square h-full w-full overflow-hidden"
						>
							<PieChart
								bind:context
								{data}
								key="key"
								value="value"
								label="label"
								cRange={data.map(d => d.color)}
								innerRadius={0.5}
								padAngle={0.02}
								cornerRadius={4}
								props={{
									pie: {
										motion: prefersReducedMotion.current
											? 'none'
											: {
													type: 'tween',
													duration: 400,
													easing: (t: number) => 1 - Math.pow(1 - t, 3)
												}
									}
								}}
							>
								{#snippet tooltip()}
									<Chart.Tooltip hideLabel valueFormatter={tooltipFormat} />
								{/snippet}
							</PieChart>
						</Chart.Container>
					{/if}
				</div>
			</ChartPlot>
		</div>

		{#if showLegend}
			<div class="flex-1 space-y-1.5 min-w-0" role="list" aria-label={legendLabel}>
				{#each data as item (item.key)}
					<div
						class="flex items-center justify-between rounded-lg p-2 {activeKey === item.key
							? 'bg-muted'
							: ''}"
						role="listitem"
					>
						<div class="flex items-center gap-2">
							<div
								class="h-3 w-3 rounded-full shrink-0 forced-colors:forced-color-adjust-none"
								style:background-color={item.color}
								aria-hidden="true"
							></div>
							<span class="text-sm font-medium">{item.label}</span>
						</div>
						<div class="text-right">
							<div class="text-sm font-bold">{formatLegendValue(item)}</div>
							{#if item.percentage != null}
								<div class="text-xs text-muted-foreground">
									{formatNumber(item.percentage, 1)}%
								</div>
							{/if}
						</div>
					</div>
				{/each}
			</div>
		{/if}
	</div>
</ChartCard>
