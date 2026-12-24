<script lang="ts">
	import { onMount } from 'svelte';
	import { snapshot } from '$app/navigation';
	import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import type { VehicleFinancing } from '#lib/types/index.ts';
	import * as Dialog from '#lib/components/ui/dialog/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import {
		calculateMinimumPayment,
		formatPaymentFrequency,
		paymentPlanningAvailable,
		type NextPaymentBasis
	} from '#lib/utils/financing-calculations.ts';
	import {
		amountStep,
		formatCurrency,
		formatDate,
		getCurrencySymbol,
		toAmountInput
	} from '#lib/utils/formatters.ts';
	import { debounce } from '#lib/utils/memoize.ts';
	import {
		computePlannerState,
		canSave as canSaveCheck,
		buildSummary,
		formatTimeSaved,
		paymentPeriodSuffix,
		plannedPayment,
		previewShowsPayment,
		plannerUnavailableMessage,
		type PlannerState
	} from '#lib/utils/payment-planner.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import {
		Calculator,
		Calendar,
		TrendingDown,
		DollarSign,
		ArrowUp,
		ArrowDown,
		Save,
		LoaderCircle
	} from '@lucide/svelte';

	interface Props {
		financing: VehicleFinancing;
		open: boolean;
		onPaymentAmountSaved: (_newAmount: number) => Promise<void>;
		nextPayment?: NextPaymentBasis;
		currency?: string | undefined;
	}

	let {
		currency,
		financing,
		open = $bindable(false),
		onPaymentAmountSaved,
		nextPayment = {}
	}: Props = $props();

	const currencySymbol = $derived(getCurrencySymbol(currency));
	const planning = $derived(paymentPlanningAvailable(financing, currency));
	const periodName = $derived(formatPaymentFrequency(financing.paymentFrequency));

	async function handleSave() {
		isSaving = true;
		saveError = '';
		try {
			const amount = inputAmount;
			await onPaymentAmountSaved(amount);
			savedAmount = amount;
			open = false;
		} catch (err: unknown) {
			saveError = `Couldn't save the payment amount. ${userFacingErrorMessage(err)}`;
			if (import.meta.env.DEV) {
				console.error('Payment save failed:', err);
			}
		} finally {
			isSaving = false;
		}
	}

	let inputValue = $state('');
	let savedAmount = $state(0);
	let isSaving = $state(false);
	let saveError = $state('');

	onMount(() => trackPendingSave(() => isSaving));

	let inputAmount = $derived(
		plannedPayment(parseFloat(inputValue) || 0, currency, financing.paymentFrequency)
	);
	let minimumPayment = $derived(calculateMinimumPayment(financing, currency));

	let debouncedInput = $state(0);
	const updateDebounced = debounce((val: number) => {
		debouncedInput = val;
	}, 300);

	$effect(() => {
		const current = inputAmount;
		updateDebounced(current);
	});

	let restoredInput: string | null = null;
	let reopenedOnBack = false;
	snapshot<string | null>({
		capture: () => (open ? inputValue : null),
		restore: typed => {
			if (typed === null) return;
			restoredInput = typed;
			reopenedOnBack = true;
			open = true;
		}
	});

	function returnFocus(event: Event) {
		if (!reopenedOnBack) return;
		reopenedOnBack = false;
		const trigger = document.querySelector<HTMLElement>('[data-payment-planner-trigger]');
		if (!trigger) return;
		event.preventDefault();
		trigger.focus();
	}

	$effect(() => {
		if (open) {
			const stored = toAmountInput(financing.paymentAmount, currency);
			const current = Number(stored);
			inputValue = restoredInput ?? stored;
			restoredInput = null;
			savedAmount = current;
			saveError = '';
			debouncedInput = current;
		}
	});

	let plannerState: PlannerState = $derived.by(() =>
		computePlannerState(
			financing,
			debouncedInput,
			minimumPayment ?? 0,
			savedAmount,
			nextPayment,
			currency
		)
	);

	let saveEnabled = $derived(
		canSaveCheck(
			inputAmount,
			minimumPayment ?? 0,
			savedAmount,
			isSaving,
			currency,
			financing.paymentFrequency
		) &&
			(!planning ||
				previewShowsPayment(inputAmount, debouncedInput, currency, financing.paymentFrequency))
	);
</script>

