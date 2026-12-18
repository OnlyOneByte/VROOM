<script lang="ts">
	import './bar-chart-animations.css';
	import { scaleBand, scaleLinear } from 'd3-scale';
	import type { Snippet } from 'svelte';
	import type { ChartState } from 'layerchart';
	import * as Chart from '#lib/components/ui/chart/index.ts';
	import ChartCard from './ChartCard.svelte';
	import ChartPlot from './ChartPlot.svelte';
	import ChartLegend from './ChartLegend.svelte';
	import {
		BAR_LABEL_GUTTER,
		CHART_PADDING,
		distinctYTicks,
		edgeLabelShift,
		fittedBandTicks,
		formatCurrencyAxis,
		formatCurrencyTooltip,
		formatMonthLabel,
		soFar,
		type TooltipValueFormat
	} from '#lib/utils/chart-formatters.ts';
	import { buildChartA11y, type ChartSelectHandler } from './chart-a11y.ts';
	import type { ChartAnnotations } from './types.ts';
	import { columnWidth, edgeRoundedBar, stackSegments } from './bar-columns.ts';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';

	interface LegendItem {
		key: string;
		label: string;
		color: string;
	}

	interface ReferenceLine {
		value: number;
		label: string;
	}

	interface Props {
		title: string;
		stateKey?: string;
		level?: 2 | 3 | 4;
		description?: string;
		data: Record<string, unknown>[];
		x: string;
		series: LegendItem[];
		hiddenKeys?: readonly string[];
		onToggleSeries?: (_key: string) => void;
		config: Chart.ChartConfig;
		icon?: Snippet;
		height?: number;
		seriesLayout?: 'group' | 'stack';
		xAxisProps?: { ticks?: readonly unknown[]; format?: (_v: unknown) => string };
		yAxisFormat?: (_v: number) => string;
		tooltipFormat?: TooltipValueFormat;
		tooltipLabelFormat?: (_v: unknown) => string;
		yDomain?: [number, number];
		categoryLabel?: string;
		onSelect?: ChartSelectHandler;
		annotations?: ChartAnnotations;
		partial?: unknown;
		partialName?: string;
		referenceLines?: ReferenceLine[];
		valueLabels?: boolean;
		fitTicks?: boolean;
		class?: string;
	}

	let {
		title,
		stateKey,
		level,
		description,
		data,
		x,
		series: legendItems,
		hiddenKeys,
		onToggleSeries,
		config,
		icon,
		height = 300,
		seriesLayout,
		xAxisProps,
		yAxisFormat = formatCurrencyAxis,
		tooltipFormat = formatCurrencyTooltip,
		tooltipLabelFormat = formatMonthLabel,
		yDomain,
		categoryLabel,
		onSelect,
		annotations,
		partial,
		partialName,
		referenceLines = [],
		valueLabels = true,
		fitTicks = false,
		class: className
	}: Props = $props();

	const annotationLane = lazyChunk(
		() => import('./AnnotationLane.svelte'),
		"Couldn't load chart annotations"
	);

	const COLUMN_RADIUS = 6;
	const PARTIAL_OPACITY = 0.45;
	const BAND_PADDING = 0.4;
	const NARROW_PLOT = 480;
	const TIP_OFFSET = 10;
	const Y_TICK_LABEL = {
		x: -4,
		dy: 3.5,
		'text-anchor': 'end',
		class: 'lc-text lc-axis-tick-label'
	} as const;
	const X_TICK_LABEL = {
		dy: 7,
		'text-anchor': 'middle',
		class: 'lc-text lc-axis-tick-label'
	} as const;
	const REFERENCE_LABEL = {
		'text-anchor': 'end',
		stroke: 'var(--card)',
		'stroke-width': 4,
		style: 'paint-order: stroke',
		class: 'lc-text fill-muted-foreground text-xs',
		'data-reference-label': ''
	} as const;
	const VALUE_LABEL = {
		'text-anchor': 'middle',
		class: 'lc-text fill-foreground text-xs font-semibold',
		'data-value-label': ''
	} as const;

	let series = $derived(
		hiddenKeys?.length ? legendItems.filter(s => !hiddenKeys.includes(s.key)) : legendItems
	);
	let keys = $derived(series.map(s => s.key));
	let stacked = $derived(seriesLayout === 'stack' && series.length > 1);
	let grouped = $derived(series.length > 1 && seriesLayout !== 'stack');
	let single = $derived(series.length === 1);
	let valueKey = $derived(single ? series[0]?.key : undefined);

	let pad = $derived(seriesLayout === 'stack' ? { ...CHART_PADDING, top: 16 } : CHART_PADDING);
	let plotWidth = $state(0);
	let narrow = $derived(plotWidth > 0 && plotWidth < NARROW_PLOT);
	let innerWidth = $derived(Math.max(0, plotWidth - pad.left - pad.right));
	let innerHeight = $derived(Math.max(0, height - pad.top - pad.bottom));

	function numeric(value: unknown): number | null {
		const n = Number(value);
		return value === null || value === undefined || value === '' || !Number.isFinite(n) ? null : n;
	}

	let xScale = $derived(
		scaleBand<string>()
			.domain(data.map(row => row[x] as string))
			.range([0, innerWidth])
			.padding(BAND_PADDING)
	);
	let place = $derived((value: unknown) => xScale(value as string));
	let bandwidth = $derived(xScale.bandwidth());
	let groupScale = $derived(scaleBand<string>().domain(keys).range([0, bandwidth]).padding(0));

	let valueExtent = $derived.by((): [number, number] => {
		if (yDomain) return yDomain;
		let low = 0;
		let high = 0;
		for (const row of data) {
			let running = 0;
			for (const key of keys) {
				const v = numeric(row[key]);
				if (v === null) continue;
				running = stacked ? running + v : v;
				high = Math.max(high, running);
				low = Math.min(low, running);
			}
		}
		return [low, high];
	});
	let yScale = $derived(scaleLinear().domain(valueExtent).range([innerHeight, 0]).nice());
	let yTicks = $derived(distinctYTicks(yAxisFormat, innerHeight)(yScale) as number[]);

	let xFormat = $derived(xAxisProps?.format ?? String);
	let xTicks = $derived.by(() => {
		const candidates = xAxisProps?.ticks ?? xScale.domain();
		return fitTicks
			? (fittedBandTicks(candidates, xFormat, pad.right)(xScale) as unknown[])
			: [...candidates];
	});
	function bandCentre(value: unknown): number {
		return (place(value) ?? 0) + bandwidth / 2;
	}
	function tickX(tick: unknown, label: string): number {
		const centre = bandCentre(tick);
		const edges = { left: BAR_LABEL_GUTTER, right: pad.right };
		return centre + edgeLabelShift(centre, label, innerWidth, edges);
	}

	let fixedWidth = $derived(columnWidth(bandwidth, grouped));
	let segments = $derived(
		grouped
			? []
			: stackSegments({
					data,
					keys,
					x,
					xScale: place,
					yScale,
					bandwidth,
					width: fixedWidth ?? bandwidth,
					radius: COLUMN_RADIUS
				})
	);
	let groupBars = $derived(
		grouped
			? keys.map(key =>
					data.flatMap((row, r) => {
						const v = numeric(row[key]);
						if (v === null) return [];
						const a = yScale(0);
						const b = yScale(v);
						const left = (place(row[x]) ?? 0) + (groupScale(key) ?? 0);
						const top = Math.min(a, b);
						const h = Math.abs(a - b);
						const w = groupScale.bandwidth();
						return [{ row: r, path: edgeRoundedBar(left, top, w, h, COLUMN_RADIUS, v < 0) }];
					})
				)
			: []
	);

	function sameBucket(a: unknown, b: unknown): boolean {
		if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
		return a === b;
	}
	let partialIndex = $derived(
		partial === undefined ? -1 : data.findIndex(row => sameBucket(row[x], partial))
	);
	let partialRow = $derived(partialIndex >= 0 ? data[partialIndex] : undefined);
	let singlePartial = $derived(
		single && partialIndex >= 0 ? segments[0]?.find(seg => seg.row === partialIndex) : undefined
	);
	function singlePath(seg: { row: number; x: number; y: number; width: number; height: number }) {
		const negative = Number(data[seg.row]?.[valueKey ?? '']) < 0;
		return edgeRoundedBar(seg.x, seg.y, seg.width, seg.height, COLUMN_RADIUS, negative);
	}

	let labelRows = $derived.by(() => {
		if (!valueLabels || !single || !valueKey) return [];
		let peak: Record<string, unknown> | undefined;
		for (const row of data) {
			const v = numeric(row[valueKey]);
			if (v !== null && v > 0 && (!peak || v > Number(peak[valueKey]))) peak = row;
		}
		return peak ? [peak] : [];
	});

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
			categoryKey: x,
			categoryLabel,
			series,
			labelFormat,
			valueFormat: tooltipFormat,
			notes: referenceLines.map(
				line => `${line.label}: ${tooltipFormat(line.value, series[0]?.key ?? '')}.`
			)
		})
	);

	let active = $state<number | null>(null);
	let pointer = $state<{ x: number; y: number } | null>(null);
	let tipWidth = $state(0);
	let tipHeight = $state(0);
	let activeRow = $derived(active === null ? undefined : data[active]);
	let tipItems = $derived(
		activeRow
			? (stacked ? [...series].reverse() : series)
					.filter(s => activeRow[s.key] !== undefined)
					.map(s => {
						const value = activeRow[s.key];
						return {
							key: s.key,
							label: config[s.key]?.label ?? s.label,
							color: s.color,
							value: typeof value === 'number' ? tooltipFormat(value, s.key, activeRow) : value
						};
					})
			: []
	);
	let tipPosition = $derived.by(() => {
		if (active === null || !activeRow) return null;
		const at = pointer ?? { x: pad.left + bandCentre(activeRow[x]), y: pad.top + innerHeight / 2 };
		const place1d = (at: number, size: number, min: number, max: number) => {
			const start = at + TIP_OFFSET;
			const side = start + size > max ? at - TIP_OFFSET - size : start;
			const floor = Math.max(0, Math.min(min, max - size));
			return Math.max(floor, Math.min(side, max - size));
		};
		return {
			left: place1d(at.x, tipWidth, pad.left, plotWidth),
			top: place1d(at.y, tipHeight, pad.top, height)
		};
	});

	function showRow(index: number | null) {
		pointer = null;
		active = index;
	}

	function hover(index: number, event: PointerEvent) {
		const box = (event.currentTarget as SVGElement).ownerSVGElement?.getBoundingClientRect();
		active = index;
		pointer = box ? { x: event.clientX - box.left, y: event.clientY - box.top } : null;
	}

	function release(index: number, event: PointerEvent) {
		const target = event.target as Element;
		if (target.hasPointerCapture?.(event.pointerId)) target.releasePointerCapture(event.pointerId);
		hover(index, event);
	}

	let laneContext = $derived({ xScale, padding: pad } as unknown as ChartState<
		Record<string, unknown>
	>);
