import { updateOutbox } from '#lib/utils/offline-outbox-db.ts';
import { currentOfflineQueueOwner } from '#lib/utils/offline-owner.ts';
import { classifySyncFailure } from './classify-failure';
import { noteQueued, OUTBOX_STORAGE, type OutboxKind } from './outbox-keys';
import type { OutboxQueue } from './outboxes';

export type Refused = { kind: 'refused'; error: unknown; gone: boolean };
export type Outcome<Saved> = { kind: 'sent'; saved?: Saved } | Refused | { kind: 'stop' };
export type Settled<Row, Saved> = Outcome<Saved> | { kind: 'retry'; row: Row };

export interface OutboxSpec<Row extends { clientId: string }, Saved> {
	kind: OutboxKind;
	syncedEvent?: string;
	keepSentIfSwitched?: boolean;
	forgotten?(clientId: string): Promise<void>;
	send(row: Row, owner: string): Promise<Saved | undefined>;
	settle(row: Row, error: unknown): Promise<Settled<Row, Saved>>;
	dropsWith(refused: Row, row: Row, outcome: Refused): boolean;
	moveToVersion(row: Row, saved: Saved): Row;
	onSaved?(saved: Saved): void;
	announceRefusal(row: Row, outcome: Refused, owner: string): void;
}

export interface Outbox<Row> extends OutboxQueue {
	load(owner: string): Promise<Row[]>;
	update(owner: string, change: (stored: Row[]) => Row[] | null): Promise<Row[]>;
	forget(owner: string, clientId: string): Promise<void>;
	send(): Promise<boolean>;
}

export function defineOutbox<Row extends { clientId: string }, Saved>(
	spec: OutboxSpec<Row, Saved>
): Outbox<Row> {
	async function update(owner: string, change: (stored: Row[]) => Row[] | null): Promise<Row[]> {
		const rows = await updateOutbox<Row>(OUTBOX_STORAGE[spec.kind].key(owner), change);
		if (owner === currentOfflineQueueOwner()) noteQueued(spec.kind, rows.length);
		return rows;
	}

	const load = (owner: string) => update(owner, () => null).catch((): Row[] => []);

	const release = (rows: Row[]) =>
		Promise.allSettled(rows.map(row => spec.forgotten?.(row.clientId)));

	async function remove(owner: string, drops: (row: Row) => boolean): Promise<Row[]> {
		let dropped: Row[] = [];
		await update(owner, rows => {
			dropped = rows.filter(drops);
			return rows.filter(row => !drops(row));
		});
		await release(dropped);
		return dropped;
	}

	async function forget(owner: string, clientId: string): Promise<void> {
		await remove(owner, row => row.clientId === clientId);
	}

	async function dropRefused(owner: string, refused: Row, outcome: Refused): Promise<Row> {
		const sibling = (row: Row) => spec.dropsWith(refused, row, outcome);
		const dropped = await remove(owner, row => row.clientId === refused.clientId || sibling(row));
		return dropped.filter(sibling).at(-1) ?? refused;
	}

	async function deliver(
		queued: Row,
		owner: string,
		switched: () => boolean
	): Promise<Outcome<Saved>> {
		let row = queued;
		for (let attempt = 0; ; attempt++) {
			try {
				return { kind: 'sent', saved: await spec.send(row, owner) };
			} catch (error) {
				if (switched() || classifySyncFailure(error) !== 'terminal') return { kind: 'stop' };
				const settled = await spec
					.settle(row, error)
					.catch((lookup: unknown): Outcome<Saved> =>
						classifySyncFailure(lookup) === 'terminal'
							? { kind: 'refused', error: lookup, gone: false }
							: { kind: 'stop' }
					);
				if (switched()) return { kind: 'stop' };
				if (settled.kind !== 'retry') return settled;
				if (attempt > 0) return { kind: 'refused', error, gone: false };
				row = settled.row;
			}
		}
	}

	async function sendEach(owner: string, switched: () => boolean, onSent: () => void) {
		const tried = new Set<string>();
		for (;;) {
			if (switched()) return true;
			const row = (await load(owner)).find(item => !tried.has(item.clientId));
			if (!row) return true;
			tried.add(row.clientId);
			const outcome = await deliver(row, owner, switched);
			if (outcome.kind === 'stop') return switched();
			if (outcome.kind === 'refused') {
				spec.announceRefusal(await dropRefused(owner, row, outcome), outcome, owner);
				continue;
			}
			if (spec.keepSentIfSwitched && switched()) return true;
			onSent();
			const { saved } = outcome;
			if (saved !== undefined && !switched()) spec.onSaved?.(saved);
			await forget(owner, row.clientId);
			if (saved !== undefined) {
				await update(owner, rows => rows.map(item => spec.moveToVersion(item, saved)));
			}
		}
	}

	async function send(): Promise<boolean> {
		const owner = currentOfflineQueueOwner();
		if (!owner) return true;
		const switched = () => currentOfflineQueueOwner() !== owner;
		let sent = false;
		try {
			return await sendEach(owner, switched, () => (sent = true));
		} finally {
			if (spec.syncedEvent && sent && !switched()) {
				window.dispatchEvent(new Event(spec.syncedEvent));
			}
		}
	}

	return {
		load,
		update,
		forget,
		send,
		clear: owner =>
			remove(owner, () => true).then(
				() => undefined,
				() => undefined
			)
	};
}
