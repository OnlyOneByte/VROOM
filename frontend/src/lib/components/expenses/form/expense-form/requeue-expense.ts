import { appStore } from '#lib/stores/app.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { clearedSinceFormOpened } from '#lib/location/location-cleared.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import { replaceParkedExpense, type ReplaceParkedResult } from '#lib/utils/sync/expense-outbox.ts';
import { withSyncManager } from '#lib/utils/sync/sync-loader.ts';
import { gotoDynamic } from '#lib/utils/navigation.ts';
import { toOfflineExpense } from '../offline-expense';
import { buildExpenseData } from './expense-payload';
import type { ExpenseFormState } from './expense-form-state.svelte';
import { m } from '#lib/paraglide/messages.js';

export const requeueFailedMessage = (): string => m.expf_requeue_failed();

export const requeueNotParkedMessage = (): string => m.expf_requeue_not_parked();

export const requeuePhotosUnreadableMessage = (): string => m.expf_requeue_photos_unreadable();

const REQUEUE_REFUSALS: Record<Exclude<ReplaceParkedResult, 'saved'>, () => string> = {
	'not-parked': requeueNotParkedMessage,
	'photos-unreadable': requeuePhotosUnreadableMessage,
	failed: requeueFailedMessage
};

export async function saveQueuedExpense(state: ExpenseFormState): Promise<void> {
	const queued = state.queuedExpense;
	if (!queued) return;
	state.submitError = null;
	if (!state.validateForm()) {
		Object.keys(state.formData).forEach(field => {
			state.touched[field] = true;
		});
		return;
	}

	state.isSubmitting = true;
	try {
		const expenseData = buildExpenseData(state.formData, {
			currency: state.moneyCurrency,
			sourceType: state.sourceType,
			sourceId: state.sourceId,
			cleared: clearedSinceFormOpened(authStore.user?.id, state.openedAt)
		});
		const result = await replaceParkedExpense(
			queued.id,
			toOfflineExpense(expenseData),
			state.queuedPhotosUnreadable ? null : [...state.pendingFiles]
		);
		if (result !== 'saved') {
			state.submitError = REQUEUE_REFUSALS[result]();
			appStore.addNotification({ type: 'error', message: state.submitError });
			return;
		}
		appStore.addNotification({
			type: 'success',
			message: onlineStatus.current ? m.expf_requeue_syncing() : m.expf_requeue_offline()
		});
		if (onlineStatus.current) {
			await withSyncManager(manager =>
				manager.syncAll({ skipConflicted: true }).catch(() => manager.requestAutoSync())
			);
		} else {
			await withSyncManager(manager => manager.requestAutoSync());
		}
		gotoDynamic(state.ctx.returnTo);
	} finally {
		state.isSubmitting = false;
	}
}
