<script lang="ts">
	import { cn } from '#lib/utils.js';
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import FormActionBar from '#lib/components/common/form-action-bar.svelte';
	import DemoSaveNote, { DEMO_SAVE_NOTE_ID } from '#lib/components/common/demo-save-note.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import NoVehiclesEmptyState from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { keepDraftOnBack, keepEditDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { gotoDynamic } from '#lib/utils/navigation.ts';
	import { ArrowLeft, Shield, Trash, LoaderCircle } from '@lucide/svelte';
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
	import {
		AlertDialog,
		AlertDialogAction,
		AlertDialogCancel,
		AlertDialogContent,
		AlertDialogDescription,
		AlertDialogFooter,
		AlertDialogHeader,
		AlertDialogTitle
	} from '#lib/components/ui/alert-dialog/index.ts';
	import { insuranceApi } from '#lib/services/insurance-api.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import { amountStep, dateOnlyToISO, getCurrencySymbol } from '#lib/utils/formatters.ts';
	import { effectiveTermCost, enteredAmount, getCurrentTerm } from '#lib/utils/insurance.ts';
	import { resolve } from '$app/paths';
	import { paramRoutes, routes } from '#lib/routes.ts';
	import type { InsurancePolicy, Vehicle, CreateTermRequest } from '#lib/types/index.ts';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import {
		buildSplitConfig,
		resetSplitAllocations,
		splitProblem,
		type SplitAllocationDraft
	} from '#lib/utils/split-allocations.ts';

	const currencySymbol = $derived(getCurrencySymbol());

	interface Props {
		policyId?: string;
		preselectedVehicleId?: string | null;
		returnTo?: string;
	}

	let { policyId, preselectedVehicleId = null, returnTo = '/insurance' }: Props = $props();

	const isEditMode = $derived(!!policyId);

	let isLoading = $state(true);
	let isSubmitting = $state(false);
	const demo = $derived(authStore.user?.demo === true);

	onMount(() => trackPendingSave(() => isSubmitting));
	let isDeleting = $state(false);
	let showDeleteConfirm = $state(false);
	let vehicles = $state<Vehicle[]>([]);
	let policy = $state<InsurancePolicy | null>(null);

	let company = $state('');
	let selectedVehicleIds = $state<string[]>([]);
	let notes = $state('');
	let isActive = $state(true);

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
	let premiumFrequency = $state('');
	let monthlyCost = $state('');
	let paymentAmount = $state('');
	let splitMethod = $state<'even' | 'absolute' | 'percentage'>('even');
	let splitAllocations = $state<SplitAllocationDraft[]>([]);

	let splitVehicles = $derived(
		selectedVehicleIds.flatMap(id => vehicles.find(v => v.id === id) ?? [])
	);
	let premiumTotal = $derived(effectiveTermCost({ totalCost, monthlyCost, startDate, endDate }));
	let showSplitEditor = $derived(premiumTotal > 0 && selectedVehicleIds.length >= 2);

	interface FormErrors {
		company?: string;
		vehicles?: string;
		startDate?: string;
		endDate?: string;
		deductibleAmount?: string;
		coverageLimit?: string;
		totalCost?: string;
		split?: string;
	}
	let errors = $state<FormErrors>({});
	let formEl = $state<HTMLFormElement | null>(null);

	let loadError = $state<string | null>(null);
	let pageTitle = $derived(isEditMode ? 'Edit policy' : 'New insurance policy');

	let restoredDraft = false;
	const draftFields = () => ({
		company,
		selectedVehicleIds: [...selectedVehicleIds],
		notes,
		isActive,
		startDate,
		endDate,
		policyNumber,
		coverageDescription,
		deductibleAmount,
		coverageLimit,
		agentName,
		agentPhone,
		agentEmail,
		totalCost,
		premiumFrequency,
		monthlyCost,
		paymentAmount
	});
	if (untrack(() => !policyId)) {
		keepDraftOnBack({
			id: 'policy-form',
			capture: draftFields,
			saving: () => isSubmitting,
			restore: draft => {
				restoredDraft = true;
				({
					company,
					selectedVehicleIds,
					notes,
					isActive,
					startDate,
					endDate,
					policyNumber,
					coverageDescription,
					deductibleAmount,
					coverageLimit,
					agentName,
					agentPhone,
					agentEmail,
					totalCost,
					premiumFrequency,
					monthlyCost,
					paymentAmount
				} = draft);
			}
		});
	}

	const policyLoaded = untrack(() => !!policyId)
		? keepEditDraftOnBack({
				id: 'policy-edit-form',
				version: () => (policy ? `${policy.id}@${policy.updatedAt}` : null),
				capture: () => ({ company, selectedVehicleIds: [...selectedVehicleIds], notes, isActive }),
				apply: draft => ({ company, selectedVehicleIds, notes, isActive } = draft),
				saving: () => isSubmitting
			})
		: () => {};

	let destroyed = false;
	onDestroy(() => (destroyed = true));
	onMount(loadData);

	async function loadData() {
		isLoading = true;
		loadError = null;
		try {
			const vehicleRequest = vehicleApi.getVehicles();
			const policyRequest = Promise.allSettled([
				isEditMode && policyId ? insuranceApi.getPolicy(policyId) : null
			]);
			const loadedVehicles = await vehicleRequest;
			const [policyResult] = await policyRequest;
			if (destroyed) return;
			vehicles = loadedVehicles;
			if (policyResult.status === 'rejected') throw policyResult.reason;
			if (policyResult.value) {
				applyPolicy(policyResult.value);
				policyLoaded();
			} else if (restoredDraft) {
				const known = new Set(vehicles.map(v => v.id));
				selectedVehicleIds = selectedVehicleIds.filter(id => known.has(id));
			} else if (preselectedVehicleId) {
				selectedVehicleIds = [preselectedVehicleId];
			}
		} catch (err) {
			if (destroyed) return;
			if (import.meta.env.DEV) console.error('Failed to load data:', err);
			if (isEditMode && err instanceof ApiError && err.statusCode === 404) {
				appStore.showError('That policy no longer exists.');
				gotoDynamic(returnTo);
				return;
			}
			loadError = userFacingErrorMessage(err);
		} finally {
			isLoading = false;
		}
	}

	function applyPolicy(loaded: InsurancePolicy) {
		policy = loaded;
		company = loaded.company;
		selectedVehicleIds = [...loaded.vehicleIds];
		notes = loaded.notes ?? '';
		isActive = loaded.isActive;
	}

	function toggleVehicle(id: string) {
		if (selectedVehicleIds.includes(id)) {
			selectedVehicleIds = selectedVehicleIds.filter(v => v !== id);
		} else {
			selectedVehicleIds = [...selectedVehicleIds, id];
		}
		splitAllocations = resetSplitAllocations(splitMethod, selectedVehicleIds);
		errors.split = undefined;
	}

	function setSplitMethod(method: typeof splitMethod) {
		errors.split = undefined;
		splitMethod = method;
		splitAllocations = resetSplitAllocations(method, selectedVehicleIds);
	}

	function validate(): boolean {
		const newErrors: FormErrors = {};

		if (!company.trim()) {
			newErrors.company = 'Company name is required';
		}
		if (!isEditMode) {
			if (selectedVehicleIds.length === 0) {
				newErrors.vehicles = 'At least one vehicle is required';
			}
			if (!startDate) newErrors.startDate = 'Start date is required';
			if (!endDate) newErrors.endDate = 'End date is required';
			if (startDate && endDate && new Date(startDate) >= new Date(endDate)) {
				newErrors.endDate = 'End date must be after start date';
			}
			const deductible = enteredAmount(deductibleAmount);
			const limit = enteredAmount(coverageLimit);
			const cost = enteredAmount(totalCost);
			if (deductible !== undefined && deductible <= 0) {
				newErrors.deductibleAmount = 'Must be positive';
			}
			if (limit !== undefined && limit <= 0) {
				newErrors.coverageLimit = 'Must be positive';
			}
			if (cost !== undefined && cost < 0) {
				newErrors.totalCost = 'Must be non-negative';
			}
			const split = showSplitEditor
				? splitProblem(splitMethod, splitAllocations, premiumTotal, splitVehicles[0]?.ownerCurrency)
				: undefined;
			if (split) newErrors.split = split;
		}

		errors = newErrors;
		return Object.keys(newErrors).length === 0;
	}

	async function handleSubmit(event?: Event) {
		event?.preventDefault();
		if (demo) return;
		if (!validate()) {
			await focusFirstProblem(formEl);
			return;
		}

		isSubmitting = true;
		try {
			if (isEditMode && policy) {
				await insuranceApi.updatePolicy(policy.id, {
					company: company.trim(),
					// JSON drops undefined; send null to clear the notes.
					notes: notes.trim() || null,
					isActive
				});
				appStore.showSuccess('Policy updated successfully');
				gotoDynamic(returnTo);
			} else {
				const termData: Record<string, unknown> = {};
				const amount = (key: string, raw: string) => {
					const value = enteredAmount(raw);
					if (value !== undefined) termData[key] = value;
				};
				if (policyNumber.trim()) termData['policyNumber'] = policyNumber.trim();
				if (coverageDescription.trim())
					termData['coverageDescription'] = coverageDescription.trim();
				amount('deductibleAmount', deductibleAmount);
				amount('coverageLimit', coverageLimit);
				if (agentName.trim()) termData['agentName'] = agentName.trim();
				if (agentPhone.trim()) termData['agentPhone'] = agentPhone.trim();
				if (agentEmail.trim()) termData['agentEmail'] = agentEmail.trim();
				amount('totalCost', totalCost);
				amount('monthlyCost', monthlyCost);
				if (premiumFrequency) termData['premiumFrequency'] = premiumFrequency;
				amount('paymentAmount', paymentAmount);

				await insuranceApi.createPolicy({
					company: company.trim(),
					terms: [
						{
							startDate: dateOnlyToISO(startDate),
							endDate: dateOnlyToISO(endDate),
							...termData,
							vehicleCoverage: {
								vehicleIds: selectedVehicleIds
							},
							...(showSplitEditor && splitMethod !== 'even'
								? {
										splitConfig: buildSplitConfig(splitMethod, selectedVehicleIds, splitAllocations)
									}
								: {})
						} as CreateTermRequest
					],
					notes: notes.trim() || undefined,
					isActive
				});
				appStore.showSuccess('Policy created successfully');
				gotoDynamic(returnTo);
			}
		} catch (err) {
			appStore.showError(
				`Couldn't ${isEditMode ? 'update' : 'create'} the policy. ${userFacingErrorMessage(err)}`
			);
		} finally {
			isSubmitting = false;
		}
	}

	function confirmDelete() {
		if (demo) return;
		showDeleteConfirm = true;
	}

	async function handleDelete() {
		if (demo || !policy) return;
		isDeleting = true;
		try {
			await insuranceApi.deletePolicy(policy.id);
			appStore.showSuccess('Policy deleted successfully');
			const ownPage = resolve(paramRoutes.insurancePolicy, { id: policy.id });
			gotoDynamic(returnTo.split('?')[0] === ownPage ? resolve(routes.insurance) : returnTo);
		} catch (err) {
			appStore.showError(`Couldn't delete the policy. ${userFacingErrorMessage(err)}`);
		} finally {
			isDeleting = false;
			showDeleteConfirm = false;
		}
	}

	function handleBack() {
		gotoDynamic(returnTo);
	}

	let currentTerm = $derived(policy ? getCurrentTerm(policy.terms) : undefined);

	function editCurrentTerm() {
		if (!policy || !currentTerm) return;
		const edit = resolve(paramRoutes.insuranceTermEdit, { id: policy.id, termId: currentTerm.id });
		gotoDynamic(`${edit}?returnTo=${encodeURIComponent(returnTo)}`);
	}
