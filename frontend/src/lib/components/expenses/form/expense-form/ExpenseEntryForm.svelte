<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { onMount, tick } from 'svelte';
	import { focusFirstProblem, focusInView, focusLeftOn } from '#lib/utils/focus.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { dateOnlyToISO, formatDate, toDateInputValue } from '#lib/utils/formatters.ts';
	import { CreditCard, Info, Split } from '@lucide/svelte';
	import { Button } from '#lib/components/ui/button/index.ts';
	import { Label } from '#lib/components/ui/label/index.ts';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import DriverChip from '#lib/components/drivers/DriverChip.svelte';
	import { showsDriverChip } from '#lib/utils/driver-helpers.ts';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import type { LazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import type { ReceiptDraft } from '#lib/services/vlm-api.ts';
	import CategorySelector from '../CategorySelector.svelte';
	import FuelFieldsSection, { type EnergyMode } from '../FuelFieldsSection.svelte';
	import ReceiptScanButton from '../ReceiptScanButton.svelte';
	import { distanceSinceLast } from './mileage-efficiency';
	import { applyReceiptDraft } from './receipt-draft';
	import type { ExpenseFormState } from './expense-form-state.svelte';
	import { loadVehicleContext } from './expense-form-loaders';
	import { openExpenseForm, submitExpense } from './expense-form-actions';
	import { saveQueuedExpense } from './requeue-expense';
	import { GROUP_LOCKED } from './quick-classes';
	import VehicleSelectField from './VehicleSelectField.svelte';
	import MileageField from './MileageField.svelte';
	import ExpenseSaveRow from './ExpenseSaveRow.svelte';
	import ExpenseAmountField from './ExpenseAmountField.svelte';
	import ExpenseDetailsSection from './ExpenseDetailsSection.svelte';
	import ExpenseFormNotes from './ExpenseFormNotes.svelte';
	import ExpenseLocationField from './ExpenseLocationField.svelte';
	import ExpenseVehicleNotices from './ExpenseVehicleNotices.svelte';

	interface Props {
		form: ExpenseFormState;
		quickAdd: boolean;
		editGrid: boolean;
		mayEdit: boolean;
		demo: boolean;
		detailsOpen: boolean;
		detailsMounted: boolean;
		energyMode: EnergyMode;
		photosRetryFailed: boolean;
		amountInput: HTMLInputElement | null;
		isRetrying: boolean;
		retry: (_load: () => Promise<void>) => Promise<void>;
		notesFields: LazyChunk<typeof import('./ExpenseNotesFields.svelte')>;
		fuelTypeFields: LazyChunk<typeof import('../FuelTypeFields.svelte')>;
		photoPreview: LazyChunk<typeof import('../PendingPhotoPreview.svelte')>;
		splitPicker: LazyChunk<typeof import('./SplitVehiclePicker.svelte')>;
		locationChip: LazyChunk<typeof import('#lib/location/LocationChip.svelte')>;
		loadPhotoSection: () => Promise<typeof import('../ExpensePhotoSection.svelte')>;
		loadSplitBreakdown: () => Promise<typeof import('./ExpenseSplitBreakdown.svelte')>;
		onCancel: () => void;
	}

	let {
		form,
		quickAdd,
		editGrid,
		mayEdit,
		demo,
		detailsOpen = $bindable(),
		detailsMounted,
		energyMode = $bindable(),
		photosRetryFailed = $bindable(),
		amountInput = $bindable(),
		isRetrying,
		retry,
		notesFields,
		fuelTypeFields,
		photoPreview,
		splitPicker,
		locationChip,
		loadPhotoSection,
		loadSplitBreakdown,
		onCancel
	}: Props = $props();

	onMount(() => openExpenseForm(form));

	const showsOdometerCheckDeferred = $derived(
		form.historyCheckDeferred && form.showFuelFields && !form.vehicleError
	);
	let retryButton = $state<HTMLButtonElement | null>(null);
	let formEl = $state<HTMLFormElement | null>(null);
	let locating = $state(false);
	const waitsForLocation = $derived(form.isEditMode && locating);

	const showsSplit = $derived(form.canSplit && !form.isSplit);
	const sinceLast = $derived(distanceSinceLast(form.formData.mileage, form.previousFuelHint));
	const payerEntry = $derived(
		form.originalExpense
			? {
					vehicleId: form.originalExpense.vehicleId,
					driverId: form.originalExpense.paidByDriverId ?? null
				}
			: undefined
	);
	const showsPayer = $derived(!form.isSplit && !form.isLoading && !!form.formData.vehicleId);
	const dateLabel = $derived(
		form.formData.date === toDateInputValue(new Date())
			? m.expf_today()
			: form.formData.date
				? formatDate(dateOnlyToISO(form.formData.date))
				: undefined
	);
	const canScanReceipt = $derived(
		!form.isEditMode && !form.isSplit && !form.isInsuranceManaged && !form.queuedExpense
	);
	const vehicleError = $derived(form.touched['vehicleId'] ? form.errors['vehicleId'] : undefined);
	const dateError = $derived(form.touched['date'] ? form.errors['date'] : undefined);
	const detailFields = $derived([
		'description',
		'location',
		'tags',
		'fuelType',
		...(form.showFuelFields ? [] : ['mileage'])
	]);

	function handleAmountBlur() {
		const { amount } = form.formData;
		if ((amount != null && amount !== '') || form.touched['amount']) form.handleBlur('amount');
	}

	async function save() {
		if (demo || !mayEdit || waitsForLocation) return;
		await (form.queuedExpense ? saveQueuedExpense(form) : submitExpense(form));
		if (form.errors['vehicleDetails']) {
			focusInView(retryButton);
			return;
		}
		const failed = Object.keys(form.errors);
		if (!form.submitError && failed.length === 0) return;
		if (failed.some(field => detailFields.includes(field))) detailsOpen = true;
		await focusFirstProblem(formEl);
	}

	async function retryVehicleContext() {
		const origin = document.activeElement;
		await retry(() => loadVehicleContext(form));
		if (form.vehicleError) return;
		await tick();
		if (focusLeftOn(origin)) document.getElementById('vehicle')?.focus();
	}

	function handleReceiptDraft(draft: ReceiptDraft, image: File) {
		applyReceiptDraft(form, draft, image);
		detailsOpen = true;
		appStore.showSuccess(m.expf_receipt_scanned());
	}
</script>

{#snippet editPhotos()}
	{#if form.originalExpense}
		{#await loadPhotoSection() then { default: ExpensePhotoSection }}
			<ExpensePhotoSection entityType="expense" entityId={form.originalExpense.id} />
		{:catch}
			<p class="text-sm text-destructive" role="alert" data-testid="photo-section-load-error">
				{m.expf_edit_photos_failed()}
			</p>
		{/await}
	{/if}
{/snippet}

{#snippet mileageField()}
	<MileageField
		bind:value={form.formData.mileage}
		required={form.showFuelFields}
		error={form.touched['mileage'] ? form.errors['mileage'] : undefined}
		previousFuelMileage={form.previousFillLoading ? null : form.previousFuelHint}
		previousFuelDate={form.previousFuelHint ? form.lastFuelExpense?.date : undefined}
		formDate={form.formData.date || toDateInputValue(new Date())}
		noEarlierFill={form.showFuelFields && form.noEarlierFill && !form.previousFillLoading}
		distanceLabel={form.distLabel}
		vehicleType={form.vehicle?.vehicleType}
		quick={quickAdd && form.showFuelFields}
		describedBy={showsOdometerCheckDeferred ? 'odometer-check-deferred' : undefined}
		onInput={form.handleMileageChange}
		onBlur={() => form.handleBlur('mileage')}
	/>
{/snippet}

{#snippet vehicleField(field: boolean)}
	<VehicleSelectField
		vehicles={form.vehicles}
		value={form.formData.vehicleId}
		error={vehicleError}
		describedBy={form.showFuelSplitHint ? 'fuel-split-hint' : undefined}
		{field}
		onSelect={form.handleVehicleSelect}
	/>
{/snippet}

{#snippet splitButton()}
	<Button
		type="button"
		variant="ghost"
		class="h-10 shrink-0 rounded-full px-3"
		onclick={() => form.handleSplitToggle(true)}
		aria-label={m.expf_split_label()}
	>
		<Split class="h-4 w-4" aria-hidden="true" />
		{m.expf_split_button()}
	</Button>
{/snippet}

{#snippet dateField(className: string)}
	<DatePicker
		id="date"
		bind:value={() => form.formData.date, form.setDate}
		placeholder={m.expf_select_date()}
		label={dateLabel}
		disabled={form.isGroupEditMode}
		class={className}
		aria-invalid={!!dateError}
		aria-describedby={dateError ? 'date-error' : undefined}
	/>
{/snippet}

{#snippet driverChip()}
	{#if showsPayer}
		<DriverChip
			id="expense-paid-by"
			label={m.expf_paid_by()}
			vehicleId={form.formData.vehicleId}
			bind:value={form.paidByDriverId}
			sharing={showsDriverChip(form.vehicles.find(v => v.id === form.formData.vehicleId)) ?? false}
			entry={payerEntry}
		/>
	{/if}
{/snippet}

{#snippet categoryField(select: boolean)}
	<CategorySelector
		value={form.formData.category}
		disabledValues={form.isSplit && !form.isGroupEditMode ? ['fuel'] : []}
		error={form.errors['category']}
		touched={form.touched['category']}
		quick={quickAdd}
		{select}
		vehicleType={form.vehicle?.vehicleType}
		onSelect={form.selectCategory}
	/>
{/snippet}

{#snippet amountField()}
	<ExpenseAmountField
		bind:ref={amountInput}
		bind:amount={form.formData.amount}
		amountError={form.touched['amount'] ? form.errors['amount'] : undefined}
		quick={quickAdd}
		onAmountBlur={handleAmountBlur}
		currency={form.amountCurrency}
	/>
{/snippet}

<form
	bind:this={formEl}
	novalidate
	onsubmit={e => {
		e.preventDefault();
		save();
	}}
	class={quickAdd
		? 'space-y-4 sm:space-y-6'
		: form.isEditMode
			? 'space-y-5'
			: 'space-y-5 sm:rounded-lg sm:border sm:bg-card sm:p-6'}
>
	{#if !mayEdit}
		<p
			id="read-only-note"
			class="flex items-start gap-2 rounded-lg border bg-muted/50 p-4 text-sm text-foreground"
			data-testid="read-only-note"
		>
			<Info class="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
			{m.expf_read_only()}
		</p>
	{/if}
	<fieldset
		disabled={!mayEdit || (form.isEditMode && form.isSubmitting)}
		aria-describedby={mayEdit ? undefined : 'read-only-note'}
		class="min-w-0 {quickAdd ? 'space-y-4 sm:space-y-6' : 'space-y-5'} {mayEdit
			? ''
			: '[&_[role=combobox]:disabled]:opacity-100 [&_button[aria-haspopup]:disabled]:opacity-100 [&_[data-slot=tag-box]:has(input:disabled)]:opacity-100 [&_input:disabled]:opacity-100 [&_textarea:disabled]:opacity-100'}"
	>
		{#if quickAdd}
			{@render amountField()}
		{/if}
		<ExpenseFormNotes {form} {mayEdit} />

		{#if form.isSplit}
			{#await splitPicker.promise then { default: SplitVehiclePicker }}
				<SplitVehiclePicker
					vehicles={form.ownedVehicles}
					selectedVehicleIds={form.selectedVehicleIds}
					showRemove={!form.isEditMode}
					onToggle={form.handleSplitVehicleToggle}
					onRemoveSplit={() => form.handleSplitToggle(false)}
				/>
			{:catch}
				<LoadErrorCard
					compact
					data-testid="split-picker-load-error"
					title={m.expf_vehicle_picker_failed()}
					message={splitPicker.message}
					onRetry={splitPicker.retry}
				/>
			{/await}
		{/if}

		{#if editGrid}
			<div class="grid gap-x-3 gap-y-5 sm:grid-cols-2" data-testid="expense-edit-grid">
				{@render amountField()}
				<div class="min-w-0 space-y-2">
					<Label for="date">{m.expf_date_required()}</Label>
					{@render dateField('w-full')}
				</div>
				<fieldset disabled={form.isGroupEditMode} class="contents">
					{@render categoryField(true)}
				</fieldset>
				{#if !form.isSplit}
					<div class="min-w-0 space-y-2">
						{@render vehicleField(true)}
						{#if showsSplit}
							{@render splitButton()}
						{/if}
					</div>
				{/if}
			</div>
		{/if}
		<div class="space-y-2 empty:hidden {quickAdd ? '-mt-2' : ''}">
			{#if !editGrid}
				<div class="flex flex-wrap items-center gap-2" data-testid="expense-context-row">
					{#if !form.isSplit}
						{@render vehicleField(false)}
					{/if}
					<Label for="date" class="sr-only">{m.expf_date_required()}</Label>
					{@render dateField('h-10 w-auto rounded-full px-3.5')}
					{@render driverChip()}
				</div>
			{:else if showsPayer}
				<div class="flex empty:hidden">{@render driverChip()}</div>
			{/if}
			{#if vehicleError}
				<FormFieldError id="vehicleId-error">{vehicleError}</FormFieldError>
			{/if}
			{#if dateError}
				<FormFieldError id="date-error">{dateError}</FormFieldError>
			{/if}
			{#if !form.isSplit}
				<ExpenseVehicleNotices
					{form}
					{showsOdometerCheckDeferred}
					{isRetrying}
					bind:retryButton
					onRetry={retryVehicleContext}
				/>
			{/if}
		</div>

		{#if !quickAdd && !form.isEditMode}
			{@render amountField()}
		{/if}

		{#if form.isSplit && form.selectedVehicleIds.length >= 2 && form.parsedTotalAmount > 0}
			{#await loadSplitBreakdown() then { default: ExpenseSplitBreakdown }}
				<ExpenseSplitBreakdown
					vehicles={form.selectedVehicleIds.flatMap(
						id => form.vehicles.find(v => v.id === id) ?? []
					)}
					totalAmount={form.parsedTotalAmount}
					splitMethod={form.splitMethod}
					allocations={form.splitAllocations}
					onMethodChange={form.handleMethodChange}
					onAllocationsChange={form.handleAllocationsChange}
				/>
			{:catch}
				<p class="text-sm text-destructive" role="alert" data-testid="split-breakdown-load-error">
					{m.expf_split_breakdown_failed()}
				</p>
			{/await}
		{/if}

		<fieldset
			disabled={form.isGroupEditMode}
			class="min-w-0 space-y-5 empty:hidden {form.isGroupEditMode ? GROUP_LOCKED : ''}"
		>
			{#if !editGrid}
				{@render categoryField(false)}
				{#if showsSplit || canScanReceipt}
					<div class="-ml-3 flex flex-wrap items-center gap-2" data-testid="expense-tools-row">
						{#if showsSplit}
							{@render splitButton()}
						{/if}
						{#if canScanReceipt}
							<ReceiptScanButton onDraft={handleReceiptDraft} />
						{/if}
					</div>
				{/if}
			{/if}

			{#if form.isFinancingPayment}
				<div class="flex items-center gap-3 rounded-lg border bg-muted/50 p-4">
					<CreditCard class="h-4 w-4 text-chart-3" />
					<span class="text-sm font-medium leading-none text-foreground">
						{m.expf_financing_payment()}
					</span>
				</div>
			{/if}

			{#if form.showFuelFields && form.vehicle}
				<FuelFieldsSection
					trackFuel={form.vehicle.trackFuel}
					trackCharging={form.vehicle.trackCharging}
					bind:volume={form.formData.volume}
					bind:charge={form.formData.charge}
					bind:fuelType={form.formData.fuelType}
					bind:energyMode
					amount={form.formData.amount}
					volumeUnit={form.effectiveVolumeUnit}
					chargeUnit={form.effectiveChargeUnit}
					distanceUnit={form.effectiveDistanceUnit}
					calculatedMpg={form.calculatedMpg}
					calculatedEfficiency={form.calculatedEfficiency}
					showMpgCalculation={form.showMpgCalculation && !form.formData.missedFillup}
					errors={form.errors}
					touched={form.touched}
					onBlur={form.handleBlur}
					onMileageChange={form.updateEfficiency}
					quick={quickAdd}
					distanceSinceLast={sinceLast}
					currency={form.amountCurrency}
				>
					{#snippet odometer()}
						{#if form.asksForMileage}
							{@render mileageField()}
						{/if}
					{/snippet}
				</FuelFieldsSection>
			{:else if form.showFuelFields && form.asksForMileage}
				{@render mileageField()}
			{/if}
		</fieldset>

		<ExpenseLocationField {form} {demo} {locationChip} bind:locating />

		<ExpenseDetailsSection
			{form}
			{editGrid}
			{quickAdd}
			{energyMode}
			bind:open={detailsOpen}
			mounted={detailsMounted}
			{isRetrying}
			bind:photosRetryFailed
			{retry}
			{mileageField}
			{notesFields}
			{fuelTypeFields}
			{photoPreview}
		/>
	</fieldset>

	{#if form.isEditMode}
		{@render editPhotos()}
	{/if}

	{#if form.submitError}
		<FormFieldError
			id="submit-error"
			data-testid="submit-error"
			tabindex={-1}
			class="rounded-md bg-destructive/10 p-3"
		>
			{form.submitError}
		</FormFieldError>
	{/if}

	<ExpenseSaveRow
		isSubmitting={form.isSubmitting}
		{onCancel}
		quick={quickAdd}
		edit={form.isEditMode}
		disabled={form.isDeleting}
		saveBlocked={waitsForLocation}
		readOnly={!mayEdit}
	/>
</form>