<Dialog.Root bind:open>
	<Dialog.Content class="max-w-md" onCloseAutoFocus={returnFocus}>
		<Dialog.Header>
			<Dialog.Title class="flex items-center gap-2">
				<Calculator class="h-5 w-5 text-muted-foreground" />
				{planning ? 'Payment planner' : 'Change payment'}
			</Dialog.Title>
			<Dialog.Description>
				{#if planning}
					Adjust your {periodName.toLowerCase()} payment and see the impact on your loan.
				{:else}
					{plannerUnavailableMessage(financing, currency)} Enter the payment your lender set.
				{/if}
			</Dialog.Description>
		</Dialog.Header>

		<div class="space-y-4 py-2">
			<div class="space-y-2">
				<Label for="payment-input">{periodName} payment ({currencySymbol})</Label>
				<Input
					id="payment-input"
					type="number"
					step={amountStep(currency)}
					min="0"
					aria-invalid={plannerState.state === 'below-minimum' || undefined}
					aria-describedby={plannerState.state === 'below-minimum' ? 'payment-error' : undefined}
					bind:value={inputValue}
				/>
				<p class="text-xs text-muted-foreground">
					{#if planning}
						Min: {formatCurrency(minimumPayment ?? 0, currency)} ·
					{/if}
					Current: {formatCurrency(savedAmount, currency)}{paymentPeriodSuffix(
						financing.paymentFrequency
					)}
				</p>
			</div>

			{#if plannerState.state === 'below-minimum'}
				<FormFieldError
					id="payment-error"
					class="rounded-lg border border-destructive bg-destructive/10 p-3"
				>
					{plannerState.error}
				</FormFieldError>
			{:else if plannerState.state === 'at-minimum' || plannerState.state === 'no-projection'}
				<div class="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
					{plannerState.message}
				</div>
			{/if}

			{#if plannerState.state === 'normal' || plannerState.state === 'with-delta'}
				{@const impact = plannerState.primaryImpact}
				{@const delta = plannerState.state === 'with-delta' ? plannerState.secondaryDelta : null}
				<div class="grid grid-cols-3 gap-3">
					<div class="rounded-lg border bg-card p-3 text-center">
						<Calendar class="mx-auto mb-1 h-4 w-4 text-chart-1" />
						<p class="text-sm font-semibold text-foreground">
							{formatDate(impact.newPayoffDate)}
						</p>
						<p class="text-xs text-muted-foreground">Payoff date</p>
					</div>

					<div class="rounded-lg border bg-card p-3 text-center">
						<TrendingDown class="mx-auto mb-1 h-4 w-4 text-chart-2" />
						<p class="text-sm font-semibold text-foreground">
							{formatTimeSaved(
								impact.monthsSaved,
								impact.periodsSaved,
								financing.paymentFrequency,
								'short'
							)}
						</p>
						<p class="text-xs text-muted-foreground">Time saved</p>
						{#if delta}
							{@const timeAbs = formatTimeSaved(
								Math.abs(delta.monthsDelta),
								Math.abs(delta.periodsDelta),
								financing.paymentFrequency,
								'delta'
							)}
							<p
								class="mt-1 text-xs {delta.direction === 'better'
									? 'text-chart-2'
									: 'text-destructive'}"
							>
								{#if delta.direction === 'better'}
									<ArrowUp class="inline h-3 w-3" />
									+{timeAbs} vs current
								{:else}
									<ArrowDown class="inline h-3 w-3" />
									-{timeAbs} vs current
								{/if}
							</p>
						{/if}
					</div>

					<div class="rounded-lg border bg-card p-3 text-center">
						<DollarSign class="mx-auto mb-1 h-4 w-4 text-chart-3" />
						<p class="text-sm font-semibold text-foreground">
							{formatCurrency(impact.interestSaved, currency)}
						</p>
						<p class="text-xs text-muted-foreground">Interest saved</p>
						{#if delta}
							{@const interestAbs = Math.abs(delta.interestDelta)}
							<p
								class="mt-1 text-xs {delta.direction === 'better'
									? 'text-chart-2'
									: 'text-destructive'}"
							>
								{#if delta.direction === 'better'}
									<ArrowUp class="inline h-3 w-3" />
									+{formatCurrency(interestAbs, currency)} vs current
								{:else}
									<ArrowDown class="inline h-3 w-3" />
									-{formatCurrency(interestAbs, currency)} vs current
								{/if}
							</p>
						{/if}
					</div>
				</div>
			{/if}

			{#if plannerState.state === 'normal' || plannerState.state === 'with-delta'}
				{@const impact = plannerState.primaryImpact}
				{@const delta = plannerState.state === 'with-delta' ? plannerState.secondaryDelta : null}
				<div class="rounded-lg bg-muted p-3 text-sm text-muted-foreground">
					{buildSummary(
						debouncedInput,
						savedAmount,
						minimumPayment ?? 0,
						impact,
						delta,
						currency,
						financing.paymentFrequency
					)}
				</div>
			{/if}

			<div class="sticky -bottom-6 -mx-6 -mb-6 space-y-2 bg-surface px-6 pt-3 pb-6">
				<Button class="w-full" disabled={!saveEnabled} onclick={handleSave}>
					{#if isSaving}
						<LoaderCircle class="mr-2 h-4 w-4 animate-spin" />
						Saving…
					{:else}
						<Save class="mr-2 h-4 w-4" />
						Save
					{/if}
				</Button>
				{#if saveError}
					<p class="text-sm text-destructive">{saveError}</p>
				{/if}
			</div>
		</div>
	</Dialog.Content>
</Dialog.Root>
