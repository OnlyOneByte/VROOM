<script lang="ts">
	import './bar-chart-animations.css';
	import { Axis, Bar, BarChart, Rule, Text } from 'layerchart';
	import * as Chart from '#lib/components/ui/chart/index.ts';
	import ChartCard from './ChartCard.svelte';
	import ChartPlot from './ChartPlot.svelte';
	import ChartLegend from './ChartLegend.svelte';
	import {
		formatCurrencyAxis,
		formatCurrencyTooltip,
		formatMonthLabel,
		type TooltipValueFormat,
		CHART_PADDING,
		distinctYTicks,
		fittedBandTicks,
		monthlyXAxisProps,
		soFar
	} from '#lib/utils/chart-formatters.ts';
	import type { Snippet } from 'svelte';
	import type { ChartState, TextProps } from 'layerchart';
	import EdgeTickLabel from './EdgeTickLabel.svelte';
	import { annotationKey, buildChartA11y, type ChartSelectHandler } from './chart-a11y.ts';
	import type { ChartAnnotations } from './types.ts';
	import { columnWidth, stackSegments } from './bar-columns.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';

	interface LegendItem {
		key: string;
		label: string;
		color: string;
	}

	interface Props {
		title: string;
		stateKey?: string;
		level?: 2 | 3 | 4;
		description?: string;
		data: Record<string, unknown>[];
		x: string;
		y?: string | string[];
		series: LegendItem[];
		hiddenKeys?: readonly string[];
		onToggleSeries?: (_key: string) => void;
		config: Chart.ChartConfig;
		isLoading?: boolean;
		error?: string | null;
		icon?: Snippet;
		height?: number;
		orientation?: 'vertical' | 'horizontal';
		seriesLayout?: 'group' | 'stack';
		xAxisProps?: Record<string, unknown>;
		yAxisFormat?: (_v: number) => string;
		tooltipFormat?: TooltipValueFormat;
		tooltipLabelFormat?: (_v: unknown) => string;
		barProps?: Record<string, unknown>;
		colorKey?: string;
		yDomain?: [number, number];
		padding?: { top: number; left: number; bottom: number; right: number };
		plotWidth?: number;
		footer?: Snippet;
		categoryLabel?: string;
		onSelect?: ChartSelectHandler;
		annotations?: ChartAnnotations;
		current?: unknown;
		partial?: unknown;
		partialName?: string;
		projectedFrom?: number;
		referenceLines?: ReferenceLine[];
		valueLabels?: boolean;
		fitTicks?: boolean;
		insight?: string;
		class?: string;
	}

	interface ReferenceLine {
		value: number;
		label: string;
	}

	let {
		title,
		stateKey,
		level,
		description,
		data,
		x,
		y,
		series: legendItems,
		hiddenKeys,
		onToggleSeries,
		config,
		isLoading = false,
		error = null,
		icon,
		height = 300,
		orientation = 'vertical',
		seriesLayout,
		xAxisProps,
		yAxisFormat = formatCurrencyAxis,
		tooltipFormat = formatCurrencyTooltip,
		tooltipLabelFormat = formatMonthLabel,
		barProps,
		colorKey,
		yDomain,
		padding,
		plotWidth = $bindable(0),
		footer,
		categoryLabel,
		onSelect,
		annotations,
		current,
		partial,
		partialName,
		projectedFrom,
		referenceLines = [],
		valueLabels = true,
		fitTicks = false,
		insight,
		class: className
	}: Props = $props();

	const annotationLane = lazyChunk(
		() => import('./AnnotationLane.svelte'),
		"Couldn't load chart annotations"
	);

	const COLUMN_RADIUS = 6;
	const PARTIAL_OPACITY = 0.45;
	const PROJECTED_GAP = 2;
	const PROJECTED_LABEL_Y = -4;
	const PROJECTED_LABEL_GAP = 6;
	const PAID_LABEL_ROOM = 48;
	const PROJECTED_LABEL_ROOM = 80;
	const Y_TICK_LABEL = {
		x: -4,
		dy: 3.5,
		'text-anchor': 'end',
		class: 'lc-text lc-axis-tick-label'
	} as const;

	let series = $derived(
		hiddenKeys?.length ? legendItems.filter(s => !hiddenKeys.includes(s.key)) : legendItems
	);

	let stacked = $derived(seriesLayout === 'stack' && series.length > 1);

	let isEmpty = $derived(data.length === 0);
	let laneKey = $derived(annotationKey(annotations));
	let context = $state<ChartState<Record<string, unknown>>>();
	let labelFormat = $derived(
		partial === undefined
			? tooltipLabelFormat
			: (v: unknown) => soFar(tooltipLabelFormat(v), sameBucket(v, partial))
	);
	let a11y = $derived(
		buildChartA11y({
			title,
			description,
			data,
			categoryKey: orientation === 'horizontal' && typeof y === 'string' ? y : x,
			categoryLabel:
				categoryLabel ??
				(partial !== undefined && tooltipLabelFormat === formatMonthLabel && partial instanceof Date
					? 'Month'
					: undefined),
			series,
			labelFormat,
			valueFormat: tooltipFormat,
			notes: referenceLines.map(
				line => `${line.label}: ${tooltipFormat(line.value, series[0]?.key ?? '')}.`
			)
		})
	);

	let vertical = $derived(orientation === 'vertical');
	let valueAccessor = $derived(vertical ? y : x);
	let categoryKey = $derived(vertical || typeof y !== 'string' ? x : y);
	let valueKey = $derived(
		typeof valueAccessor === 'string'
			? valueAccessor
			: series.length === 1
				? series[0]?.key
				: undefined
	);
	let singleSeries = $derived(series.length === 1 && valueKey !== undefined);
	let grouped = $derived(series.length > 1 && seriesLayout !== 'stack');
	let fixedWidth = $derived(
		vertical ? columnWidth(context?.xScale?.bandwidth?.(), grouped) : undefined
	);
	let barSize = $derived(fixedWidth ? { width: fixedWidth } : vertical ? {} : { height: 10 });
	let plainStack = $derived(stacked && vertical);

	let plot = $state<HTMLElement | null>(null);
	const FRAME_STEPS = 3;
	let frameStep = $state(0);
	$effect(() => {
		const next = frameStep + 1;
		if (!plot || next > FRAME_STEPS) return;
		const timer = setTimeout(() => (frameStep = next));
		return () => clearTimeout(timer);
	});

	function hasValue(value: unknown): boolean {
		return value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value));
	}

	function rowColor(row: Record<string, unknown> | undefined): string | undefined {
		const value = colorKey && singleSeries ? row?.[colorKey] : undefined;
		return typeof value === 'string' && value ? value : undefined;
	}

	function sameBucket(a: unknown, b: unknown): boolean {
		if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
		return a === b;
	}

	let currentRow = $derived(
		current === undefined ? undefined : data.find(row => sameBucket(row[categoryKey], current))
	);
	let partialIndex = $derived(
		partial === undefined ? -1 : data.findIndex(row => sameBucket(row[categoryKey], partial))
	);
	let partialRow = $derived(partialIndex >= 0 ? data[partialIndex] : undefined);
	let projectedRow = $derived(
		projectedFrom !== undefined && projectedFrom > 0 ? data[projectedFrom] : undefined
	);

	function lighter(row: number): boolean {
		return row === partialIndex || (projectedFrom !== undefined && row >= projectedFrom);
	}

	let peakRow = $derived.by(() => {
		if (!singleSeries || !valueKey) return undefined;
		let peak: Record<string, unknown> | undefined;
		for (const row of data) {
			const value = Number(row[valueKey]);
			if (Number.isFinite(value) && value > 0 && (!peak || value > Number(peak[valueKey]))) {
				peak = row;
			}
		}
		return peak;
	});

	let labelRows = $derived(
		valueLabels && vertical && singleSeries
			? [...new Set([peakRow, currentRow])].filter(
					(row): row is Record<string, unknown> =>
						row !== undefined && hasValue(row[valueKey as string])
				)
			: []
	);

	function showRow(index: number | null) {
		const row = index === null ? undefined : data[index];
		if (row) context?.tooltip.show({ data: row });
		else context?.tooltip.hide();
	}
	let resolvedPadding = $derived(
		padding ?? (seriesLayout === 'stack' ? { ...CHART_PADDING, top: 16 } : CHART_PADDING)
	);
	const NARROW_PLOT = 480;
	const VALUE_TICK_SPACING = 72;
	let narrow = $derived(plotWidth > 0 && plotWidth < NARROW_PLOT);
	let resolvedXAxisProps = $derived.by(() => {
		const props: Record<string, unknown> = xAxisProps ?? monthlyXAxisProps(data.length);
		const ticks = props['ticks'];
		const format = props['format'] ?? String;
		const valueTicks = ticks === undefined || typeof ticks === 'number';
		if (!vertical && valueTicks && plotWidth > 0 && typeof format === 'function') {
			const room = plotWidth - resolvedPadding.left - resolvedPadding.right;
			const fit = Math.max(2, Math.floor(room / VALUE_TICK_SPACING));
			const count = typeof ticks === 'number' ? Math.min(ticks, fit) : fit;
			return { ...props, ticks: distinctYTicks(format as (_v: number) => string, count, 1) };
		}
		if (!fitTicks || !vertical || !Array.isArray(ticks) || typeof format !== 'function') {
			return props;
		}
		return {
			...props,
			ticks: fittedBandTicks(ticks, format as (_v: unknown) => string, resolvedPadding.right)
		};
	});
	let gridXTicks = $derived(
		typeof resolvedXAxisProps['ticks'] === 'function'
			? (resolvedXAxisProps['ticks'] as ReturnType<typeof distinctYTicks>)
			: undefined
	);
	let yTicks = $derived(
		distinctYTicks(yAxisFormat, height - resolvedPadding.top - resolvedPadding.bottom)
	);
