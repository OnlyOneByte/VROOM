<script lang="ts">
	import ChartGroup from '#lib/components/analytics/fuel/ChartGroup.svelte';
	import ExpenseTrendChart from '#lib/components/charts/ExpenseTrendChart.svelte';
	import { AppBarChart } from '#lib/components/charts/index.ts';
	import { parseMonthToDate } from '#lib/utils/chart-formatters.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import {
		buildChartConfig,
		CHART_COLORS,
		getCategoryChartColor
	} from '#lib/utils/chart-colors.ts';
	import { categoryLabels } from '#lib/utils/expense-helpers.ts';
	import type { ExpenseCategory, ExpenseSummary } from '#lib/types/index.ts';

	interface Props {
		summary: ExpenseSummary | null;
		loaded: boolean;
		isLoading: boolean;
		currency?: string | undefined;
	}

	let { summary, loaded, isLoading, currency }: Props = $props();

	const axisFormat = (v: number) => formatCurrency(v, currency, 0);
	const tooltipFormat = (v: number) => formatCurrency(v, currency);

	const CATEGORY_SERIES = [{ key: 'value', label: 'Spent', color: CHART_COLORS[0] as string }];
	const CATEGORY_CONFIG = buildChartConfig(CATEGORY_SERIES);
	const CATEGORY_PADDING = { top: 4, left: 120, bottom: 24, right: 16 };

	let trendData = $derived(
		(summary?.monthlyTrend ?? []).map(item => ({
			date: parseMonthToDate(item.period),
			amount: item.amount,
			count: item.count
		}))
	);

	let categoryData = $derived.by(() => {
		const breakdown = summary?.categoryBreakdown ?? [];
		const total = breakdown.reduce((sum, item) => sum + item.amount, 0);
		if (total === 0) return [];
		return breakdown
			.map(item => ({
				key: item.category,
				label: categoryLabels[item.category as ExpenseCategory] || item.category,
				value: item.amount,
				percentage: (item.amount / total) * 100,
				color: getCategoryChartColor(item.category)
			}))
			.sort((a, b) => b.value - a.value);
	});
</script>

<ChartGroup title="More detail" description="Spending by month and by category" level={3}>
	<div class="grid grid-cols-1 gap-6 lg:grid-cols-2">
		<ExpenseTrendChart data={trendData} description="All time" {isLoading} {currency} />
		{#if categoryData.length > 0 || !loaded}
			<AppBarChart
				title="Spending by category"
				description="All time, largest first"
				data={categoryData}
				x="value"
				y="label"
				orientation="horizontal"
				padding={CATEGORY_PADDING}
				series={CATEGORY_SERIES}
				config={CATEGORY_CONFIG}
				colorKey="color"
				yAxisFormat={v => String(v)}
				xAxisProps={{ format: axisFormat }}
				{tooltipFormat}
				{isLoading}
			/>
		{/if}
	</div>
</ChartGroup>
