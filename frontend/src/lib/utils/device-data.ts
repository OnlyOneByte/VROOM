import {
	loadOfflineChanges,
	loadOfflineExpenses,
	takeOfflineQueue
} from '#lib/utils/sync/expense-outbox.ts';
import { clearOfflineCaches } from '#lib/utils/offline-owner.ts';
import { deletePendingPhotos } from '#lib/utils/sync/outbox-photos.ts';
import { quickAddMemoryKey } from '#lib/components/expenses/form/expense-form/quick-add-memory.ts';
import { PROVIDER_FORM_STATE_KEY } from '#lib/components/settings/storage-provider/provider-form-state.ts';
import { clearedKey } from '#lib/location/location-cleared.ts';
import { COMMUNITY_DISMISS_PREFIX } from '#lib/components/vehicles/community-dismiss.ts';
import { recurringTriggerKey } from '#lib/utils/reminder-helpers.ts';
import { hasTripQueueDb, tripQueueStore } from '#lib/active-trip/trip-queue-db.ts';
import { nextStep } from '#lib/active-trip/trip-queue.ts';
import { hasOutboxDb } from '#lib/utils/offline-outbox-db.ts';
import { OUTBOXES, OUTBOX_KINDS } from '#lib/utils/sync/outboxes.ts';

export const PAGE_CACHE = 'vroom-pages';

async function hasUnsentTrip(owner: string): Promise<boolean> {
	if (!hasTripQueueDb()) return false;
	const trip = await tripQueueStore(owner)
		.read()
		.catch(() => null);
	const step = trip ? nextStep(trip) : null;
	return step === 'start' || step === 'checkins' || step === 'end';
}

export async function countUnsyncedItems(owner: string | null): Promise<number> {
	const queued =
		loadOfflineExpenses().filter(expense => !expense.synced).length + loadOfflineChanges().length;
	if (!owner) return queued;
	let outboxes = 0;
	for (const kind of hasOutboxDb() ? OUTBOX_KINDS : []) {
		outboxes += (await (await OUTBOXES[kind].queue()).load(owner)).length;
	}
	return queued + outboxes + ((await hasUnsentTrip(owner)) ? 1 : 0);
}

export async function clearOfflineQueue(owner: string): Promise<void> {
	const photos = await takeOfflineQueue(owner);
	await Promise.allSettled([
		...photos.map(deletePendingPhotos),
		hasTripQueueDb() ? tripQueueStore(owner).update(() => null) : undefined,
		...(hasOutboxDb() ? OUTBOX_KINDS : []).map(kind =>
			OUTBOXES[kind].queue().then(outbox => outbox.clear(owner))
		)
	]);
}

function forgetSmallStores(owner: string): void {
	try {
		const community = Array.from({ length: localStorage.length }, (_, i) =>
			localStorage.key(i)
		).filter((key): key is string => key?.startsWith(COMMUNITY_DISMISS_PREFIX) === true);
		for (const key of [
			quickAddMemoryKey(owner),
			clearedKey(owner),
			recurringTriggerKey(owner),
			...community
		]) {
			localStorage.removeItem(key);
		}
		sessionStorage.removeItem(PROVIDER_FORM_STATE_KEY);
	} catch (error) {
		if (import.meta.env.DEV) console.warn("Failed to clear this device's saved settings:", error);
	}
}

export async function removeDeviceData(
	owner: string,
	{ keepUnsynced }: { keepUnsynced: boolean }
): Promise<void> {
	clearOfflineCaches(owner);
	forgetSmallStores(owner);
	await Promise.allSettled([
		import('#lib/utils/read-cache.ts').then(cache => cache.clearReadCache(owner)),
		globalThis.caches?.delete(PAGE_CACHE),
		keepUnsynced ? undefined : clearOfflineQueue(owner)
	]);
}