</script>

{#snippet header()}
	<PageHeader
		title={pageTitle}
		description={isLoading || loadError
			? undefined
			: isEditMode
				? company || undefined
				: 'Add a new insurance policy with an initial term'}
	>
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
				class="space-y-6"
				role="status"
				aria-label={isEditMode ? 'Loading policy' : 'Loading vehicles'}
				data-testid="policy-form-loading"
			>
				<div class="grid grid-cols-1 gap-x-5 gap-y-6 md:grid-cols-2">
					{#each Array(4) as _, i (i)}
						<div class="space-y-2">
							<Skeleton class="h-4 w-24" />
							<Skeleton class="h-11 w-full" />
						</div>
					{/each}
				</div>
			</div>
		</div>
	{:else if loadError}
		<div class="space-y-8">
			{@render header()}
			<LoadErrorCard
				title={isEditMode ? "Couldn't load this policy" : "Couldn't load your vehicles"}
				message={loadError}
				onRetry={loadData}
			/>
		</div>
	{:else if !isEditMode && vehicles.length === 0}
		<div class="space-y-8">
			{@render header()}
			<NoVehiclesEmptyState
				description="Every policy covers a vehicle. Add one, then set up its policy here."
			/>
		</div>
	{:else}
		<div class="space-y-8">
			{@render header()}

			<form bind:this={formEl} onsubmit={handleSubmit} class="space-y-8">
				<Card variant="section">
					<CardHeader>
						<CardTitle level={2}>Policy information</CardTitle>
						<CardDescription>Basic details about the insurance policy</CardDescription>
					</CardHeader>
					<CardContent class="space-y-4">
						<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
							<div class="space-y-2">
								<Label for="company">Insurance company *</Label>
								<Input
									id="company"
									placeholder="e.g. State Farm, GEICO"
									bind:value={company}
									aria-invalid={!!errors.company}
									aria-describedby={errors.company ? 'company-error' : undefined}
									required
								/>
								{#if errors.company}
									<FormFieldError id="company-error">{errors.company}</FormFieldError>
								{/if}
							</div>

							<div class="flex min-h-10 items-center gap-2 md:pt-6">
								<Checkbox
									id="policy-active"
									checked={isActive}
									onCheckedChange={v => (isActive = v === true)}
								/>
								<Label for="policy-active">Active policy</Label>
							</div>
						</div>

						<div class="space-y-2">
							<Label for="notes">Notes (optional)</Label>
							<Textarea
								id="notes"
								placeholder="Optional notes about this policy"
								bind:value={notes}
								rows={2}
							/>
						</div>
					</CardContent>
				</Card>

				{#if isEditMode && currentTerm}
					<Card variant="section">
						<CardHeader>
							<CardTitle level={2}>Premium and vehicles</CardTitle>
							<CardDescription>
								The premium, covered vehicles and each vehicle's share are set on each term.
							</CardDescription>
						</CardHeader>
						<CardContent class="space-y-4">
							<Button
								type="button"
								variant="outline"
								size="lg"
								class="rounded-full"
								onclick={editCurrentTerm}
							>
								Edit current term
							</Button>
						</CardContent>
					</Card>
				{/if}

				{#if !isEditMode}
					<Card variant="section">
						<CardHeader>
							<CardTitle level={2}>Initial term</CardTitle>
							<CardDescription>
								Coverage period, vehicles, policy details, and costs for the first term
							</CardDescription>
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

							<div class="space-y-2">
								<Label>Covered vehicles *</Label>
								<div class="rounded-md border border-border-strong p-3 space-y-2">
									{#each vehicles as v (v.id)}
										<label class="flex min-h-10 items-center gap-2 cursor-pointer">
											<Checkbox
												checked={selectedVehicleIds.includes(v.id)}
												onCheckedChange={() => toggleVehicle(v.id)}
												aria-invalid={!!errors.vehicles}
												aria-describedby={errors.vehicles ? 'vehicles-error' : undefined}
											/>
											<span class="text-sm text-foreground">{getVehicleDisplayName(v)}</span>
										</label>
									{/each}
								</div>
								{#if errors.vehicles}
									<FormFieldError id="vehicles-error">{errors.vehicles}</FormFieldError>
								{/if}
							</div>

							<div class="space-y-4 border-t border-border pt-6">
								<h3 class="text-base font-semibold">Policy details</h3>
								<div class="grid grid-cols-1 md:grid-cols-2 gap-x-6 gap-y-4">
									<div class="space-y-2">
										<Label for="policy-number">Policy number (optional)</Label>
										<Input
											id="policy-number"
											placeholder="e.g. SF-12345"
											bind:value={policyNumber}
										/>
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
											aria-describedby={errors.deductibleAmount ? 'deductible-error' : undefined}
										/>
										{#if errors.deductibleAmount}
											<FormFieldError id="deductible-error">
												{errors.deductibleAmount}
											</FormFieldError>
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
											aria-describedby={errors.coverageLimit ? 'coverage-limit-error' : undefined}
										/>
										{#if errors.coverageLimit}
											<FormFieldError id="coverage-limit-error">
												{errors.coverageLimit}
											</FormFieldError>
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
							</div>

							<div class="space-y-4 border-t border-border pt-6">
								<h3 class="text-base font-semibold">Finance details</h3>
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
											aria-describedby={errors.totalCost ? 'total-cost-error' : undefined}
										/>
										{#if errors.totalCost}
											<FormFieldError id="total-cost-error">{errors.totalCost}</FormFieldError>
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
										/>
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
										/>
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
												<Select.Item value="Semi-Annual" label="Semi-Annual">
													Semi-Annual
												</Select.Item>
												<Select.Item value="Annual" label="Annual">Annual</Select.Item>
												<Select.Item value="One-Time" label="One-Time">One-Time</Select.Item>
											</Select.Content>
										</Select.Root>
									</div>
								</div>

								{#if showSplitEditor}
									{#await import('./PremiumSplitField.svelte')}
										<Skeleton class="h-56 w-full" />
									{:then { default: PremiumSplitField }}
										<PremiumSplitField
											vehicles={splitVehicles}
											{premiumTotal}
											fromMonthlyCost={(enteredAmount(totalCost) ?? 0) <= 0}
											{splitMethod}
											allocations={splitAllocations}
											error={errors.split}
											onMethodChange={setSplitMethod}
											onAllocationsChange={allocations => {
												splitAllocations = allocations;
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
								{:else if selectedVehicleIds.length >= 2}
									<p class="text-xs text-muted-foreground">
										Enter a total or monthly cost to split the premium between the covered vehicles.
									</p>
								{/if}
							</div>
						</CardContent>
					</Card>
				{/if}
			</form>

			<FormActionBar>
				{#if demo}
					<DemoSaveNote />
				{/if}
				{#if isEditMode}
					<Button
						type="button"
						variant="outline"
						size="lg"
						onclick={confirmDelete}
						disabled={isDeleting || isSubmitting}
						aria-disabled={demo || undefined}
						aria-describedby={demo ? DEMO_SAVE_NOTE_ID : undefined}
						class="rounded-full text-destructive"
					>
						<Trash class="size-4" aria-hidden="true" />
						<span class="max-sm:sr-only">Delete</span>
					</Button>
				{/if}
				<div class="ml-auto flex items-center gap-3">
					<Button
						type="button"
						variant="outline"
						size="lg"
						onclick={handleBack}
						disabled={isSubmitting || isDeleting}
						class="rounded-full"
					>
						Cancel
					</Button>
					<Button
						type="button"
						size="lg"
						onclick={handleSubmit}
						disabled={isSubmitting || isDeleting}
						aria-disabled={demo || undefined}
						aria-describedby={demo ? DEMO_SAVE_NOTE_ID : undefined}
						class="rounded-full"
					>
						{#if isSubmitting}
							<LoaderCircle class="size-4 animate-spin" />
							{isEditMode ? 'Updating…' : 'Creating…'}
						{:else}
							{isEditMode ? 'Update' : 'Create'} policy
						{/if}
					</Button>
				</div>
			</FormActionBar>
		</div>

		<AlertDialog bind:open={showDeleteConfirm}>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>Delete policy</AlertDialogTitle>
					<AlertDialogDescription>
						Are you sure you want to delete this insurance policy? This permanently removes the
						policy and everything under it — all terms, filed claims, and uploaded documents. This
						action cannot be undone.
					</AlertDialogDescription>
				</AlertDialogHeader>

				{#if policy}
					<Card class="py-0">
						<CardContent class="p-4">
							<div class="flex items-center gap-3">
								<Shield class="h-5 w-5 shrink-0 text-muted-foreground" aria-hidden="true" />
								<div>
									<p class="font-medium">{policy.company}</p>
									<p class="text-sm text-muted-foreground">
										{policy.vehicleIds.length} vehicle{policy.vehicleIds.length === 1 ? '' : 's'} covered
									</p>
								</div>
							</div>
						</CardContent>
					</Card>
				{/if}

				<AlertDialogFooter>
					<AlertDialogCancel disabled={isDeleting}>Cancel</AlertDialogCancel>
					<AlertDialogAction
						onclick={handleDelete}
						disabled={isDeleting}
						class="bg-destructive text-destructive-foreground hover:bg-destructive/90"
					>
						{#if isDeleting}
							<LoaderCircle class="h-4 w-4 animate-spin mr-2" />
							Deleting...
						{:else}
							<Trash class="h-4 w-4 mr-2" />
							Delete policy
						{/if}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	{/if}
</FormLayout>
