<script lang="ts">
	import type * as Chart from '#lib/components/ui/chart/index.ts';
	import AppLineChart from './AppLineChart.svelte';
	import type { Snippet } from 'svelte';
	import { formatCurrency } from '#lib/utils/formatters.ts';

	const chartConfig: Chart.ChartConfig = {
		amount: { label: 'Amount', color: 'var(--primary)' }
	};

	const series = [{ key: 'amount', label: 'Amount', color: 'var(--primary)' }];

	interface TrendData {
		date: Date;
		amount: number;
		[key: string]: unknown;
	}

	interface Props {
		data: TrendData[];
		title?: string;
		level?: 2 | 3 | 4;
		description?: string;
		isLoading?: boolean;
		error?: string | null;
		icon?: Snippet;
		currency?: string | undefined;
	}

	let {
		data,
		title = 'Expense trends',
		level,
		description = 'Spending over time',
		isLoading = false,
		error = null,
		icon,
		currency
	}: Props = $props();

	const yAxisFormat = (v: number) => formatCurrency(v, currency, 0);
	const tooltipFormat = (v: number) => formatCurrency(v, currency);
</script>

<AppLineChart
	{title}
	{level}
	{description}
	{data}
	x="date"
	y="amount"
	{series}
	config={chartConfig}
	{isLoading}
	{error}
	{icon}
	{yAxisFormat}
	{tooltipFormat}
	emptyTitle="No expense data available"
	emptyDescription="Add expenses to see trends"
/>
