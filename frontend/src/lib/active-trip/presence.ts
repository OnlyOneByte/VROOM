import { apiClient } from '#lib/services/api-client.ts';
import type { TripDraft } from '#lib/services/active-trip-api.ts';
import { TRIP_HOST_EVENT } from './events.ts';
import { hasTripQueueDb, tripQueueStore } from './trip-queue-db.ts';

const onDevice = (account: string): Promise<boolean> =>
	hasTripQueueDb()
		? tripQueueStore(account)
				.read()
				.then(stored => stored !== null)
				.catch(() => false)
		: Promise.resolve(false);

const onServer = (): Promise<boolean> =>
	apiClient
		.get<TripDraft[]>('/trips/active')
		.then(drafts => drafts.some(draft => draft.canEnd))
		.catch(() => false);

// Calls onTrip once there is a trip to show or sync: one kept on this device, one running on
// the server, or a start sheet being opened. Until then the trip host and its code stay unloaded.
export function watchTripPresence(account: string, onTrip: () => void): () => void {
	let done = false;
	const stop = () => {
		done = true;
		window.removeEventListener(TRIP_HOST_EVENT, wanted);
		document.removeEventListener('visibilitychange', onVisible);
	};
	const found = (yes: boolean) => {
		if (!yes || done) return;
		stop();
		onTrip();
	};
	const wanted = () => found(true);
	const onVisible = () => {
		if (document.visibilityState === 'visible') void onDevice(account).then(found);
	};
	window.addEventListener(TRIP_HOST_EVENT, wanted);
	document.addEventListener('visibilitychange', onVisible);
	void onDevice(account).then(found);
	if (navigator.onLine !== false) void onServer().then(found);
	return stop;
}