</script>

<ChartCard
	{title}
	{stateKey}
	{level}
	{description}
	isEmpty={data.length === 0}
	{icon}
	{height}
	animationClass="chart-bar-animated"
	table={a11y}
	events={annotations}
	class={className}
>
	{#if annotations}{#await annotationLane.promise}<div
				class="mb-1 h-6"
			></div>{:then { default: AnnotationLane }}<AnnotationLane
				{annotations}
				context={laneContext}
			/>{:catch}<div
				class="mb-1 h-6"
			></div>{/await}{/if}<ChartPlot
		{a11y}
		onStep={showRow}
		onSelect={onSelect ? i => onSelect(data[i]!, null) : undefined}
	>
		<div style="height: {height}px" bind:clientWidth={plotWidth}>
			<Chart.Container {config} class="h-full w-full">
				<div class="lc-root-container relative h-full w-full select-none">
					{#if plotWidth > 0}
						<svg
							width={plotWidth}
							{height}
							class="lc-layout-svg plain-svg"
							style:touch-action="pan-y"
							role="figure"
							onpointerleave={() => (active = null)}
						>
							<g class="lc-layout-svg-g" transform="translate({pad.left}, {pad.top})">
								<g class="lc-group-g lc-grid">
									<g class="lc-group-g lc-grid-y">
										{#each yTicks as tick (tick)}
											{@const at = yScale(tick)}
											<line
												class="lc-line lc-grid-y-rule lc-grid-y-line"
												x1="0"
												y1={at}
												x2={innerWidth}
												y2={at}
											/>
										{/each}
									</g>
								</g>
								{#if grouped}
									{#each series as s, i (s.key)}
										<g class="lc-group-g lc-bars">
											{#each groupBars[i] ?? [] as bar (bar.row)}
												<path
													class="lc-rect lc-bar lc-bars-bar"
													fill={s.color}
													stroke="none"
													d={bar.path}
												/>
											{/each}
										</g>
									{/each}
								{:else}
									{#each series as s, i (s.key)}
										<g class="lc-group-g lc-bars">
											{#each segments[i] ?? [] as seg (seg.row)}
												{@const fade = stacked && seg.row === partialIndex}
												{#if single || seg.path}
													<path
														class="lc-rect lc-bar lc-bars-bar"
														fill={s.color}
														stroke="none"
														opacity={fade ? PARTIAL_OPACITY : 1}
														data-partial-period={fade ? '' : undefined}
														d={single ? singlePath(seg) : seg.path}
													/>
												{:else}
													<rect
														class="lc-rect lc-bar lc-bars-bar"
														fill={s.color}
														stroke="none"
														opacity={fade ? PARTIAL_OPACITY : 1}
														data-partial-period={fade ? '' : undefined}
														x={seg.x}
														y={seg.y}
														width={seg.width}
														height={seg.height}
													/>
												{/if}
											{/each}
										</g>
									{/each}
								{/if}
								{#if singlePartial}
									<path
										class="lc-rect lc-bar"
										fill="var(--card)"
										fill-opacity={1 - PARTIAL_OPACITY}
										stroke="none"
										d={singlePath(singlePartial)}
										data-partial-period
									/>
								{/if}
								{#each referenceLines as line, i (`${i}-${line.label}`)}
									{@const at = yScale(line.value)}
									<line
										class="lc-line lc-rule-y-line"
										x1="0"
										y1={at}
										x2={innerWidth}
										y2={at}
										stroke-dasharray="4 4"
										style="stroke: var(--muted-foreground); stroke-width: 1.5px"
										data-reference-line
									/>
									{#if !narrow}
										{@const text = `${line.label} ${yAxisFormat(line.value)}`}
										<text {...REFERENCE_LABEL} x={innerWidth} y={at - 6}>{text}</text>
									{/if}
								{/each}
								{#if valueKey}
									{#each labelRows as row, i (i)}
										{@const value = Number(row[valueKey])}
										{@const at = { x: bandCentre(row[x]), y: yScale(value) - 6 }}
										<text {...VALUE_LABEL} {...at}>{yAxisFormat(value)}</text>
									{/each}
								{/if}
								<g class="lc-group-g lc-axis placement-left" data-placement="left">
									{#each yTicks as tick (tick)}
										<g class="lc-group-g lc-axis-tick-group">
											<text {...Y_TICK_LABEL} y={yScale(tick)}>{yAxisFormat(tick)}</text>
										</g>
									{/each}
								</g>
								<g class="lc-group-g lc-axis placement-bottom" data-placement="bottom">
									{#each xTicks as tick (tick)}
										{@const label = xFormat(tick)}
										{@const at = { x: tickX(tick, label), y: innerHeight + 6 }}
										<g class="lc-group-g lc-axis-tick-group">
											<text {...X_TICK_LABEL} {...at}>{label}</text>
										</g>
									{/each}
								</g>
								{#if activeRow}
									{@const step = xScale.step()}
									<rect
										class="lc-rect lc-highlight-area"
										x={(place(activeRow[x]) ?? 0) - (BAND_PADDING * step) / 2}
										y="0"
										width={step}
										height={innerHeight}
										data-highlight-area
									/>
								{/if}
								<g class="lc-tooltip-rects-g">
									{#each data as row, i (i)}
										{@const step = xScale.step()}
										<rect
											class="lc-tooltip-rect"
											x={(place(row[x]) ?? 0) - (BAND_PADDING * step) / 2}
											y="0"
											width={step}
											height={innerHeight}
											role="presentation"
											onpointerenter={event => hover(i, event)}
											onpointermove={event => hover(i, event)}
											onpointerdown={event => release(i, event)}
											onclick={onSelect ? () => onSelect(row, null) : undefined}
										/>
									{/each}
								</g>
							</g>
						</svg>
					{/if}
					{#if tipPosition && activeRow}
						<div
							class="border-border/50 bg-background pointer-events-none absolute z-10 grid w-max min-w-[9rem] items-start gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs shadow-xl"
							style="left: {tipPosition.left}px; top: {tipPosition.top}px"
							bind:clientWidth={tipWidth}
							bind:clientHeight={tipHeight}
							data-chart-tooltip
						>
							<div class="font-medium">{labelFormat(activeRow[x])}</div>
							<div class="grid gap-1.5">
								{#each tipItems as item (item.key)}
									<div class="flex w-full flex-wrap items-center gap-2">
										<div
											style="--color-bg: {item.color}; --color-border: {item.color};"
											class="size-2.5 shrink-0 rounded-[2px] border-(--color-border) bg-(--color-bg)"
										></div>
										<div
											class="flex flex-1 shrink-0 items-center justify-between gap-4 leading-none"
										>
											<span class="text-muted-foreground">{item.label}</span>
											<span class="font-mono font-medium text-foreground tabular-nums">
												{item.value}
											</span>
										</div>
									</div>
								{/each}
							</div>
						</div>
					{/if}
				</div>
			</Chart.Container>
		</div>
	</ChartPlot>
	{#snippet legend()}
		{#if narrow && referenceLines.length > 0}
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
		{#if partialRow && (single || stacked)}
			<p class="mt-3 text-xs text-muted-foreground" data-partial-note>
				{partialName ?? tooltipLabelFormat(partialRow[x])} is still in progress, so its bar is lighter
				and shows the total so far.
			</p>
		{/if}
	{/snippet}
</ChartCard>

<style>
	@layer base {
		.plain-svg {
			position: absolute;
			inset: 0;
			overflow: visible;
		}
		.plain-svg :global(.lc-text:not([fill])) {
			fill: currentColor;
		}
	}
	@layer components {
		.plain-svg :global(.lc-axis-tick-label) {
			font-size: 10px;
			stroke-width: 2px;
			font-weight: 300;
		}
		.plain-svg :global(.lc-grid-y-line) {
			stroke: color-mix(in oklab, currentColor 10%, transparent);
		}
		.plain-svg :global(.lc-highlight-area) {
			fill: color-mix(in oklab, currentColor 5%, transparent);
		}
		.plain-svg :global(.lc-tooltip-rect) {
			fill: transparent;
		}
	}
</style>
