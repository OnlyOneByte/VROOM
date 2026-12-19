import { browser } from '$app/env';
import { resolve } from '$app/paths';
import { routes } from '#lib/routes.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { gotoDynamic } from '#lib/utils/navigation.ts';
import { formatCurrency, formatDate } from '#lib/utils/formatters.ts';
import { getCategoryLabel } from '#lib/utils/chart-colors.ts';
import type { OfflineExpense } from '#lib/utils/sync/expense-outbox.ts';

export const PHOTO_UPLOAD_FAILED = "A photo couldn't be uploaded";
export const SAVED_BUT_PHOTO_FAILED = "Saved the expense, but the receipt didn't upload.";

const NO_PHOTO_SOURCE = /no storage provider configured/i;
const NO_PHOTO_SOURCE_CAUSE = 'Receipts have no photo source yet. Choose one, then retry.';

export function photoFailureCause(reason: string): string {
	const cause = reason.startsWith(PHOTO_UPLOAD_FAILED)
		? reason.slice(PHOTO_UPLOAD_FAILED.length).replace(/^:\s*/, '')
		: reason;
	return NO_PHOTO_SOURCE.test(cause) ? NO_PHOTO_SOURCE_CAUSE : cause;
}

export const saveFailureToastId = (entryId: string) => `save-failed-${entryId}`;

export function queuedEditHref(entryId: string, returnTo: string): string {
	return `${resolve(routes.expenseNew)}?queued=${encodeURIComponent(entryId)}&returnTo=${encodeURIComponent(returnTo)}`;
}

export function announceSaveFailure(
	entry: OfflineExpense,
	reason: string,
	retry: () => void
): void {
	if (!browser) return;
	if (entry.serverId) {
		const cause = photoFailureCause(reason);
		const noSource = cause === NO_PHOTO_SOURCE_CAUSE;
		appStore.addNotification({
			type: 'error',
			urgent: true,
			message: noSource ? SAVED_BUT_PHOTO_FAILED : `${SAVED_BUT_PHOTO_FAILED} Try again.`,
			description: cause,
			toastId: saveFailureToastId(entry.id),
			duration: Number.POSITIVE_INFINITY,
			action: noSource
				? {
						label: 'Choose source',
						onClick: () =>
							void gotoDynamic(`${resolve(routes.settingsStorage)}#default-photo-source`)
					}
				: { label: 'Try again', onClick: retry }
		});
		return;
	}
	const returnTo = `${location.pathname}${location.search}`;
	const editable = !!entry.needsAttention;
	appStore.addNotification({
		type: 'error',
		urgent: true,
		message: `${formatCurrency(entry.amount)} ${getCategoryLabel(entry.category)} on ${formatDate(entry.date)} wasn't saved`,
		description: reason,
		toastId: saveFailureToastId(entry.id),
		duration: Number.POSITIVE_INFINITY,
		action: editable
			? { label: 'Edit', onClick: () => void gotoDynamic(queuedEditHref(entry.id, returnTo)) }
			: { label: 'Retry', onClick: retry }
	});
}

export function clearSaveFailure(entryId: string): void {
	if (browser) appStore.dismissToast(saveFailureToastId(entryId));
}
