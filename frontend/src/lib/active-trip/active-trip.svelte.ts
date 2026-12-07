import {
	activeTripApi,
	type CheckinKind,
	type EndTripRequest
} from '#lib/services/active-trip-api.ts';
import { vehicleApi } from '#lib/services/vehicle-api.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { authStore } from '#lib/stores/auth.svelte.ts';
import { settingsStore } from '#lib/stores/settings.svelte.ts';
import type { TripPurpose, Vehicle } from '#lib/types/index.ts';
import { userFacingErrorMessage } from '#lib/utils/error-handling.ts';
import { dateOnlyToISO, toDateInputValue } from '#lib/utils/formatters.ts';
import { getVehicleDisplayName } from '#lib/utils/vehicle-helpers.ts';
import {
	coarsenFix,
	currentFix,
	FIX_MESSAGES,
	LocationFixFailed,
	type LocationFix
} from '#lib/location/position.ts';
import { TRIP_SAVED_EVENT } from './events.ts';
import { FRESH_FIX_MAX_AGE_MS, metresIn } from './geo.ts';
import { hasTripQueueDb, tripQueueStore } from './trip-queue-db.ts';
import {
	adoptDraft,
	flushTrip,
	gpsDistanceOf,
	withEndPoint,
	type FlushOutcome,
	type LocalTrip,
	type TripQueueStore,
	withoutLocations
} from './trip-queue.ts';

const RETRY_MS = 30_000;
const TICK_MS = 15_000;
const LOCK_NAME = 'vroom-trip-queue';

export interface StartInput {
	vehicle: Vehicle;
	startOdometer: number;
	purpose: TripPurpose;
	driverId?: string | null;
	startLocation?: string;
	startPoint?: LocationFix | null;
}

export interface EndInput {
	endOdometer: number;
	endLocation?: string;
	endPoint?: LocationFix | null;
	note?: string;
}

function withQueueLock<T>(run: () => Promise<T>): Promise<T> {
	const locks = globalThis.navigator?.locks;
	return locks ? locks.request(LOCK_NAME, run) : run();
}

const distanceUnitOf = (vehicle: Vehicle) =>
	(vehicle.unitPreferences ?? settingsStore.unitPreferences).distanceUnit;

