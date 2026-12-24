<script lang="ts">
	import HeroFigure from '#lib/components/common/hero-figure.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import type { DerivedPaymentEntry, VehicleFinancing } from '#lib/types/index.ts';
	import { currentLocale, formatCurrency } from '#lib/utils/formatters.ts';
	import {
		payoffToday,
		remainingBalance,
		type LoanTimeline
	} from '#lib/utils/financing-calculations.ts';

	interface Props {
		financing: VehicleFinancing;
		payments: DerivedPaymentEntry[];
		paymentsLoaded: boolean;
		paymentsLoading?: boolean;
		payoffDate: Date | null;
		timeline?: LoanTimeline | null;
		currency?: string | undefined;
	}

	let {
		currency,
		financing,
		payments,
		paymentsLoaded,
		paymentsLoading = false,
		payoffDate,
		timeline = null
	}: Props = $props();

	const PERIOD: Record<VehicleFinancing['paymentFrequency'], string> = {
		monthly: 'a month',
		'bi-weekly': 'every two weeks',
		weekly: 'a week',
		custom: 'per payment'
	};

	let balance = $derived(Math.max(0, remainingBalance(financing)));
	let principalPaid = $derived(payments.reduce((sum, p) => sum + (p.principalAmount || 0), 0));
	let interestPaid = $derived(payments.reduce((sum, p) => sum + (p.interestAmount || 0), 0));
	let made = $derived(payments.length);

	let projection = $derived(
		paymentsLoaded &&
			timeline?.totalInterest != null &&
			timeline.totalPaid != null &&
			timeline.payoffDate &&
			(financing.apr ?? 0) > 0 &&
			(financing.interestMethod === 'daily_simple' || financing.paymentFrequency === 'monthly')
			? {
					totalInterest: timeline.totalInterest,
					totalPaid: timeline.totalPaid,
					payoffDate: timeline.payoffDate
				}
			: null
	);
	let interestLeft = $derived(
		projection && timeline ? Math.max(0, projection.totalInterest - timeline.interestToDate) : null
	);
	let payoffNow = $derived(
		paymentsLoaded
			? payoffToday(financing, payments.at(-1)?.expense.date, new Date(), currency)
			: null
	);
	let fullDate = $derived(
		new Intl.DateTimeFormat(currentLocale(), { month: 'short', day: 'numeric', year: 'numeric' })
	);
	let payoff = $derived(
		payoffDate
			? new Intl.DateTimeFormat(currentLocale(), { month: 'short', year: 'numeric' }).format(
					payoffDate
				)
			: null
	);

	let split = $derived(
		[
			{ key: 'principal', label: 'Principal paid', amount: principalPaid, bar: 'bg-chart-1' },
			{ key: 'interest', label: 'Interest paid', amount: interestPaid, bar: 'bg-chart-2' },
			{ key: 'left', label: 'Left to pay', amount: balance, bar: 'bg-muted-foreground/40' }
		].filter(part => part.amount > 0)
	);
	let splitTotal = $derived(split.reduce((sum, part) => sum + part.amount, 0));
</script>

<section
	class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,28rem)] lg:items-end lg:gap-12"
	aria-label="Loan left to pay"
	data-testid="loan-hero"
>
	<div class="space-y-3">
		<HeroFigure
			label="Loan left to pay{financing.provider ? ` · ${financing.provider}` : ''}"
			value={formatCurrency(balance, currency, 0)}
		/>
		{#if !paymentsLoading}
			<p class="max-w-xl text-base leading-relaxed lg:text-lg" data-testid="loan-sentence">
				{#if balance === 0}
					{#if paymentsLoaded}<strong>{made}</strong> payment{made === 1 ? '' : 's'} made.{/if} The loan
					is paid off.
				{:else}
					{#if paymentsLoaded && financing.paymentFrequency === 'monthly'}<strong>
							{made} of {financing.termMonths}
						</strong> payments made.{:else if paymentsLoaded}<strong>{made}</strong>
						payment{made === 1 ? '' : 's'} made on a {financing.termMonths}-month loan.{/if} At
					{formatCurrency(financing.paymentAmount, currency)}
					{PERIOD[financing.paymentFrequency]}
					{#if payoff === null}there's <strong>no projected payoff</strong>{:else}it's paid off in
						<strong>{payoff}</strong>{/if}{#if interestLeft !== null}, with <strong>
							{formatCurrency(interestLeft, currency, 0)}
						</strong> of interest still to go{/if}.
				{/if}
			</p>
			{#if payoffNow !== null}
				<p class="text-sm text-muted-foreground" data-testid="loan-payoff-today">
					Payoff today <strong class="text-base font-semibold text-foreground tabular-nums">
						{formatCurrency(payoffNow, currency)}
					</strong>, including daily interest since your last payment
				</p>
			{/if}
			{#if projection && balance > 0}
				<div data-testid="loan-projection">
					<dl class="flex flex-wrap gap-x-8 gap-y-2">
						<div>
							<dt class="text-sm text-muted-foreground">Total interest</dt>
							<dd class="text-lg font-semibold tabular-nums">
								{formatCurrency(projection.totalInterest, currency, 0)}
							</dd>
						</div>
						<div>
							<dt class="text-sm text-muted-foreground">Total paid</dt>
							<dd class="text-lg font-semibold tabular-nums">
								{formatCurrency(projection.totalPaid, currency, 0)}
							</dd>
						</div>
						<div>
							<dt class="text-sm text-muted-foreground">Paid off</dt>
							<dd class="text-lg font-semibold tabular-nums">
								{fullDate.format(projection.payoffDate)}
							</dd>
						</div>
					</dl>
					<p class="mt-1 text-sm text-muted-foreground">
						Projected: your payments so far, then {formatCurrency(
							financing.paymentAmount,
							currency
						)}
						{PERIOD[financing.paymentFrequency]} from today
					</p>
				</div>
			{/if}
		{:else}
			<div class="space-y-2" aria-hidden="true">
				<Skeleton class="h-5 w-full max-w-md" />
				<Skeleton class="h-5 w-2/3 max-w-xs" />
			</div>
		{/if}
	</div>

	{#if paymentsLoaded && splitTotal > 0}
		<div class="space-y-3">
			<ul class="flex flex-wrap gap-x-6 gap-y-2">
				{#each split as part (part.key)}
					<li class="min-w-0">
						<span class="flex items-center gap-1.5 text-sm text-muted-foreground">
							<span
								class="h-2 w-2 shrink-0 rounded-full {part.bar} forced-colors:forced-color-adjust-none {part.key ===
								'left'
									? 'forced-colors:border forced-colors:border-[CanvasText] forced-colors:bg-[Canvas]!'
									: 'forced-colors:bg-[CanvasText]!'}"
								data-legend-dot={part.key}
								aria-hidden="true"
							></span>
							{part.label}
						</span>
						<span class="block text-xl font-semibold tabular-nums">
							{formatCurrency(part.amount, currency, 0)}
						</span>
					</li>
				{/each}
			</ul>
			<div class="flex h-2 gap-1" aria-hidden="true">
				{#each split as part (part.key)}
					<div
						data-slot="bar-segment"
						class="rounded-full {part.bar}"
						style:width="{(part.amount / splitTotal) * 100}%"
						data-part={part.key}
						data-remainder={part.key === 'left' ? '' : undefined}
					></div>
				{/each}
			</div>
		</div>
	{/if}
</section>
