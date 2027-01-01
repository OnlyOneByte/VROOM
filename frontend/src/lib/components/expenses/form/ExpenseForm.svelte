<script lang="ts">
	import { m } from '#lib/paraglide/messages.js';
	import { onMount, tick, untrack } from 'svelte';
	import { resolve } from '$app/paths';
	import { routes } from '#lib/routes.ts';
	import { gotoDynamic, gotoWithQuery, preloadDynamic } from '#lib/utils/navigation.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { onlineStatus } from '#lib/stores/offline.svelte.ts';
	import { formatDateWith } from '#lib/utils/formatters.ts';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { LoaderCircle } from '@lucide/svelte';
	import NoVehiclesEmptyState from '#lib/components/common/NoVehiclesEmptyState.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { DEFAULT_CHARGING_FUEL_TYPE, type EnergyMode } from './FuelFieldsSection.svelte';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import {
		EXPENSE_CATEGORY_INFO,
		categoryShortLabel,
		type ExpenseCategory
	} from '#lib/constants/expense-categories.ts';
	import {
		ExpenseFormState,
		type ExpenseFormContext
	} from './expense-form/expense-form-state.svelte';
	import {
		applyPreselections,
		loadExpense,
		loadQueuedExpense,
		loadVehicleContext,
		loadVehicles,
		readExpense,
		readVehicles
	} from './expense-form/expense-form-loaders';
	import { deleteExpense } from './expense-form/expense-form-actions';
	import { keepExpenseDrafts } from './expense-form/expense-form-drafts.svelte';
	import { buildDuplicateQuery } from './expense-form/expense-navigation';
	import ExpenseFormHeader from './expense-form/ExpenseFormHeader.svelte';
	import ExpenseFormSkeleton from './expense-form/ExpenseFormSkeleton.svelte';
	import ExpenseEntryForm from './expense-form/ExpenseEntryForm.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import ExpenseFormSubtitle from './expense-form/ExpenseFormSubtitle.svelte';

	interface Props {
		expenseId?: string;
		returnTo?: string;
		preselectedVehicleId?: string | null;
		preselectedCategory?: string | null;
		preselectedFinancingId?: string | null;
		preselectedAmount?: string | null;
		preselectedDescription?: string | null;
		preselectedTags?: string | null;
		queuedExpenseId?: string | null;
	}

	let {
		expenseId,
		queuedExpenseId = null,
		returnTo = '/expenses',
		preselectedVehicleId = null,
		preselectedCategory = null,
		preselectedFinancingId = null,
		preselectedAmount = null,
		preselectedDescription = null,
		preselectedTags = null
	}: Props = $props();

	const ctx: ExpenseFormContext = {
		get expenseId() {
			return expenseId;
		},
		get returnTo() {
			return returnTo;
		}
	};

	const form = new ExpenseFormState(
		ctx,
		untrack(() => !!expenseId || !!queuedExpenseId)
	);

	const deleteDialog = lazyChunk(
		() => import('./expense-form/ExpenseDeleteDialog.svelte'),
		m.expf_delete_dialog_failed()
	);
	let deleteDialogLoaded = $state(false);
	const editActionsChunk = lazyChunk(
		() => import('./expense-form/ExpenseEditActions.svelte'),
		"Couldn't load duplicate and delete"
	);
	if (form.isEditMode) void editActionsChunk.promise;

	const drafts = keepExpenseDrafts(
		form,
		untrack(() => !!expenseId),
		untrack(() => !!queuedExpenseId)
	);

	let vehiclesLoaded = $state(false);
	let settingsError = $state<string | null>(null);
	const settingsMissing = $derived(settingsError !== null && !settingsStore.settings);

	async function readSettings(): Promise<unknown> {
		await settingsStore.load();
		return settingsStore.settings ? null : settingsStore.loadFailure;
	}

	async function reloadSettings() {
		const failure = await readSettings();
		if (failure) settingsError = userFacingErrorMessage(failure);
	}
	const needsVehicle = $derived(
		vehiclesLoaded && form.vehicles.length === 0 && !form.isEditMode && !form.queuedExpense
	);

	let previousVehicleId = $state('');
	let mounted = $state(false);
	$effect(() => {
		if (
			mounted &&
			form.formData.vehicleId &&
			form.formData.vehicleId !== previousVehicleId &&
			!form.vehiclesError
		) {
			previousVehicleId = form.formData.vehicleId;
			if (form.vehicle !== null || !form.isLoading) {
				if (
					(!form.isEditMode || form.vehicle !== null) &&
					form.formData.vehicleId !== form.queuedExpense?.vehicleId
				) {
					form.sourceType = null;
					form.sourceId = null;
				}
				untrack(() => loadVehicleContext(form));
			}
		}
	});

	onMount(() =>
		trackPendingSave(
			() =>
				form.isSubmitting &&
				(form.isEditMode || (form.isSplit && form.selectedVehicleIds.length >= 2))
		)
	);

	onMount(() => {
		const timer = setTimeout(() => preloadDynamic(returnTo));
		return () => clearTimeout(timer);
	});

	onMount(async () => {
		const settingsReady = settingsStore.settings ? null : readSettings();
		const vehiclesRead = readVehicles();
		const expenseRead = form.isEditMode && expenseId ? readExpense(form) : null;
		const settingsFailure = await settingsReady;
		if (settingsFailure instanceof ApiError)
			settingsError = userFacingErrorMessage(settingsFailure);
		await loadVehicles(form, vehiclesRead);
		vehiclesLoaded = true;

		if (expenseRead) {
			await loadExpense(form, expenseRead);
			drafts.applyEditDraft();
		} else if (queuedExpenseId) {
			await loadQueuedExpense(form, queuedExpenseId);
			form.isLoading = false;
		} else {
			applyPreselections(form, {
				vehicleId: preselectedVehicleId,
				category: preselectedCategory,
				amount: preselectedAmount,
				description: preselectedDescription,
				tags: preselectedTags
			});
			const draft = drafts.draft;
			if (draft) {
				const carStillThere = form.vehicles.some(v => v.id === draft.vehicleId);
				Object.assign(form.formData, {
					...draft,
					vehicleId: carStillThere ? draft.vehicleId : form.formData.vehicleId
				});
			}
		}

		const loadsContext = !!form.formData.vehicleId && !form.vehiclesError;
		if (loadsContext) previousVehicleId = form.formData.vehicleId;
		mounted = true;
		detailsOpen = !!form.queuedExpense || hasDetailValues();
		if (!form.isEditMode && !form.queuedExpense) {
			await tick();
			amountInput?.focus();
		}
		if (loadsContext) await loadVehicleContext(form);

		if (!form.isEditMode && preselectedFinancingId) {
			form.sourceType = 'financing';
			form.sourceId = preselectedFinancingId;
		}
	});

	let isRetrying = $state(false);
	let amountInput = $state<HTMLInputElement | null>(null);
	const notesFields = lazyChunk(
		() => import('./expense-form/ExpenseNotesFields.svelte'),
		m.expf_notes_failed()
	);
	void notesFields.promise;
	const fuelTypeFields = lazyChunk(
		() => import('./FuelTypeFields.svelte'),
		m.expf_fuel_type_failed()
	);
	void fuelTypeFields.promise;
	const splitPicker = lazyChunk(
		() => import('./expense-form/SplitVehiclePicker.svelte'),
		m.expf_vehicle_picker_failed()
	);
	const locationChip = lazyChunk(
		() => import('#lib/location/LocationChip.svelte'),
		m.expf_location_failed()
	);
	const photoPreview = lazyChunk(
		() => import('./PendingPhotoPreview.svelte'),
		m.expf_photos_failed()
	);
	if (!form.isEditMode) void photoPreview.promise;
	let energyMode = $state<EnergyMode>('fuel');
	let detailsOpen = $state(false);
	let detailsMounted = $state(false);
	$effect(() => {
		if (detailsOpen) detailsMounted = true;
	});

	const quickAdd = $derived(!form.queuedExpense && !form.isGroupEditMode);
	const editGrid = $derived(form.isEditMode && !quickAdd);
	let photoSection: Promise<typeof import('./ExpensePhotoSection.svelte')> | undefined;
	let insuranceView:
		Promise<typeof import('./expense-form/InsuranceManagedView.svelte')> | undefined;
	let splitBreakdown:
		Promise<typeof import('./expense-form/ExpenseSplitBreakdown.svelte')> | undefined;
	const loadPhotoSection = () => (photoSection ??= import('./ExpensePhotoSection.svelte'));
	const loadInsuranceView = () =>
		(insuranceView ??= import('./expense-form/InsuranceManagedView.svelte'));
	const loadSplitBreakdown = () =>
		(splitBreakdown ??= import('./expense-form/ExpenseSplitBreakdown.svelte'));
	const showsSubtitle = $derived(form.isEditMode || !!form.queuedExpense || !onlineStatus.current);

	function hasDetailValues(): boolean {
		const { description, location, tags, mileage, missedFillup, fuelType, chargerType } =
			form.formData;
		return (
			(form.showFuelFields &&
				((!!fuelType && fuelType !== DEFAULT_CHARGING_FUEL_TYPE) || !!chargerType)) ||
			!!description ||
			!!location ||
			tags.length > 0 ||
			missedFillup ||
			form.pendingFiles.length > 0 ||
			(!form.showFuelFields && !!mileage)
		);
	}

	const categoryLabel = $derived(
		form.formData.category in EXPENSE_CATEGORY_INFO
			? categoryShortLabel(form.formData.category as ExpenseCategory, form.vehicle?.vehicleType)
			: undefined
	);
	const editTitle = $derived(
		form.originalExpense?.description?.trim() ||
			categoryLabel ||
			(form.isGroupEditMode ? m.expf_split_expense() : m.expf_expense())
	);
	const plainTitle = $derived(
		form.isGroupEditMode
			? m.expf_edit_split()
			: form.isEditMode
				? m.expf_edit_expense()
				: form.queuedExpense
					? m.expf_edit_queued()
					: m.expf_new_expense()
	);
	const formTitle = $derived(form.isEditMode ? editTitle : plainTitle);
	const editDate = $derived(
		form.isEditMode && form.formData.date
			? formatDateWith(new Date(`${form.formData.date}T00:00`), { month: 'short', day: 'numeric' })
			: null
	);
	const backLabel = $derived(returnTo.startsWith('/expenses') ? m.exp_title() : undefined);

	const demo = $derived(authStore.user?.demo === true);
	const shownEntry = $derived(form.groupId ? form.groupLegs[0] : form.originalExpense);
	const mayDelete = $derived(shownEntry?.canDelete === true);
	const mayEdit = $derived(!form.isEditMode || demo || shownEntry?.canEdit === true);

	async function retry(load: () => Promise<void>) {
		if (isRetrying) return;
		isRetrying = true;
		try {
			await load();
		} finally {
			isRetrying = false;
		}
	}

	let photosRetryFailed = $state(false);

	async function reloadExpense() {
		await loadExpense(form);
		drafts.applyEditDraft();
		if (form.formData.vehicleId && !form.vehiclesError && !form.expenseError) {
			await loadVehicleContext(form);
		}
	}

	function handleBack() {
		gotoDynamic(returnTo);
	}

	function handleDuplicate() {
		gotoWithQuery(resolve(routes.expenseNew), buildDuplicateQuery(returnTo, form.formData));
	}

	function confirmDelete() {
		deleteDialog.open(() => {
			deleteDialogLoaded = true;
			form.showDeleteConfirm = true;
		});
	}

	const photoEntityIdForInsurance = $derived(
		form.groupId && form.originalExpense ? form.originalExpense.id : null
	);
