<script lang="ts">
	import { Button } from '#lib/components/ui/button/index.ts';
	import {
		formatCurrency,
		formatDateWith,
		formatNumberUpTo,
		fromMinor,
		minorUnitScale,
		toMinor
	} from '#lib/utils/formatters.ts';
	import {
		calculateNextPaymentDate,
		remainingBalance,
		calculateDaysUntil,
		calculateMinimumPayment,
		formatPaymentFrequency,
		paymentPlanningAvailable
	} from '#lib/utils/financing-calculations.ts';
	import { paymentPeriodSuffix, plannerUnavailableMessage } from '#lib/utils/payment-planner.ts';
	import type { VehicleFinancing, DerivedPaymentEntry } from '#lib/types/index.ts';

	interface Props {
		financing: VehicleFinancing;
		lastPayment?: DerivedPaymentEntry;
		paymentsLoaded?: boolean;
		recordPaymentHref?: string;
		showProgress?: boolean;
		onChangePayment?: () => void;
		isOwner?: boolean;
		currency?: string | undefined;
	}

	let {
		currency,
		financing,
		lastPayment,
		paymentsLoaded = true,
		recordPaymentHref,
		showProgress = true,
		onChangePayment,
		isOwner = true
	}: Props = $props();

	let minimumPayment = $derived(calculateMinimumPayment(financing, currency));

	let nextPaymentDate = $derived.by(() => {
		try {
			const lastPaymentDate = lastPayment ? new Date(lastPayment.expense.date) : undefined;
			return calculateNextPaymentDate(financing, lastPaymentDate, !paymentsLoaded);
		} catch (error) {
			if (import.meta.env.DEV) console.error('Error calculating next payment date:', error);
			return new Date();
		}
	});

	let daysUntilPayment = $derived.by(() => {
		try {
			return calculateDaysUntil(nextPaymentDate);
		} catch (error) {
			if (import.meta.env.DEV) console.error('Error calculating days until payment:', error);
			return 0;
		}
	});

	let formattedDueDate = $derived(
		formatDateWith(nextPaymentDate, { month: 'short', day: 'numeric', year: 'numeric' })
	);

	let countdownText = $derived(
		daysUntilPayment < 0
			? `Overdue by ${Math.abs(daysUntilPayment)} day${Math.abs(daysUntilPayment) !== 1 ? 's' : ''}`
			: daysUntilPayment === 0
				? 'Due today'
				: daysUntilPayment === 1
					? 'Due tomorrow'
					: `Due in ${daysUntilPayment} days`
	);

	let pressing = $derived(daysUntilPayment <= 3);
	let isLoan = $derived(financing.financingType === 'loan');
	let hasRate = $derived(isLoan && !!financing.apr && financing.apr > 0);
	let balance = $derived(remainingBalance(financing));

	let split = $derived.by(() => {
		if (!hasRate || financing.paymentFrequency !== 'monthly') return null;
		const interest = fromMinor(
			toMinor(balance * ((financing.apr ?? 0) / 100 / 12), currency),
			currency
		);
		const principal = Math.max(0, Math.min(balance, financing.paymentAmount - interest));
		return { principal, interest };
	});

	let showMinimum = $derived(
		minimumPayment !== null &&
			financing.paymentAmount > minimumPayment + 1 / minorUnitScale(currency)
	);

	let terms = $derived(
		[
			hasRate ? `${formatNumberUpTo(financing.apr ?? 0, 2)}% APR` : null,
			financing.paymentFrequency === 'monthly'
				? null
				: formatPaymentFrequency(financing.paymentFrequency),
			financing.termMonths ? `${financing.termMonths} months` : null
		]
			.filter(Boolean)
			.join(' · ')
	);

	let amountPaid = $derived(Math.max(0, financing.originalAmount - balance));
	let progressPercentage = $derived(
		financing.originalAmount > 0 ? Math.min(100, (amountPaid / financing.originalAmount) * 100) : 0
	);
	let canEditPayment = $derived(isOwner && !!onChangePayment && isLoan);
	let planning = $derived(paymentPlanningAvailable(financing, currency));
