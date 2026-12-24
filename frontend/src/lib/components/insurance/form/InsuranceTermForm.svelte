<script lang="ts">
	import { cn } from '#lib/utils.js';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { onMount } from 'svelte';
	import { addVehicleFirstTo } from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import FormActionBar from '#lib/components/common/form-action-bar.svelte';
	import DemoSaveNote, { DEMO_SAVE_NOTE_ID } from '#lib/components/common/demo-save-note.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { dateOnlyToISO, toDateInputValue } from '#lib/utils/formatters.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { ArrowLeft, Calculator, LoaderCircle } from '@lucide/svelte';
	import { Alert, AlertDescription } from '#lib/components/ui/alert/index.ts';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Input } from '#lib/components/ui/input/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import { Textarea } from '#lib/components/ui/textarea/index.ts';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import {
		Card,
		CardContent,
		CardDescription,
		CardHeader,
		CardTitle
	} from '#lib/components/ui/card/index.ts';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import {
		buildSplitConfig,
		resetSplitAllocations,
		splitProblem as allocationProblem,
		type SplitAllocationDraft
	} from '#lib/utils/split-allocations.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import {
		changedTermDate,
		coverageChanged,
		draftTermPremium,
		enteredAmount,
		keepsSavedPremium,
		keepsSavedPricing,
		prefillFromPreviousTerm,
		savedSplitDraft,
		termFieldChanges
	} from '#lib/utils/insurance.ts';
	import { amountStep, formatCurrency, getCurrencySymbol } from '#lib/utils/formatters.ts';
	import type {
		InsurancePolicy,
		InsuranceTerm,
		TermPremiumCheck,
		Vehicle
	} from '#lib/types/index.ts';

	interface Props {
		policyId: string;
		termId?: string;
		renewFrom?: string;
		returnTo?: string;
		reviewPremium?: boolean;
	}

	type PremiumReview =
		| { status: 'checking' }
		| { status: 'offer'; check: TermPremiumCheck }
		| { status: 'none' }
		| { status: 'error'; message: string };

	let {
		policyId,
		termId,
		renewFrom,
		returnTo = '/insurance',
		reviewPremium = false
	}: Props = $props();

	const currencySymbol = $derived(getCurrencySymbol());

	const isEditMode = $derived(!!termId);

	let isLoading = $state(true);
	let isSubmitting = $state(false);
	const demo = $derived(authStore.user?.demo === true);

	onMount(() => trackPendingSave(() => isSubmitting));
	let policy = $state<InsurancePolicy | null>(null);
	let vehicles = $state<Vehicle[]>([]);
	let savedTerm = $state<InsuranceTerm | undefined>(undefined);
	let savedCoverageIds = $state<string[]>([]);

	let startDate = $state('');
	let endDate = $state('');
	let policyNumber = $state('');
	let coverageDescription = $state('');
	let deductibleAmount = $state('');
	let coverageLimit = $state('');
	let agentName = $state('');
	let agentPhone = $state('');
	let agentEmail = $state('');
	let totalCost = $state('');
	let monthlyCost = $state('');
	let premiumFrequency = $state('');
	let paymentAmount = $state('');
	let selectedVehicleIds = $state<string[]>([]);
	let splitMethod = $state<'even' | 'absolute' | 'percentage'>('even');
	let splitAllocations = $state<SplitAllocationDraft[]>([]);
	let splitEdited = $state(false);
	let premiumReview = $state<PremiumReview | null>(null);
	let replacementAcknowledged = $state(false);

	let splitVehicles = $derived(
		selectedVehicleIds.flatMap(id => vehicles.find(v => v.id === id) ?? [])
	);
	let pricingDraft = $derived({ totalCost, monthlyCost, startDate, endDate });
	let premiumTotal = $derived(draftTermPremium(pricingDraft, savedTerm));
	let keptSavedPremium = $derived(keepsSavedPremium(pricingDraft, savedTerm));
	let coverageMoved = $derived(coverageChanged(selectedVehicleIds, savedCoverageIds));
	let savedShares = $derived(
		keptSavedPremium && !coverageMoved && !splitEdited ? savedTerm?.premiumShares : undefined
	);
	let savedPremiumEntries = $derived(savedTerm?.premiumShares?.length ?? 0);
	let replacesSavedPremium = $derived(
		savedPremiumEntries > 0 && (!keptSavedPremium || coverageMoved || splitEdited)
	);
	let replacementCascade = $derived(
		savedPremiumEntries === 1
			? "Saving a new premium replaces this term's premium expense. Receipts and photos attached to it are permanently deleted, and its description and tags go back to the defaults."
			: `Saving a new premium replaces this term's ${savedPremiumEntries} premium expenses. Receipts and photos attached to them are permanently deleted, and their descriptions and tags go back to the defaults.`
	);
	let needsReplacementAcknowledgement = $derived(
		premiumReview?.status === 'offer' && replacesSavedPremium
	);
	let premiumFromMonthlyCost = $derived(!keptSavedPremium && (enteredAmount(totalCost) ?? 0) <= 0);
	let showSplitEditor = $derived(premiumTotal > 0 && selectedVehicleIds.length >= 2);

	interface FormErrors {
		startDate?: string;
		endDate?: string;
		vehicles?: string;
		deductibleAmount?: string;
		coverageLimit?: string;
		totalCost?: string;
		monthlyCost?: string;
		paymentAmount?: string;
		split?: string;
		replacement?: string;
	}
	let errors = $state<FormErrors>({});

	let pageTitle = $derived(isEditMode ? 'Edit term' : renewFrom ? 'Renew term' : 'Add term');

	let loadError = $state<string | null>(null);

	onMount(loadData);

	async function loadData() {
		isLoading = true;
		loadError = null;
		try {
			const [policyData, vehiclesData] = await Promise.all([
				insuranceApi.getPolicy(policyId),
				vehicleApi.getVehicles()
			]);
			policy = policyData;
			vehicles = vehiclesData;

			if (isEditMode && termId) {
				const term = policy.terms.find(t => t.id === termId);
				if (!term) {
					appStore.showError('That term no longer exists.');
					gotoDynamic(returnTo);
					return;
				}
				savedTerm = term;
				populateFromTerm(term);
				const coverage = policy.termVehicleCoverage.filter(tc => tc.termId === termId);
				selectedVehicleIds = coverage.map(tc => tc.vehicleId);
				savedCoverageIds = [...selectedVehicleIds];
				loadSplit(term.premiumSplit, term.premiumShares);
				if (reviewPremium) await loadPremiumReview(term);
			} else if (renewFrom) {
				const prev = policy.terms.find(t => t.id === renewFrom);
				if (prev) {
					const prefill = prefillFromPreviousTerm(prev);
					populateFromTerm(prefill);
					startDate = '';
					endDate = '';
					const prevCoverage = policy.termVehicleCoverage.filter(tc => tc.termId === renewFrom);
					selectedVehicleIds = prevCoverage
						.map(tc => tc.vehicleId)
						.filter(id => vehicles.some(v => v.id === id));
					const keptEveryCar = selectedVehicleIds.length === prevCoverage.length;
					if (keptEveryCar && prev.premiumSplit?.method === 'percentage')
						loadSplit(prev.premiumSplit);
				}
			}
		} catch (err) {
			if (import.meta.env.DEV) console.error('Failed to load data:', err);
			if (err instanceof ApiError && err.statusCode === 404) {
				appStore.showError('That policy no longer exists.');
				gotoDynamic(returnTo);
				return;
			}
			loadError = userFacingErrorMessage(err);
		} finally {
			isLoading = false;
		}
	}

	async function loadPremiumReview(term: InsuranceTerm) {
		premiumReview = { status: 'checking' };
		try {
			const check = await insuranceApi.checkTermPremium(policyId, term);
			if (check?.offer) {
				totalCost = String(check.recalculated);
				premiumReview = { status: 'offer', check };
			} else {
				premiumReview = { status: 'none' };
			}
		} catch (err) {
			premiumReview = { status: 'error', message: userFacingErrorMessage(err) };
		}
	}

	function populateFromTerm(source: InsuranceTerm | Partial<InsuranceTerm>) {
		if (source.startDate && typeof source.startDate === 'string') {
			startDate = toDateInputValue(source.startDate);
		}
		if (source.endDate && typeof source.endDate === 'string') {
			endDate = toDateInputValue(source.endDate);
		}
		policyNumber = source.policyNumber ?? '';
		coverageDescription = source.coverageDescription ?? '';
		deductibleAmount = source.deductibleAmount?.toString() ?? '';
		coverageLimit = source.coverageLimit?.toString() ?? '';
		agentName = source.agentName ?? '';
		agentPhone = source.agentPhone ?? '';
		agentEmail = source.agentEmail ?? '';
		totalCost = source.totalCost?.toString() ?? '';
		monthlyCost = source.monthlyCost?.toString() ?? '';
		premiumFrequency = source.premiumFrequency ?? '';
		paymentAmount = source.paymentAmount?.toString() ?? '';
	}

	function loadSplit(
		split: InsuranceTerm['premiumSplit'],
		shares?: InsuranceTerm['premiumShares']
	) {
		if (!split || split.method === 'even') return;
		splitMethod = split.method;
		splitAllocations = savedSplitDraft(split, shares);
	}

	function setSplitMethod(method: typeof splitMethod) {
		errors.split = undefined;
		splitEdited = true;
		splitMethod = method;
		splitAllocations = resetSplitAllocations(method, selectedVehicleIds);
	}

	function toggleVehicle(id: string) {
		if (selectedVehicleIds.includes(id)) {
			selectedVehicleIds = selectedVehicleIds.filter(v => v !== id);
		} else {
			selectedVehicleIds = [...selectedVehicleIds, id];
		}
		splitAllocations = resetSplitAllocations(splitMethod, selectedVehicleIds);
		splitEdited = true;
		errors.split = undefined;
	}

	function splitProblem(): string | undefined {
		if (!showSplitEditor) return undefined;
		const currency = splitVehicles[0]?.ownerCurrency;
		return allocationProblem(splitMethod, splitAllocations, premiumTotal, currency);
	}

	function premiumSplitConfig() {
		const method = showSplitEditor ? splitMethod : 'even';
		return buildSplitConfig(method, selectedVehicleIds, splitAllocations);
	}

	function validate(): boolean {
		const newErrors: FormErrors = {};
		if (!startDate) newErrors.startDate = 'Start date is required';
		if (!endDate) newErrors.endDate = 'End date is required';
		if (startDate && endDate && new Date(startDate) >= new Date(endDate)) {
			newErrors.endDate = 'End date must be after start date';
		}
		if (selectedVehicleIds.length === 0) newErrors.vehicles = 'At least one vehicle is required';
		const isAtMost = (raw: string, bound: number) => {
			const amount = enteredAmount(raw);
			return amount !== undefined && amount <= bound;
		};
		const isNegative = (raw: string) => (enteredAmount(raw) ?? 0) < 0;
		if (isAtMost(deductibleAmount, 0)) newErrors.deductibleAmount = 'Must be positive';
		if (isAtMost(coverageLimit, 0)) newErrors.coverageLimit = 'Must be positive';
		if (isNegative(totalCost)) newErrors.totalCost = 'Must be non-negative';
		if (isNegative(monthlyCost)) newErrors.monthlyCost = 'Must be non-negative';
		if (isNegative(paymentAmount)) newErrors.paymentAmount = 'Must be non-negative';
		const split = splitProblem();
		if (split) newErrors.split = split;
		if (needsReplacementAcknowledgement && !replacementAcknowledged) {
			newErrors.replacement = 'Confirm that the premium expenses can be replaced, or cancel.';
		}
		errors = newErrors;
		return Object.keys(newErrors).length === 0;
	}

	// JSON drops undefined; send null to clear an emptied field.
	function buildTermData(forEdit = false): Record<string, unknown> {
		const data: Record<string, unknown> = {};
		const str = (key: string, raw: string) => {
			const v = raw.trim();
			if (v) data[key] = v;
			else if (forEdit) data[key] = null;
		};
		const num = (key: string, raw: string) => {
			const amount = enteredAmount(raw);
			if (amount !== undefined) data[key] = amount;
			else if (forEdit) data[key] = null;
		};
		str('policyNumber', policyNumber);
		str('coverageDescription', coverageDescription);
		num('deductibleAmount', deductibleAmount);
		num('coverageLimit', coverageLimit);
		str('agentName', agentName);
		str('agentPhone', agentPhone);
		str('agentEmail', agentEmail);
		num('totalCost', totalCost);
		num('monthlyCost', monthlyCost);
		if (premiumFrequency) data['premiumFrequency'] = premiumFrequency;
		else if (forEdit) data['premiumFrequency'] = null;
		num('paymentAmount', paymentAmount);
		return data;
	}

	async function handleSubmit(event?: Event) {
		event?.preventDefault();
		if (demo || !validate()) return;

		isSubmitting = true;
		try {
			const vehicleCoverage = { vehicleIds: selectedVehicleIds };

			if (isEditMode && termId) {
				const changedStart = changedTermDate(startDate, savedTerm?.startDate);
				const changedEnd = changedTermDate(endDate, savedTerm?.endDate);
				const fields = buildTermData(true);
				const pricingMoved = !savedTerm || !keepsSavedPricing(pricingDraft, savedTerm);
				await insuranceApi.updateTerm(policyId, termId, {
					...(changedStart && { startDate: changedStart }),
					...(changedEnd && { endDate: changedEnd }),
					...(savedTerm ? termFieldChanges(fields, savedTerm) : fields),
					...(coverageMoved && { vehicleCoverage }),
					...((splitEdited || pricingMoved || coverageMoved) && {
						splitConfig: premiumSplitConfig()
					})
				});
				appStore.showSuccess('Term updated successfully');
			} else {
				await insuranceApi.addTerm(policyId, {
					startDate: dateOnlyToISO(startDate),
					endDate: dateOnlyToISO(endDate),
					...buildTermData(),
					vehicleCoverage,
					splitConfig: premiumSplitConfig()
				});
				appStore.showSuccess(renewFrom ? 'Term renewed successfully' : 'Term added successfully');
			}
			gotoDynamic(returnTo);
		} catch (err) {
			appStore.showError(
				`Couldn't ${isEditMode ? 'update' : 'add'} the term. ${userFacingErrorMessage(err)}`
			);
		} finally {
			isSubmitting = false;
		}
	}

	function handleBack() {
		gotoDynamic(returnTo);
	}
