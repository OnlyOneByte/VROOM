import type { ChargerType, Expense, LocationPrecision } from '#lib/types/index.ts';
import type { ExpenseChanges, OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

const EDITABLE_OFFLINE = [
	'vehicleId',
	'tags',
	'category',
	'amount',
	'date',
	'mileage',
	'fuelType',
	'chargerType',
	'description',
	'location',
	'missedFillup'
] as const;

function isBlank(value: unknown): boolean {
	return value === undefined || value === null || value === '';
}

function sameValue(field: string, before: unknown, after: unknown): boolean {
	if (isBlank(before) || isBlank(after)) return isBlank(before) && isBlank(after);
	if (field === 'date') return Date.parse(String(before)) === Date.parse(String(after));
	return JSON.stringify(before) === JSON.stringify(after);
}

export function offlineEditChanges(before: Expense, after: ParsedExpenseForm): ExpenseChanges {
	const changes: Record<string, unknown> = {};
	const beforeFields = before as unknown as Record<string, unknown>;
	const afterFields = after as unknown as Record<string, unknown>;
	const measured = after.charge !== undefined ? 'charge' : 'volume';
	for (const field of [...EDITABLE_OFFLINE, measured]) {
		const beforeValue = field === measured ? (before.charge ?? before.volume) : beforeFields[field];
		if (!sameValue(field, beforeValue, afterFields[field])) {
			changes[field] = afterFields[field] ?? null;
		}
	}
	if ('amount' in changes && after.currency) changes['currency'] = after.currency;
	const pointMoved =
		after.latE6 !== undefined &&
		after.lngE6 !== undefined &&
		(after.latE6 !== (before.latE6 ?? null) || after.lngE6 !== (before.lngE6 ?? null));
	if (pointMoved) {
		const cleared = after.latE6 === null || after.lngE6 === null;
		changes['latE6'] = cleared ? null : after.latE6;
		changes['lngE6'] = cleared ? null : after.lngE6;
	}
	return changes as ExpenseChanges;
}

type QueuedExpenseInput = Omit<
	OfflineExpense,
	'id' | 'clientId' | 'timestamp' | 'synced' | 'version'
>;

export interface ParsedExpenseForm {
	vehicleId: string;
	tags: string[];
	category: string;
	amount: number;
	date: string;
	mileage?: number | undefined;
	volume?: number | undefined;
	charge?: number | undefined;
	fuelType?: string | undefined;
	chargerType?: ChargerType | null | undefined;
	description?: string | undefined;
	location?: string | undefined;
	latE6?: number | null | undefined;
	lngE6?: number | null | undefined;
	locPrecision?: LocationPrecision | undefined;
	missedFillup?: boolean | undefined;
	sourceType?: string | undefined;
	sourceId?: string | undefined;
	currency?: string | undefined;
}

export function toOfflineExpense(expense: ParsedExpenseForm): QueuedExpenseInput {
	return {
		vehicleId: expense.vehicleId,
		tags: expense.tags,
		category: expense.category,
		amount: expense.amount,
		...(expense.currency !== undefined && { currency: expense.currency }),
		date: expense.date,
		description: expense.description ?? '',
		...(expense.mileage !== undefined && { mileage: expense.mileage }),
		...(expense.volume !== undefined && { volume: expense.volume }),
		...(expense.charge !== undefined && { charge: expense.charge }),
		...(expense.fuelType !== undefined && { fuelType: expense.fuelType }),
		...(expense.chargerType && { chargerType: expense.chargerType }),
		...(expense.location !== undefined && { location: expense.location }),
		...(typeof expense.latE6 === 'number' &&
			typeof expense.lngE6 === 'number' && {
				latE6: expense.latE6,
				lngE6: expense.lngE6,
				...(expense.locPrecision && { locPrecision: expense.locPrecision })
			}),
		...(expense.missedFillup !== undefined && { missedFillup: expense.missedFillup }),
		...(expense.sourceType !== undefined && { sourceType: expense.sourceType }),
		...(expense.sourceId !== undefined && { sourceId: expense.sourceId })
	};
}
