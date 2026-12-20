import { resolve } from '$app/paths';
import { appStore } from '#lib/stores/app.svelte.ts';
import { syncState } from '#lib/stores/offline.svelte.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import { loadOfflineExpenses, removeOfflineExpense } from '#lib/utils/sync/expense-outbox.ts';
import { scheduleDelete, UNDO_WINDOW_MS } from '#lib/utils/pending-deletes.svelte.ts';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	forgetSyncedByClientId,
	syncedExpenseByClientId
} from '#lib/utils/sync/recently-synced.svelte.ts';
import { formatCurrency, formatNumberUpTo } from '#lib/utils/formatters.ts';
import { getElectricEfficiencyLabel, getFuelEfficiencyLabel } from '#lib/utils/units.ts';
import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
import { gotoWithQuery } from '#lib/utils/navigation.ts';
import {
	reminderSuggestionParams,
	suggestReminder,
	type LoggedService
} from '#lib/utils/reminder-suggestion.ts';
import { resolveCurrentOdometer } from '#lib/utils/current-odometer.ts';
import { reminderApi } from '#lib/services/reminder-api.ts';
import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { routes } from '#lib/routes.ts';
import type { DistanceUnit, Expense, ExpenseCategory, VehicleType } from '#lib/types/index.ts';
import { m } from '#lib/paraglide/messages.js';
import { hasMileageEntry } from '../expense-form-validation';
import type { ExpenseFormState } from './expense-form-state.svelte';

type CreatePayload = Parameters<typeof expenseApi.createExpense>[0];

export interface AddedExpense {
	clientId: string;
	vehicleType?: VehicleType | undefined;
	payload: CreatePayload;
	created?: Expense;
}

interface ReminderOffer {
	service: LoggedService;
	distanceUnit: DistanceUnit;
	name: string;
}

export interface SavedToast {
	message: string;
	description?: string | undefined;
	remind?: ReminderOffer | undefined;
}

export const DUPLICATE_CHECK_MS = 1500;

const normalName = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();

async function carHasReminder(vehicleId: string, name: string): Promise<boolean> {
	try {
		const reminders = await reminderApi.list({ vehicleId, isActive: true });
		return reminders.some(
			r => r.vehicleIds.includes(vehicleId) && normalName(r.reminder.name) === normalName(name)
		);
	} catch {
		return false;
	}
}

async function within<T>(lookup: Promise<T>, fallback: T): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = new Promise<T>(done => {
		timer = setTimeout(() => done(fallback), DUPLICATE_CHECK_MS);
	});
	const result = await Promise.race([lookup, timedOut]);
	clearTimeout(timer);
	return result;
}

export async function withoutDuplicateOffer(toast: SavedToast): Promise<SavedToast> {
	const offer = toast.remind;
	if (!offer) return toast;
	const taken = await within(carHasReminder(offer.service.vehicleId, offer.name), false);
	return taken ? { ...toast, remind: undefined } : toast;
}

async function latestReading(vehicleId: string): Promise<number | undefined> {
	try {
		const stats = await vehicleApi.getVehicleStats(vehicleId, 'all');
		return resolveCurrentOdometer(stats.currentOdometer, stats.currentMileage, null) ?? undefined;
	} catch {
		return undefined;
	}
}

export async function openReminderOffer(offer: ReminderOffer): Promise<void> {
	const mileage =
		offer.service.mileage ?? (await within(latestReading(offer.service.vehicleId), undefined));
	const suggestion = suggestReminder({ ...offer.service, mileage }, offer.distanceUnit);
	if (!suggestion) return;
	await gotoWithQuery(resolve(routes.reminderNew), reminderSuggestionParams(suggestion));
}

const SYNC_POLL_MS = 100;
const SYNC_WAIT_POLLS = 100;

function efficiencyLine(state: ExpenseFormState): string | undefined {
	if (!state.showFuelFields || !state.showMpgCalculation || state.formData.missedFillup) {
		return undefined;
	}
	const distance = state.effectiveDistanceUnit;
	if (state.showChargeField) {
		if (!state.calculatedEfficiency) return undefined;
		const unit = getElectricEfficiencyLabel(distance, state.effectiveChargeUnit);
		return m.expf_since_last_charge({
			unit: `${formatNumberUpTo(state.calculatedEfficiency, 1)} ${unit}`
		});
	}
	if (!state.calculatedMpg) return undefined;
	const unit = getFuelEfficiencyLabel(distance, state.effectiveVolumeUnit);
	return m.expf_since_last_fillup({ value: `${formatNumberUpTo(state.calculatedMpg, 1)} ${unit}` });
}

export function savedToast(state: ExpenseFormState): SavedToast {
	const amount = formatCurrency(parseFloat(state.formData.amount), state.moneyCurrency);
	const vehicle = state.vehicles.find(v => v.id === state.formData.vehicleId);
	const { category, description, tags, mileage, date } = state.formData;
	const service: LoggedService = {
		vehicleId: state.formData.vehicleId,
		category: category as ExpenseCategory,
		description,
		tags,
		mileage: hasMileageEntry(mileage) ? Number(mileage) : undefined,
		date
	};
	const distanceUnit = state.effectiveDistanceUnit;
	const suggestion = suggestReminder(service, distanceUnit);
	return {
		message: vehicle
			? m.expf_saved_for({ amount, vehicle: getVehicleDisplayName(vehicle) })
			: m.expf_saved_amount({ amount }),
		description: efficiencyLine(state),
		remind: suggestion ? { service, distanceUnit, name: suggestion.name } : undefined
	};
}

async function syncSettled(): Promise<void> {
	for (let i = 0; i < SYNC_WAIT_POLLS && syncState.current === 'syncing'; i++) {
		await new Promise(resolve => setTimeout(resolve, SYNC_POLL_MS));
	}
}

export async function undoAdd(added: AddedExpense): Promise<void> {
	void import('#lib/utils/pwa-invite.ts').then(
		invite => invite.undoSavedExpense(),
		() => undefined
	);
	try {
		const remove = (expense: Expense) => scheduleDelete(expense, undefined, added.vehicleType);
		if (added.created) {
			remove(added.created);
			return;
		}
		await syncSettled();
		const local = loadOfflineExpenses().find(entry => entry.clientId === added.clientId);
		if (local) await removeOfflineExpense(local.id);
		if (local && !local.synced && !local.serverId) {
			appStore.addNotification({ type: 'success', message: m.expf_expense_removed() });
			return;
		}
		const synced = syncedExpenseByClientId(added.clientId);
		if (synced) {
			forgetSyncedByClientId(added.clientId);
			remove(synced);
			return;
		}
		remove(await expenseApi.createExpense(added.payload, added.clientId));
	} catch (error) {
		appStore.addNotification({
			type: 'error',
			message: m.expf_undo_failed(),
			description: userFacingErrorMessage(error),
			duration: Number.POSITIVE_INFINITY,
			action: { label: m.common_retry(), onClick: () => void undoAdd(added) }
		});
	}
}

export function announceAdded(toast: SavedToast, added: AddedExpense): void {
	const { remind, ...shown } = toast;
	appStore.addNotification({
		type: 'success',
		...shown,
		duration: UNDO_WINDOW_MS,
		action: { label: m.expf_undo(), onClick: () => void undoAdd(added) },
		...(remind !== undefined && {
			secondaryAction: {
				label: m.expf_remind_next_time(),
				onClick: () => void openReminderOffer(remind)
			}
		})
	});
}
