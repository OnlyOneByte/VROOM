<script lang="ts">
	import { focusFirstProblem } from '#lib/utils/focus.ts';
	import { onDestroy, onMount, untrack } from 'svelte';
	import { goto, refreshAll } from '$app/navigation';
	import { keepDraftOnBack, keepEditDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
	import { resolve } from '$app/paths';
	import { routes, paramRoutes } from '#lib/routes.ts';
	import { appStore } from '#lib/stores/app.svelte.ts';
	import { trackPendingSave } from '#lib/utils/pending-saves.ts';
	import { settingsStore } from '#lib/stores/settings.svelte.ts';
	import { ArrowLeft, ChevronDown, Trash2, LoaderCircle, Fuel, Zap, Leaf } from '@lucide/svelte';
	import Button from '#lib/components/ui/button/button.svelte';
	import LoadErrorCard from '#lib/components/common/LoadErrorCard.svelte';
	import DatePicker from '#lib/components/common/date-picker.svelte';
	import Input from '#lib/components/ui/input/input.svelte';
	import MoneyInput from '#lib/components/common/MoneyInput.svelte';
	import Label from '#lib/components/ui/label/label.svelte';
	import { Checkbox } from '#lib/components/ui/checkbox/index.ts';
	import * as Select from '#lib/components/ui/select/index.ts';
	import * as Collapsible from '#lib/components/ui/collapsible/index.ts';
	import { FormFieldDescription, FormFieldError } from '#lib/components/ui/form-field/index.ts';
	import { Skeleton } from '#lib/components/ui/skeleton/index.ts';
	import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
	import FinancingFormSection from './FinancingFormSection.svelte';
	import CatalogCombobox from './CatalogCombobox.svelte';
	import {
		loadVehicleCatalog,
		makeSuggestions,
		modelSuggestions,
		textStillNames,
		type VehicleCatalog
	} from '#lib/utils/vehicle-catalog.ts';
	import { vehicleApi } from '#lib/services/vehicle-api.ts';
	import { getDistanceUnitLabel, getLongFormLabel } from '#lib/utils/units.ts';
	import {
		dateOnlyToISO,
		formatNumber,
		fromMinor,
		toDateInputValue,
		toMinor
	} from '#lib/utils/formatters.ts';
	import type {
		Vehicle,
		VehicleFinancing,
		VehicleKind,
		VehicleType,
		VehicleFormData,
		FinancingPaymentConfig,
		VehicleFormErrors,
		FinancingFormErrors,
		InterestMethod,
		DistanceUnit,
		VolumeUnit,
		ChargeUnit
	} from '#lib/types/index.ts';
	import {
		validateVehicleFields,
		validateFinancingFields,
		DETAIL_FIELDS,
		detailsHaveValues,
		trackingFor
	} from './vehicle-form-validation';
	import { VEHICLE_KINDS } from '#lib/types/vehicle.ts';
	import { VEHICLE_KIND_LABELS } from '#lib/utils/vehicle-kind.ts';
	import { maxVehicleYear } from '#lib/constants/limits.ts';
	import {
		annuityPayment,
		calculatePayoffDateFromStart,
		loanPayment,
		resolveCurrentOdometer
	} from '#lib/utils/financing-calculations.ts';
	import FormLayout from '#lib/components/common/form-layout.svelte';
	import FormActionBar from '#lib/components/common/form-action-bar.svelte';
	import DemoSaveNote, { DEMO_SAVE_NOTE_ID } from '#lib/components/common/demo-save-note.svelte';
	import { authStore } from '#lib/stores/auth.svelte.ts';
	import PageHeader from '#lib/components/common/page-header.svelte';
	import { lazyChunk } from '#lib/utils/lazy-chunk.svelte.ts';
	import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
	import { cachedReads, onlineStatus } from '#lib/stores/offline.svelte.ts';
	import type { VehicleChanges } from '#lib/utils/sync/vehicle-outbox.ts';
	import { saveOrQueue } from '#lib/utils/sync/may-queue.ts';

	interface Props {
		vehicleId?: string;
	}

	let { vehicleId }: Props = $props();

	const isEditMode = $derived(!!vehicleId);

	let isLoading = $state(untrack(() => !!vehicleId));
	let isSubmitting = $state(false);
	const demo = $derived(authStore.user?.demo === true);

	let isPayingOff = $state(false);

	onMount(() => trackPendingSave(() => isSubmitting || isPayingOff));

	const loadOutbox = () => import('#lib/utils/sync/vehicle-outbox.ts');
	let outbox: ReturnType<typeof loadOutbox> | undefined;
	if (untrack(() => vehicleId)) {
		onDestroy(cachedReads.show());
		onMount(() => {
			outbox = loadOutbox();
			outbox.catch(() => (outbox = undefined));
		});
	}
	const NEEDS_CONNECTION =
		'Changes to financing or units need a connection. Try again when online.';
	const DEVICE_FULL = "Couldn't save this on the device. Try again when you're online.";
	let savedFinancing = '';
	const financingNow = () => JSON.stringify([ownershipType, $state.snapshot(financingForm)]);
	let savedUnits = '';
	const unitsNow = () => JSON.stringify([distanceUnit, volumeUnit, chargeUnit]);
	const needsConnection = () => financingNow() !== savedFinancing || unitsNow() !== savedUnits;

	async function withQueuedEdit(loaded: Vehicle): Promise<Vehicle> {
		const owner = authStore.user?.id;
		if (!owner) return loaded;
		const rows = await (outbox ?? loadOutbox())
			.then(module => module.loadQueuedVehicleEdits(owner))
			.catch(() => []);
		const queued = rows.find(
			row => row.vehicleId === loaded.id && row.expectedUpdatedAt === loaded.updatedAt
		);
		if (!queued) return loaded;
		shownEdit = { owner, clientId: queued.clientId };
		return { ...loaded, ...queued.payload } as Vehicle;
	}

	let shownEdit: { owner: string; clientId: string } | undefined;
	function forgetShownEdit(): void {
		const edit = shownEdit;
		if (!edit) return;
		shownEdit = undefined;
		void (outbox ?? loadOutbox())
			.then(module => module.forgetQueuedVehicleEdit(edit.owner, edit.clientId))
			.catch(() => undefined);
	}
	let isDeleting = $state(false);
	let showDeleteConfirm = $state(false);
	let showPayoffConfirm = $state(false);
	let financingBeingEnded = $state<VehicleFinancing | null>(null);
	let showUnitChangeConfirm = $state(false);
	const dialogs = lazyChunk(
		() => import('./VehicleFormDialogs.svelte'),
		"Couldn't open the confirmation"
	);
	let dialogsMounted = $state(false);

	function openConfirm(show: () => void) {
		dialogs.open(() => {
			dialogsMounted = true;
			show();
		});
	}
	let vehicle = $state<Vehicle | null>(null);
	let todayReading = $state<number | null>(null);
	let loadError = $state<string | null>(null);

	let trackFuel = $state(true);
	let trackCharging = $state(false);

	let unitPrefsOpen = $state(false);
	let detailsOpen = $state(untrack(() => !!vehicleId));
	let detailsMounted = $state(false);
	$effect(() => {
		if (detailsOpen) detailsMounted = true;
	});
	let distanceUnit = $state<DistanceUnit>(settingsStore.unitPreferences.distanceUnit);
	let volumeUnit = $state<VolumeUnit>(settingsStore.unitPreferences.volumeUnit);
	let chargeUnit = $state<ChargeUnit>(settingsStore.unitPreferences.chargeUnit);
	let unitsTouched = $state(false);

	$effect(() => {
		if (isEditMode || unitsTouched) return;
		const prefs = settingsStore.unitPreferences;
		distanceUnit = prefs.distanceUnit;
		volumeUnit = prefs.volumeUnit;
		chargeUnit = prefs.chargeUnit;
	});

	let distanceLabel = $derived(getLongFormLabel(distanceUnit));
	let volumeLabel = $derived(getLongFormLabel(volumeUnit));
	let chargeLabel = $derived(getLongFormLabel(chargeUnit));

	let unitChangeDescription = $derived.by(() => {
		const saved = vehicle?.unitPreferences;
		if (!saved) return '';
		const changes = [
			['distance', saved.distanceUnit, distanceUnit],
			['fuel volume', saved.volumeUnit, volumeUnit],
			['charge', saved.chargeUnit, chargeUnit]
		] as const;
		const changed = changes.filter(([, from, to]) => from !== to);
		const summary = changed
			.map(
				([name, from, to]) => `${name} from ${getLongFormLabel(from)} to ${getLongFormLabel(to)}`
			)
			.join(' and ');
		const [, fromUnit, toUnit] = changed[0] ?? [];
		const inSentence = (unit: DistanceUnit | VolumeUnit | ChargeUnit) => {
			const label = getLongFormLabel(unit);
			return label.charAt(0).toLowerCase() + label.slice(1);
		};
		const example =
			fromUnit && toUnit
				? ` For example, a saved 100 ${inSentence(fromUnit)} would read 100 ${inSentence(toUnit)}.`
				: '';
		return `You're changing ${summary}. Readings already saved for this vehicle, such as its initial mileage, odometer entries, trips and fill-ups, are not converted: each number stays the same and is shown in the new units.${example} Only change units if they were set wrong.`;
	});

	function needsUnitChangeConfirmation(error: unknown): boolean {
		return error instanceof ApiError && error.details?.['requiresUnitChangeConfirmation'] === true;
	}

	let vehicleForm = $state<VehicleFormData>({
		make: '',
		model: '',
		year: new Date().getFullYear(),
		vehicleType: 'gas',
		vehicleKind: 'car',
		licensePlate: '',
		nickname: '',
		vin: '',
		initialMileage: undefined,
		purchasePrice: undefined,
		purchaseDate: ''
	});

	let catalog = $state<VehicleCatalog | null>(null);
	let catalogModelId = $state<string | null>(null);
	let catalogAnchor = { make: '', model: '' };

	let makeOptions = $derived(catalog ? makeSuggestions(catalog, vehicleForm.make) : []);
	let modelOptions = $derived(
		catalog ? modelSuggestions(catalog, vehicleForm.make, vehicleForm.model) : []
	);

	function ensureCatalog() {
		if (catalog) return;
		loadVehicleCatalog()
			.then(loaded => (catalog = loaded))
			.catch(() => undefined);
	}

	function setCatalogModel(id: string | null) {
		catalogModelId = id;
		catalogAnchor = { make: vehicleForm.make, model: vehicleForm.model };
	}

	$effect(() => {
		const { make, model } = vehicleForm;
		if (!catalogModelId) return;
		if (make === catalogAnchor.make && model === catalogAnchor.model) return;
		if (!untrack(() => catalog && textStillNames(catalog, catalogModelId!, make, model))) {
			catalogModelId = null;
		}
	});

	let headerDescription = $derived(
		!isEditMode
			? 'You can change any of this later.'
			: vehicleForm.make && vehicleForm.model
				? getVehicleDisplayName(vehicleForm)
				: undefined
	);

	function handleVehicleTypeChange(newType: string) {
		vehicleForm.vehicleType = newType as VehicleType;
		({ trackFuel, trackCharging } = trackingFor(newType as VehicleType));
	}

	let ownershipType = $state<'own' | 'lease' | 'finance'>('own');

	let financingForm = $state({
		financingType: 'loan' as 'loan' | 'lease' | 'own',
		provider: '',
		originalAmount: 0,
		apr: 0,
		termMonths: 60,
		startDate: undefined as string | undefined,
		paymentAmount: 0,
		frequency: 'monthly' as FinancingPaymentConfig['frequency'],
		dayOfMonth: 1,
		residualValue: undefined as number | undefined,
		mileageLimit: undefined as number | undefined,
		excessMileageFee: undefined as number | undefined,
		interestMethod: 'daily_simple' as InterestMethod,
		firstPaymentDate: undefined as string | undefined,
		lenderPayment: undefined as number | undefined
	});

	let errors = $state<VehicleFormErrors & FinancingFormErrors>({});

	const vehicleDraft = () => ({
		vehicle: $state.snapshot(vehicleForm),
		financing: $state.snapshot(financingForm),
		ownershipType,
		trackFuel,
		trackCharging,
		units: unitsTouched ? { distanceUnit, volumeUnit, chargeUnit } : null,
		catalogModelId
	});
	function applyVehicleDraft(draft: ReturnType<typeof vehicleDraft>) {
		vehicleForm = draft.vehicle;
		catalogModelId = draft.catalogModelId;
		catalogAnchor = { make: draft.vehicle.make, model: draft.vehicle.model };
		financingForm = draft.financing;
		ownershipType = draft.ownershipType;
		trackFuel = draft.trackFuel;
		trackCharging = draft.trackCharging;
		if (draft.units) {
			unitsTouched = true;
			({ distanceUnit, volumeUnit, chargeUnit } = draft.units);
		}
		if (draft.units || detailsHaveValues(draft.vehicle, draft)) detailsOpen = true;
	}
	const saving = () => isSubmitting;
	let vehicleLoaded = () => {};
	if (untrack(() => vehicleId)) {
		vehicleLoaded = keepEditDraftOnBack({
			id: 'vehicle-edit-form',
			version: () => vehicle && `${vehicle.updatedAt}@${vehicle.financing?.updatedAt}`,
			capture: vehicleDraft,
			apply: applyVehicleDraft,
			saving
		});
	} else {
		keepDraftOnBack({
			id: 'vehicle-form',
			capture: vehicleDraft,
			saving,
			restore: applyVehicleDraft
		});
	}

	let amortizationPreview = $state<{
		monthlyPayment: number;
		totalInterest: number;
		totalPayments: number;
		payoffDate: Date;
	} | null>(null);

	$effect(() => {
		if (isEditMode && vehicleId) {
			loadVehicle();
		}
	});

	async function loadTodayReading(id: string, initial: number | null) {
		let reading: number | null;
		try {
			const stats = await vehicleApi.getVehicleStats(id, '30d');
			reading = resolveCurrentOdometer(stats.currentOdometer, stats.currentMileage, initial);
		} catch {
			reading = null;
		}
		if (id === vehicleId) todayReading = reading;
	}

	let loadedDraft = '';
	const untouched = () => !isSubmitting && JSON.stringify(vehicleDraft()) === loadedDraft;

	let refreshes = 0;
	let syncedWhileLoading = false;

	async function refreshUntouched() {
		if (isLoading) syncedWhileLoading = true;
		if (isLoading || !vehicle || !untouched()) return;
		const run = ++refreshes;
		const id = vehicleId!;
		const loaded = await vehicleApi
			.getVehicle(id)
			.then(withQueuedEdit)
			.catch(() => null);
		const financing = loaded && (await vehicleApi.getFinancing(id).catch(() => undefined));
		if (!loaded || financing === undefined || run !== refreshes || !untouched()) return;
		vehicle = financing ? { ...loaded, financing } : loaded;
		populateForm();
		loadedDraft = JSON.stringify(vehicleDraft());
	}

	async function loadVehicle() {
		const run = ++refreshes;
		const id = vehicleId!;
		syncedWhileLoading = false;
		todayReading = null;
		isLoading = true;
		loadError = null;
		try {
			const loaded = await withQueuedEdit(await vehicleApi.getVehicle(id));
			if (run !== refreshes) return;
			void loadTodayReading(id, loaded.initialMileage ?? null);

			const financingData = await vehicleApi.getFinancing(id);
			if (run !== refreshes) return;
			vehicle = financingData ? { ...loaded, financing: financingData } : loaded;

			populateForm();
			loadedDraft = JSON.stringify(vehicleDraft());
			vehicleLoaded();
		} catch (error) {
			if (run !== refreshes) return;
			if (error instanceof ApiError && error.statusCode === 404) {
				appStore.addNotification({ type: 'error', message: 'That vehicle no longer exists.' });
				goto(resolve(routes.vehicles));
				return;
			}
			loadError = userFacingErrorMessage(error);
		} finally {
			if (run === refreshes) isLoading = false;
		}
		if (run === refreshes && syncedWhileLoading && !loadError) void refreshUntouched();
	}

	function populateForm() {
		if (!vehicle) return;

		vehicleForm = {
			make: vehicle.make,
			model: vehicle.model,
			year: vehicle.year,
			vehicleType: vehicle.vehicleType,
			vehicleKind: vehicle.vehicleKind ?? 'car',
			licensePlate: vehicle.licensePlate || '',
			nickname: vehicle.nickname || '',
			vin: vehicle.vin || '',
			initialMileage: vehicle.initialMileage,
			purchasePrice: vehicle.purchasePrice,
			purchaseDate: vehicle.purchaseDate ? toDateInputValue(vehicle.purchaseDate) : ''
		};
		setCatalogModel(vehicle.catalogModelId ?? null);

		trackFuel = vehicle.trackFuel;
		trackCharging = vehicle.trackCharging;

		if (vehicle.unitPreferences) {
			({ distanceUnit, volumeUnit, chargeUnit } = vehicle.unitPreferences);
			unitsTouched = true;
		}

		if (vehicle.financing?.isActive) {
			const type = vehicle.financing.financingType;
			ownershipType = type === 'loan' ? 'finance' : type;

			financingForm = {
				financingType: vehicle.financing.financingType,
				provider: vehicle.financing.provider,
				originalAmount: vehicle.financing.originalAmount,
				apr: vehicle.financing.apr || 0,
				termMonths: vehicle.financing.termMonths,
				startDate: toDateInputValue(vehicle.financing.startDate),
				paymentAmount: vehicle.financing.paymentAmount,
				frequency: vehicle.financing.paymentFrequency,
				dayOfMonth: vehicle.financing.paymentDayOfMonth || 1,
				residualValue: vehicle.financing.residualValue,
				mileageLimit: vehicle.financing.mileageLimit,
				excessMileageFee: vehicle.financing.excessMileageFee,
				interestMethod: vehicle.financing.interestMethod ?? 'monthly',
				firstPaymentDate: vehicle.financing.firstPaymentDate
					? toDateInputValue(vehicle.financing.firstPaymentDate)
					: undefined,
				lenderPayment: undefined
			};
		}
		savedFinancing = financingNow();
		savedUnits = unitsNow();
	}

	function validateVehicleForm(): boolean {
		errors = validateVehicleFields(vehicleForm, { requireMileage: !isEditMode });
		return Object.keys(errors).length === 0;
	}

	function validateFinancingForm(): boolean {
		if (ownershipType === 'own') return true;
		const financingErrors = validateFinancingFields(
			{ ...financingForm, paymentAmount: paymentToSave },
			ownershipType
		);
		errors = { ...errors, ...financingErrors };
		return Object.keys(financingErrors).length === 0;
	}

	function calculateAmortization() {
		if (
			ownershipType !== 'finance' ||
			financingForm.financingType !== 'loan' ||
			financingForm.originalAmount <= 0 ||
			!Number.isFinite(financingForm.apr) ||
			financingForm.apr < 0 ||
			financingForm.termMonths <= 0
		) {
			amortizationPreview = null;
			return;
		}

		const principal = financingForm.originalAmount;
		const numPayments = financingForm.termMonths;
		const { apr, interestMethod, startDate, firstPaymentDate } = financingForm;
		const monthlyPayment =
			interestMethod === 'daily_simple'
				? loanPayment({
						principal,
						apr,
						termMonths: numPayments,
						interestMethod,
						startDate,
						firstPaymentDate
					})
				: annuityPayment(principal, apr, numPayments);

		const totalPayments = monthlyPayment * numPayments;
		const totalInterest = totalPayments - principal;

		const fromFirstPayment = interestMethod === 'daily_simple' && !!startDate && !!firstPaymentDate;
		const payoffDate = fromFirstPayment
			? calculatePayoffDateFromStart(firstPaymentDate, numPayments - 1)
			: calculatePayoffDateFromStart(startDate, numPayments);

		amortizationPreview = {
			monthlyPayment: fromMinor(toMinor(monthlyPayment)),
			totalInterest: fromMinor(toMinor(totalInterest)),
			totalPayments: fromMinor(toMinor(totalPayments)),
			payoffDate
		};
	}

	$effect(() => {
		const amount = financingForm.originalAmount;
		const apr = financingForm.apr;
		const term = financingForm.termMonths;
		const ownership = ownershipType;
		const type = financingForm.financingType;

		void financingForm.startDate;
		void financingForm.interestMethod;
		void financingForm.firstPaymentDate;

		if (ownership === 'finance' && type === 'loan' && amount > 0 && apr >= 0 && term > 0) {
			calculateAmortization();
		} else {
			amortizationPreview = null;
		}
	});

	let loanTermsChanged = $derived.by(() => {
		const saved = vehicle?.financing;
		if (!isEditMode || !saved?.isActive) return true;
		return (
			saved.financingType !== financingForm.financingType ||
			saved.originalAmount !== Number(financingForm.originalAmount) ||
			(saved.apr ?? 0) !== Number(financingForm.apr) ||
			saved.termMonths !== Number(financingForm.termMonths) ||
			(saved.interestMethod ?? 'monthly') !== financingForm.interestMethod ||
			(financingForm.interestMethod === 'daily_simple' &&
				(toDateInputValue(saved.startDate) !== financingForm.startDate ||
					(saved.firstPaymentDate ? toDateInputValue(saved.firstPaymentDate) : undefined) !==
						financingForm.firstPaymentDate))
		);
	});

	let lenderPaymentSet = $derived(
		financingForm.financingType === 'loan' && Number(financingForm.lenderPayment) > 0
	);

	let activeFinancingToEnd = $derived(
		isEditMode && ownershipType === 'own' && vehicle?.financing?.isActive ? vehicle.financing : null
	);

	let payoffConfirmCopy = $derived.by(() => {
		const financing = financingBeingEnded;
		if (!financing) return { title: '', description: '', confirmLabel: '' };
		const lender = financing.provider ? ` with ${financing.provider}` : '';
		if (financing.financingType === 'lease') {
			return {
				title: 'End the lease?',
				description: `Switching to Own ends the lease${lender}. It will no longer show on the Finance tab. Lease payments you already logged stay in your expenses.`,
				confirmLabel: 'End lease'
			};
		}
		return {
			title: 'Mark the loan as paid off?',
			description: `Switching to Own marks the loan${lender} as paid off. It will no longer show on the Finance tab. Loan payments you already logged stay in your expenses.`,
			confirmLabel: 'Mark paid off'
		};
	});

	let paymentToSave = $derived(
		lenderPaymentSet
			? Number(financingForm.lenderPayment)
			: financingForm.financingType === 'loan' && amortizationPreview && loanTermsChanged
				? amortizationPreview.monthlyPayment
				: Number(financingForm.paymentAmount)
	);

	$effect(() => {
		financingForm.financingType = ownershipType === 'finance' ? 'loan' : ownershipType;
	});

	$effect(() => {
		const shownFieldErrors = Object.keys(errors).filter(key => key in vehicleForm);
		if (shownFieldErrors.length === 0) return;
		const stillInvalid = validateVehicleFields(vehicleForm, { requireMileage: !isEditMode });
		for (const key of shownFieldErrors) {
			if (!(key in stillInvalid)) delete errors[key as keyof typeof errors];
		}
	});

	let formEl = $state<HTMLFormElement | null>(null);

	async function handleSubmit(event: Event) {
		event.preventDefault();
		if (demo) return;
		if (!validateVehicleForm() || !validateFinancingForm()) {
			if (Object.keys(errors).some(field => (DETAIL_FIELDS as readonly string[]).includes(field)))
				detailsOpen = true;
			await focusFirstProblem(formEl);
			return;
		}
		if (isEditMode && !onlineStatus.current && needsConnection()) {
			appStore.addNotification({ type: 'error', message: NEEDS_CONNECTION });
			return;
		}
		if (activeFinancingToEnd) {
			financingBeingEnded = activeFinancingToEnd;
			openConfirm(() => (showPayoffConfirm = true));
			return;
		}
		await saveVehicle();
	}

	async function payOffAndSave() {
		const financing = financingBeingEnded;
		if (!financing) return;
		isPayingOff = true;
		try {
			const ended = await vehicleApi.payOffFinancing(financing.id);
			if (vehicle) vehicle.financing = ended;
		} catch (error) {
			isPayingOff = false;
			appStore.addNotification({
				type: 'error',
				message: `Couldn't mark the ${financing.financingType === 'lease' ? 'lease as ended' : 'loan as paid off'}. ${userFacingErrorMessage(error)}`
			});
			throw error;
		}
		try {
			await saveVehicle();
		} finally {
			isPayingOff = false;
		}
	}

	async function saveVehicle(confirmUnitChange = false) {
		isSubmitting = true;

		try {
			const base = {
				make: vehicleForm.make,
				model: vehicleForm.model,
				year: vehicleForm.year,
				vehicleType: vehicleForm.vehicleType,
				vehicleKind: vehicleForm.vehicleKind,
				catalogModelId,
				trackFuel,
				trackCharging,
				unitPreferences: {
					distanceUnit,
					volumeUnit,
					chargeUnit
				}
			};
			const plate = vehicleForm.licensePlate || undefined;
			const nick = vehicleForm.nickname || undefined;
			const vinVal = vehicleForm.vin ? vehicleForm.vin.toUpperCase() : undefined;
			const mileage = vehicleForm.initialMileage ?? undefined;
			const price = vehicleForm.purchasePrice ?? undefined;
			const pDate = vehicleForm.purchaseDate ? dateOnlyToISO(vehicleForm.purchaseDate) : undefined;

			let savedVehicle: Vehicle;
			if (isEditMode) {
				const { unitPreferences, ...fields } = base;
				// JSON drops undefined; send null to clear an emptied optional.
				const changes: VehicleChanges = {
					...fields,
					licensePlate: plate ?? null,
					nickname: nick ?? null,
					vin: vinVal ?? null,
					initialMileage: mileage ?? null,
					purchasePrice: price ?? null,
					purchaseDate: pDate ?? null
				};
				const saved = await saveOrQueue(
					() =>
						vehicleApi.updateVehicle(vehicleId!, {
							...changes,
							unitPreferences,
							...(confirmUnitChange ? { confirmUnitChange: true } : {})
						}),
					() => saveOnDevice(changes)
				);
				if (!saved) return;
				savedVehicle = saved;
			} else {
				savedVehicle = await vehicleApi.createVehicle({
					...base,
					licensePlate: plate,
					nickname: nick,
					vin: vinVal,
					initialMileage: mileage,
					purchasePrice: price,
					purchaseDate: pDate
				});
			}

			const finalVehicleId = isEditMode ? vehicleId! : savedVehicle.id;

			if (ownershipType !== 'own' && financingForm.provider.trim() && financingForm.startDate) {
				const financingData: Partial<
					Omit<VehicleFinancing, 'id' | 'vehicleId' | 'createdAt' | 'updatedAt'>
				> = {
					financingType: financingForm.financingType,
					provider: financingForm.provider,
					originalAmount: Number(financingForm.originalAmount),
					termMonths: Number(financingForm.termMonths),
					startDate: dateOnlyToISO(financingForm.startDate),
					paymentAmount: paymentToSave,
					paymentFrequency: financingForm.frequency,
					paymentDayOfMonth: Number(financingForm.dayOfMonth)
				};

				if (financingForm.financingType === 'loan') {
					financingData.apr = Number(financingForm.apr);
					if (financingForm.interestMethod === 'daily_simple' && financingForm.firstPaymentDate) {
						financingData.interestMethod = 'daily_simple';
						financingData.firstPaymentDate = dateOnlyToISO(financingForm.firstPaymentDate);
					}
				}

				if (financingForm.financingType === 'lease') {
					if (financingForm.residualValue != null) {
						financingData.residualValue = Number(financingForm.residualValue);
					}
					if (financingForm.mileageLimit != null) {
						financingData.mileageLimit = Number(financingForm.mileageLimit);
					}
					if (financingForm.excessMileageFee != null) {
						financingData.excessMileageFee = Number(financingForm.excessMileageFee);
					}
				}

				try {
					await vehicleApi.createFinancing(finalVehicleId, financingData);
				} catch (financingError) {
					appStore.addNotification({
						type: 'warning',
						message: `The vehicle was saved, but its financing couldn't be saved. ${userFacingErrorMessage(financingError)}`
					});
				}
			}

			if (isEditMode) {
				forgetShownEdit();
				appStore.updateVehicle(vehicleId!, savedVehicle);
				appStore.addNotification({
					type: 'success',
					message: 'Vehicle updated successfully!'
				});
				await refreshAll();
				goto(resolve(paramRoutes.vehicle, { id: vehicleId! }));
			} else {
				appStore.addVehicle(savedVehicle);
				appStore.addNotification({
					type: 'success',
					message: 'Vehicle added successfully!'
				});
				goto(resolve(paramRoutes.vehicle, { id: savedVehicle.id }));
			}
		} catch (error) {
			if (!confirmUnitChange && needsUnitChangeConfirmation(error)) {
				openConfirm(() => (showUnitChangeConfirm = true));
				return;
			}
			if (import.meta.env.DEV) console.error('Error submitting vehicle:', error);
			appStore.addNotification({
				type: 'error',
				message: `Couldn't ${isEditMode ? 'update' : 'add'} the vehicle. ${userFacingErrorMessage(error)}`
			});
		} finally {
			isSubmitting = false;
		}
	}

	async function saveOnDevice(payload: VehicleChanges): Promise<void> {
		if (needsConnection()) {
			appStore.addNotification({ type: 'error', message: NEEDS_CONNECTION });
			return;
		}
		const seen = vehicle;
		const queued =
			!!seen &&
			(await (outbox ?? loadOutbox())
				.then(outbox =>
					outbox.queueVehicleEdit(authStore.user?.id, {
						vehicleId: vehicleId!,
						name: getVehicleDisplayName(vehicleForm),
						expectedUpdatedAt: seen.updatedAt,
						seen,
						payload
					})
				)
				.catch(() => false));
		if (queued !== true) {
			appStore.addNotification({ type: 'error', message: queued || DEVICE_FULL });
			return;
		}
		goto(resolve(paramRoutes.vehicle, { id: vehicleId! }));
	}

	function confirmDelete() {
		openConfirm(() => (showDeleteConfirm = true));
	}

	async function handleDelete() {
		if (demo) return;
		isDeleting = true;

		try {
			await vehicleApi.deleteVehicle(vehicleId!);

			appStore.removeVehicle(vehicleId!);
			appStore.addNotification({
				type: 'success',
				message: 'Vehicle deleted successfully'
			});
			goto(resolve(routes.vehicles));
		} catch (error) {
			appStore.addNotification({
				type: 'error',
				message: `Couldn't delete the vehicle. ${userFacingErrorMessage(error)}`
			});
		} finally {
			isDeleting = false;
			showDeleteConfirm = false;
		}
	}

	function handleBack() {
		if (isEditMode) {
			goto(resolve(paramRoutes.vehicle, { id: vehicleId! }));
		} else {
			goto(resolve(routes.vehicles));
		}
	}

	const POWERTRAINS = [
		{ value: 'gas', label: 'Gas', icon: Fuel },
		{ value: 'electric', label: 'Electric', icon: Zap },
		{ value: 'hybrid', label: 'Hybrid', icon: Leaf }
	] as const;
</script>

<svelte:window onvehiclessynced={refreshUntouched} />

{#snippet header()}
	<PageHeader title={isEditMode ? 'Edit vehicle' : 'Add a vehicle'} description={headerDescription}>
		{#snippet back()}
			<Button
				variant="outline"
				size="icon-lg"
				class="shrink-0 rounded-full"
				aria-label={isEditMode ? 'Back to the vehicle' : 'Back to garage'}
				onclick={handleBack}
			>
				<ArrowLeft class="size-5" />
			</Button>
		{/snippet}
	</PageHeader>
{/snippet}

{#snippet optional(text: string)}
	{text} <span class="font-normal text-muted-foreground">(optional)</span>
{/snippet}

<FormLayout>
	{#if isLoading}
		<div class="space-y-8">
			{@render header()}
			<div
				class="space-y-6"
				role="status"
				aria-label="Loading vehicle"
				data-testid="vehicle-form-loading"
			>
				<span class="sr-only">Loading vehicle</span>
				<div class="grid grid-cols-1 gap-x-5 gap-y-6 md:grid-cols-2">
					{#each Array(6) as _, i (i)}
						<div class="space-y-2">
							<Skeleton class="h-4 w-24" />
							<Skeleton class="h-11 w-full" />
						</div>
					{/each}
				</div>
			</div>
			<div
				class="flex justify-end gap-3"
				aria-hidden="true"
				data-testid="vehicle-form-loading-actions"
			>
				<Skeleton class="h-11 w-24 rounded-full" />
				<Skeleton class="h-11 w-32 rounded-full" />
			</div>
		</div>
	{:else if loadError}
		<div class="space-y-8">
			{@render header()}
			<LoadErrorCard title="Couldn't load this vehicle" message={loadError} onRetry={loadVehicle} />
		</div>
	{:else}
		<div class="space-y-8">
			{@render header()}

			<form bind:this={formEl} onsubmit={handleSubmit} class="space-y-8">
				<section aria-label="Vehicle details" class="space-y-6">
					<div class="grid grid-cols-1 gap-x-5 gap-y-6 md:grid-cols-2">
						<CatalogCombobox
							id="make"
							label="Make *"
							placeholder="e.g., Toyota, Honda, Ford"
							bind:value={vehicleForm.make}
							suggestions={makeOptions}
							listLabel="Make suggestions"
							error={errors['make']}
							onFocus={ensureCatalog}
						/>

						<CatalogCombobox
							id="model"
							label="Model *"
							placeholder="e.g., Camry, Civic, F-150"
							bind:value={vehicleForm.model}
							suggestions={modelOptions}
							listLabel="Model suggestions"
							error={errors['model']}
							onFocus={ensureCatalog}
							onPick={entry => setCatalogModel(entry.id)}
						/>

						<div class="space-y-2">
							<Label for="year">Year *</Label>
							<Input
								id="year"
								type="number"
								inputmode="numeric"
								min="1900"
								max={maxVehicleYear()}
								bind:value={vehicleForm.year}
								aria-invalid={!!errors['year']}
								aria-describedby={errors['year'] ? 'year-error' : undefined}
								required
							/>
							{#if errors['year']}
								<FormFieldError id="year-error">{errors['year']}</FormFieldError>
							{/if}
						</div>

						<fieldset class="space-y-2">
							<legend class="mb-2 text-sm font-medium">Fuel *</legend>
							<div class="flex flex-wrap gap-2">
								{#each POWERTRAINS as option (option.value)}
									<label
										class="inline-flex h-10 cursor-pointer items-center gap-2 rounded-full border border-border-strong bg-surface px-4 text-sm font-semibold transition-colors has-checked:border-foreground has-checked:bg-foreground has-checked:text-background has-focus-visible:ring-[3px] has-focus-visible:ring-ring"
									>
										<input
											type="radio"
											name="vehicleType"
											class="sr-only"
											value={option.value}
											checked={vehicleForm.vehicleType === option.value}
											onchange={() => handleVehicleTypeChange(option.value)}
										/>
										<option.icon class="size-4" aria-hidden="true" />
										{option.label}
									</label>
								{/each}
							</div>
						</fieldset>

						<div class="space-y-2">
							<Label for="initialMileage">
								{#if isEditMode}
									{@render optional('Starting odometer')}
								{:else}
									Odometer today *
								{/if}
							</Label>
							<Input
								id="initialMileage"
								type="number"
								inputmode="numeric"
								min="0"
								placeholder={isEditMode ? 'Reading when you started' : 'Current odometer reading'}
								bind:value={vehicleForm.initialMileage}
								aria-invalid={!!errors['initialMileage']}
								aria-describedby={errors['initialMileage']
									? 'initialMileage-error'
									: 'initialMileage-hint'}
							/>
							{#if errors['initialMileage']}
								<FormFieldError id="initialMileage-error">
									{errors['initialMileage']}
								</FormFieldError>
							{:else}
								<FormFieldDescription id="initialMileage-hint">
									{#if isEditMode}
										Cost per {distanceUnit === 'kilometers' ? 'km' : 'mile'} counts from this reading.
										{#if todayReading !== null && todayReading !== (vehicle?.initialMileage ?? null)}
											Today it reads {formatNumber(todayReading, 0)}
											{getDistanceUnitLabel(distanceUnit, true)}; log new readings on the Odometer
											tab.
										{/if}
									{:else}
										Used as the starting point for cost per {distanceUnit === 'kilometers'
											? 'km'
											: 'mile'}.
									{/if}
								</FormFieldDescription>
							{/if}
						</div>
					</div>

					<Collapsible.Root bind:open={detailsOpen}>
						<Collapsible.Trigger
							class="flex min-h-12 w-full items-center justify-between gap-3 rounded-md border bg-background px-3 text-left text-sm font-medium outline-none transition-colors hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring"
						>
							<span class="shrink-0">More details</span>
							<span
								class="flex min-w-0 items-center gap-1 text-xs font-normal text-muted-foreground"
							>
								<span class="truncate">Kind, nickname, plate, VIN, purchase, units</span>
								<ChevronDown
									class="size-4 shrink-0 transition-transform {detailsOpen ? 'rotate-180' : ''}"
									aria-hidden="true"
								/>
							</span>
						</Collapsible.Trigger>
						<Collapsible.Content class="space-y-6 pt-6">
							{#if detailsOpen || detailsMounted}
								<div class="grid grid-cols-1 gap-x-5 gap-y-6 md:grid-cols-2">
									<div class="space-y-2">
										<Label for="vehicleKind">Kind</Label>
										<Select.Root
											type="single"
											value={vehicleForm.vehicleKind}
											onValueChange={kind => (vehicleForm.vehicleKind = kind as VehicleKind)}
										>
											<Select.Trigger id="vehicleKind" class="w-full">
												{VEHICLE_KIND_LABELS[vehicleForm.vehicleKind]}
											</Select.Trigger>
											<Select.Content>
												{#each VEHICLE_KINDS as kind (kind)}
													<Select.Item value={kind} label={VEHICLE_KIND_LABELS[kind]}>
														{VEHICLE_KIND_LABELS[kind]}
													</Select.Item>
												{/each}
											</Select.Content>
										</Select.Root>
									</div>

									<div class="space-y-2">
										<Label for="nickname">{@render optional('Nickname')}</Label>
										<Input
											id="nickname"
											type="text"
											placeholder="e.g., Daily Driver, Weekend Car"
											bind:value={vehicleForm.nickname}
											aria-invalid={!!errors['nickname']}
											aria-describedby={errors['nickname'] ? 'nickname-error' : undefined}
										/>
										{#if errors['nickname']}
											<FormFieldError id="nickname-error">{errors['nickname']}</FormFieldError>
										{/if}
									</div>

									<div class="space-y-2">
										<Label for="licensePlate">{@render optional('Plate')}</Label>
										<Input
											id="licensePlate"
											type="text"
											placeholder="e.g., ABC-1234"
											bind:value={vehicleForm.licensePlate}
											aria-invalid={!!errors['licensePlate']}
											aria-describedby={errors['licensePlate'] ? 'licensePlate-error' : undefined}
										/>
										{#if errors['licensePlate']}
											<FormFieldError id="licensePlate-error">
												{errors['licensePlate']}
											</FormFieldError>
										{/if}
									</div>

									<div class="space-y-2">
										<Label for="vin">{@render optional('VIN')}</Label>
										<Input
											id="vin"
											type="text"
											placeholder="e.g., 1HGBH41JXMN109186"
											bind:value={vehicleForm.vin}
											aria-invalid={!!errors['vin']}
											aria-describedby={errors['vin'] ? 'vin-error' : undefined}
										/>
										{#if errors['vin']}
											<FormFieldError id="vin-error">{errors['vin']}</FormFieldError>
										{/if}
									</div>

									<div class="space-y-2">
										<Label for="purchasePrice">{@render optional('Purchase price')}</Label>
										<MoneyInput
											id="purchasePrice"
											bind:value={vehicleForm.purchasePrice}
											aria-invalid={!!errors['purchasePrice']}
											aria-describedby={errors['purchasePrice'] ? 'purchasePrice-error' : undefined}
										/>
										{#if errors['purchasePrice']}
											<FormFieldError id="purchasePrice-error">
												{errors['purchasePrice']}
											</FormFieldError>
										{/if}
									</div>

									<div class="space-y-2">
										<Label for="purchaseDate">{@render optional('Purchase date')}</Label>
										<DatePicker
											id="purchaseDate"
											bind:value={vehicleForm.purchaseDate}
											placeholder="Select purchase date"
											aria-invalid={!!errors['purchaseDate']}
											aria-describedby={errors['purchaseDate'] ? 'purchaseDate-error' : undefined}
										/>
										{#if errors['purchaseDate']}
											<FormFieldError id="purchaseDate-error">
												{errors['purchaseDate']}
											</FormFieldError>
										{/if}
									</div>
								</div>

								<fieldset class="space-y-2">
									<legend class="mb-2 text-sm font-medium">Track</legend>
									<div class="flex flex-wrap items-center gap-x-6">
										<label
											for="trackFuel"
											class="flex min-h-10 cursor-pointer items-center gap-2 text-sm"
										>
											<Checkbox id="trackFuel" bind:checked={trackFuel} />
											Fuel fill-ups
										</label>
										<label
											for="trackCharging"
											class="flex min-h-10 cursor-pointer items-center gap-2 text-sm"
										>
											<Checkbox id="trackCharging" bind:checked={trackCharging} />
											Charging
										</label>
									</div>
								</fieldset>

								<Collapsible.Root bind:open={unitPrefsOpen} class="border-t border-border pt-6">
									<div class="flex items-center justify-between gap-3">
										<div>
											<h2 class="font-semibold">Units</h2>
											<p class="text-sm text-muted-foreground">
												{distanceLabel} · {volumeLabel} · {chargeLabel}
											</p>
										</div>
										<Collapsible.Trigger
											class="h-10 shrink-0 rounded-full border border-border-strong px-4 text-sm font-semibold outline-none hover:bg-muted focus-visible:ring-[3px] focus-visible:ring-ring"
										>
											{#if unitPrefsOpen}Done{:else}Change<span class="sr-only"> units</span>{/if}
										</Collapsible.Trigger>
									</div>
									<Collapsible.Content>
										<div class="mt-6 grid grid-cols-1 gap-x-5 gap-y-6 md:grid-cols-3">
											<div class="space-y-2">
												<Label for="distanceUnit">Distance</Label>
												<Select.Root
													type="single"
													value={distanceUnit}
													onValueChange={v => {
														if (v) {
															distanceUnit = v as DistanceUnit;
															unitsTouched = true;
														}
													}}
												>
													<Select.Trigger id="distanceUnit" class="w-full">
														{distanceLabel}
													</Select.Trigger>
													<Select.Content>
														<Select.Item value="miles" label="Miles">Miles</Select.Item>
														<Select.Item value="kilometers" label="Kilometers">
															Kilometers
														</Select.Item>
													</Select.Content>
												</Select.Root>
											</div>

											<div class="space-y-2">
												<Label for="volumeUnit">Fuel volume</Label>
												<Select.Root
													type="single"
													value={volumeUnit}
													onValueChange={v => {
														if (v) {
															volumeUnit = v as VolumeUnit;
															unitsTouched = true;
														}
													}}
												>
													<Select.Trigger id="volumeUnit" class="w-full">
														{volumeLabel}
													</Select.Trigger>
													<Select.Content>
														<Select.Item value="gallons_us" label="Gallons (US)">
															Gallons (US)
														</Select.Item>
														<Select.Item value="gallons_uk" label="Gallons (UK)">
															Gallons (UK)
														</Select.Item>
														<Select.Item value="liters" label="Liters">Liters</Select.Item>
													</Select.Content>
												</Select.Root>
											</div>

											<div class="space-y-2">
												<Label for="chargeUnit">Charge</Label>
												<Select.Root
													type="single"
													value={chargeUnit}
													onValueChange={v => {
														if (v) {
															chargeUnit = v as ChargeUnit;
															unitsTouched = true;
														}
													}}
												>
													<Select.Trigger id="chargeUnit" class="w-full">
														{chargeLabel}
													</Select.Trigger>
													<Select.Content>
														<Select.Item value="kwh" label="kWh">kWh</Select.Item>
													</Select.Content>
												</Select.Root>
											</div>
										</div>
									</Collapsible.Content>
								</Collapsible.Root>
							{/if}
						</Collapsible.Content>
					</Collapsible.Root>
				</section>

				<FinancingFormSection
					bind:ownershipType
					bind:financingForm
					{errors}
					{isEditMode}
					{vehicle}
					{distanceUnit}
					amortizationPreview={loanTermsChanged ? amortizationPreview : null}
				/>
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
						disabled={demo || isDeleting || isSubmitting}
						class="rounded-full text-destructive"
					>
						<Trash2 class="size-4" aria-hidden="true" />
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
							Saving…
						{:else}
							{isEditMode ? 'Save changes' : 'Save vehicle'}
						{/if}
					</Button>
				</div>
			</FormActionBar>
		</div>

		{#if dialogsMounted}
			{#await dialogs.promise then { default: VehicleFormDialogs }}
				<VehicleFormDialogs
					{vehicle}
					{isDeleting}
					bind:showDeleteConfirm
					bind:showPayoffConfirm
					bind:showUnitChangeConfirm
					{payoffConfirmCopy}
					{unitChangeDescription}
					onDelete={handleDelete}
					onPayOff={payOffAndSave}
					onChangeUnits={() => saveVehicle(true)}
				/>
			{:catch}{/await}
		{/if}
	{/if}
</FormLayout>
