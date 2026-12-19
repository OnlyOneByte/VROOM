import type {
	OfflineExpense,
	OfflineExpenseChange,
	OutboxEntry
} from '#lib/utils/sync/expense-outbox.ts';

export interface OpAttention {
	parked: boolean;
	reason?: string;
	lastError?: string;
}

interface Op<K extends string, P> {
	kind: K;
	clientId: string;
	payload: P;
	expectedRevision?: string;
	attention?: OpAttention;
}

export type ExpenseCreateOp = Op<'expense.create', OfflineExpense>;
export type ExpenseUpdateOp = Op<'expense.update', OfflineExpenseChange>;
export type ExpenseDeleteOp = Op<'expense.delete', OfflineExpenseChange>;
export type OutboxOp = ExpenseCreateOp | ExpenseUpdateOp | ExpenseDeleteOp;
export type OutboxOpKind = OutboxOp['kind'];
export type OpOf<K extends OutboxOpKind> = Extract<OutboxOp, { kind: K }>;

export type OutboxHandlers<K extends OutboxOpKind, R> = {
	[Kind in K]: (op: OpOf<Kind>) => Promise<R>;
};

const OP_ORDER: readonly OutboxOpKind[] = ['expense.create', 'expense.update', 'expense.delete'];

function attentionOf(entry: OutboxEntry): OpAttention | undefined {
	if (!entry.needsAttention && !entry.lastError) return undefined;
	return {
		parked: !!entry.needsAttention,
		...(entry.attentionReason !== undefined && { reason: entry.attentionReason }),
		...(entry.lastError !== undefined && { lastError: entry.lastError })
	};
}

type OpForEntry<E extends OutboxEntry> = E extends OfflineExpenseChange
	? ExpenseUpdateOp | ExpenseDeleteOp
	: ExpenseCreateOp;

export function toOutboxOp<E extends OutboxEntry>(entry: E): OpForEntry<E> {
	return opFor(entry) as OpForEntry<E>;
}

function isChange(entry: OutboxEntry): entry is OfflineExpenseChange {
	return entry.kind === 'update' || entry.kind === 'delete';
}

function opFor(entry: OutboxEntry): OutboxOp {
	const attention = attentionOf(entry);
	const flags = attention ? { attention } : {};
	if (!isChange(entry)) {
		return {
			kind: 'expense.create',
			clientId: entry.clientId ?? entry.id,
			payload: entry,
			...flags
		};
	}
	return {
		kind: entry.kind === 'update' ? 'expense.update' : 'expense.delete',
		clientId: entry.id,
		payload: entry,
		...(entry.baseUpdatedAt !== undefined && { expectedRevision: entry.baseUpdatedAt }),
		...flags
	};
}

export function inSendOrder<T extends OutboxOp>(ops: T[]): T[] {
	return OP_ORDER.flatMap(kind => ops.filter(op => op.kind === kind));
}

export function handleOp<K extends OutboxOpKind, R>(
	handlers: OutboxHandlers<K, R>,
	op: OpOf<K>
): Promise<R> {
	const handler = handlers[op.kind as K] as (op: OpOf<K>) => Promise<R>;
	return handler(op);
}