</script>

{#snippet premiumReviewNote(review: PremiumReview)}
	{#if review.status === 'checking'}
		<p class="text-sm text-muted-foreground" role="status">Checking this term's premium…</p>
	{:else if review.status === 'error'}
		<LoadErrorCard
			compact
			title="Couldn't check this term's premium"
			message={review.message}
			onRetry={() => savedTerm && loadPremiumReview(savedTerm)}
			data-testid="premium-review-error"
		/>
	{:else if review.status === 'none'}
		<p class="text-sm text-muted-foreground" data-testid="premium-review-none">
			VROOM has no premium change to suggest for this term now, so the form shows it as saved.
		</p>
	{:else}
		<Alert role="note" data-testid="premium-review">
			<Calculator class="h-4 w-4" aria-hidden="true" />
			<AlertDescription class="space-y-3">
				<p>
					Total cost is filled in with {formatCurrency(review.check.recalculated)}, the premium
					VROOM calculates from this term's dates and rate. The stored premium is {formatCurrency(
						review.check.stored
					)}.
				</p>
				{#if replacesSavedPremium}
					<p data-testid="premium-replacement-cascade">{replacementCascade}</p>
					<label class="flex min-h-10 items-center gap-2 cursor-pointer">
						<Checkbox
							bind:checked={replacementAcknowledged}
							onCheckedChange={() => (errors.replacement = undefined)}
							aria-invalid={!!errors.replacement}
							aria-describedby={errors.replacement ? 'replacement-error' : undefined}
						/>
						<span class="text-sm text-foreground">
							Replace the premium expenses and delete their receipts
						</span>
					</label>
					{#if errors.replacement}
						<FormFieldError id="replacement-error">{errors.replacement}</FormFieldError>
					{/if}
				{/if}
			</AlertDescription>
		</Alert>
	{/if}
{/snippet}

{#snippet header()}
	<PageHeader title={pageTitle} description={isLoading || loadError ? undefined : policy?.company}>
		{#snippet back()}
			<Button
				variant="outline"
				size="icon-lg"
				class="shrink-0 rounded-full"
				aria-label="Go back"
				onclick={handleBack}
			>
				<ArrowLeft class="size-5" />
			</Button>
		{/snippet}
	</PageHeader>
{/snippet}

<FormLayout>
	{#if isLoading}
		<div class="space-y-8">
			{@render header()}
			<div
				class="grid grid-cols-1 gap-x-5 gap-y-6 md:grid-cols-2"
				role="status"
				aria-label="Loading policy"
				data-testid="term-form-loading"
			>
				{#each Array(4) as _, i (i)}
					<div class="space-y-2">
						<Skeleton class="h-4 w-24" />
						<Skeleton class="h-11 w-full" />
					</div>
				{/each}
			</div>
		</div>
	{:else if loadError}
		<div class="space-y-8">
			{@render header()}
			<LoadErrorCard title="Couldn't load this policy" message={loadError} onRetry={loadData} />
		</div>
	{:else}
		<div class="space-y-8">
			{@render header()}

			<form onsubmit={handleSubmit} class="space-y-8">
				<Card variant="section">
					<CardHeader>
						<CardTitle level={2}>Coverage period</CardTitle>
						<CardDescription>Start and end dates for this term</CardDescription>
					</CardHeader>
					<CardContent class="space-y-4">
						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="start-date">Start date *</Label>
								<DatePicker
									id="start-date"
									bind:value={startDate}
									class={cn('text-base md:text-sm', errors.startDate && 'border-destructive')}
									aria-invalid={!!errors.startDate}
									aria-describedby={errors.startDate ? 'start-date-error' : undefined}
									placeholder="Pick start date"
								/>
								{#if errors.startDate}
									<FormFieldError id="start-date-error">{errors.startDate}</FormFieldError>
								{/if}
							</div>
							<div class="space-y-2">
								<Label for="end-date">End date *</Label>
								<DatePicker
									id="end-date"
									bind:value={endDate}
									class={cn('text-base md:text-sm', errors.endDate && 'border-destructive')}
									aria-invalid={!!errors.endDate}
									aria-describedby={errors.endDate ? 'end-date-error' : undefined}
									placeholder="Pick end date"
								/>
								{#if errors.endDate}
									<FormFieldError id="end-date-error">{errors.endDate}</FormFieldError>
								{/if}
							</div>
						</div>
					</CardContent>
				</Card>

				<Card variant="section">
					<CardHeader>
						<CardTitle level={2}>Finance details</CardTitle>
						<CardDescription>Cost and payment information for this term</CardDescription>
					</CardHeader>
					<CardContent class="space-y-4">
						{#if premiumReview}
							{@render premiumReviewNote(premiumReview)}
						{/if}
						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="total-cost">Total cost ({currencySymbol}, optional)</Label>
								<Input
									id="total-cost"
									type="number"
									step={amountStep()}
									min="0"
									bind:value={totalCost}
									aria-invalid={!!errors.totalCost}
								/>
								{#if errors.totalCost}
									<FormFieldError>{errors.totalCost}</FormFieldError>
								{/if}
							</div>
							<div class="space-y-2">
								<Label for="monthly-cost">Monthly cost ({currencySymbol}, optional)</Label>
								<Input
									id="monthly-cost"
									type="number"
									step={amountStep()}
									min="0"
									bind:value={monthlyCost}
									aria-invalid={!!errors.monthlyCost}
								/>
								{#if errors.monthlyCost}
									<FormFieldError>{errors.monthlyCost}</FormFieldError>
								{/if}
							</div>
						</div>

						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="payment-amount">Payment amount ({currencySymbol}, optional)</Label>
								<Input
									id="payment-amount"
									type="number"
									step={amountStep()}
									min="0"
									bind:value={paymentAmount}
									aria-invalid={!!errors.paymentAmount}
								/>
								{#if errors.paymentAmount}
									<FormFieldError>{errors.paymentAmount}</FormFieldError>
								{/if}
							</div>
							<div class="space-y-2">
								<Label for="premium-frequency">Premium frequency (optional)</Label>
								<Select.Root
									type="single"
									value={premiumFrequency}
									onValueChange={v => {
										premiumFrequency = v ?? '';
									}}
								>
									<Select.Trigger id="premium-frequency" class="w-full text-base md:text-sm">
										{premiumFrequency || 'Not specified'}
									</Select.Trigger>
									<Select.Content>
										<Select.Item value="" label="Not specified">Not specified</Select.Item>
										<Select.Item value="Monthly" label="Monthly">Monthly</Select.Item>
										<Select.Item value="Quarterly" label="Quarterly">Quarterly</Select.Item>
										<Select.Item value="Semi-Annual" label="Semi-Annual">Semi-Annual</Select.Item>
										<Select.Item value="Annual" label="Annual">Annual</Select.Item>
										<Select.Item value="One-Time" label="One-Time">One-Time</Select.Item>
									</Select.Content>
								</Select.Root>
							</div>
						</div>
					</CardContent>
				</Card>

				<Card variant="section">
					<CardHeader>
						<CardTitle level={2}>Covered vehicles</CardTitle>
						<CardDescription>Select which vehicles this term covers</CardDescription>
					</CardHeader>
					<CardContent class="space-y-4">
						{#if vehicles.length > 0}
							<div class="rounded-md border border-border-strong p-3 space-y-2">
								{#each vehicles as v (v.id)}
									<label class="flex min-h-10 items-center gap-2 cursor-pointer">
										<Checkbox
											checked={selectedVehicleIds.includes(v.id)}
											onCheckedChange={() => toggleVehicle(v.id)}
										/>
										<span class="text-sm text-foreground">{getVehicleDisplayName(v)}</span>
									</label>
								{/each}
							</div>
						{:else}
							<p class="text-sm text-muted-foreground">
								{addVehicleFirstTo('cover it under this term')}
							</p>
						{/if}
						{#if errors.vehicles}
							<FormFieldError id="vehicles-error">{errors.vehicles}</FormFieldError>
						{/if}

						{#if showSplitEditor}
							{#await import('./PremiumSplitField.svelte')}
								<Skeleton class="h-56 w-full" />
							{:then { default: PremiumSplitField }}
								<PremiumSplitField
									vehicles={splitVehicles}
									{premiumTotal}
									fromMonthlyCost={premiumFromMonthlyCost}
									{splitMethod}
									allocations={splitAllocations}
									savedPremium={keptSavedPremium}
									{savedShares}
									error={errors.split}
									replacesExisting={isEditMode && !savedShares}
									onMethodChange={setSplitMethod}
									onAllocationsChange={allocations => {
										splitAllocations = allocations;
										splitEdited = true;
										errors.split = undefined;
									}}
								/>
							{:catch}
								<LoadErrorCard
									compact
									title="Couldn't load the premium split"
									message="Check your connection, then reload the page."
									onRetry={() => location.reload()}
								/>
							{/await}
							{#if keptSavedPremium}
								<p class="text-xs text-muted-foreground" data-testid="kept-premium-note">
									This term keeps its saved premium of {formatCurrency(
										premiumTotal,
										splitVehicles[0]?.ownerCurrency
									)}. Change the dates or costs to recalculate it.
								</p>
							{/if}
						{:else if selectedVehicleIds.length >= 2}
							<p class="text-xs text-muted-foreground">
								Enter a total or monthly cost to split the premium between these vehicles.
							</p>
						{/if}
					</CardContent>
				</Card>

				<Card variant="section">
					<CardHeader>
						<CardTitle level={2}>Policy details</CardTitle>
						<CardDescription>Policy number, coverage, and agent information</CardDescription>
					</CardHeader>
					<CardContent class="space-y-4">
						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="policy-number">Policy number (optional)</Label>
								<Input id="policy-number" placeholder="e.g. SF-12345" bind:value={policyNumber} />
							</div>
							<div class="space-y-2">
								<Label for="deductible">Deductible ({currencySymbol}, optional)</Label>
								<Input
									id="deductible"
									type="number"
									step={amountStep()}
									min="0"
									bind:value={deductibleAmount}
									aria-invalid={!!errors.deductibleAmount}
								/>
								{#if errors.deductibleAmount}
									<FormFieldError>{errors.deductibleAmount}</FormFieldError>
								{/if}
							</div>
						</div>

						<div class="space-y-2">
							<Label for="coverage-desc">Coverage description (optional)</Label>
							<Textarea
								id="coverage-desc"
								placeholder="Describe coverage details"
								bind:value={coverageDescription}
								rows={2}
							/>
						</div>

						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="coverage-limit">Coverage limit ({currencySymbol}, optional)</Label>
								<Input
									id="coverage-limit"
									type="number"
									step={amountStep()}
									min="0"
									bind:value={coverageLimit}
									aria-invalid={!!errors.coverageLimit}
								/>
								{#if errors.coverageLimit}
									<FormFieldError>{errors.coverageLimit}</FormFieldError>
								{/if}
							</div>
							<div class="space-y-2">
								<Label for="agent-name">Agent name (optional)</Label>
								<Input id="agent-name" bind:value={agentName} />
							</div>
						</div>

						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="agent-phone">Agent phone (optional)</Label>
								<Input id="agent-phone" type="tel" bind:value={agentPhone} />
							</div>
							<div class="space-y-2">
								<Label for="agent-email">Agent email (optional)</Label>
								<Input id="agent-email" type="email" bind:value={agentEmail} />
							</div>
						</div>
					</CardContent>
				</Card>
			</form>

			<FormActionBar>
				{#if demo}
					<DemoSaveNote />
				{/if}
				<div class="ml-auto flex items-center gap-3">
					<Button
						type="button"
						variant="outline"
						size="lg"
						onclick={handleBack}
						disabled={isSubmitting}
						class="rounded-full"
					>
						Cancel
					</Button>
					<Button
						type="button"
						size="lg"
						onclick={handleSubmit}
						disabled={isSubmitting}
						aria-disabled={demo || undefined}
						aria-describedby={demo ? DEMO_SAVE_NOTE_ID : undefined}
						class="rounded-full"
					>
						{#if isSubmitting}
							<LoaderCircle class="size-4 animate-spin" />
							Saving…
						{:else}
							{isEditMode ? 'Update' : 'Save'} term
						{/if}
					</Button>
				</div>
			</FormActionBar>
		</div>
	{/if}
</FormLayout>
