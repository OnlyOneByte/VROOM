import { onlineStatus, syncState, offlineExpenseQueue } from '#lib/stores/offline.svelte.ts';
import { syncConfig, syncConflicts, type SyncConflict } from './sync-state.svelte';
import {
	getPendingChanges,
	getPendingExpenses,
	INCOMPLETE_FUEL_REASON,
	isIncompleteFuelExpense,
	loadOfflineChanges,
	loadOfflineExpenses,
	markExpenseAsSynced,
	markExpenseNeedsAttention,
	noteSyncError,
	offlineExpenseToBackend,
	refreshOfflineQueue,
	type OfflineExpense,
	type OfflineExpenseChange
} from '#lib/utils/sync/expense-outbox.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';
import { loadPendingPhotos, savePendingPhotos } from '#lib/utils/sync/outbox-photos.ts';
import { queuedPhotoKey } from '#lib/utils/sync/queued-photo-key.ts';
import {
	ApiError,
	extractErrorMessage,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';
import { classifySyncFailure, type SyncFailureKind } from './classify-failure';
import { queuedFor } from './queued-for';
import { apiClient } from '#lib/services/api-client.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import { userTimeZone } from '#lib/services/analytics-api.ts';
import { fromBackendExpense } from '#lib/services/api-transformer.ts';
import type { BackendExpenseResponse } from '#lib/types/index.ts';
import { announceSaveFailure, clearSaveFailure, PHOTO_UPLOAD_FAILED } from './announce-failure';
import { handleOp, toOutboxOp, type OutboxHandlers } from './outbox-ops';
import { rememberSynced } from './recently-synced.svelte';
import type { SyncResult, SyncRun } from './outboxes';

const AMOUNT_EPSILON = 0.005;
const MAX_PARALLEL_VEHICLES = 4;
const SIGN_IN_TO_SYNC = 'Sign in to sync this entry';
const OTHER_ACCOUNT =
	'Saved while another account was signed in. Sign in to that account to sync it.';
const signInMessage = (error: unknown) =>
	error instanceof ApiError && error.statusCode === 412 ? OTHER_ACCOUNT : SIGN_IN_TO_SYNC;
const NO_PERMISSION = "You don't have permission to do that";
export const CAR_NOT_AVAILABLE =
	"You can't add expenses to this car any more. Move this entry to another car, or remove it.";

function lostTheCar(error: unknown): boolean {
	if (!(error instanceof ApiError)) return false;
	if (error.statusCode === 403) return error.message === NO_PERMISSION;
	return error.statusCode === 404 && error.message === 'Vehicle not found';
}

function groupByVehicle(expenses: OfflineExpense[]): OfflineExpense[][] {
	const groups = new Map<string, OfflineExpense[]>();
	for (const expense of expenses) {
		const group = groups.get(expense.vehicleId);
		if (group) group.push(expense);
		else groups.set(expense.vehicleId, [expense]);
	}
	return [...groups.values()];
}

function toEpochSeconds(date: string): number {
	return Math.floor(new Date(date).getTime() / 1000);
}

function serverCopyDiffers(local: OfflineExpense, server: BackendExpenseResponse): boolean {
	const sent = offlineExpenseToBackend(local);
	const sameTags =
		JSON.stringify([...sent.tags].sort()) === JSON.stringify([...(server.tags ?? [])].sort());
	const fuelMatches =
		sent.category !== 'fuel' ||
		((sent.mileage ?? null) === (server.mileage ?? null) &&
			(sent.volume ?? null) === (server.volume ?? null) &&
			(sent.fuelType ?? null) === (server.fuelType ?? null));
	return !(
		Math.abs(sent.expenseAmount - server.expenseAmount) < AMOUNT_EPSILON &&
		toEpochSeconds(sent.date) === toEpochSeconds(server.date) &&
		sent.vehicleId === server.vehicleId &&
		sent.category === server.category &&
		sameTags &&
		(sent.description || '') === (server.description || '') &&
		(sent.location || '') === (server.location || '') &&
		(sent.sourceId ?? null) === (server.sourceId ?? null) &&
		fuelMatches
	);
}

type SingleSyncResult = {
	success: boolean;
	conflict?: SyncConflict;
	error?: string;
	failureKind?: SyncFailureKind;
	serverId?: string;
	serverUpdatedAt?: string;
	userMessage?: string;
};

function conflictWith(
	local: OfflineExpense,
	server: BackendExpenseResponse,
	owner: string | null
): SyncConflict {
	return { id: local.id, localExpense: local, serverExpense: fromBackendExpense(server), owner };
}

function wasEditedOnServer(row: BackendExpenseResponse): boolean {
	return !!row.createdAt && !!row.updatedAt && row.createdAt !== row.updatedAt;
}

async function uploadPhotosInOrder(
	photoKey: string,
	serverId: string,
	owner: string | null
): Promise<void> {
	const photos = await loadPendingPhotos(photoKey);
	for (const [index, photo] of photos.entries()) {
		await expenseApi.uploadPhoto('expense', serverId, photo, queuedFor(owner));
		await savePendingPhotos(photoKey, photos.slice(index + 1));
	}
}

function conflictedIds(): Set<string> {
	return new Set(syncConflicts.current.map(conflict => conflict.localExpense.id));
}

export function retryableExpenses(): OfflineExpense[] {
	const conflicted = conflictedIds();
	return getPendingExpenses().filter(expense => !conflicted.has(expense.id));
}

export function sendableChanges(skipConflicted = true): OfflineExpenseChange[] {
	const conflicted = skipConflicted ? conflictedIds() : new Set<string>();
	return getPendingChanges().filter(change => change.serverId && !conflicted.has(change.id));
}

class ExpenseDelivery {
	retry: (id: string) => void = () => {};
	private retryCount = new Map<string, number>();
	private photoUploads = new Map<string, Promise<void>>();
	private sending = new Set<string>();

	async send({ result, skipConflicted, owner }: SyncRun): Promise<boolean> {
		if (currentOfflineQueueOwner() !== owner) return true;
		const pending = skipConflicted ? retryableExpenses() : getPendingExpenses();
		await this.syncExpenses(pending, result, owner);
		await this.syncChanges(result, skipConflicted, owner);
		return true;
	}

	forgetRetries(id: string): void {
		this.retryCount.delete(id);
	}

	private async syncChanges(
		result: SyncResult,
		skipConflicted: boolean,
		owner: string | null
	): Promise<void> {
		if (result.signedOut || loadOfflineChanges().length === 0) return;
		const { syncQueuedChanges } = await import('./sync-changes');
		if (currentOfflineQueueOwner() !== owner) return;
		await syncQueuedChanges(result, {
			pending: sendableChanges(skipConflicted),
			sending: this.sending,
			owner,
			signInMessage,
			retry: id => this.retry(id)
		});
	}

	private async syncExpenses(
		expenses: OfflineExpense[],
		result: SyncResult,
		owner: string | null
	): Promise<void> {
		const groups = groupByVehicle(expenses);
		let signedOut = false;
		const replayGroups = async (): Promise<void> => {
			for (let group = groups.shift(); group; group = groups.shift()) {
				for (const expense of group) {
					if (signedOut) {
						result.failed++;
						result.errors.push(SIGN_IN_TO_SYNC);
						continue;
					}
					if ((await this.replayExpense(expense, result, owner)) === 'auth') signedOut = true;
				}
			}
		};
		const lanes = Math.min(MAX_PARALLEL_VEHICLES, groups.length);
		await Promise.all(Array.from({ length: lanes }, replayGroups));

		if (signedOut) result.signedOut = true;
	}

	private async replayExpense(
		expense: OfflineExpense,
		result: SyncResult,
		owner: string | null
	): Promise<SyncFailureKind | undefined> {
		const config = syncConfig.current;
		try {
			const syncResult = await this.sendCreate(expense, owner);

			if (syncResult.success) {
				result.synced++;
				await markExpenseAsSynced(expense.id, syncResult.serverId, {
					expense,
					updatedAt: syncResult.serverUpdatedAt
				});
				if (currentOfflineQueueOwner() === owner) {
					rememberSynced({
						...expense,
						...(syncResult.serverId && { serverId: syncResult.serverId })
					});
				}
				clearSaveFailure(expense.id);
				this.retryCount.delete(expense.id);
			} else if (syncResult.conflict) {
				result.conflicts.push(syncResult.conflict);
			} else if (syncResult.failureKind === 'terminal') {
				const reason = syncResult.error || 'Entry needs attention';
				await this.recordFailure(expense.id, reason, { park: true, serverId: syncResult.serverId });
				this.retryCount.delete(expense.id);
				result.needsAttention++;
				result.errors.push(reason);
			} else if (syncResult.failureKind === 'auth') {
				result.failed++;
				result.errors.push(syncResult.error || SIGN_IN_TO_SYNC);
				await this.recordFailure(expense.id, syncResult.userMessage || SIGN_IN_TO_SYNC);
			} else {
				result.failed++;
				result.errors.push(syncResult.error || 'Unknown error');
				await this.recordFailure(
					expense.id,
					syncResult.userMessage || syncResult.error || 'Unknown error'
				);

				const retries = this.retryCount.get(expense.id) || 0;
				if (retries < config.maxRetries) {
					this.retryCount.set(expense.id, retries + 1);
					setTimeout(
						() => {
							this.retrySingleExpense(expense, owner);
						},
						config.retryDelay * Math.pow(2, retries)
					);
				}
			}
			return syncResult.failureKind;
		} catch (error) {
			result.failed++;
			result.errors.push(`Failed to sync expense ${expense.id}: ${error}`);
			return undefined;
		}
	}

	private async sendCreate(
		expense: OfflineExpense,
		owner: string | null
	): Promise<SingleSyncResult> {
		const handlers: OutboxHandlers<'expense.create', SingleSyncResult> = {
			'expense.create': op => this.syncSingleExpense(op.payload, owner)
		};
		this.sending.add(expense.id);
		try {
			return await handleOp(handlers, toOutboxOp(expense));
		} finally {
			this.sending.delete(expense.id);
		}
	}

	private async syncSingleExpense(
		expense: OfflineExpense,
		owner: string | null
	): Promise<SingleSyncResult> {
		try {
			let serverId = expense.serverId;
			let serverUpdatedAt: string | undefined;
			if (!serverId) {
				if (isIncompleteFuelExpense(expense)) {
					return { success: false, failureKind: 'terminal', error: INCOMPLETE_FUEL_REASON };
				}

				const saved = await this.postExpense(expense, owner);
				if (wasEditedOnServer(saved) && serverCopyDiffers(expense, saved)) {
					return { success: false, conflict: conflictWith(expense, saved, owner) };
				}
				serverId = saved.id;
				serverUpdatedAt = saved.updatedAt;
			}

			const delivered = await this.deliverQueuedPhotos(expense, serverId, owner);
			return serverUpdatedAt ? { ...delivered, serverUpdatedAt } : delivered;
		} catch (error) {
			const lost = lostTheCar(error) ? CAR_NOT_AVAILABLE : null;
			const failureKind = classifySyncFailure(error);
			return {
				success: false,
				failureKind,
				error: lost ?? extractErrorMessage(error, 'Unknown error'),
				userMessage:
					lost ?? (failureKind === 'auth' ? signInMessage(error) : userFacingErrorMessage(error))
			};
		}
	}

	private async deliverQueuedPhotos(
		expense: OfflineExpense,
		serverId: string,
		owner: string | null
	): Promise<SingleSyncResult> {
		try {
			await this.uploadQueuedPhotos(expense, serverId, owner);
			return { success: true, serverId };
		} catch (error) {
			if (classifySyncFailure(error) !== 'terminal') throw error;
			return {
				success: false,
				failureKind: 'terminal',
				error: `${PHOTO_UPLOAD_FAILED}: ${extractErrorMessage(error, 'Unknown error')}`,
				serverId
			};
		}
	}

	private postExpense(expense: OfflineExpense, owner: string | null) {
		return apiClient.post<BackendExpenseResponse>(
			'/expenses',
			{
				...offlineExpenseToBackend(expense),
				clientId: expense.clientId,
				timeZone: userTimeZone()
			},
			queuedFor(owner)
		);
	}

	private async keepLocalCopy(
		expense: OfflineExpense,
		serverId: string,
		owner: string | null
	): Promise<string> {
		try {
			return (await this.overwriteServerCopy(expense, serverId, owner)).id;
		} catch (error) {
			if (!(error instanceof ApiError && error.statusCode === 404)) throw error;
			const recreated = await this.postExpense(expense, owner);
			if (recreated.id === serverId) throw error;
			return recreated.id;
		}
	}

	private overwriteServerCopy(expense: OfflineExpense, serverId: string, owner: string | null) {
		return apiClient.put<BackendExpenseResponse>(
			`/expenses/${serverId}`,
			{
				...offlineExpenseToBackend(expense, { clearEmptyFields: true }),
				...(!expense.sourceId && { sourceType: null, sourceId: null }),
				timeZone: userTimeZone()
			},
			queuedFor(owner)
		);
	}

	private uploadQueuedPhotos(
		expense: OfflineExpense,
		serverId: string,
		owner: string | null
	): Promise<void> {
		const photoKey = queuedPhotoKey(expense);
		if (!photoKey) return Promise.resolve();
		const inFlight = this.photoUploads.get(photoKey);
		if (inFlight) return inFlight;
		const upload = uploadPhotosInOrder(photoKey, serverId, owner).finally(() =>
			this.photoUploads.delete(photoKey)
		);
		this.photoUploads.set(photoKey, upload);
		return upload;
	}

	private async retrySingleExpense(expense: OfflineExpense, owner: string | null): Promise<void> {
		if (!onlineStatus.current) return;

		await refreshOfflineQueue();
		if (!getPendingExpenses().some(e => e.id === expense.id)) return;

		try {
			const result = await this.sendCreate(expense, owner);
			if (result.success) {
				await markExpenseAsSynced(expense.id, result.serverId, {
					expense,
					updatedAt: result.serverUpdatedAt
				});
				if (currentOfflineQueueOwner() === owner) {
					rememberSynced({ ...expense, ...(result.serverId && { serverId: result.serverId }) });
				}
				clearSaveFailure(expense.id);
				this.retryCount.delete(expense.id);
				const currentExpenses = offlineExpenseQueue.current;

				offlineExpenseQueue.current = currentExpenses.map(e =>
					e.id === expense.id ? { ...e, synced: true } : e
				);
			} else if (result.conflict) {
				this.retryCount.delete(expense.id);
				if (currentOfflineQueueOwner() !== owner) return;

				const already = syncConflicts.current.some(
					c => c.localExpense.id === result.conflict?.localExpense.id
				);

				if (!already) {
					syncConflicts.current = [...syncConflicts.current, result.conflict];
					syncState.current = 'error';
				}
			} else if (result.failureKind === 'terminal') {
				await this.recordFailure(expense.id, result.error || 'Entry needs attention', {
					park: true,
					serverId: result.serverId
				});
				this.retryCount.delete(expense.id);
			} else {
				await this.recordFailure(expense.id, result.userMessage || result.error || 'Unknown error');
			}
		} catch (error) {
			if (import.meta.env.DEV) console.error('Retry failed for expense:', expense.id, error);
		}
	}

	async resolveCreateConflict(
		conflict: SyncConflict,
		resolution: 'keep_local' | 'keep_server'
	): Promise<boolean> {
		const local = conflict.localExpense;
		try {
			const serverId =
				resolution === 'keep_local'
					? await this.keepLocalCopy(local, conflict.serverExpense.id, conflict.owner ?? null)
					: conflict.serverExpense.id;
			const delivered = await this.deliverQueuedPhotos(local, serverId, conflict.owner ?? null);
			if (delivered.success) {
				await markExpenseAsSynced(local.id);
			} else {
				await this.recordFailure(local.id, delivered.error ?? 'Entry needs attention', {
					park: true,
					serverId
				});
			}
			return true;
		} catch (error) {
			if (import.meta.env.DEV) console.error('Failed to resolve conflict:', error);
			if (!(error instanceof ApiError && error.statusCode === 400)) return false;
			await this.recordFailure(local.id, extractErrorMessage(error, 'Entry needs attention'), {
				park: true
			});
			return true;
		}
	}

	async recordFailure(
		id: string,
		reason: string,
		options: { park?: boolean; serverId?: string | undefined } = {}
	): Promise<void> {
		const before = loadOfflineExpenses().find(entry => entry.id === id);
		if (options.park) await markExpenseNeedsAttention(id, reason, options.serverId);
		else await noteSyncError(id, reason);
		const after = loadOfflineExpenses().find(entry => entry.id === id);
		const firstFailure = !before?.lastError && !before?.needsAttention;
		const nowRefused = !!options.park && !before?.needsAttention;
		if (before && after && (firstFailure || nowRefused)) {
			announceSaveFailure(after, reason, () => this.retry(id));
		}
	}
}

export const expenseDelivery = new ExpenseDelivery();
