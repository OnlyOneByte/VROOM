import { apiClient, type ApiOptions } from '#lib/services/api-client.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import { userTimeZone } from '#lib/services/analytics-api.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import type { Expense } from '#lib/types/index.ts';
import { ApiError, userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import {
	applyExpenseChanges,
	dropUnsentDeletes,
	markExpenseNeedsAttention,
	noteSyncError,
	rebaseQueuedChange,
	removeOfflineExpense,
	settleSentChange,
	type ExpenseChanges,
	type OfflineExpense,
	type OfflineExpenseChange
} from '../offline-storage';
import { clearSaveFailure, saveFailureToastId } from './announce-failure';
import {
	handleOp,
	inSendOrder,
	toOutboxOp,
	type ExpenseDeleteOp,
	type ExpenseUpdateOp,
	type OutboxHandlers
} from './outbox-ops';
import { classifySyncFailure } from './classify-failure';
import { queuedFor } from './queued-for';
import { rememberDeliveredChange } from './queued-changes';
import type { SyncConflict } from './sync-state.svelte';

export interface ChangeTally {
	synced: number;
	failed: number;
	needsAttention: number;
	conflicts: SyncConflict[];
	errors: string[];
}

interface ChangeRun {
	pending: OfflineExpenseChange[];
	sending: ReadonlySet<string>;
	owner: string | null;
	signInMessage: string;
	retry: (id: string) => void;
}

const CHANGE_GONE_MESSAGE =
	'The expense was deleted or you no longer have access to it, so your change was dropped.';
const DELETE_GONE_MESSAGE = 'An expense you deleted offline was already gone.';

type DeliveredChange =
	| { status: 'sent' | 'dropped' | 'auth' }
	| { status: 'failed' | 'parked'; message: string }
	| { status: 'conflict'; conflict: SyncConflict };

function announceChangeFailure(
	change: OfflineExpenseChange,
	message: string,
	retry?: () => void
): void {
	appStore.addNotification({
		type: 'error',
		urgent: true,
		message:
			change.kind === 'delete'
				? "An expense you deleted offline wasn't deleted"
				: "Changes you made offline to an expense weren't saved",
		description: message,
		toastId: saveFailureToastId(change.id),
		duration: Number.POSITIVE_INFINITY,
		...(retry && { action: { label: 'Retry', onClick: retry } })
	});
}

function isChangedElsewhere(error: unknown): boolean {
	return error instanceof ApiError && error.code === 'EXPENSE_CHANGED';
}

function isGone(error: unknown): boolean {
	if (!(error instanceof ApiError)) return false;
	if (error.statusCode === 404) return true;
	return error.statusCode === 403 && error.code === 'ForbiddenError';
}

function changesToBackend(changes: ExpenseChanges): Record<string, unknown> {
	const { amount, charge, volume, currency: _currency, ...rest } = changes;
	const measured = 'charge' in changes || 'volume' in changes;
	return {
		...rest,
		...(amount !== undefined && { expenseAmount: amount }),
		...(measured && { volume: charge ?? volume ?? null })
	};
}

type ChangeOp = ExpenseUpdateOp | ExpenseDeleteOp;

const changeHandlers = (as: ApiOptions): OutboxHandlers<ChangeOp['kind'], string | undefined> => ({
	'expense.update': async op => {
		const saved = await apiClient.put<{ updatedAt?: string } | undefined>(
			`/expenses/${op.payload.serverId}`,
			{
				...changesToBackend(op.payload.changes ?? {}),
				timeZone: userTimeZone(),
				...(op.expectedRevision && { expectedUpdatedAt: op.expectedRevision })
			},
			as
		);
		return saved?.updatedAt;
	},
	'expense.delete': async op => {
		const query = op.expectedRevision
			? `?expectedUpdatedAt=${encodeURIComponent(op.expectedRevision)}`
			: '';
		await apiClient.delete(`/expenses/${op.payload.serverId}${query}`, as);
		return undefined;
	}
});

function changeConflict(change: OfflineExpenseChange, server: Expense): SyncConflict {
	const base: OfflineExpense = {
		id: change.id,
		vehicleId: server.vehicleId,
		tags: server.tags,
		category: server.category,
		amount: server.amount,
		date: server.date,
		...(server.mileage != null && { mileage: server.mileage }),
		...(server.volume != null && { volume: server.volume }),
		...(server.charge != null && { charge: server.charge }),
		...(server.fuelType && { fuelType: server.fuelType }),
		...(server.description && { description: server.description }),
		...(server.location && { location: server.location }),
		timestamp: change.timestamp,
		synced: false,
		serverId: server.id
	};
	return {
		id: change.id,
		change,
		localExpense: change.kind === 'update' ? applyExpenseChanges(base, change.changes ?? {}) : base,
		serverExpense: server
	};
}

async function dropChange(change: OfflineExpenseChange, error: unknown): Promise<void> {
	await removeOfflineExpense(change.id);
	clearSaveFailure(change.id);
	const alreadyDeleted =
		change.kind === 'delete' && error instanceof ApiError && error.statusCode === 404;
	if (alreadyDeleted) {
		rememberDeliveredChange(change, undefined);
		appStore.addNotification({ type: 'info', message: DELETE_GONE_MESSAGE });
	} else {
		announceChangeFailure(change, CHANGE_GONE_MESSAGE);
	}
}

async function conflictFor(
	change: OfflineExpenseChange,
	serverId: string
): Promise<DeliveredChange> {
	try {
		const server = await expenseApi.getExpense(serverId);
		return { status: 'conflict', conflict: changeConflict(change, server) };
	} catch (error) {
		if (isGone(error)) {
			await dropChange(change, error);
			return { status: 'dropped' };
		}
		const message = userFacingErrorMessage(error);
		await noteSyncError(change.id, message);
		return { status: 'failed', message };
	}
}

async function deliverChange(op: ChangeOp, run: ChangeRun): Promise<DeliveredChange> {
	const change = op.payload;
	const serverId = change.serverId;
	if (!serverId) return { status: 'dropped' };
	try {
		const updatedAt = await handleOp(changeHandlers(queuedFor(run.owner)), op);
		rememberDeliveredChange(change, updatedAt);
		await settleSentChange(change, updatedAt);
		clearSaveFailure(change.id);
		return { status: 'sent' };
	} catch (error) {
		if (isGone(error)) {
			await dropChange(change, error);
			return { status: 'dropped' };
		}
		if (isChangedElsewhere(error)) return conflictFor(change, serverId);
		const kind = classifySyncFailure(error);
		if (kind === 'auth') {
			await noteSyncError(change.id, run.signInMessage);
			return { status: 'auth' };
		}
		const message = userFacingErrorMessage(error);
		if (kind === 'terminal') {
			await markExpenseNeedsAttention(change.id, message);
			announceChangeFailure(change, message, () => run.retry(change.id));
			return { status: 'parked', message };
		}
		await noteSyncError(change.id, message);
		if (!change.lastError) announceChangeFailure(change, message);
		return { status: 'failed', message };
	}
}

function tally(result: ChangeTally, delivered: DeliveredChange, signInMessage: string): void {
	if (delivered.status === 'sent' || delivered.status === 'dropped') result.synced++;
	else if (delivered.status === 'conflict') result.conflicts.push(delivered.conflict);
	else if (delivered.status === 'parked') result.needsAttention++;
	else result.failed++;
	if (delivered.status === 'auth') result.errors.push(signInMessage);
	else if (delivered.status === 'failed' || delivered.status === 'parked') {
		result.errors.push(delivered.message);
	}
}

export async function syncQueuedChanges(result: ChangeTally, run: ChangeRun): Promise<void> {
	await dropUnsentDeletes(run.sending);
	for (const op of inSendOrder(run.pending.map(change => toOutboxOp(change)))) {
		const delivered = await deliverChange(op, run);
		tally(result, delivered, run.signInMessage);
		if (delivered.status === 'auth') return;
	}
}

export async function resolveChangeConflict(
	conflict: SyncConflict,
	change: OfflineExpenseChange,
	resolution: 'keep_local' | 'keep_server'
): Promise<boolean> {
	if (resolution === 'keep_server') {
		return settleSentChange(change, conflict.serverExpense.updatedAt);
	}
	return rebaseQueuedChange(change.id, conflict.serverExpense.updatedAt);
}
