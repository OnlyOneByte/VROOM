import type { ReceiptDraft } from '#lib/services/vlm-api.ts';
import { padAmountInput } from '#lib/utils/formatters.ts';
import type { ExpenseFormState } from './expense-form-state.svelte';
import { convertVolume } from './mileage-efficiency';

export function applyReceiptDraft(form: ExpenseFormState, draft: ReceiptDraft, image: File): void {
	if (draft.category) form.selectCategory(draft.category);
	if (typeof draft.amount === 'number')
		form.formData.amount = padAmountInput(draft.amount, form.amountCurrency);
	if (typeof draft.odometer === 'number') form.formData.mileage = String(draft.odometer);
	if (draft.date) form.setDate(draft.date);
	else form.refreshMileageError();
	if (typeof draft.volume === 'number' && draft.volumeUnit) {
		form.formData.volume = String(
			convertVolume(draft.volume, draft.volumeUnit, form.effectiveVolumeUnit)
		);
	}
	if (draft.vendor && !form.formData.description.trim()) {
		form.formData.description = draft.vendor;
	}
	form.pendingFiles = [...form.pendingFiles, image];
}
