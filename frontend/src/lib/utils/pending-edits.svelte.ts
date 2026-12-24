import { SvelteMap } from 'svelte/reactivity';
import { appStore } from '#lib/stores/app.svelte.ts';
import {
	clearedMeasurements,
	toBackendExpense,
	type ClearableMeasurement
} from '#lib/services/api-transformer.ts';
import { expenseApi } from '#lib/services/expense-api.ts';
import type { Expense } from '#lib/types/index.ts';
import {
	ApiError,
	RequestTimeoutError,
	isForbiddenError,
	userFacingErrorMessage
} from '#lib/utils/error-handling.ts';
import type { PendingRowState } from '#lib/utils/sync/pending-rows.ts';
import { UNDO_WINDOW_MS } from '#lib/utils/pending-deletes.svelte.ts';
import { authStore, onSignOut } from '#lib/stores/auth.svelte.ts';
import { clearedSinceFormOpened } from '#lib/location/location-cleared.ts';

type EditPayload = Parameters<typeof expenseApi.updateExpense>[1];

interface SentEdit {
	payload: EditPayload;
	clearedFields: ReadonlySet<ClearableMeasurement> | undefined;
}

function withoutClearedLocation(payload: EditPayload, openedAt: number): EditPayload {
	const cleared = clearedSinceFormOpened(authStore.user?.id, openedAt);
	if (!cleared) return payload;
	const next = { ...payload };
	delete next.latE6;
	delete next.lngE6;
	delete next.locPrecision;
	if (cleared.labels) delete next.location;
	return next;
}

interface PendingEdit {
	before: Expense;
	after: Expense;
	payload: EditPayload;
	clearedFields?: ReadonlySet<ClearableMeasurement>;
	openedAt: number;
	status: 'saving' | 'saved' | 'failed' | 'conflict';
	error?: string;
	seq: number;
	savedAt?: string;
	undo?: boolean;
	undoneAt?: string;
	undoSeq?: number;
	undid?: Expense;
	landedAt?: number;
	undidLandedAt?: number;
	expected?: string | null;
	currentUpdatedAt?: string | null;
	retried?: boolean;
	forbidden?: boolean;
}

export const EXPENSE_CHANGED_MESSAGE = 'This expense changed elsewhere';

export const EDIT_TIMEOUT_MS = 15_000;

const toastId = (id: string) => `expense-edit-${id}`;

const edits = new SvelteMap<string, PendingEdit>();
const inFlight = new SvelteMap<string, Promise<void>>();
const versions = new SvelteMap<string, string>();
const latest = new SvelteMap<string, Expense>();
const ownStamps = new SvelteMap<string, readonly string[]>();
const timedOut = new SvelteMap<string, SentEdit>();
let nextSeq = 0;
let owner: string | undefined;
let epoch = 0;

function account(): number {
	const id = authStore.user?.id;
	if (id !== owner) {
		resetPendingEdits();
		owner = id;
		epoch++;
	}
	return epoch;
}

onSignOut(() => {
	resetPendingEdits();
	owner = undefined;
	epoch++;
});

function noteVersion(id: string, updatedAt: string | undefined): void {
	const known = versions.get(id);
	if (updatedAt && (!known || updatedAt > known)) versions.set(id, updatedAt);
}

function settle(id: string, seq: number, change: Partial<PendingEdit>): boolean {
	const entry = edits.get(id);
	if (entry?.seq !== seq) return false;
	edits.set(id, { ...entry, ...change });
	return true;
}

function changedElsewhere(error: unknown): { updatedAt: string | null } | null {
	if (!(error instanceof ApiError) || error.code !== 'EXPENSE_CHANGED') return null;
	const current = error.details?.['updatedAt'];
	return { updatedAt: typeof current === 'string' ? current : null };
}

