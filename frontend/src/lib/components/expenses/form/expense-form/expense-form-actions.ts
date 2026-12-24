import { expenseApi } from '#lib/services/expense-api.ts';
import { isOdometerOrderError } from '#lib/services/odometer-api.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { clearedSinceFormOpened, type LocationsCleared } from '#lib/location/location-cleared.ts';
import { onlineStatus } from '#lib/stores/offline.svelte.ts';
import {
	addOfflineExpense,
	clearQueuedLocations,
	queueExpenseEdit
} from '#lib/utils/sync/expense-outbox.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';
import { hasRoomForQueuedPhotos } from '#lib/utils/sync/outbox-photos.ts';
import { syncedExpenseRef } from '#lib/utils/sync/queued-changes.ts';
import { classifySyncFailure } from '#lib/utils/sync/classify-failure.ts';
import { withSyncManager } from '#lib/utils/sync/sync-loader.ts';
import { buildSplitConfig } from '#lib/utils/expense-helpers.ts';
import { gotoDynamic } from '#lib/utils/navigation.ts';
import { scheduleDelete } from '#lib/utils/pending-deletes.svelte.ts';
import { isNetworkFailure, saveEdit } from '#lib/utils/pending-edits.svelte.ts';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import type { Expense, ExpenseCategory } from '#lib/types/index.ts';
import { m } from '#lib/paraglide/messages.js';
import { offlineEditChanges, toOfflineExpense, type ParsedExpenseForm } from '../offline-expense';
import { buildExpenseData } from './expense-payload';
import { rememberQuickAdd } from './quick-add-memory';
import { announceAdded, savedToast, withoutDuplicateOffer } from './saved-toast';
import {
	canQueueFailedSave,
	offlineQueuedMessage,
	queuedPhotosFullMessage,
	submitFailureMessage,
	unqueuedAfterSessionEndMessage,
	unqueuedSaveMessage
} from './expense-submit-outcome';
import type { ExpenseFormState } from './expense-form-state.svelte';

const recordSavedExpense = () =>
	import('#lib/utils/pwa-invite.ts').then(
		invite => invite.recordSavedExpense(),
		() => undefined
	);

export const offlineEditQueued = (): string => m.expf_offline_edit_queued();
export const offlineEditNotSaved = (): string => m.expf_offline_edit_not_saved();
export const offlineEditNeedsConnection = (): string => m.expf_offline_edit_needs_connection();

const saveClientIds = new WeakMap<ExpenseFormState, string>();

function saveClientId(state: ExpenseFormState): string {
	let clientId = saveClientIds.get(state);
	if (!clientId) {
		clientId = crypto.randomUUID();
		saveClientIds.set(state, clientId);
	}
	return clientId;
}

function reportUnqueuedSave(state: ExpenseFormState, sessionEnded = false): void {
	state.submitError = sessionEnded ? unqueuedAfterSessionEndMessage() : unqueuedSaveMessage();
	appStore.addNotification({
		type: 'error',
		message: state.submitError,
		urgent: true,
		duration: 15000
	});
}

interface DeviceEdit {
	before: Expense;
	expenseData: ParsedExpenseForm;
	needsConnection: boolean;
	owner: string | null;
}

function withoutClearedPlace(
	expenseData: ParsedExpenseForm,
	cleared: LocationsCleared | null
): ParsedExpenseForm {
	if (!cleared) return expenseData;
	const { latE6: _lat, lngE6: _lng, locPrecision: _precision, ...kept } = expenseData;
	return cleared.labels ? { ...kept, location: undefined } : kept;
}

async function queueEditOnDevice(
	state: ExpenseFormState,
	{ before, expenseData, needsConnection, owner }: DeviceEdit
): Promise<boolean> {
	if (needsConnection) {
		state.submitError = offlineEditNeedsConnection();
		return false;
	}
	const clearedBefore = clearedSinceFormOpened(owner, state.openedAt);
	const changes = offlineEditChanges(before, withoutClearedPlace(expenseData, clearedBefore));
	const stored = await queueExpenseEdit(syncedExpenseRef(before), changes, owner);
	if (currentOfflineQueueOwner() !== owner) return false;
	const clearedDuringWrite = !clearedBefore && clearedSinceFormOpened(owner, state.openedAt);
	if (stored && clearedDuringWrite) await clearQueuedLocations(clearedDuringWrite.labels);
	if (!stored) {
		state.submitError = offlineEditNotSaved();
		return false;
	}
	appStore.addNotification({ type: 'info', message: offlineEditQueued() });
	return true;
}