</script>

<section aria-labelledby="next-payment-heading" class="space-y-1">
	<div class="flex items-baseline justify-between gap-3">
		<h3 class="text-base font-semibold" id="next-payment-heading">Next payment</h3>
		{#if isOwner && recordPaymentHref}
			<Button
				href={recordPaymentHref}
				variant="ghost"
				size="sm"
				class="-my-1 -mr-2 font-semibold text-accent-ink"
			>
				Record payment
			</Button>
		{/if}
	</div>
	<ul class="divide-y divide-border">
		<li class="flex items-center justify-between gap-4 py-3">
			<div class="min-w-0">
				<p class="font-semibold">
					<time datetime={nextPaymentDate.toISOString()}>{formattedDueDate}</time>
					<span
						class="ml-1 text-sm font-normal {pressing
							? 'text-destructive'
							: 'text-muted-foreground'}"
						data-testid="payment-countdown"
					>
						{countdownText}
					</span>
				</p>
				{#if split && split.principal > 0}
					<p class="text-sm text-muted-foreground">
						{formatCurrency(split.principal, currency)} principal · {formatCurrency(
							split.interest,
							currency
						)} interest
					</p>
				{:else if split && financing.paymentAmount >= split.interest}
					<p class="text-sm text-destructive">
						Covers only this month's {formatCurrency(split.interest, currency)} interest
					</p>
				{:else if split}
					<p class="text-sm text-destructive">
						Doesn't cover this month's {formatCurrency(split.interest, currency)} interest
					</p>
				{/if}
			</div>
			<div class="shrink-0 text-right">
				<p class="font-semibold tabular-nums" data-testid="payment-amount">
					{formatCurrency(financing.paymentAmount, currency)}{paymentPeriodSuffix(
						financing.paymentFrequency
					)}
				</p>
				{#if showMinimum}
					<p class="text-xs font-semibold text-muted-foreground tabular-nums">
						Min: {formatCurrency(minimumPayment ?? 0, currency)}
					</p>
				{/if}
			</div>
		</li>
		<li class="flex items-center justify-between gap-4 py-3">
			<p class="font-semibold">{isLoan ? 'Loan' : 'Lease'} terms</p>
			<p class="text-right text-sm text-muted-foreground">{terms}</p>
		</li>
		{#if showProgress}
			<li class="flex items-center justify-between gap-4 py-3">
				<div class="min-w-0">
					<p class="font-semibold">Paid so far</p>
					<p class="text-sm text-muted-foreground">
						{formatCurrency(amountPaid, currency)} of {formatCurrency(
							financing.originalAmount,
							currency
						)} · {formatCurrency(balance, currency)} left
					</p>
				</div>
				<p
					class="shrink-0 font-semibold tabular-nums"
					role="progressbar"
					aria-label="Payment progress"
					aria-valuenow={progressPercentage}
					aria-valuemin={0}
					aria-valuemax={100}
				>
					{Math.round(progressPercentage)}%
				</p>
			</li>
		{/if}
		{#if canEditPayment}
			<li class="flex items-center justify-between gap-4 py-3">
				<div class="min-w-0">
					{#if planning}
						<p class="font-semibold">Paying extra?</p>
						<p class="text-sm text-muted-foreground">
							See how a bigger payment changes the payoff date
						</p>
					{:else}
						<p class="font-semibold">Payment amount</p>
						<p class="text-sm text-muted-foreground">
							{plannerUnavailableMessage(financing, currency)}
						</p>
					{/if}
				</div>
				<Button
					variant="outline"
					class="shrink-0"
					data-payment-planner-trigger
					onclick={onChangePayment}
				>
					{planning ? 'Payment planner' : 'Change payment'}
				</Button>
			</li>
		{/if}
	</ul>
</section>
