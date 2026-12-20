import { keepDraftOnBack, keepEditDraftOnBack } from '#lib/utils/back-draft.svelte.ts';
import { padAmountInput } from '#lib/utils/formatters.ts';
import type { ExpenseFormData } from './expense-form-data';
import type { ExpenseFormState } from './expense-form-state.svelte';

export interface ExpenseDrafts {
	readonly draft: ExpenseFormData | null;
	applyEditDraft(): void;
}

export function keepExpenseDrafts(
	form: ExpenseFormState,
	editing: boolean,
	queued: boolean
): ExpenseDrafts {
	let draft: ExpenseFormData | null = null;
	if (!editing && !queued) {
		keepDraftOnBack({
			id: 'expense-form',
			capture: () => ({ ...$state.snapshot(form.formData), openedAt: form.openedAt }),
			restore: ({ openedAt, ...saved }: ExpenseFormData & { openedAt?: number }) => {
				draft = saved;
				form.openedAt = openedAt ?? 0;
			},
			saving: () => form.isSubmitting
		});
	}

	const expenseLoaded = editing
		? keepEditDraftOnBack({
				id: 'expense-edit-form',
				version: () => {
					const loaded = form.originalExpense;
					if (!loaded || form.isGroupEditMode || form.isInsuranceManaged) return null;
					return `${loaded.id}@${loaded.updatedAt}`;
				},
				capture: () => ({
					form: $state.snapshot(form.formData),
					paidBy: form.paidByDriverId ?? null,
					openedAt: form.openedAt
				}),
				compare: ({ form: data, paidBy }) => [{ ...data, amount: Number(data.amount) }, paidBy],
				apply: saved => {
					if (saved.form.vehicleId !== form.formData.vehicleId) {
						form.sourceType = null;
						form.sourceId = null;
					}
					Object.assign(form.formData, saved.form);
					const typed: unknown = saved.form.amount;
					if (typeof typed === 'number')
						form.formData.amount = padAmountInput(typed, form.amountCurrency);
					form.paidByDriverId = saved.paidBy;
					form.openedAt = saved.openedAt;
				},
				saving: () => form.isSubmitting
			})
		: () => {};

	return {
		get draft() {
			return draft;
		},
		applyEditDraft() {
			if (form.originalExpense) expenseLoaded();
		}
	};
}