function reportConflict(id: string, seq: number, updatedAt: string | null): void {
	if (
		!settle(id, seq, {
			status: 'conflict',
			error: EXPENSE_CHANGED_MESSAGE,
			currentUpdatedAt: updatedAt
		})
	)
		return;
	appStore.addNotification({
		type: 'error',
		message: EXPENSE_CHANGED_MESSAGE,
		description:
			'Apply your changes on top of the newer version, or use Reload on the expense to see it.',
		toastId: toastId(id),
		duration: Number.POSITIVE_INFINITY,
		action: { label: 'Apply my changes', onClick: () => applyMyChanges(id) }
	});
}

function landed(id: string, seq: number, saved: Expense | undefined): void {
	const stamp = saved?.updatedAt;
	noteVersion(id, stamp);
	if (stamp) ownStamps.set(id, [...(ownStamps.get(id) ?? []), stamp]);
	timedOut.delete(id);
	const entry = edits.get(id);
	if (!entry) return;
	if (entry.seq === seq) {
		edits.set(id, {
			...entry,
			status: 'saved',
			landedAt: Date.now(),
			...(!entry.undo && stamp && { savedAt: stamp })
		});
		if (entry.retried && entry.undo) {
			appStore.addNotification({
				type: 'success',
				message: 'Your changes to the expense were undone',
				toastId: toastId(id)
			});
		} else if (entry.retried) {
			appStore.addNotification({
				type: 'success',
				message: 'Expense updated successfully',
				toastId: toastId(id),
				duration: UNDO_WINDOW_MS,
				action: { label: 'Undo', onClick: () => undoEdit(id, seq) }
			});
		}
	} else if (entry.undo && entry.undoSeq === seq) {
		edits.set(id, {
			...entry,
			undidLandedAt: Date.now(),
			...(!entry.undoneAt && stamp && { undoneAt: stamp })
		});
	}
}

function sameValue(key: string, sent: unknown, stored: unknown): boolean {
	const blank = (v: unknown) => v === null || v === undefined || v === '';
	if (blank(sent) || blank(stored)) return blank(sent) && blank(stored);
	if (key === 'date') return Date.parse(String(sent)) === Date.parse(String(stored));
	return JSON.stringify(sent) === JSON.stringify(stored);
}

function sameEdit(stored: Expense, { payload, clearedFields }: SentEdit): boolean {
	const sent = toBackendExpense(payload, { isEdit: true, clearedFields }) as unknown as Record<
		string,
		unknown
	>;
	const row = toBackendExpense(stored, { isEdit: true }) as unknown as Record<string, unknown>;
	return Object.entries(sent).every(([key, value]) => sameValue(key, value, row[key]));
}

async function ownTimedOutSave(id: string): Promise<Expense | undefined> {
	const sent = timedOut.get(id);
	if (!sent) return undefined;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new RequestTimeoutError()), EDIT_TIMEOUT_MS);
	try {
		const stored = await expenseApi.getExpense(id, { signal: controller.signal });
		return sameEdit(stored, sent) ? stored : undefined;
	} catch {
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

function startRequest(
	id: string,
	{ payload, clearedFields }: SentEdit,
	expectedUpdatedAt: string | undefined
): { reply: Promise<Expense | undefined>; stop: () => void } {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(new RequestTimeoutError()), EDIT_TIMEOUT_MS);
	const reply = expenseApi.updateExpense(id, payload, {
		expectedUpdatedAt,
		signal: controller.signal,
		...(clearedFields?.size && { clearedFields })
	});
	return { reply, stop: () => clearTimeout(timer) };
}

