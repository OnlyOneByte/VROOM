<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { onMount, type Snippet } from 'svelte';
	import { ChevronDown } from '@lucide/svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { SELECT_TRIGGER_CLASS } from './period-trigger-class.ts';
	import HeroFigure from '#lib/components/common/hero-figure.svelte';
	import { cn } from '#lib/utils.js';
	import { loadWhenIdle } from '#lib/utils/idle.ts';
	import type { TimePeriod } from '#lib/constants/time-periods.ts';
	import { COST_BUCKETS, costBucketColor, type CostBucket } from '#lib/utils/cost-bucket.ts';
	import { formatCurrency } from '#lib/utils/formatters.ts';
	import type { BucketAmounts } from '#lib/utils/cost-bucket.ts';
	import { PERIOD_PHRASES, percentChange } from './dashboard-data';
	import type { KeptApartSpend } from './period-data.ts';

	interface Props {
		period: TimePeriod;
		total: number;
		previousTotal: number | null;
		buckets: BucketAmounts;
		keptApart?: KeptApartSpend[];
		currency?: string;
		runningPerDistance: number | null;
		runningScope?: string | null;
		distanceLabel: string;
		isLoading: boolean;
		isUpdating?: boolean;
		totalPending?: boolean;
		reserveSplit?: boolean;
		onPeriodChange: (_period: TimePeriod) => void;
		actions?: Snippet;
	}

	let {
		period,
		total,
		previousTotal,
		buckets,
		keptApart = [],
		currency,
		runningPerDistance,
		runningScope = null,
		distanceLabel,
		isLoading,
		isUpdating = false,
		totalPending = false,
		reserveSplit = false,
		onPeriodChange,
		actions
	}: Props = $props();

	const BUCKET_LABELS: Record<CostBucket, string> = {
		ownership: m.dash_bucket_ownership(),
		energy: m.dash_bucket_energy(),
		upkeep: m.dash_bucket_upkeep()
	};

	let phrases = $derived(PERIOD_PHRASES[period]);
	let figuresPending = $derived(isLoading || totalPending);
	const WIDEST_RESERVED_AMOUNT = 999_999_999;
	let amountSlot = $derived(
		reserveSplit ? `${formatCurrency(WIDEST_RESERVED_AMOUNT, currency, 0).length}ch` : undefined
	);
	let change = $derived(percentChange(total, previousTotal));
	let bucketTotal = $derived(COST_BUCKETS.reduce((sum, bucket) => sum + buckets[bucket], 0));
	type PeriodSelectComponent = typeof import('./PeriodSelect.svelte').default;
	let PeriodSelect = $state<PeriodSelectComponent | null>(null);
	let standIn = $state<HTMLButtonElement | null>(null);
	let openOnLoad = $state(false);
	let focusOnLoad = $state(false);

	function loadPeriodSelect() {
		return import('./PeriodSelect.svelte').then(module => {
			focusOnLoad = standIn !== null && document.activeElement === standIn;
			PeriodSelect = module.default;
		});
	}

	function openPeriodSelect() {
		openOnLoad = true;
		void loadPeriodSelect();
	}

	function onStandInKey(event: KeyboardEvent) {
		if (['ArrowDown', 'ArrowUp', 'Enter', ' '].includes(event.key)) {
			event.preventDefault();
			openPeriodSelect();
		}
	}

	onMount(() => loadWhenIdle([loadPeriodSelect]));

	let segments = $derived(
		COST_BUCKETS.filter(bucket => buckets[bucket] > 0).map(bucket => ({
			bucket,
			share: bucketTotal > 0 ? (buckets[bucket] / bucketTotal) * 100 : 0
		}))
	);
</script>