</script>

{#snippet stackedMarks({ context: chart }: { context: ChartState<Record<string, unknown>> })}
	{@const band = chart.xScale.bandwidth?.() ?? 0}
	{@const segments = stackSegments({
		data,
		keys: series.map(s => s.key),
		x,
		xScale: chart.xScale,
		yScale: chart.yScale,
		bandwidth: band,
		width: fixedWidth ?? band,
		radius: COLUMN_RADIUS
	})}
	{#each series as s, i (s.key)}
		{@const opacity = chart.series.isHighlighted(s.key, true) ? 1 : 0.1}
		<g class="lc-group-g lc-bars">
			{#each segments[i] ?? [] as seg (seg.row)}
				{@const partialSeg = seg.row === partialIndex}
				{#if seg.path}
					<path
						class="lc-rect lc-bar lc-bars-bar"
						fill={s.color}
						stroke="none"
						opacity={lighter(seg.row) ? opacity * PARTIAL_OPACITY : opacity}
						data-partial-period={partialSeg ? '' : undefined}
						data-projected={projectedFrom !== undefined && seg.row >= projectedFrom
							? ''
							: undefined}
						d={seg.path}
					/>
				{:else}
					<rect
						class="lc-rect lc-bar lc-bars-bar"
						fill={s.color}
						stroke="none"
						opacity={lighter(seg.row) ? opacity * PARTIAL_OPACITY : opacity}
						data-partial-period={partialSeg ? '' : undefined}
						data-projected={projectedFrom !== undefined && seg.row >= projectedFrom
							? ''
							: undefined}
						x={seg.x}
						y={seg.y}
						width={seg.width}
						height={seg.height}
					/>
				{/if}
			{/each}
		</g>
	{/each}
{/snippet}

{#snippet noMarks()}{/snippet}

{#snippet rowColorMarks()}
	{#each data as row, i (i)}
		<Bar
			data={row}
			{...vertical ? { y: valueKey } : { x: valueKey }}
			fill={rowColor(row) ?? series[0]?.color}
			stroke="none"
			rounded="edge"
			radius={vertical ? COLUMN_RADIUS : 5}
			{...barSize}
			data-row-color
		/>
	{/each}
{/snippet}

{#snippet valueGrid({ context: chart }: { context: ChartState<Record<string, unknown>> })}
	<g class="lc-group-g lc-grid">
		<g class="lc-group-g lc-grid-y">
			{#each yTicks(chart.yScale) as tick (tick)}
				{@const at = chart.yScale(tick)}
				<line
					class="lc-line lc-grid-y-rule lc-grid-y-line"
					x1="0"
					y1={at}
					x2={chart.width}
					y2={at}
				/>
			{/each}
		</g>
	</g>
{/snippet}

{#snippet valueAxes({ context: chart }: { context: ChartState<Record<string, unknown>> })}
	<g class="lc-group-g lc-axis placement-left" data-placement="left">
		{#each yTicks(chart.yScale) as tick (tick)}
			<g class="lc-group-g lc-axis-tick-group">
				<text {...Y_TICK_LABEL} y={chart.yScale(tick)}>{yAxisFormat(tick)}</text>
			</g>
		{/each}
	</g>
	{#if frameStep >= 3}
		<Axis placement="bottom" {...resolvedXAxisProps} tickLabel={edgeTickLabel} />
	{/if}
{/snippet}

{#snippet edgeTickLabel({ props }: { props: TextProps })}
	<EdgeTickLabel {props} clearGutter />
{/snippet}

<ChartCard
	{title}
	{stateKey}
	{level}
	{description}
	{isLoading}
	{error}
	{isEmpty}
	{icon}
	{height}
	animationClass={vertical ? 'chart-bar-animated' : undefined}
	table={a11y}
	events={annotations}
	{insight}
	class={className}
>
	{#if annotations}{#await annotationLane.promise}<div
				class="mb-1 h-6"
			></div>{:then { default: AnnotationLane }}<AnnotationLane
				{annotations}
				{context}
			/>{:catch}<div class="mb-1 h-6"></div>{/await}{/if}<ChartPlot
		{a11y}
		onStep={showRow}
		onSelect={onSelect ? i => onSelect(data[i]!, null) : undefined}
	>
		<div style="height: {height}px" bind:this={plot} bind:clientWidth={plotWidth}>
			<Chart.Container {config} class="h-full w-full">
				<BarChart
					bind:context
					onTooltipClick={onSelect ? (_event, detail) => onSelect(detail.data, null) : undefined}
					{data}
					{x}
					y={seriesLayout === 'stack' && Array.isArray(y) ? undefined : y}
					{series}
					{orientation}
					seriesLayout={seriesLayout ?? (series.length > 1 ? 'group' : undefined)}
					{yDomain}
					padding={resolvedPadding}
					grid={frameStep < 1 ? false : vertical ? valueGrid : true}
					axis={frameStep < 2 ? false : vertical ? valueAxes : frameStep >= 3 ? true : 'y'}
					rule={false}
					marks={frameStep < 1
						? noMarks
						: plainStack
							? stackedMarks
							: colorKey && singleSeries
								? rowColorMarks
								: undefined}
					props={{
						bars: {
							stroke: 'none',
							rounded: stacked ? 'none' : 'edge',
							radius: vertical ? COLUMN_RADIUS : 5,
							...barSize
						},
						...(!vertical && gridXTicks && { grid: { xTicks: gridXTicks } }),
						...barProps,
						xAxis: resolvedXAxisProps,
						yAxis: { format: yAxisFormat }
					}}
				>
					{#snippet aboveMarks({ context: chart })}
						{#if frameStep >= 1}
							{#if projectedRow && vertical}
								{@const at = (chart.xScale(projectedRow[x]) ?? 0) - PROJECTED_GAP}
								<line
									x1={at}
									x2={at}
									y1={0}
									y2={chart.height}
									stroke="var(--muted-foreground)"
									stroke-dasharray="4 4"
									data-projected-start
								/>
								{#if at >= PAID_LABEL_ROOM}
									<Text
										x={at - PROJECTED_LABEL_GAP}
										y={PROJECTED_LABEL_Y}
										value="← Paid"
										textAnchor="end"
										class="fill-muted-foreground text-xs"
										data-projected-label
									/>
								{/if}
								{#if chart.width - at >= PROJECTED_LABEL_ROOM}
									<Text
										x={at + PROJECTED_LABEL_GAP}
										y={PROJECTED_LABEL_Y}
										value="Projected →"
										textAnchor="start"
										class="fill-muted-foreground text-xs"
										data-projected-label
									/>
								{/if}
							{/if}
							{#if partialRow && singleSeries && valueKey}
								<Bar
									data={partialRow}
									{...vertical ? { y: valueKey } : { x: valueKey }}
									fill="var(--card)"
									fillOpacity={1 - PARTIAL_OPACITY}
									stroke="none"
									rounded="edge"
									radius={vertical ? COLUMN_RADIUS : 5}
									{...barSize}
									data-partial-period
								/>
							{/if}
							{#if currentRow && singleSeries && valueKey}
								<Bar
									data={currentRow}
									{...vertical ? { y: valueKey } : { x: valueKey }}
									fill="var(--foreground)"
									stroke="none"
									rounded="edge"
									radius={vertical ? COLUMN_RADIUS : 5}
									{...barSize}
									data-current-period
								/>
							{/if}
							{#each referenceLines as line, i (`${i}-${line.label}`)}
								<Rule
									{...vertical ? { y: line.value } : { x: line.value }}
									dashArray="4 4"
									style="stroke: var(--muted-foreground); stroke-width: 1.5px"
									data-reference-line
								/>
								{#if vertical && !narrow}
									<Text
										x={chart.width}
										y={chart.yScale(line.value) - 6}
										value="{line.label} {yAxisFormat(line.value)}"
										textAnchor="end"
										stroke="var(--card)"
										strokeWidth={4}
										style="paint-order: stroke"
										class="fill-muted-foreground text-xs"
										data-reference-label
									/>
								{/if}
							{/each}
							{#if valueKey}
								{#each labelRows as row, i (i)}
									<Text
										x={(chart.xScale(row[x]) ?? 0) + (chart.xScale.bandwidth?.() ?? 0) / 2}
										y={chart.yScale(Number(row[valueKey])) - 6}
										value={yAxisFormat(Number(row[valueKey]))}
										textAnchor="middle"
										class="fill-foreground text-xs font-semibold"
										data-value-label
									/>
								{/each}
							{/if}
						{/if}
					{/snippet}
					{#snippet tooltip({ context: chart })}
						<Chart.Tooltip
							labelAxis={orientation === 'horizontal' ? 'y' : 'x'}
							labelFormatter={labelFormat}
							valueFormatter={tooltipFormat}
							color={rowColor(chart.tooltip.data ?? undefined)}
						/>
					{/snippet}
				</BarChart>
			</Chart.Container>
		</div>
	</ChartPlot>
	{#snippet legend()}
		{#if (!vertical || narrow) && referenceLines.length > 0}
			<ul class="mt-3 flex flex-wrap justify-center gap-3" aria-label="Reference lines">
				{#each referenceLines as line, i (`${i}-${line.label}`)}
					<li class="flex items-center gap-1.5 text-xs text-muted-foreground">
						<span class="w-4 border-t-2 border-dashed border-muted-foreground" aria-hidden="true"
						></span>
						{line.label}: {tooltipFormat(line.value, series[0]?.key ?? '')}
					</li>
				{/each}
			</ul>
		{/if}
		{#if legendItems.length > 1}
			<ChartLegend
				items={legendItems}
				{hiddenKeys}
				onToggle={onToggleSeries}
				class="mt-3 justify-center"
			/>
		{/if}
		{#if partialRow && (singleSeries || plainStack)}
			<p class="mt-3 text-xs text-muted-foreground" data-partial-note>
				{partialName ?? tooltipLabelFormat(partialRow[categoryKey])} is still in progress, so its bar
				is lighter and shows the total so far.
			</p>
		{/if}{#if projectedRow && vertical}
			<p class="mt-3 text-xs text-muted-foreground" data-projected-note>
				Bars after the dashed line are projected, so they are lighter.
			</p>
		{/if}
		{#if laneKey}
			<p class="mt-3 text-xs text-muted-foreground" data-annotation-key>{laneKey}</p>
		{/if}
		{@render footer?.()}
	{/snippet}
</ChartCard>