async function put(id: string, seq: number, sent: SentEdit): Promise<void> {
	const at = account();
	const sending = edits.get(id);
	const unchecked = sending?.seq === seq && sending.expected === null;
	const expectedUpdatedAt = unchecked ? undefined : versions.get(id);
	const { reply, stop } = startRequest(id, sent, expectedUpdatedAt);
	try {
		const saved = await reply;
		if (account() !== at) return;
		landed(id, seq, saved);
	} catch (error) {
		if (account() !== at) return;
		if (error instanceof RequestTimeoutError) timedOut.set(id, sent);
		const conflict = changedElsewhere(error);
		if (conflict) {
			const own = await ownTimedOutSave(id);
			if (account() !== at) return;
			if (!own) {
				reportConflict(id, seq, conflict.updatedAt);
			} else if (sameEdit(own, sent)) {
				landed(id, seq, own);
			} else {
				noteVersion(id, own.updatedAt);
				timedOut.delete(id);
				if (edits.get(id)?.seq === seq) await put(id, seq, sent);
			}
			return;
		}
		const reason = userFacingErrorMessage(error);
		const forbidden = isForbiddenError(error);
		if (!settle(id, seq, { status: 'failed', error: reason, forbidden })) return;
		appStore.addNotification({
			type: 'error',
			message: edits.get(id)?.undo
				? "Couldn't undo your changes to the expense"
				: "Your changes to the expense weren't saved",
			description: reason,
			toastId: toastId(id),
			duration: Number.POSITIVE_INFINITY,
			...(!forbidden && { action: { label: 'Retry', onClick: () => retryEdit(id) } })
		});
	} finally {
		stop();
	}
}

function send(id: string): void {
	const at = account();
	const entry = edits.get(id);
	if (!entry) return;
	const { seq, payload, openedAt, clearedFields } = entry;
	const previous = inFlight.get(id) ?? Promise.resolve();
	const next = previous.then(() =>
		account() === at
			? put(id, seq, { payload: withoutClearedLocation(payload, openedAt), clearedFields })
			: undefined
	);
	inFlight.set(id, next);
	void next.finally(() => {
		if (inFlight.get(id) === next) inFlight.delete(id);
	});
}

export function scheduleEdit(
	before: Expense,
	after: Expense,
	payload: EditPayload,
	toast: { message: string; description?: string | undefined } = {
		message: 'Expense updated successfully'
	},
	openedAt = Date.now()
): void {
	account();
	noteVersion(before.id, before.updatedAt);
	edits.set(before.id, {
		before,
		after,
		payload,
		clearedFields: clearedMeasurements(before, payload),
		openedAt,
		status: 'saving',
		seq: ++nextSeq
	});
	appStore.addNotification({
		type: 'success',
		...toast,
		toastId: toastId(before.id),
		duration: UNDO_WINDOW_MS,
		action: { label: 'Undo', onClick: () => undoEdit(before.id) }
	});
	send(before.id);
}

function queueBehind(id: string): { previous: Promise<void> | undefined; release: () => void } {
	const previous = inFlight.get(id);
	let release!: () => void;
	const done = new Promise<void>(resolve => {
		release = resolve;
	});
	const next = (previous ?? Promise.resolve()).then(() => done);
	inFlight.set(id, next);
	void next.finally(() => {
		if (inFlight.get(id) === next) inFlight.delete(id);
	});
	return { previous, release };
}

const supersededBy = (id: string, seq: number) => (edits.get(id)?.seq ?? 0) > seq;

export async function saveEdit(
	before: Expense,
	after: Expense,
	payload: EditPayload,
	toast: { message: string; description?: string | undefined },
	openedAt = Date.now(),
	stillOpen: () => boolean = () => true
): Promise<boolean> {
	const at = account();
	const { id } = before;
	const seq = ++nextSeq;
	const { previous, release } = queueBehind(id);
	try {
		await previous;
		if (account() !== at) return false;
		noteVersion(id, before.updatedAt);
		const clearedFields = clearedMeasurements(before, payload);
		const { reply, stop } = startRequest(
			id,
			{ payload: withoutClearedLocation(payload, openedAt), clearedFields },
			before.updatedAt
		);
		let saved: Expense | undefined;
		try {
			saved = await reply;
		} catch (error) {
			if (account() === at && stillOpen()) {
				appStore.addNotification({
					type: 'error',
					message: "Your changes to the expense weren't saved",
					description: userFacingErrorMessage(error),
					toastId: toastId(id)
				});
			}
			throw error;
		} finally {
			stop();
		}
		if (account() !== at) return false;
		const current = !supersededBy(id, seq);
		if (current) {
			edits.set(id, { before, after, payload, clearedFields, openedAt, status: 'saving', seq });
		}
		landed(id, seq, saved);
		if (!stillOpen()) return false;
		appStore.addNotification({
			type: 'success',
			...toast,
			toastId: toastId(id),
			duration: UNDO_WINDOW_MS,
			...(current && { action: { label: 'Undo', onClick: () => undoEdit(id, seq) } })
		});
		return true;
	} finally {
		release();
	}
}

