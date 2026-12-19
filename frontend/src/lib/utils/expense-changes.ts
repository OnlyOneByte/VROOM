import type { ExpenseChanges, OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

export const CHANGE_FIELDS = [
	'vehicleId',
	'tags',
	'category',
	'amount',
	'currency',
	'date',
	'mileage',
	'volume',
	'charge',
	'fuelType',
	'chargerType',
	'missedFillup',
	'description',
	'location',
	'latE6',
	'lngE6'
] as const satisfies readonly (keyof ExpenseChanges & keyof OfflineExpense)[];

export function applyExpenseChanges<T extends object>(base: T, changes: ExpenseChanges): T {
	const next = { ...base } as Record<string, unknown>;
	for (const field of CHANGE_FIELDS) {
		if (!(field in changes)) continue;
		const value = changes[field];
		if (value === null) delete next[field];
		else next[field] = value;
	}
	return next as T;
}
