import { apiClient } from '#lib/services/api-client.ts';
import { userTimeZone } from '#lib/services/analytics-api.ts';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { offlineExpenseToBackend, type OfflineExpense } from '../offline-storage';

export type ChangeOutcome =
	| { kind: 'done' }
	| { kind: 'changed' }
	| { kind: 'conflict'; server: BackendExpenseResponse }
	| { kind: 'dropped'; reason: string }
	| { kind: 'failed'; error: unknown };

const NO_ACCESS_REASON = "You no longer have access to this expense, so the change wasn't kept.";
const GONE_REASON = "This expense was deleted, so the change wasn't kept.";

function expensePath(change: OfflineExpense): string {
	return `/expenses/${encodeURIComponent(change.serverId ?? '')}`;
}

function settle(change: OfflineExpense, error: unknown): ChangeOutcome {
	const status = error instanceof ApiError ? error.statusCode : undefined;
	if (status === 403) return { kind: 'dropped', reason: NO_ACCESS_REASON };
	if (status === 404 && change.op === 'delete') return { kind: 'done' };
	if (status === 404) return { kind: 'dropped', reason: GONE_REASON };
	return { kind: 'failed', error };
}

export async function sendQueuedChange(
	change: OfflineExpense,
	expectedUpdatedAt = change.baseUpdatedAt
): Promise<ChangeOutcome> {
	try {
		if (change.op === 'delete') {
			const query = expectedUpdatedAt
				? `?expectedUpdatedAt=${encodeURIComponent(expectedUpdatedAt)}`
				: '';
			await apiClient.delete(`${expensePath(change)}${query}`);
		} else {
			await apiClient.put(expensePath(change), {
				...offlineExpenseToBackend(change, { clearEmptyFields: true }),
				...(expectedUpdatedAt && { expectedUpdatedAt }),
				timeZone: userTimeZone()
			});
		}
		return { kind: 'done' };
	} catch (error) {
		if (error instanceof ApiError && error.statusCode === 409) return { kind: 'changed' };
		return settle(change, error);
	}
}

export async function fetchServerCopy(change: OfflineExpense): Promise<ChangeOutcome> {
	try {
		return {
			kind: 'conflict',
			server: await apiClient.get<BackendExpenseResponse>(expensePath(change))
		};
	} catch (error) {
		return settle(change, error);
	}
}
