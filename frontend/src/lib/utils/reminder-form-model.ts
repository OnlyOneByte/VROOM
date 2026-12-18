import { EXPENSE_CATEGORIES } from '#lib/constants/expense-categories.ts';
import { toDateInputValue } from '#lib/utils/formatters.ts';
import { getDistanceUnitLabel } from '#lib/utils/units.ts';
import { reminderToday } from '#lib/utils/reminder-helpers.ts';
import { daysInMonth } from '#lib/utils/reminder-suggestion.ts';
import type { SplitAllocationDraft } from '#lib/utils/expense-helpers.ts';
import type { ExpenseCategory, ReminderWithVehicles, Vehicle } from '#lib/types/index.ts';
import type { TriggerMode } from '#lib/types/reminder.ts';

export const FREQUENCIES = ['weekly', 'monthly', 'yearly', 'custom'] as const;
export const INTERVAL_UNITS = ['day', 'week', 'month', 'year'] as const;
export { EXPENSE_CATEGORIES };
export const MAX_CATCH_UP_EXPENSES = 12;

export type Frequency = (typeof FREQUENCIES)[number];
export type IntervalUnit = (typeof INTERVAL_UNITS)[number];
type ReminderKind = 'notification' | 'expense';
export type SplitMethod = 'even' | 'absolute' | 'percentage';

export interface ReminderDraft {
	kind: ReminderKind;
	name: string;
	description: string;
	triggerMode: TriggerMode;
	intervalMileage: string;
	lastServiceOdometer: string | number | null;
	frequency: Frequency;
	intervalValue: string;
	intervalUnit: IntervalUnit;
	startDate: string;
	endDate: string;
	selectedVehicleIds: string[];
	expenseCategory: ExpenseCategory;
	expenseAmount: string;
	expenseTags: string[];
	splitMethod: SplitMethod;
	splitAllocations: SplitAllocationDraft[];
}

export function emptyReminderDraft(vehicles: Vehicle[], today: Date): ReminderDraft {
	return {
		kind: 'notification',
		name: '',
		description: '',
		triggerMode: 'time',
		intervalMileage: '',
		lastServiceOdometer: '',
		frequency: 'monthly',
		intervalValue: '',
		intervalUnit: 'month',
		startDate: reminderToday(today.getTime()),
		endDate: '',
		selectedVehicleIds: vehicles.length === 1 && vehicles[0] ? [vehicles[0].id] : [],
		expenseCategory: 'financial',
		expenseAmount: '',
		expenseTags: [],
		splitMethod: 'even',
		splitAllocations: []
	};
}

export function draftFromReminder(reminder: ReminderWithVehicles): ReminderDraft {
	const r = reminder.reminder;
	const split = r.expenseSplitConfig?.method === 'even' ? null : r.expenseSplitConfig;

	return {
		kind: r.type === 'expense' ? 'expense' : 'notification',
		name: r.name,
		description: r.description ?? '',
		triggerMode: (['time', 'mileage', 'both'] as const).includes(r.triggerMode as TriggerMode)
			? (r.triggerMode as TriggerMode)
			: 'time',
		intervalMileage: r.intervalMileage != null ? String(r.intervalMileage) : '',
		lastServiceOdometer: r.lastServiceOdometer != null ? String(r.lastServiceOdometer) : '',
		frequency: (FREQUENCIES as readonly string[]).includes(r.frequency)
			? (r.frequency as Frequency)
			: 'monthly',
		intervalValue: r.intervalValue != null ? String(r.intervalValue) : '',
		intervalUnit: (INTERVAL_UNITS as readonly string[]).includes(r.intervalUnit ?? '')
			? (r.intervalUnit as IntervalUnit)
			: 'month',
		startDate: toDateInputValue(r.startDate),
		endDate: r.endDate ? toDateInputValue(r.endDate) : '',
		selectedVehicleIds: [...reminder.vehicleIds],
		expenseCategory: (EXPENSE_CATEGORIES as readonly string[]).includes(r.expenseCategory ?? '')
			? (r.expenseCategory as ExpenseCategory)
			: 'financial',
		expenseAmount: r.expenseAmount != null ? String(r.expenseAmount) : '',
		expenseTags: r.expenseTags ? [...r.expenseTags] : [],
		splitMethod: split ? split.method : 'even',
		splitAllocations: split ? split.allocations.map(a => ({ ...a })) : []
	};
}

const wholeNumber = (value: string | null, min: number, max: number) =>
	value && /^\d{1,8}$/.test(value) && Number(value) >= min && Number(value) <= max
		? String(Number(value))
		: null;

function realDate(value: string | null): string | null {
	const parts = value?.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (!value || !parts) return null;
	const [year, month, day] = parts.slice(1).map(Number) as [number, number, number];
	return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month) ? value : null;
}

export function draftPresetFromQuery(
	params: URLSearchParams,
	vehicles: Vehicle[]
): Partial<ReminderDraft> {
	const vehicleId = params.get('vehicleId');
	const months = wholeNumber(params.get('everyMonths'), 1, 120);
	const distance = wholeNumber(params.get('everyDistance'), 1, 1_000_000);
	const odometer = wholeNumber(params.get('lastOdometer'), 0, 10_000_000);
	const start = realDate(params.get('start'));
	const name = params.get('name')?.trim().slice(0, 100);
	return {
		...(name && { name }),
		...(vehicleId && vehicles.some(v => v.id === vehicleId) && { selectedVehicleIds: [vehicleId] }),
		...(months &&
			(months === '12'
				? { frequency: 'yearly' as const }
				: { frequency: 'custom' as const, intervalValue: months, intervalUnit: 'month' as const })),
		...(distance &&
			odometer !== null && {
				triggerMode: months ? ('both' as const) : ('mileage' as const),
				intervalMileage: distance,
				lastServiceOdometer: odometer
			}),
		...(start && { startDate: start })
	};
}

export const FUEL_SPLIT_ERROR =
	'Fuel can’t be split across vehicles. Pick another category, or select one vehicle.';

export function isFuelAllowed(draft: ReminderDraft): boolean {
	return draft.selectedVehicleIds.length < 2;
}

export function hasTimeTrigger(mode: TriggerMode): boolean {
	return mode === 'time' || mode === 'both';
}

export function hasMileageTrigger(mode: TriggerMode): boolean {
	return mode === 'mileage' || mode === 'both';
}

export function parsedExpenseAmount(amount: string): number {
	return parseFloat(amount) || 0;
}

export function shouldShowSplitEditor(draft: ReminderDraft): boolean {
	return (
		draft.kind === 'expense' &&
		parsedExpenseAmount(draft.expenseAmount) > 0 &&
		draft.selectedVehicleIds.length >= 2
	);
}

export function mileageUnitLabel(
	vehicles: Vehicle[],
	selectedVehicleId: string | undefined
): string {
	const v = vehicles.find(veh => veh.id === selectedVehicleId);
	return getDistanceUnitLabel(v?.unitPreferences?.distanceUnit ?? 'miles', true);
}