async function photosToQueue(state: ExpenseFormState, shrink: boolean): Promise<File[] | null> {
	const files = [...state.pendingFiles];
	const queued =
		shrink && files.length > 0
			? await import('#lib/utils/shrink-photo.ts')
					.then(module => module.shrinkPhotos(files))
					.catch(() => files)
			: files;
	if (await hasRoomForQueuedPhotos(queued)) return queued;
	state.submitError = queuedPhotosFullMessage();
	appStore.addNotification({ type: 'error', message: state.submitError, duration: 15000 });
	return null;
}

function keepQueuedDataOnDevice(): void {
	void import('#lib/utils/device-storage.ts')
		.then(module => module.keepDeviceDataOnce())
		.catch(() => undefined);
}

async function uploadPendingPhotos(state: ExpenseFormState, entityId: string): Promise<void> {
	if (state.pendingFiles.length === 0) return;
	let failCount = 0;
	for (const file of state.pendingFiles) {
		try {
			await expenseApi.uploadPhoto('expense', entityId, file);
		} catch {
			failCount++;
		}
	}
	if (failCount > 0) {
		appStore.addNotification({
			type: 'warning',
			message:
				failCount === 1
					? m.expf_photos_upload_failed_one({ count: failCount })
					: m.expf_photos_upload_failed({ count: failCount })
		});
	}
	state.pendingFiles = [];
}

