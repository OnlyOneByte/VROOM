import { allOutboxRows, hasOutboxDb } from '#lib/utils/offline-outbox-db.ts';
import { scopedLocalRows } from '#lib/utils/offline-storage.ts';
import {
	type PhotoEdit,
	type PhotoEditSettlement,
	settlePhotoEdit,
	unsettledPhotoEdits
} from '#lib/utils/sync/outbox-photos.ts';

const PHOTO_EDIT_LOCK = 'vroom-offline-photo-edits';

interface QueuedRow {
	id?: unknown;
	clientId?: unknown;
	photoEditId?: unknown;
}

export function withPhotoEditLock<T>(run: () => Promise<T>): Promise<T> {
	const locks = globalThis.navigator?.locks;
	return locks ? locks.request(PHOTO_EDIT_LOCK, run) : run();
}

async function persistedRows(): Promise<QueuedRow[]> {
	const rows = [...scopedLocalRows(), ...(hasOutboxDb() ? await allOutboxRows() : [])];
	return rows.filter((row): row is QueuedRow => !!row && typeof row === 'object');
}

function isCommitted(edit: PhotoEdit, rows: QueuedRow[]): boolean {
	const entryRows = rows.filter(row => row.id === edit.entryId);
	return entryRows.length > 0 && entryRows.every(row => row.photoEditId === edit.editId);
}

function settlementFor(
	edit: PhotoEdit,
	rows: QueuedRow[],
	committedEntries: ReadonlySet<string>
): PhotoEditSettlement {
	const referenced = new Set(rows.map(row => row.clientId));
	const unused = (keys: (string | undefined)[]) =>
		keys.filter((key): key is string => !!key && !referenced.has(key));
	if (isCommitted(edit, rows)) return { remove: unused([edit.replaces]) };
	if (!edit.replaces && referenced.has(edit.clientId)) {
		if (committedEntries.has(edit.entryId)) return { remove: [] };
		return { put: { clientId: edit.clientId, photos: edit.before ?? [] }, remove: [] };
	}
	return { remove: unused([edit.clientId, edit.replaces]) };
}

export async function settlePhotoEditsNow(owner: string, entryId?: string): Promise<boolean> {
	const edits = (await unsettledPhotoEdits(owner)).filter(
		edit => entryId === undefined || edit.entryId === entryId
	);
	if (edits.length === 0) return true;
	const rows = await persistedRows();
	const committedEntries = new Set(
		edits.filter(edit => isCommitted(edit, rows)).map(edit => edit.entryId)
	);
	let settled = true;
	for (const edit of edits) {
		const done = await settlePhotoEdit(edit, settlementFor(edit, rows, committedEntries));
		settled = done && settled;
	}
	return settled;
}

export function settleParkedPhotoEdits(owner: string): Promise<boolean> {
	return withPhotoEditLock(() => settlePhotoEditsNow(owner).catch(() => false));
}
