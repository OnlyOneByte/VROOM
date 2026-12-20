import { resolve } from '$app/paths';
import { paramRoutes } from '#lib/routes.ts';
import { returnToValue } from '#lib/utils/url-state.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import type { Expense } from '#lib/types/index.ts';
import { m } from '#lib/paraglide/messages.js';

// A title on a disabled control is unreachable, so the blocked reason must stay visible text.
export const insuranceDeleteBlocked = (): string => m.exp_insurance_delete_blocked();

export function isInsuranceLinked(tags: readonly string[]): boolean {
	return tags.includes('insurance');
}

export function blockedReasonId(groupId: string): string {
	return `expense-delete-blocked-${groupId}`;
}

export function expenseEditHref(expenseId: string, returnTo: string): string {
	return `${resolve(paramRoutes.expenseEdit, { id: expenseId })}?returnTo=${returnToValue(returnTo)}`;
}

export async function deleteExpenseRecord(expense: Expense): Promise<void> {
	const options = { keepalive: true };
	if (expense.groupId) {
		await expenseApi.deleteSplitExpense(expense.groupId, options);
	} else {
		await expenseApi.deleteExpense(expense.id, options);
	}
}

export const refreshAfterDeleteFailed = (): string => m.exp_refresh_after_delete_failed();