function restorePayload({ before, payload }: PendingEdit): EditPayload {
	return {
		vehicleId: before.vehicleId,
		tags: before.tags,
		category: before.category,
		amount: before.amount,
		date: before.date,
		mileage: before.mileage,
		volume: before.volume,
		charge: before.charge,
		fuelType: before.fuelType,
		chargerType: before.chargerType ?? null,
		description: before.description,
		location: before.location,
		currency: before.currency,
		missedFillup: before.missedFillup,
		...(payload.sourceType === null &&
			before.sourceType === 'financing' &&
			before.sourceId && { sourceType: before.sourceType, sourceId: before.sourceId }),
		...('paidByDriverId' in payload && { paidByDriverId: before.paidByDriverId ?? null }),
		...(('latE6' in payload || 'lngE6' in payload) && {
			latE6: before.latE6 ?? null,
			lngE6: before.lngE6 ?? null
		})
	};
}

export function undoEdit(id: string, seq?: number): void {
	const entry = edits.get(id);
	if (!entry || entry.undo || (seq !== undefined && entry.seq !== seq)) return;
	appStore.dismissToast(toastId(id));
	edits.set(id, {
		before: entry.before,
		after: entry.before,
		payload: restorePayload(entry),
		openedAt: entry.openedAt,
		status: 'saving',
		seq: ++nextSeq,
		undo: true,
		undoSeq: entry.seq,
		undid: entry.after,
		...(entry.landedAt !== undefined && { undidLandedAt: entry.landedAt }),
		...(entry.savedAt && { undoneAt: entry.savedAt })
	});
	send(id);
}

export function retryEdit(id: string): void {
	const entry = edits.get(id);
	if (entry?.status !== 'failed') return;
	appStore.dismissToast(toastId(id));
	edits.set(id, { ...entry, status: 'saving', error: undefined, seq: ++nextSeq, retried: true });
	send(id);
}

export function applyMyChanges(id: string): void {
	const entry = edits.get(id);
	if (entry?.status !== 'conflict') return;
	appStore.dismissToast(toastId(id));
	noteVersion(id, entry.currentUpdatedAt ?? undefined);
	edits.set(id, {
		...entry,
		status: 'saving',
		error: undefined,
		seq: ++nextSeq,
		expected: entry.currentUpdatedAt ? undefined : null
	});
	send(id);
}

export async function reloadLatest(id: string): Promise<void> {
	const entry = edits.get(id);
	if (entry?.status !== 'conflict') return;
	try {
		const fresh = await expenseApi.getExpense(id);
		if (edits.get(id) !== entry) return;
		appStore.dismissToast(toastId(id));
		edits.delete(id);
		timedOut.delete(id);
		ownStamps.delete(id);
		latest.set(id, fresh);
		noteVersion(id, fresh.updatedAt);
	} catch (error) {
		appStore.addNotification({
			type: 'error',
			message: "Couldn't load the latest version of the expense",
			description: userFacingErrorMessage(error)
		});
	}
}

function withLatest<T extends Expense>(expense: T): T {
	const fresh = latest.get(expense.id);
	if (!fresh || (expense.updatedAt && fresh.updatedAt < expense.updatedAt)) return expense;
	return { ...expense, ...fresh };
}

function olderOwnSave(entry: PendingEdit, expense: Expense): boolean {
	const stamps = ownStamps.get(expense.id);
	if (!expense.updatedAt || !stamps?.includes(expense.updatedAt)) return false;
	return entry.status !== 'saved' || expense.updatedAt !== stamps.at(-1);
}

