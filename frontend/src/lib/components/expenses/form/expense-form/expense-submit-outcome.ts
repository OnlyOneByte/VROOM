import type { SyncFailureKind } from '#lib/utils/sync/classify-failure.ts';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { m } from '#lib/paraglide/messages.js';

export const unqueuedSaveMessage = (): string => m.expf_unqueued_save();

export const queuedPhotosFullMessage = (): string => m.expf_queued_photos_full();

export const unqueuedAfterSessionEndMessage = (): string => m.expf_unqueued_after_session_end();

export function submitFailureMessage(error: unknown): string {
	return m.expf_save_failed({ detail: userFacingErrorMessage(error) });
}

export function canQueueFailedSave(input: {
	isEditMode: boolean;
	isSplitCreate: boolean;
	failureKind: SyncFailureKind;
}): boolean {
	return !input.isEditMode && !input.isSplitCreate && input.failureKind !== 'terminal';
}

export function offlineQueuedMessage(failureKind: SyncFailureKind): string {
	return failureKind === 'auth' ? m.expf_queued_signed_out() : m.expf_queued_connection();
}
