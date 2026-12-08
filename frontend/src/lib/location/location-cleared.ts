import { REUSE_FIX_MS } from './fix-age.ts';

export interface LocationsCleared {
	labels: boolean;
}

export const clearedKey = (account: string) => `vroom-location-cleared:${account}`;
const TAB_ID = crypto.randomUUID();

export function markLocationsCleared(account: string, labels: boolean): void {
	try {
		localStorage.setItem(
			clearedKey(account),
			JSON.stringify({ at: Date.now(), labels, tab: TAB_ID })
		);
	} catch {
		return;
	}
}

export function locationsClearedSince(
	account: string | null | undefined,
	since: number | null,
	options: { ownTab?: boolean } = {}
): LocationsCleared | null {
	if (!account || since === null) return null;
	try {
		const mark = JSON.parse(localStorage.getItem(clearedKey(account)) ?? 'null');
		return typeof mark?.at === 'number' &&
			mark.at >= since &&
			(options.ownTab === true || mark.tab !== TAB_ID)
			? { labels: mark.labels === true }
			: null;
	} catch {
		return null;
	}
}

export const clearedSinceFormOpened = (account: string | null | undefined, openedAt: number) =>
	locationsClearedSince(account, openedAt - REUSE_FIX_MS, { ownTab: true });