function covers(entry: PendingEdit, expense: Expense): boolean {
	if (expense.updatedAt === entry.before.updatedAt) return true;
	if (entry.currentUpdatedAt && expense.updatedAt === entry.currentUpdatedAt) return true;
	if (olderOwnSave(entry, expense)) return true;
	return entry.undo === true && expense.updatedAt === entry.undoneAt;
}

function overlay(expense: Expense): PendingEdit | undefined {
	const entry = edits.get(expense.id);
	if (!entry || entry.status === 'failed' || entry.status === 'conflict') return undefined;
	return covers(entry, expense) ? entry : undefined;
}

export function shownExpense<T extends Expense>(listed: T): T {
	const expense = withLatest(listed);
	const entry = overlay(expense);
	return entry ? { ...expense, ...entry.after } : expense;
}

function loadedWhileMoved(entry: PendingEdit, loadedAt: number | undefined): boolean {
	if (loadedAt === undefined || entry.undidLandedAt === undefined) return false;
	if (loadedAt < entry.undidLandedAt) return false;
	return entry.status !== 'saved' || entry.landedAt === undefined || loadedAt < entry.landedAt;
}

export function movedBackRows(
	listedIds: ReadonlySet<string>,
	inView: (row: Expense) => boolean,
	loadedAt: number | undefined
): Expense[] {
	return [...edits.values()]
		.filter(
			entry =>
				entry.undo &&
				entry.undid &&
				entry.status !== 'failed' &&
				loadedWhileMoved(entry, loadedAt) &&
				!listedIds.has(entry.before.id) &&
				!inView(entry.undid) &&
				inView(entry.before)
		)
		.map(({ before }) => before);
}

function serverCopyBeforeSave(entry: PendingEdit, listed: readonly Expense[]): Expense | undefined {
	if (entry.currentUpdatedAt === undefined) return entry.before;
	return listed.find(row => row.id === entry.before.id && row.updatedAt === entry.currentUpdatedAt);
}

function summaryHolds(
	entry: PendingEdit,
	requestedAt: number,
	listed: readonly Expense[]
): Expense | undefined {
	if (entry.status === 'failed' || entry.status === 'conflict') return undefined;
	if (entry.undo) return loadedWhileMoved(entry, requestedAt) ? entry.undid : undefined;
	const landedAt = entry.status === 'saved' ? entry.landedAt : undefined;
	if (landedAt !== undefined && requestedAt >= landedAt) return undefined;
	return serverCopyBeforeSave(entry, listed);
}

export function summaryEdits(
	requestedAt: number | undefined,
	listed: readonly Expense[]
): {
	before: Expense[];
	after: Expense[];
} {
	const before: Expense[] = [];
	const after: Expense[] = [];
	if (requestedAt === undefined) return { before, after };
	for (const entry of edits.values()) {
		const held = summaryHolds(entry, requestedAt, listed);
		if (held) {
			before.push(held);
			after.push(entry.after);
		}
	}
	return { before, after };
}

export function stillInView<T extends Expense>(listed: T, inView: (shown: T) => boolean): boolean {
	return !overlay(withLatest(listed)) || inView(shownExpense(listed));
}

export function editFailureStates(expenses: readonly Expense[]): [string, PendingRowState][] {
	const states: [string, PendingRowState][] = [];
	for (const expense of expenses) {
		const entry = edits.get(expense.id);
		if ((entry?.status === 'failed' || entry?.status === 'conflict') && covers(entry, expense)) {
			states.push([
				expense.id,
				{
					status: 'failed',
					kind: 'edit',
					error: entry.error ?? '',
					...(entry.status === 'conflict' && { conflict: true }),
					...(entry.forbidden && { editable: false })
				}
			]);
		}
	}
	return states;
}

export function resetPendingEdits(): void {
	edits.clear();
	inFlight.clear();
	versions.clear();
	latest.clear();
	ownStamps.clear();
	timedOut.clear();
}