function createActiveTrip() {
	let trip = $state<LocalTrip | null>(null);
	let owner = $state<string | null>(null);
	let now = $state(Date.now());
	let waiting = $state(false);
	let checkingIn = $state(false);
	let startVehicles = $state<Vehicle[] | null>(null);
	let endOpen = $state(false);
	let discardOpen = $state(false);
	let endProblem = $state<string | null>(null);
	let keepAwake = $state(false);
	let store: TripQueueStore | null = null;
	let flushing: Promise<FlushOutcome> | null = null;
	let flushAgain = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let tickTimer: ReturnType<typeof setInterval> | undefined;
	let wakeLock: WakeLockSentinel | null = null;
	let listening = false;

	const locationOn = () => settingsStore.settings?.locationEnabled === true;
	const precision = () => settingsStore.settings?.locationPrecision ?? 'exact';
	const demo = () => authStore.user?.demo === true;

	function setTrip(next: LocalTrip | null) {
		trip = next;
		clearInterval(tickTimer);
		tickTimer = undefined;
		if (next && !next.end && typeof window !== 'undefined') {
			now = Date.now();
			tickTimer = setInterval(() => (now = Date.now()), TICK_MS);
		}
		if (!next || next.end) void setKeepAwake(false);
	}

	async function write(change: (stored: LocalTrip | null) => LocalTrip | null | undefined) {
		if (!store) throw new Error('No signed-in account');
		const next = await store.update(change);
		setTrip(next);
		return next;
	}

	function scheduleRetry() {
		clearTimeout(retryTimer);
		retryTimer = setTimeout(() => void flush(), RETRY_MS);
	}

	function report(outcome: FlushOutcome) {
		waiting = outcome.kind === 'waiting';
		if (waiting) scheduleRetry();
		if (outcome.kind === 'saved') {
			appStore.addNotification({ type: 'success', message: 'Trip saved' });
			window.dispatchEvent(new CustomEvent(TRIP_SAVED_EVENT));
		}
		if (outcome.kind === 'discarded') {
			appStore.addNotification({ type: 'success', message: 'Trip discarded' });
		}
		if (outcome.kind !== 'rejected') return;
		const message = userFacingErrorMessage(outcome.error);
		if (outcome.kept && outcome.step === 'start') {
			appStore.showError(`Couldn't start the trip. ${message} It's kept on this device.`);
			return;
		}
		if (outcome.kept) {
			endProblem = message;
			endOpen = true;
			return;
		}
		appStore.showError(
			outcome.step === 'start'
				? `Couldn't start the trip. ${message}`
				: `This trip is no longer in progress. ${message}`
		);
	}

	async function runFlush(): Promise<FlushOutcome> {
		const queue = store;
		if (!queue) return { kind: 'idle' };
		const outcome = await withQueueLock(() => flushTrip(queue, activeTripApi));
		if (queue === store) {
			setTrip(await queue.read());
			report(outcome);
		}
		return outcome;
	}

	function flush(): Promise<FlushOutcome> {
		clearTimeout(retryTimer);
		if (flushing) {
			flushAgain = true;
			return flushing;
		}
		flushing = (async () => {
			let outcome: FlushOutcome;
			do {
				flushAgain = false;
				outcome = await runFlush();
			} while (flushAgain && outcome.kind !== 'waiting');
			return outcome;
		})().finally(() => (flushing = null));
		return flushing;
	}

	function reconcile() {
		const queue = store;
		if (!queue) return Promise.resolve();
		return withQueueLock(() => reconcileWith(queue));
	}

	async function reconcileWith(queue: TripQueueStore) {
		const drafts = (await activeTripApi.list()).filter(draft => draft.canEnd);
		const local = await queue.read();
		if (local?.serverId && !local.end && !local.discarded) {
			if (!drafts.some(draft => draft.id === local.serverId)) {
				await apply(queue, stored =>
					stored?.clientId === local.clientId && stored.serverId === local.serverId
						? null
						: undefined
				);
			}
			return;
		}
		const [draft] = drafts;
		if (local || !draft) return;
		const vehicles = await vehicleApi.getVehicles({ includeShared: true });
		const vehicle = vehicles.find(v => v.id === draft.vehicleId);
		const adopted = adoptDraft(draft, {
			name: getVehicleDisplayName(vehicle) ?? 'Vehicle',
			distanceUnit: vehicle ? distanceUnitOf(vehicle) : settingsStore.unitPreferences.distanceUnit
		});
		await apply(queue, stored => stored ?? adopted);
	}

	async function apply(
		queue: TripQueueStore,
		change: (stored: LocalTrip | null) => LocalTrip | null | undefined
	) {
		const next = await queue.update(change);
		if (queue === store) setTrip(next);
	}

	async function takeFix(): Promise<LocationFix | null> {
		if (!locationOn()) return null;
		return coarsenFix(
			await currentFix({ demo: demo(), maxAgeMs: FRESH_FIX_MAX_AGE_MS }),
			precision()
		);
	}

	function pointOf(fix: LocationFix, kind: CheckinKind, at: string) {
		return {
			clientId: crypto.randomUUID(),
			recordedAt: at,
			latE6: fix.latE6,
			lngE6: fix.lngE6,
			kind,
			...(fix.accuracyM !== null && { accuracyM: fix.accuracyM })
		};
	}

	async function setKeepAwake(on: boolean) {
		keepAwake = on;
		if (!on) {
			const held = wakeLock;
			wakeLock = null;
			await held?.release().catch(() => undefined);
			return;
		}
		try {
			wakeLock = (await navigator.wakeLock?.request('screen')) ?? null;
			if (!wakeLock) throw new Error('unsupported');
		} catch {
			keepAwake = false;
			appStore.showError("This browser can't keep the screen on.");
		}
	}

	function onOnline() {
		if (store) void flush();
	}

	function onVisible() {
		if (document.visibilityState !== 'visible') return;
		if (keepAwake && (!wakeLock || wakeLock.released)) void setKeepAwake(true);
		if (store)
			void store
				.read()
				.then(setTrip)
				.then(() => flush());
	}

	return {
		get trip() {
			return trip;
		},
		get running() {
			return trip !== null && !trip.end && !trip.discarded;
		},
		get elapsedMs() {
			return trip ? Math.max(0, now - Date.parse(trip.startedAt)) : 0;
		},
		get gpsDistanceM() {
			return trip ? gpsDistanceOf(trip) : 0;
		},
		get waiting() {
			return waiting;
		},
		get checkingIn() {
			return checkingIn;
		},
		get canCheckIn() {
			return locationOn();
		},
		get startVehicles() {
			return startVehicles;
		},
		get endOpen() {
			return endOpen;
		},
		set endOpen(open: boolean) {
			endOpen = open;
			if (!open) endProblem = null;
		},
		get discardOpen() {
			return discardOpen;
		},
		set discardOpen(open: boolean) {
			discardOpen = open;
		},
		get endProblem() {
			return endProblem;
		},
		get keepAwake() {
			return keepAwake;
		},
		setKeepAwake,

		async init(account: string) {
			if (owner === account || !hasTripQueueDb()) return;
			this.reset();
			owner = account;
			const queue = tripQueueStore(account);
			store = queue;
			const stored = await queue.read();
			if (queue !== store) return;
			setTrip(stored);
			if (typeof window !== 'undefined' && !listening) {
				listening = true;
				window.addEventListener('online', onOnline);
				document.addEventListener('visibilitychange', onVisible);
			}
			await flush();
			if (navigator.onLine !== false) await reconcile().catch(() => undefined);
		},

		reset() {
			store = null;
			owner = null;
			clearTimeout(retryTimer);
			setTrip(null);
			waiting = false;
			startVehicles = null;
			endOpen = false;
			discardOpen = false;
			endProblem = null;
			if (listening) {
				listening = false;
				window.removeEventListener('online', onOnline);
				document.removeEventListener('visibilitychange', onVisible);
			}
		},

		openStart(vehicles: Vehicle[]) {
			if (this.running) {
				appStore.addNotification({
					type: 'info',
					message: 'A trip is already in progress. End it before starting another.'
				});
				return;
			}
			startVehicles = vehicles;
		},

		closeStart() {
			startVehicles = null;
		},

		async start(input: StartInput) {
			const startedAt = new Date().toISOString();
			const point = input.startPoint ?? null;
			const fresh: LocalTrip = {
				clientId: crypto.randomUUID(),
				serverId: null,
				vehicleId: input.vehicle.id,
				vehicleName: getVehicleDisplayName(input.vehicle) ?? 'Vehicle',
				distanceUnit: distanceUnitOf(input.vehicle),
				startOdometer: input.startOdometer,
				purpose: input.purpose,
				...(input.driverId !== undefined && { driverId: input.driverId }),
				startedAt,
				...(input.startLocation && { startLocation: input.startLocation }),
				...(point && { startPoint: { latE6: point.latE6, lngE6: point.lngE6 } }),
				points: point ? [pointOf(point, 'start', startedAt)] : [],
				sentPoints: 0,
				end: null,
				discarded: false
			};
			const stored = await write(existing => existing ?? fresh);
			if (stored?.clientId !== fresh.clientId) {
				throw new Error('A trip is already in progress on this device.');
			}
			startVehicles = null;
			appStore.addNotification({ type: 'success', message: 'Trip started' });
			await flush();
		},

		async checkIn() {
			if (!trip || checkingIn) return;
			checkingIn = true;
			try {
				const fix = await takeFix();
				if (!fix) return;
				const at = new Date().toISOString();
				const clientId = trip.clientId;
				const point = pointOf(fix, 'manual', at);
				const stored = await write(current =>
					current?.clientId === clientId && !current.end && !current.discarded
						? { ...current, points: [...current.points, point] }
						: undefined
				);
				if (!stored?.points.some(p => p.clientId === point.clientId)) return;
				appStore.addNotification({
					type: 'success',
					message: 'Checked in',
					description:
						navigator.onLine === false ? 'Saved on this device until you’re online.' : undefined
				});
				void flush();
			} catch (error) {
				appStore.showError(
					error instanceof LocationFixFailed ? error.message : FIX_MESSAGES.unavailable
				);
			} finally {
				checkingIn = false;
			}
		},

		proposedEndOdometer(extraPoint?: LocationFix | null): number {
			if (!trip) return 0;
			const points = extraPoint
				? withEndPoint(trip.points, pointOf(extraPoint, 'end', new Date().toISOString()))
				: trip.points;
			return (
				trip.startOdometer + Math.round(metresIn(gpsDistanceOf({ points }), trip.distanceUnit))
			);
		},

		async end(input: EndInput) {
			if (!trip) return;
			const endedAt = new Date().toISOString();
			const point = input.endPoint ?? null;
			const clientId = trip.clientId;
			endProblem = null;
			await write(stored => {
				if (stored?.clientId !== clientId) return undefined;
				const points = point
					? withEndPoint(stored.points, pointOf(point, 'end', endedAt))
					: stored.points;
				const end: EndTripRequest = {
					endOdometer: input.endOdometer,
					tripDate: dateOnlyToISO(toDateInputValue(new Date(endedAt))),
					endedAt,
					gpsDistanceM: gpsDistanceOf({ points }),
					...(input.endLocation && { endLocation: input.endLocation }),
					...(point && { endLatE6: point.latE6, endLngE6: point.lngE6 }),
					...(input.note && { note: input.note })
				};
				return { ...stored, points, end };
			});
			endOpen = false;
			const outcome = await flush();
			if (outcome.kind === 'waiting') {
				appStore.addNotification({
					type: 'info',
					message: 'Trip saved on this device',
					description: 'It syncs when you’re back online.'
				});
			}
		},

		async discard() {
			if (!trip) return;
			const clientId = trip.clientId;
			await write(stored =>
				stored?.clientId === clientId ? { ...stored, discarded: true } : undefined
			);
			discardOpen = false;
			endOpen = false;
			await flush();
		},

		async retry() {
			if (!trip) return;
			const clientId = trip.clientId;
			await write(stored =>
				stored?.clientId === clientId ? { ...stored, refused: null } : undefined
			);
			await flush();
		},

		async clearLocations(account: string, labels: boolean): Promise<boolean> {
			if (!hasTripQueueDb()) return true;
			try {
				await flushing?.catch(() => undefined);
				const queue = store && owner === account ? store : tripQueueStore(account);
				const next = await withQueueLock(() =>
					queue.update(stored => stored && withoutLocations(stored, labels))
				);
				if (queue === store) setTrip(next);
				return true;
			} catch {
				return false;
			}
		},

		flush
	};
}

export const activeTrip = createActiveTrip();