{#snippet periodChip()}
	{#if PeriodSelect}
		<PeriodSelect
			{period}
			disabled={isUpdating || figuresPending}
			initiallyOpen={openOnLoad}
			focus={focusOnLoad}
			{onPeriodChange}
		/>
	{:else}
		<button
			bind:this={standIn}
			type="button"
			role="combobox"
			aria-expanded="false"
			aria-haspopup="listbox"
			aria-label={m.dash_period_label({ period: phrases.chip })}
			data-slot="select-trigger"
			data-size="default"
			disabled={isUpdating || figuresPending}
			class={cn(SELECT_TRIGGER_CLASS, 'h-10 gap-1.5 rounded-full px-3.5')}
			onpointerenter={() => void loadPeriodSelect()}
			onfocus={() => void loadPeriodSelect()}
			onpointerdown={event => {
				if (event.pointerType === 'mouse' && event.button === 0) openPeriodSelect();
			}}
			onclick={openPeriodSelect}
			onkeydown={onStandInKey}
		>
			{phrases.chip}
			<ChevronDown class="size-4 opacity-50" />
		</button>
	{/if}
{/snippet}

<section
	class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,28rem)] lg:items-end lg:gap-12"
	data-testid="dashboard-hero"
	aria-label={phrases.label}
	aria-busy={isLoading}
>
	<div class="space-y-4">
		<HeroFigure
			label={phrases.label}
			value={figuresPending ? '\u00a0' : formatCurrency(total, currency)}
		>
			{#snippet action()}
				{@render periodChip()}
			{/snippet}
			{#snippet meta()}
				<div class="flex min-h-9 flex-col gap-y-1 sm:min-h-4 sm:flex-row sm:gap-x-2">
					{#if figuresPending}
						<Skeleton class="h-4 w-48" />
						<Skeleton class="h-4 w-32" />
						{#if !isLoading}
							<span class="sr-only">{m.dash_spend_loading()}</span>
						{/if}
					{:else}
						{#if change !== null}
							<span>
								<span class="font-medium text-foreground">
									{change === 0
										? m.dash_change_same()
										: (change < 0 ? m.dash_change_less : m.dash_change_more)({
												percent: Math.abs(change)
											})}
								</span>
								{phrases.previous}
							</span>
						{/if}
						{#if runningPerDistance !== null}
							<span>
								<span class="font-medium text-foreground">
									{formatCurrency(runningPerDistance)}/{distanceLabel}
								</span>
								{m.dash_running_cost()}{runningScope ? ` ${runningScope}` : ''}
							</span>
						{/if}
					{/if}
				</div>
				{#if !figuresPending && keptApart.length > 0}
					<ul class="w-full space-y-1" role="list" data-testid="dashboard-kept-apart">
						{#each keptApart as row (row.currency)}
							<li>
								{m.dash_kept_apart({
									amount: formatCurrency(row.amount, row.currency),
									currency: row.currency
								})}
							</li>
						{/each}
					</ul>
				{/if}
			{/snippet}
		</HeroFigure>
	</div>

	{#if figuresPending || reserveSplit || bucketTotal > 0}
		<div
			class="space-y-3"
			data-testid={figuresPending ? 'dashboard-hero-skeleton' : undefined}
			aria-hidden={figuresPending ? 'true' : undefined}
		>
			<ul class="flex flex-wrap justify-between gap-x-6 gap-y-3" role="list">
				{#each COST_BUCKETS as bucket (bucket)}
					<li class="flex flex-col gap-1">
						<span class="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
							<span
								class="size-2 shrink-0 rounded-full forced-colors:bg-[CanvasText]! forced-colors:forced-color-adjust-none"
								style:background-color={costBucketColor(bucket)}
								aria-hidden="true"
							></span>
							{BUCKET_LABELS[bucket]}
						</span>
						{#if figuresPending}
							<span
								class="flex h-7 items-center text-xl font-semibold tabular-nums"
								style:min-width={amountSlot}
							>
								<Skeleton class={cn('h-5', amountSlot ? 'w-full' : 'w-16')} />
							</span>
						{:else}
							<span
								class="text-xl font-semibold text-foreground tabular-nums"
								style:min-width={amountSlot}
							>
								{formatCurrency(buckets[bucket], currency, 0)}
							</span>
						{/if}
					</li>
				{/each}
			</ul>
			{#if figuresPending}
				<Skeleton class="h-2 w-full rounded-full" />
			{:else}
				<div class="flex h-2 w-full gap-1" aria-hidden="true" data-testid="dashboard-split-bar">
					{#each segments as segment (segment.bucket)}
						<span
							data-slot="bar-segment"
							class="h-full rounded-full"
							style:width="{segment.share}%"
							style:background-color={costBucketColor(segment.bucket)}
						></span>
					{/each}
				</div>
			{/if}
		</div>
	{/if}

	{#if actions}
		<div class="lg:col-start-1">{@render actions()}</div>
	{/if}
</section>
