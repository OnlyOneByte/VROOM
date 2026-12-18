import { ApiError } from '#lib/utils/error-handling.ts';
import { minorUnitScale } from '#lib/utils/formatters.ts';
import { splitAmountsMatchTotal, splitPercentagesTotal100 } from '#lib/utils/split-allocations.ts';
import {
	FUEL_SPLIT_ERROR,
	hasMileageTrigger,
	isFuelAllowed,
	hasTimeTrigger,
	shouldShowSplitEditor,
	type ReminderDraft
} from '#lib/utils/reminder-form-model.ts';

export function validateReminderDraft(
	draft: ReminderDraft,
	currency?: string
): Record<string, string> {
	const e: Record<string, string> = {};
	const mileage = hasMileageTrigger(draft.triggerMode);
	if (!draft.name.trim()) e['name'] = 'Name is required';
	if (draft.selectedVehicleIds.length === 0) e['vehicleIds'] = 'Select at least one vehicle';
	if (mileage && draft.selectedVehicleIds.length > 1) {
		e['vehicleIds'] = 'A mileage reminder must track exactly one vehicle';
	}
	if (hasTimeTrigger(draft.triggerMode) && draft.frequency === 'custom') {
		const n = parseInt(draft.intervalValue, 10);
		if (!Number.isInteger(n) || n < 1) e['intervalValue'] = 'Enter a positive interval';
	}
	if (mileage) {
		const m = parseInt(draft.intervalMileage, 10);
		if (!Number.isInteger(m) || m < 1) e['intervalMileage'] = 'Enter a positive distance interval';
		const lastText = String(draft.lastServiceOdometer ?? '').trim();
		if (lastText !== '') {
			const last = parseInt(lastText, 10);
			if (!Number.isInteger(last) || last < 0) {
				e['lastServiceOdometer'] = 'Enter a valid odometer reading';
			}
		}
	}
	const timeAxis = hasTimeTrigger(draft.triggerMode);
	if (
		timeAxis &&
		draft.endDate &&
		draft.startDate &&
		new Date(draft.endDate) <= new Date(draft.startDate)
	) {
		e['endDate'] = 'End date must be after the start date';
	}
	if (draft.kind === 'expense') {
		if (draft.expenseCategory === 'fuel' && !isFuelAllowed(draft)) {
			e['expenseCategory'] = FUEL_SPLIT_ERROR;
		}
		const amt = parseFloat(draft.expenseAmount);
		if (!(amt > 0)) e['expenseAmount'] = 'Enter an amount greater than 0';
		const showSplit = shouldShowSplitEditor(draft);
		if (
			showSplit &&
			draft.splitMethod === 'percentage' &&
			!splitPercentagesTotal100(draft.splitAllocations)
		) {
			e['split'] = 'Split percentages must total 100%';
		}
		if (showSplit && draft.splitMethod === 'absolute' && amt > 0) {
			const scale = minorUnitScale(currency);
			const fits = (n: number) => Math.abs(n * scale - Math.round(n * scale)) < 1e-6;
			if (!draft.splitAllocations.every(a => fits(a.amount ?? 0))) {
				e['split'] =
					scale === 1
						? 'Split amounts must be whole numbers'
						: `Split amounts can have at most ${Math.log10(scale)} decimal places`;
			} else if (!splitAmountsMatchTotal(draft.splitAllocations, amt, currency)) {
				e['split'] = 'Split amounts must total the expense amount';
			}
		}
	}
	return e;
}

const SERVER_FIELD_TO_FORM_FIELD: Record<string, string> = { expenseSplitConfig: 'split' };
const FIELDS_WITH_ERROR_SLOT = new Set([
	'name',
	'vehicleIds',
	'intervalValue',
	'intervalMileage',
	'lastServiceOdometer',
	'endDate',
	'expenseAmount',
	'expenseCategory',
	'split'
]);

export const SERVER_FIELD_ERRORS_TOAST =
	'Couldn’t save the reminder. Check the highlighted fields.';

interface ServerIssue {
	code?: unknown;
	path?: unknown[];
	message?: unknown;
}

export function serverFieldErrors(error: unknown): Record<string, string> {
	const issues = error instanceof ApiError ? error.details?.['issues'] : undefined;
	if (!Array.isArray(issues)) return {};
	const errors: Record<string, string> = {};
	for (const issue of issues as ServerIssue[]) {
		const field = issue.path?.[0];
		if (issue.code !== 'custom' || typeof field !== 'string') continue;
		if (typeof issue.message !== 'string') continue;
		const key = SERVER_FIELD_TO_FORM_FIELD[field] ?? field;
		if (FIELDS_WITH_ERROR_SLOT.has(key)) errors[key] ??= issue.message;
	}
	return errors;
}
