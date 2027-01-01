import { expenseApi } from '#lib/services/expense-api.ts';
import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { logsExpensesOn } from '#lib/utils/vehicle-rules.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { gotoDynamic } from '#lib/utils/navigation.ts';
import { offlineExpenseQueue, onlineStatus } from '#lib/stores/offline.svelte.ts';
import { findParkedExpense, refreshOfflineQueue } from '#lib/utils/sync/expense-outbox.ts';
import {
	cacheVehicleHistory,
	currentOfflineQueueOwner,
	loadCachedVehicleHistory,
	loadCachedVehicles
} from '#lib/utils/offline-owner.ts';
import { loadPendingPhotos } from '#lib/utils/sync/outbox-photos.ts';
import type { Expense, Vehicle } from '#lib/types/index.ts';
import {
	ApiError,
	logLoadFailure,
	toError,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';
import { padAmountInput, toDateInputValue } from '#lib/utils/formatters.ts';
import { m } from '#lib/paraglide/messages.js';
import { HISTORY_LIMIT } from '../expense-form-validation';
import { parsePreselectedTags } from './expense-navigation';
import { pointFrom } from './expense-form-data';
import { splitStateFromGroup } from './split-config';
import { readQuickAddMemory } from './quick-add-memory';
import type { ExpenseFormState } from './expense-form-state.svelte';
import { shownExpense } from '#lib/utils/pending-edits.svelte.ts';
import {
	isQueuedForDelete,
	rememberSeenExpenses,
	seenAccount,
	seenExpense,
	withQueuedEdit
} from '#lib/utils/sync/queued-changes.ts';

interface PreselectedValues {
	vehicleId: string | null;
	category: string | null;
	amount: string | null;
	description: string | null;
	tags: string | null;
}

function ownerCurrency(state: ExpenseFormState, vehicleId: string): string | undefined {
	return state.vehicles.find(v => v.id === vehicleId)?.ownerCurrency;
}

function revealExpenseVehicle(state: ExpenseFormState, vehicleId: string): void {
	if (state.vehicles.some(v => v.id === vehicleId)) return;
	const hidden = state.readOnlyVehicles.find(v => v.id === vehicleId);
	if (hidden) state.vehicles = [...state.vehicles, hidden];
}

function useVehicles(state: ExpenseFormState, all: Vehicle[]): void {
	const vehicles = all.filter(logsExpensesOn);
	state.readOnlyVehicles = all.filter(v => !logsExpensesOn(v));
	state.vehicles = vehicles;
	state.vehiclesError = null;
	for (const id of [state.formData.vehicleId, ...state.selectedVehicleIds]) {
		if (id) revealExpenseVehicle(state, id);
	}
	if (!state.isEditMode && vehicles.length > 0 && !state.formData.vehicleId) {
		const lastUsedId = readQuickAddMemory().vehicleId;
		const vehicle = vehicles.find(v => v.id === lastUsedId) ?? vehicles[0];
		if (vehicle) state.formData.vehicleId = vehicle.id;
	}
}

type Settled<T> = { value: T } | { error: unknown; offline: boolean };
type Read<T> = Promise<Settled<T>>;

function settle<T>(request: Promise<T>): Read<T> {
	return request.then(
		value => ({ value }),
		(error: unknown) => ({ error, offline: !onlineStatus.current })
	);
}

async function stillCurrent<T>(read: Read<T>, again: () => Read<T>): Read<T> {
	const result = await read;
	const reconnected = 'error' in result && result.offline && onlineStatus.current;
	return reconnected ? again() : result;
}

export type VehiclesRead = Read<Vehicle[]>;

export function readVehicles(): VehiclesRead {
	return settle(vehicleApi.getVehicles({ includeShared: true }));
}

export async function loadVehicles(
	state: ExpenseFormState,
	read: VehiclesRead = readVehicles()
): Promise<void> {
	try {
		const result = await stillCurrent(read, readVehicles);
		if ('error' in result) throw result.error;
		useVehicles(state, result.value);
	} catch (error) {
		const cached = loadCachedVehicles();
		if (!onlineStatus.current && cached.some(logsExpensesOn)) {
			useVehicles(state, cached);
			return;
		}
		state.vehiclesError = userFacingErrorMessage(error);
		logLoadFailure(error, "Couldn't load your vehicles");
	}
}

export async function loadQueuedExpense(state: ExpenseFormState, id: string): Promise<void> {
	await refreshOfflineQueue();
	const queued = findParkedExpense(id);
	if (!queued) {
		appStore.addNotification({
			type: 'error',
			message: m.expf_entry_not_waiting()
		});
		gotoDynamic(state.ctx.returnTo);
		return;
	}
	state.queuedExpense = queued;
	state.formData.vehicleId = queued.vehicleId;
	state.formData.tags = queued.tags ?? [];
	state.formData.category = queued.category;
	state.formData.amount = padAmountInput(queued.amount, ownerCurrency(state, queued.vehicleId));
	state.formData.date = toDateInputValue(queued.date);
	state.formData.mileage = queued.mileage?.toString() ?? '';
	state.formData.volume = queued.volume?.toString() ?? '';
	state.formData.charge = queued.charge?.toString() ?? '';
	state.formData.fuelType = queued.fuelType ?? '';
	state.formData.chargerType = queued.chargerType ?? '';
	state.formData.description = queued.description ?? '';
	state.formData.location = queued.location ?? '';
	state.formData.point = pointFrom(queued);
	state.formData.pointPrecision = queued.locPrecision ?? null;
	state.formData.pointEdited = state.formData.point !== null;
	state.formData.missedFillup = queued.missedFillup ?? false;
	state.sourceType = queued.sourceType ?? null;
	state.sourceId = queued.sourceId ?? null;
	if (queued.clientId) await loadQueuedPhotos(state, queued.clientId);
}

export async function loadQueuedPhotos(state: ExpenseFormState, clientId: string): Promise<void> {
	try {
		state.pendingFiles = await loadPendingPhotos(clientId);
		state.queuedPhotosUnreadable = false;
	} catch {
		state.queuedPhotosUnreadable = true;
	}
}

export function applyPreselections(state: ExpenseFormState, values: PreselectedValues): void {
	if (values.vehicleId) state.formData.vehicleId = values.vehicleId;
	if (values.category) state.formData.category = values.category;
	if (values.amount) state.formData.amount = values.amount;
	if (values.description) state.formData.description = values.description;
	if (values.tags) state.formData.tags = parsePreselectedTags(values.tags);
	if (!values.category) state.applyRememberedCategory();
}

type RecordLabel = 'expense' | 'split expense';

function leaveGoneRecord(state: ExpenseFormState, label: RecordLabel): void {
	const message = label === 'expense' ? m.expf_gone_expense() : m.expf_gone_split();
	appStore.addNotification({ type: 'error', message });
	gotoDynamic(state.ctx.returnTo);
}

export const offlineExpenseMessage = (): string => m.expf_offline_expense();

function reportExpenseLoadFailure(
	state: ExpenseFormState,
	error: unknown,
	label: RecordLabel
): void {
	if (error instanceof ApiError && error.statusCode === 404) {
		leaveGoneRecord(state, label);
		return;
	}
	state.expenseNeedsConnection = !onlineStatus.current;
	state.expenseError = state.expenseNeedsConnection
		? offlineExpenseMessage()
		: userFacingErrorMessage(error);
	logLoadFailure(error, `Couldn't load this ${label}`);
}

export type ExpenseRead = Read<Expense>;

export function readExpense(state: ExpenseFormState): ExpenseRead {
	const requestedFor = seenAccount();
	return settle(
		expenseApi.getExpense(state.ctx.expenseId!).then(fetched => {
			rememberSeenExpenses([fetched], requestedFor);
			return fetched;
		})
	);
}

function expenseFrom(state: ExpenseFormState, result: Settled<Expense>): Expense {
	if ('value' in result) return result.value;
	const seen = onlineStatus.current ? undefined : seenExpense(state.ctx.expenseId!);
	if (!seen) throw result.error;
	return seen;
}

export async function loadExpense(
	state: ExpenseFormState,
	read: ExpenseRead = readExpense(state)
): Promise<void> {
	state.isLoading = true;
	state.expenseError = null;
	try {
		const loaded = expenseFrom(state, await stillCurrent(read, () => readExpense(state)));
		const expense = loaded && !isQueuedForDelete(loaded) && withQueuedEdit(shownExpense(loaded));
		if (!expense) {
			leaveGoneRecord(state, 'expense');
			return;
		}

		state.originalExpense = expense;
		if (expense.sourceType === 'financing' && expense.sourceId) {
			state.sourceType = expense.sourceType;
			state.sourceId = expense.sourceId;
		}

		if (expense.groupId) {
			state.groupId = expense.groupId;
			try {
				const splitGroup = await expenseApi.getSplitExpense(expense.groupId);
				const first = splitGroup.siblings[0];
				if (!first) {
					leaveGoneRecord(state, 'split expense');
					return;
				}
				state.groupLegs = splitGroup.siblings;
				for (const leg of splitGroup.siblings) revealExpenseVehicle(state, leg.vehicleId);

				const isInsurance = first.tags?.includes('insurance') ?? false;
				if (isInsurance) {
					state.isInsuranceManaged = true;
					state.formData.category = first.category;
					state.formData.amount = padAmountInput(
						splitGroup.groupTotal,
						ownerCurrency(state, first.vehicleId)
					);
					state.formData.tags = first.tags || [];
					state.formData.date = toDateInputValue(first.date);
					state.formData.description = first.description || '';
					state.isLoading = false;
					return;
				}

				state.isGroupEditMode = true;
				state.formData.category = first.category;
				state.formData.amount = padAmountInput(
					splitGroup.groupTotal,
					ownerCurrency(state, first.vehicleId)
				);
				state.formData.tags = first.tags || [];
				state.formData.date = toDateInputValue(first.date);
				state.formData.description = first.description || '';

				state.isSplit = true;
				state.applySplitState(
					splitStateFromGroup(splitGroup.splitMethod, splitGroup.groupTotal, splitGroup.siblings)
				);
			} catch (err) {
				reportExpenseLoadFailure(state, err, 'split expense');
				return;
			}
			state.isLoading = false;
			return;
		}

		revealExpenseVehicle(state, expense.vehicleId);
		state.formData.vehicleId = expense.vehicleId;
		state.formData.tags = expense.tags || [];
		state.formData.category = expense.category;
		state.formData.amount = padAmountInput(expense.amount, ownerCurrency(state, expense.vehicleId));
		state.formData.date = toDateInputValue(expense.date);
		state.formData.mileage = expense.mileage?.toString() ?? '';
		state.formData.volume = expense.volume?.toString() ?? '';
		state.formData.charge = expense.charge?.toString() ?? '';
		state.formData.fuelType = expense.fuelType || '';
		state.formData.chargerType = expense.chargerType ?? '';
		state.formData.description = expense.description || '';
		state.formData.location = expense.location || '';
		state.formData.point = pointFrom(expense);
		state.formData.pointPrecision = expense.locPrecision ?? null;
		state.formData.pointEdited = false;
		state.formData.missedFillup = expense.missedFillup ?? false;
		state.paidByDriverId = expense.paidByDriverId ?? null;
	} catch (error) {
		reportExpenseLoadFailure(state, error, 'expense');
	} finally {
		state.isLoading = false;
	}
}

export async function loadVehicle(state: ExpenseFormState): Promise<Error | null> {
	const isCurrent = state.nextVehicleRequest();
	try {
		const vehicle = await vehicleApi.getVehicle(state.formData.vehicleId);
		if (isCurrent()) {
			state.vehicle = vehicle;
			state.refreshMileageError();
		}
		return null;
	} catch (error) {
		if (!isCurrent()) return null;
		const cached = onlineStatus.current
			? undefined
			: loadCachedVehicles().find(vehicle => vehicle.id === state.formData.vehicleId);
		state.vehicle = cached ?? null;
		state.refreshMileageError();
		return cached ? null : toError(error);
	}
}

const LAST_FILLUP_WINDOW = 10;

function laterFillup(a: Expense, b: Expense): Expense {
	const byOdometer = (b.mileage ?? -Infinity) - (a.mileage ?? -Infinity);
	if (byOdometer !== 0) return byOdometer > 0 ? b : a;
	return b.createdAt > a.createdAt ? b : a;
}

function comesBefore(fillup: Expense, day: string, editing: Expense | null): boolean {
	const fillupDay = toDateInputValue(fillup.date);
	if (fillupDay !== day) return fillupDay < day;
	if (!editing) return true;
	return fillup.id !== editing.id && laterFillup(fillup, editing) === editing;
}

function previousFillup(
	fillups: Expense[],
	before: string,
	editing: Expense | null
): Expense | null {
	const earlier = fillups.filter(fillup => comesBefore(fillup, before, editing));
	const day = earlier.reduce((d, fillup) => {
		const fillupDay = toDateInputValue(fillup.date);
		return fillupDay > d ? fillupDay : d;
	}, '');
	const sameDay = earlier.filter(fillup => toDateInputValue(fillup.date) === day);
	return sameDay.length ? sameDay.reduce(laterFillup) : null;
}

export function previousFillDay(state: ExpenseFormState): string {
	return state.formData.date || toDateInputValue(new Date());
}

export async function loadLastFuelExpense(state: ExpenseFormState): Promise<void> {
	const isCurrent = state.nextLastFuelRequest();
	const before = previousFillDay(state);
	state.previousFillLoading = state.lastFuelDate !== null;
	if (state.lastFuelVehicleId !== state.formData.vehicleId) {
		state.lastFuelExpense = null;
		state.noEarlierFill = false;
		state.updateEfficiency();
	}
	state.lastFuelVehicleId = state.formData.vehicleId;
	state.lastFuelDate = before;
	try {
		const result = await expenseApi.getExpensesByVehicle(state.formData.vehicleId, {
			limit: LAST_FILLUP_WINDOW,
			category: 'fuel',
			endDate: before
		});
		if (!isCurrent()) return;
		const fuelExpenses = result.data.filter(e => e.id !== state.ctx.expenseId);
		const editing = state.ctx.expenseId ? state.originalExpense : null;
		state.lastFuelExpense = previousFillup(fuelExpenses, before, editing);
		state.noEarlierFill = state.lastFuelExpense === null;
	} catch {
		if (!isCurrent()) return;
		state.lastFuelExpense = null;
		state.noEarlierFill = false;
	}
	state.previousFillLoading = false;
	state.updateEfficiency();
}

export async function loadAllVehicleExpenses(state: ExpenseFormState): Promise<Error | null> {
	const isCurrent = state.nextHistoryRequest();
	state.historyCheckDeferred = false;
	try {
		const vehicleId = state.formData.vehicleId;
		const requestedFor = currentOfflineQueueOwner();
		const result = await expenseApi.getExpensesByVehicle(vehicleId, { limit: HISTORY_LIMIT });
		cacheVehicleHistory(vehicleId, result.data, requestedFor);
		if (isCurrent()) {
			state.allVehicleExpenses = result.data;
			state.refreshMileageError();
		}
		return null;
	} catch (error) {
		if (!isCurrent()) return null;
		if (onlineStatus.current) {
			state.allVehicleExpenses = [];
			state.refreshMileageError();
			return toError(error);
		}
		const cached = loadCachedVehicleHistory(state.formData.vehicleId);
		state.allVehicleExpenses = [...(cached ?? []), ...queuedExpensesFor(state)];
		state.historyCheckDeferred = !cached;
		state.refreshMileageError();
		return null;
	}
}

function queuedExpensesFor(state: ExpenseFormState): Expense[] {
	return offlineExpenseQueue.current
		.filter(queued => !queued.synced && queued.vehicleId === state.formData.vehicleId)
		.map(queued => ({ ...queued, tags: queued.tags ?? [] }) as unknown as Expense);
}

function isGone(error: Error | null): boolean {
	return error instanceof ApiError && error.statusCode === 404;
}

export async function loadVehicleContext(state: ExpenseFormState): Promise<void> {
	const isCurrent = state.nextContextRequest();
	const [vehicleFailure, , historyFailure] = await Promise.all([
		loadVehicle(state),
		loadLastFuelExpense(state),
		loadAllVehicleExpenses(state)
	]);
	if (!isCurrent()) return;
	if (isGone(vehicleFailure) && !state.isEditMode && !state.queuedExpense) {
		state.formData.vehicleId = '';
		state.vehicleError = null;
		appStore.addNotification({
			type: 'error',
			message: m.expf_vehicle_gone()
		});
		return;
	}
	const failure = vehicleFailure ?? historyFailure;
	state.vehicleError = failure ? userFacingErrorMessage(failure) : null;
	if (failure) logLoadFailure(failure, "Couldn't load this vehicle's details");
}