export async function submitExpense(state: ExpenseFormState): Promise<void> {
	const { expenseId, returnTo } = state.ctx;
	state.submitError = null;
	if (!state.validateForm()) {
		Object.keys(state.formData).forEach(field => {
			state.touched[field] = true;
		});
		return;
	}

	state.isSubmitting = true;

	const expenseData = buildExpenseData(state.formData, {
		currency: state.moneyCurrency,
		sourceType: state.sourceType,
		sourceId: state.sourceId,
		cleared: clearedSinceFormOpened(authStore.user?.id, state.openedAt)
	});
	const createPayload = { ...expenseData, paidByDriverId: state.paidByDriverId };
	const isSplitCreate = state.isSplit && state.selectedVehicleIds.length >= 2;
	const clientId = saveClientId(state);
	const queueOwner = currentOfflineQueueOwner();
	const rememberEntry = () => {
		rememberQuickAdd(state.formData.vehicleId, state.formData.category);
		void recordSavedExpense();
	};

	try {
		if (state.isGroupEditMode && state.groupId) {
			const splitConfig = buildSplitConfig(
				state.splitMethod,
				state.selectedVehicleIds,
				state.splitAllocations
			);
			await expenseApi.updateSplitExpense(state.groupId, {
				splitConfig,
				totalAmount: parseFloat(state.formData.amount)
			});

			appStore.addNotification({
				type: 'success',
				message: m.expf_split_updated()
			});
			gotoDynamic(returnTo);
		} else if (state.isEditMode) {
			const payerChanged = state.paidByDriverId !== (state.originalExpense?.paidByDriverId ?? null);
			const payload = {
				...expenseData,
				...(payerChanged && { paidByDriverId: state.paidByDriverId }),
				sourceType: state.clearsFinancingLink ? null : undefined,
				sourceId: state.clearsFinancingLink ? null : undefined
			};
			const before = state.originalExpense;
			const needsConnection = payerChanged || state.clearsFinancingLink;
			const deviceEdit = before && { before, expenseData, needsConnection, owner: queueOwner };
			const sameAccount = () => currentOfflineQueueOwner() === queueOwner;
			if (deviceEdit && !onlineStatus.current) {
				if (!(await queueEditOnDevice(state, deviceEdit))) return;
			} else if (before && deviceEdit) {
				const paidBy = payerChanged ? { paidByDriverId: state.paidByDriverId } : {};
				try {
					await saveEdit(
						before,
						{ ...before, ...expenseData, ...paidBy },
						payload,
						savedToast(state),
						state.openedAt
					);
				} catch (error) {
					if (!sameAccount()) return;
					if (!isNetworkFailure(error)) throw error;
					if (!(await queueEditOnDevice(state, deviceEdit))) return;
					await withSyncManager(manager => manager.requestAutoSync());
				}
				if (!sameAccount()) return;
			} else {
				await expenseApi.updateExpense(expenseId!, payload);
				appStore.addNotification({ type: 'success', message: m.expf_expense_updated() });
			}
			gotoDynamic(returnTo);
		} else if (isSplitCreate) {
			const splitConfig = buildSplitConfig(
				state.splitMethod,
				state.selectedVehicleIds,
				state.splitAllocations
			);
			const result = await expenseApi.createSplitExpense({
				splitConfig,
				category: state.formData.category as ExpenseCategory,
				tags: state.formData.tags.length > 0 ? state.formData.tags : undefined,
				date: expenseData.date,
				description: state.formData.description || undefined,
				totalAmount: parseFloat(state.formData.amount)
			});

			const firstSibling = result.siblings[0];
			if (firstSibling) {
				await uploadPendingPhotos(state, firstSibling.id);
			}

			void recordSavedExpense();
			appStore.addNotification({
				type: 'success',
				message: m.expf_split_created()
			});
			gotoDynamic(returnTo);
		} else if (
			onlineStatus.current &&
			(await addOfflineExpense(
				toOfflineExpense(expenseData),
				[...state.pendingFiles],
				clientId,
				queueOwner
			))
		) {
			rememberEntry();
			const toast = withoutDuplicateOffer(savedToast(state));
			await withSyncManager(manager => manager.syncSoon());
			gotoDynamic(returnTo);
			announceAdded(await toast, {
				clientId,
				vehicleType: state.vehicle?.vehicleType,
				payload: createPayload
			});
		} else if (onlineStatus.current) {
			const toast = withoutDuplicateOffer(savedToast(state));
			const created = await expenseApi.createExpense(createPayload, clientId);

			await uploadPendingPhotos(state, created.id);
			rememberEntry();
			gotoDynamic(returnTo);

			announceAdded(await toast, {
				clientId,
				vehicleType: state.vehicle?.vehicleType,
				payload: createPayload,
				created
			});
		} else {
			const photos = await photosToQueue(state, true);
			if (!photos) return;
			const queued = await addOfflineExpense(
				toOfflineExpense(expenseData),
				photos,
				clientId,
				queueOwner
			);

			if (!queued) {
				reportUnqueuedSave(state);
				return;
			}

			keepQueuedDataOnDevice();
			rememberEntry();
			appStore.addNotification({
				type: 'info',
				message: m.expf_saved_offline()
			});

			gotoDynamic(returnTo);
		}
	} catch (error) {
		if (import.meta.env.DEV) console.error('Failed to save expense:', error);

		const failureKind = classifySyncFailure(error);

		if (canQueueFailedSave({ isEditMode: state.isEditMode, isSplitCreate, failureKind })) {
			const photos = await photosToQueue(state, false);
			if (!photos) return;
			const queued = await addOfflineExpense(
				toOfflineExpense(expenseData),
				photos,
				clientId,
				queueOwner
			);

			if (!queued) {
				reportUnqueuedSave(state, failureKind === 'auth');
				return;
			}

			keepQueuedDataOnDevice();
			rememberEntry();
			appStore.addNotification({
				type: 'warning',
				message: offlineQueuedMessage(failureKind)
			});
			await withSyncManager(manager => manager.requestAutoSync());

			gotoDynamic(returnTo);
		} else if (isOdometerOrderError(error)) {
			state.refuseMileage(userFacingErrorMessage(error));
		} else {
			state.submitError = submitFailureMessage(error);
		}
	} finally {
		state.isSubmitting = false;
	}
}

export function deleteExpense(state: ExpenseFormState): Promise<void> {
	const expense = state.originalExpense;
	if (state.ctx.expenseId && expense && !authStore.user?.demo) {
		scheduleDelete(
			state.groupId ? { ...expense, groupId: state.groupId } : expense,
			undefined,
			state.vehicles.find(v => v.id === expense.vehicleId)?.vehicleType
		);
		state.showDeleteConfirm = false;
		gotoDynamic(state.ctx.returnTo);
	}
	return Promise.resolve();
}