</script>

{#snippet formSubtitle()}
	{#if form.queuedExpense}
		{m.expf_queued_subtitle()}
	{:else}
		<ExpenseFormSubtitle
			isEditMode={form.isEditMode}
			isGroupEditMode={form.isGroupEditMode}
			selectedVehicleIds={form.selectedVehicleIds}
			vehicles={form.vehicles}
			vehicle={form.vehicle}
		/>{#if editDate}<span>{` · ${editDate}`}</span>{/if}
	{/if}
{/snippet}

{#snippet editActions()}
	{#await editActionsChunk.promise then { default: ExpenseEditActions }}
		<ExpenseEditActions
			canDuplicate={form.canDuplicate && mayEdit}
			{mayDelete}
			busy={form.isSubmitting || form.isDeleting}
			{demo}
			onDuplicate={handleDuplicate}
			onDelete={confirmDelete}
		/>
	{:catch}{/await}
{/snippet}

{#snippet createHeader()}
	<ExpenseFormHeader
		title={quickAdd ? plainTitle : formTitle}
		onBack={handleBack}
		subtitle={showsSubtitle ? formSubtitle : undefined}
		quick={quickAdd}
		edit={form.isEditMode}
		{backLabel}
		actions={form.isEditMode ? editActions : undefined}
	/>
{/snippet}

<FormLayout>
	{#if form.isLoading}
		<div class="flex items-center justify-center py-12">
			<LoaderCircle class="h-8 w-8 animate-spin text-primary" />
		</div>
	{:else if !vehiclesLoaded}
		<ExpenseFormSkeleton quick={!queuedExpenseId} header={createHeader} />
	{:else if settingsMissing}
		<div class="space-y-6">
			<ExpenseFormHeader title={plainTitle} onBack={handleBack} />
			<LoadErrorCard
				data-testid="settings-load-error"
				title={m.expf_settings_failed()}
				message={settingsError ?? ''}
				onRetry={() => retry(reloadSettings)}
			/>
		</div>
	{:else if form.expenseError}
		<div class="space-y-6">
			<ExpenseFormHeader title={m.expf_edit_expense()} onBack={handleBack} />
			<LoadErrorCard
				data-testid="expense-load-error"
				title={form.expenseNeedsConnection
					? m.expf_needs_connection()
					: form.groupId
						? m.expf_load_split_failed()
						: m.expf_load_failed()}
				message={form.expenseError}
				onRetry={() => retry(reloadExpense)}
			/>
		</div>
	{:else if form.isInsuranceManaged}
		{#await loadInsuranceView()}
			<Skeleton class="h-64 w-full" />
		{:then { default: InsuranceManagedView }}
			<InsuranceManagedView
				category={form.formData.category}
				amount={form.formData.amount}
				currency={form.amountCurrency}
				date={form.formData.date}
				description={form.formData.description}
				tags={form.formData.tags}
				photoEntityId={photoEntityIdForInsurance}
				isDeleting={form.isDeleting}
				onBack={handleBack}
				onForceDelete={mayDelete ? confirmDelete : undefined}
			/>
		{:catch}
			<div class="space-y-6">
				<ExpenseFormHeader title={m.expf_edit_expense()} onBack={handleBack} />
				<LoadErrorCard
					data-testid="insurance-view-load-error"
					title={m.expf_insurance_failed()}
					message={m.expf_check_connection()}
					onRetry={() => location.reload()}
				/>
			</div>
		{/await}
	{:else if form.vehiclesError}
		<div class="space-y-6">
			<ExpenseFormHeader
				title={plainTitle}
				onBack={handleBack}
				subtitle={showsSubtitle ? formSubtitle : undefined}
			/>
			<LoadErrorCard
				data-testid="vehicles-load-error"
				title={m.expf_vehicles_failed()}
				message={form.vehiclesError}
				onRetry={() => retry(() => loadVehicles(form))}
			/>
		</div>
	{:else if needsVehicle}
		<div class="space-y-6">
			{@render createHeader()}
			<NoVehiclesEmptyState description={m.expf_no_vehicles_body()} />
		</div>
	{:else}
		<div
			class={quickAdd
				? 'mx-auto max-w-[34rem] space-y-2 sm:space-y-6'
				: form.isEditMode
					? 'max-w-[40rem] space-y-6'
					: 'space-y-6'}
		>
			{@render createHeader()}

			<ExpenseEntryForm
				{form}
				{quickAdd}
				{editGrid}
				{mayEdit}
				{demo}
				bind:detailsOpen
				{detailsMounted}
				bind:energyMode
				bind:photosRetryFailed
				bind:amountInput
				{isRetrying}
				{retry}
				{notesFields}
				{fuelTypeFields}
				{photoPreview}
				{splitPicker}
				{locationChip}
				{loadPhotoSection}
				{loadSplitBreakdown}
				onCancel={handleBack}
			/>
		</div>
	{/if}

	{#if deleteDialogLoaded}
		{#await deleteDialog.promise then { default: ExpenseDeleteDialog }}
			<ExpenseDeleteDialog
				bind:open={form.showDeleteConfirm}
				isInsuranceManaged={form.isInsuranceManaged}
				isGroupEditMode={form.isGroupEditMode}
				groupId={form.groupId}
				originalExpense={form.originalExpense}
				vehicle={form.vehicles.find(v => v.id === form.originalExpense?.vehicleId) ?? null}
				onConfirm={() => deleteExpense(form)}
			/>
		{:catch}{/await}
	{/if}
</FormLayout>
