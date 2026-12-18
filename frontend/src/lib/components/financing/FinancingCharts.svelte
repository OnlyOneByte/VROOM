<script lang="ts">
	import type { ChartConfig } from '#lib/components/ui/chart/index.ts';
	import { AppBarChart } from '#lib/components/charts/index.ts';
	import type { VehicleFinancing } from '#lib/types/index.ts';
	import { currentLocale, formatCurrency } from '#lib/utils/formatters.ts';
	import type { LoanTimelineRow } from '#lib/utils/financing-calculations.ts';

	interface Props {
		financing: VehicleFinancing;
		timeline?: LoanTimelineRow[];
		currency?: string | undefined;
	}

	let { financing, timeline = [], currency }: Props = $props();

	const axisFormat = (v: number) => formatCurrency(v, currency, 0);
	const tooltipFormat = (v: number) => formatCurrency(v, currency);

	const MAX_PROJECTED_BARS = 100;
	const AXIS_TICKS = 6;

	let showChart = $derived(
		financing.financingType === 'loan' && (financing.apr ?? 0) > 0 && timeline.length > 0
	);

	let rows = $derived.by(() => {
		const actual = timeline.filter(row => !row.projected);
		const projected = timeline.filter(row => row.projected);
		if (projected.length <= MAX_PROJECTED_BARS) return [...actual, ...projected];
		const step = Math.ceil(projected.length / MAX_PROJECTED_BARS);
		const sampled = projected.filter((_, i) => i % step === 0 || i === projected.length - 1);
		return [...actual, ...sampled];
	});

	let dayFormat = $derived(
		new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric', year: 'numeric' })
	);
	let monthFormat = $derived(
		new Intl.DateTimeFormat(currentLocale(), { month: 'short', year: 'numeric' })
	);

	function describe(row: LoanTimelineRow): string {
		const kind = row.projected ? 'projected' : row.extra ? 'paid, extra payment' : 'paid';
		return `${dayFormat.format(row.date)} (${kind})`;
	}

	let chartData = $derived(
		rows.map((row, i) => ({
			key: String(i),
			label: describe(row),
			principal: row.principal,
			interest: row.interest
		}))
	);

	let projectedFrom = $derived.by(() => {
		const index = rows.findIndex(row => row.projected);
		return index > 0 ? index : undefined;
	});

	let ticks = $derived.by(() => {
		const count = Math.min(chartData.length, AXIS_TICKS);
		if (count <= 1) return chartData.map(row => row.key);
		const step = (chartData.length - 1) / (count - 1);
		return Array.from({ length: count }, (_, i) => String(Math.round(i * step)));
	});

	function labelFor(key: unknown): string {
		return chartData[Number(key)]?.label ?? '';
	}

	function tickFor(key: unknown): string {
		const row = rows[Number(key)];
		return row ? monthFormat.format(row.date) : '';
	}

	let paidCount = $derived(timeline.filter(row => !row.projected).length);

	const series = [
		{ key: 'principal', label: 'Principal', color: 'var(--chart-1)' },
		{ key: 'interest', label: 'Interest', color: 'var(--chart-2)' }
	];

	const config: ChartConfig = {
		principal: { label: 'Principal', color: 'var(--chart-1)' },
		interest: { label: 'Interest', color: 'var(--chart-2)' }
	};
</script>

{#if showChart}
	<AppBarChart
		level={3}
		title="Payment schedule"
		description="Principal and interest in each payment: what you paid, then the plan from today"
		data={chartData}
		x="key"
		y={['principal', 'interest']}
		seriesLayout="stack"
		{series}
		{config}
		{projectedFrom}
		categoryLabel="Payment"
		xAxisProps={{ ticks, format: tickFor }}
		fitTicks
		tooltipLabelFormat={labelFor}
		yAxisFormat={axisFormat}
		{tooltipFormat}
	>
		{#snippet footer()}
			<p class="sr-only">
				Stacked bar chart of {paidCount} logged payment{paidCount === 1 ? '' : 's'} on their real dates,
				followed by the projected payments from today. Each bar splits the payment into principal and
				interest.
			</p>
		{/snippet}
	</AppBarChart>
{/if}
