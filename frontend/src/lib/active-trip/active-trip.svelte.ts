import {
	activeTripApi,
	type CheckinKind,
	type CheckinPoint,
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
	locationGranted,
	REUSE_FIX_MS,
	watchFixes,
	type LocationFix,
	type LocationFixError
} from '#lib/location/position.ts';
import { untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import {
	accurateEnough,
	cadenceOf,
	dueForCheckin,
	lastKept,
	RESUME_AFTER_HIDDEN_MS
} from './auto-checkin.ts';
import { TRIP_SAVED_EVENT } from './events.ts';
import { FRESH_FIX_MAX_AGE_MS, haversineM, metresIn, pathLengthM, type GeoPoint } from './geo.ts';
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
	startExact?: LocationFix | null;
}

export interface EndInput {
	endOdometer: number;
	endLocation?: string;
	endPoint?: LocationFix | null;
	endExact?: LocationFix | null;
	note?: string;
}

function withQueueLock<T>(run: () => Promise<T>): Promise<T> {
	const locks = globalThis.navigator?.locks;
	return locks ? locks.request(LOCK_NAME, run) : run();
}

const clearedKey = (account: string) => `vroom-location-cleared:${account}`;
const TAB_ID = crypto.randomUUID();

function markCleared(account: string, labels: boolean) {
	try {
		localStorage.setItem(
			clearedKey(account),
			JSON.stringify({ at: Date.now(), labels, tab: TAB_ID })
		);
	} catch {
		return;
	}
}

const sheetFixesFrom = (openedAt: number | null, reuseMs = REUSE_FIX_MS) =>
	openedAt === null ? null : openedAt - reuseMs;

function clearedAfter(account: string | null, since: number | null): { labels: boolean } | null {
	if (account === null || since === null) return null;
	try {
		const mark = JSON.parse(localStorage.getItem(clearedKey(account)) ?? 'null');
		return typeof mark?.at === 'number' && mark.at >= since && mark.tab !== TAB_ID
			? { labels: mark.labels === true }
			: null;
	} catch {
		return null;
	}
}

export type AutoCheckinState = 'off' | 'live' | 'blocked';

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
	let startOpenedBy: string | null = null;
	let startOpenedAt: number | null = null;
	let endOpenedAt: number | null = null;
	let store: TripQueueStore | null = null;

	const alreadyRunning = () =>
		appStore.addNotification({
			type: 'info',
			message: 'A trip is already in progress. End it before starting another.'
		});
	let flushing: Promise<FlushOutcome> | null = null;
	let flushAgain = false;
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let tickTimer: ReturnType<typeof setInterval> | undefined;
	let wakeLock: WakeLockSentinel | null = null;
	let listening = false;
	let visible = $state(typeof document === 'undefined' || document.visibilityState === 'visible');
	let granted = $state(false);
	let autoState = $state<AutoCheckinState>('off');
	let stopWatch: (() => void) | null = null;
	let autoSaving = false;
	let hiddenAt: number | null = null;
	let resumePending = false;
	let probed = false;
	let adding: Promise<unknown> = Promise.resolve();
	let clears = 0;
	const exact = new SvelteMap<string, GeoPoint>();
	let trail = $state<GeoPoint[]>([]);
	let detourM = $state(0);

	const locationOn = () => settingsStore.settings?.locationEnabled === true;
	const precision = () => settingsStore.settings?.locationPrecision ?? 'exact';
	const cadence = () => cadenceOf(settingsStore.settings?.checkinSettings);
	const demo = () => authStore.user?.demo === true;
	const autoWanted = $derived(
		trip !== null &&
			!trip.end &&
			!trip.discarded &&
			owner !== null &&
			visible &&
			granted &&
			locationOn() &&
			!demo()
	);

	function setTrip(next: LocalTrip | null) {
		trip = next;
		if (!next?.points.length || next.discarded) {
			exact.clear();
			trail = [];
			detourM = 0;
		}
		if (!next || next.end || next.discarded) resumePending = false;
		clearInterval(tickTimer);
		tickTimer = undefined;
		if (next && !next.end && typeof window !== 'undefined') {
			now = Date.now();
			tickTimer = setInterval(() => (now = Date.now()), TICK_MS);
		}
		if (!next || next.end) void setKeepAwake(false);
	}

	async function write(change: (stored: LocalTrip | null) => LocalTrip | null | undefined) {
		const queue = store;
		if (!queue) throw new Error('No signed-in account');
		const next = await queue.update(change);
		if (queue === store) setTrip(next);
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
			endOpenedAt ??= Date.now();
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
		return currentFix({ demo: demo(), maxAgeMs: FRESH_FIX_MAX_AGE_MS });
	}

	function remember(clientId: string, fix: LocationFix | null | undefined) {
		if (fix && trip?.points.some(p => p.clientId === clientId)) {
			exact.set(clientId, { latE6: fix.latE6, lngE6: fix.lngE6 });
		}
	}

	function knownWith(end: CheckinPoint, fix: LocationFix | null | undefined) {
		return fix ? { get: (id: string) => (id === end.clientId ? fix : exact.get(id)) } : exact;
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

	async function setKeepAwake(on: boolean, quiet = false) {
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
			if (!quiet) appStore.showError("This browser can't keep the screen on.");
		}
	}

	const lastPoint = () => (trip ? lastKept(trip.points, exact)?.point : undefined);

	function trailTailM(): number {
		const from = lastPoint();
		return from && trail.length ? pathLengthM([from, ...trail]) : 0;
	}

	function detourTo(to: GeoPoint): number {
		const from = lastPoint();
		if (!from || !trail.length) return 0;
		return Math.max(0, pathLengthM([from, ...trail, to]) - pathLengthM([from, to]));
	}

	function follow(fix: LocationFix) {
		const from = trail.at(-1) ?? lastPoint();
		if (!from || !accurateEnough(fix)) return;
		if (haversineM(from, fix) < Math.max(fix.accuracyM ?? 0, 10)) return;
		trail.push({ latE6: fix.latE6, lngE6: fix.lngE6 });
	}

	interface PointTarget {
		queue: TripQueueStore;
		clientId: string;
		clears: number;
		fixesFrom: number;
	}

	const targetNow = (): PointTarget | null =>
		store && trip
			? {
					queue: store,
					clientId: trip.clientId,
					clears,
					fixesFrom: Date.now() - FRESH_FIX_MAX_AGE_MS
				}
			: null;

	const stillTarget = (target: PointTarget) =>
		target.queue === store && trip?.clientId === target.clientId && target.clears === clears;

	function addPoint(
		target: PointTarget | null,
		fix: LocationFix,
		kind: CheckinKind,
		at: number
	): Promise<boolean> {
		if (!target) return Promise.resolve(false);
		const run = adding.then(() => addPointNow(target, fix, kind, at));
		adding = run.catch(() => undefined);
		return run;
	}

	async function addPointNow(
		target: PointTarget,
		fix: LocationFix,
		kind: CheckinKind,
		at: number
	): Promise<boolean> {
		const { queue, clientId } = target;
		if (!stillTarget(target)) return false;
		const detour = detourTo(fix);
		const point = pointOf(coarsenFix(fix, precision()), kind, new Date(at).toISOString());
		const stored = await queue.update(current =>
			current?.clientId === clientId &&
			!current.end &&
			!current.discarded &&
			!clearedAfter(owner, target.fixesFrom)
				? { ...current, points: [...current.points, point] }
				: undefined
		);
		if (queue !== store) return false;
		setTrip(stored);
		if (!stored?.points.some(p => p.clientId === point.clientId)) return false;
		remember(point.clientId, fix);
		detourM += detour;
		trail = [];
		void flush();
		return true;
	}

	async function onAutoFix(fix: LocationFix) {
		if (!trip || autoSaving || !autoWanted) return;
		const at = Date.now();
		const resume = resumePending && accurateEnough(fix);
		const due = resume || dueForCheckin(fix, at, lastKept(trip.points, exact), cadence());
		if (!due || checkingIn) {
			follow(fix);
			return;
		}
		resumePending = false;
		autoSaving = true;
		try {
			await addPoint(targetNow(), fix, resume ? 'resume' : 'auto', at);
		} catch {
			return;
		} finally {
			autoSaving = false;
		}
	}

	function onAutoError(reason: LocationFixError) {
		if (reason === 'timeout' || reason === 'unavailable') return;
		stopAuto();
		autoState = reason === 'blocked' ? 'blocked' : 'off';
		granted = false;
	}

	function startAuto() {
		if (stopWatch) return;
		autoState = 'live';
		const stop = watchFixes(fix => void onAutoFix(fix), onAutoError);
		if (autoState === 'live') stopWatch = stop;
		else stop();
	}

	function stopAuto() {
		stopWatch?.();
		stopWatch = null;
	}

	function reset() {
		store = null;
		owner = null;
		granted = false;
		autoState = 'off';
		resumePending = false;
		hiddenAt = null;
		probed = false;
		clearTimeout(retryTimer);
		setTrip(null);
		waiting = false;
		startVehicles = null;
		endOpen = false;
		endOpenedAt = null;
		discardOpen = false;
		endProblem = null;
		if (listening) {
			listening = false;
			window.removeEventListener('online', onOnline);
			window.removeEventListener('storage', onStorage);
			document.removeEventListener('visibilitychange', onVisible);
		}
	}

	$effect.root(() => {
		$effect(() => {
			const account = authStore.user?.id ?? null;
			untrack(() => {
				if (owner !== null && account !== owner) reset();
				else if (account !== startOpenedBy) startVehicles = null;
			});
		});
		$effect(() => {
			const want = autoWanted;
			const on = locationOn();
			untrack(() => {
				if (want) {
					startAuto();
					return;
				}
				stopAuto();
				if (autoState === 'live' || !on) autoState = 'off';
			});
		});
		$effect(() => {
			const want = owner !== null && locationOn() && !demo();
			untrack(() => {
				if (!want) {
					probed = false;
					return;
				}
				if (probed || granted) return;
				probed = true;
				const queue = store;
				void locationGranted().then(ok => {
					if (ok && queue === store) granted = true;
				});
			});
		});
	});

	function onOnline() {
		if (store) void flush();
	}

	function onStorage(event: StorageEvent) {
		if (!store || owner === null || event.key !== clearedKey(owner)) return;
		const cleared = clearedAfter(owner, 0);
		if (!cleared) return;
		clears++;
		exact.clear();
		trail = [];
		detourM = 0;
		setTrip(trip && withoutLocations(trip, cleared.labels));
	}

	function onVisible() {
		visible = document.visibilityState === 'visible';
		if (!visible) {
			hiddenAt ??= Date.now();
			return;
		}
		const tripRunning = trip !== null && !trip.end && !trip.discarded;
		if (
			tripRunning &&
			granted &&
			hiddenAt !== null &&
			Date.now() - hiddenAt >= RESUME_AFTER_HIDDEN_MS
		) {
			resumePending = true;
		}
		hiddenAt = null;
		if (keepAwake && (!wakeLock || wakeLock.released)) void setKeepAwake(true);
		const queue = store;
		if (!queue) return;
		void queue.read().then(next => {
			if (queue !== store) return;
			setTrip(next);
			return flush();
		});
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
			return trip ? gpsDistanceOf(trip, exact) + detourM + trailTailM() : 0;
		},
		gpsDistanceTo(point?: LocationFix | null, fix?: LocationFix | null): number {
			if (!trip) return 0;
			if (!point) return this.gpsDistanceM;
			const end = pointOf(point, 'end', new Date().toISOString());
			const known = knownWith(end, fix);
			const path = gpsDistanceOf({ points: withEndPoint(trip.points, end) }, known);
			return path + detourM + detourTo(fix ?? point);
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
			if (open && !endOpen) endOpenedAt = Date.now();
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
		get autoCheckin(): AutoCheckinState {
			return trip && !trip.end && !trip.discarded ? autoState : 'off';
		},
		setKeepAwake: (on: boolean) => setKeepAwake(on),

		async init(account: string) {
			if (owner === account || !hasTripQueueDb()) return;
			const opening = owner === null && startOpenedBy === account ? startVehicles : null;
			reset();
			startVehicles = opening;
			owner = account;
			const queue = tripQueueStore(account);
			store = queue;
			const stored = await queue.read();
			if (queue !== store) return;
			setTrip(stored);
			if (this.running && startVehicles) {
				startVehicles = null;
				alreadyRunning();
			}
			if (typeof window !== 'undefined' && !listening) {
				listening = true;
				window.addEventListener('online', onOnline);
				window.addEventListener('storage', onStorage);
				document.addEventListener('visibilitychange', onVisible);
			}
			await flush();
			if (navigator.onLine !== false) await reconcile().catch(() => undefined);
		},

		reset,

		openStart(vehicles: Vehicle[]) {
			if (this.running) {
				alreadyRunning();
				return;
			}
			startVehicles = vehicles;
			startOpenedBy = authStore.user?.id ?? null;
			startOpenedAt = Date.now();
		},

		closeStart() {
			startVehicles = null;
		},

		async start(input: StartInput) {
			const startedAt = new Date().toISOString();
			const point = input.startPoint ?? null;
			const first = point ? pointOf(point, 'start', startedAt) : null;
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
				points: first ? [first] : [],
				sentPoints: 0,
				end: null,
				discarded: false
			};
			const stored = await write(existing => {
				if (existing) return existing;
				const cleared = clearedAfter(owner, sheetFixesFrom(startOpenedAt));
				return cleared ? withoutLocations(fresh, cleared.labels) : fresh;
			});
			if (stored?.clientId !== fresh.clientId) {
				throw new Error('A trip is already in progress on this device.');
			}
			if (first) remember(first.clientId, input.startExact);
			if (point && !demo()) granted = true;
			if (autoState === 'blocked') autoState = 'off';
			if (cadence().wakeLock && !keepAwake) void setKeepAwake(true, true);
			startVehicles = null;
			appStore.addNotification({ type: 'success', message: 'Trip started' });
			await flush();
		},

		async checkIn() {
			const target = targetNow();
			if (!target || checkingIn) return;
			checkingIn = true;
			try {
				const fix = await takeFix();
				if (!fix || !stillTarget(target)) return;
				if (!demo()) granted = true;
				if (!(await addPoint(target, fix, 'manual', Date.now()))) return;
				appStore.addNotification({
					type: 'success',
					message: 'Checked in',
					description:
						navigator.onLine === false ? 'Saved on this device until you’re online.' : undefined
				});
			} catch (error) {
				appStore.showError(
					error instanceof LocationFixFailed ? error.message : FIX_MESSAGES.unavailable
				);
			} finally {
				checkingIn = false;
			}
		},

		proposedEndOdometer(extraPoint?: LocationFix | null, extraFix?: LocationFix | null): number {
			if (!trip) return 0;
			const metres = this.gpsDistanceTo(extraPoint, extraFix);
			return trip.startOdometer + Math.round(metresIn(metres, trip.distanceUnit));
		},

		async end(input: EndInput) {
			if (!trip) return;
			const endedAt = new Date().toISOString();
			const point = input.endPoint ?? null;
			const last = point ? pointOf(point, 'end', endedAt) : null;
			const clientId = trip.clientId;
			const extraM = detourM + (point ? detourTo(input.endExact ?? point) : trailTailM());
			endProblem = null;
			await write(stored => {
				if (stored?.clientId !== clientId) return undefined;
				const points = last ? withEndPoint(stored.points, last) : stored.points;
				const known = last ? knownWith(last, input.endExact) : exact;
				const end: EndTripRequest = {
					endOdometer: input.endOdometer,
					tripDate: dateOnlyToISO(toDateInputValue(new Date(endedAt))),
					endedAt,
					gpsDistanceM: gpsDistanceOf({ points }, known) + extraM,
					...(input.endLocation && { endLocation: input.endLocation }),
					...(point && { endLatE6: point.latE6, endLngE6: point.lngE6 }),
					...(input.note && { note: input.note })
				};
				const cleared = clearedAfter(owner, sheetFixesFrom(endOpenedAt, FRESH_FIX_MAX_AGE_MS));
				const next = { ...stored, points, end };
				return cleared ? withoutLocations(next, cleared.labels) : next;
			});
			if (last) remember(last.clientId, input.endExact);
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
				clears++;
				markCleared(account, labels);
				await flushing?.catch(() => undefined);
				const queue = store && owner === account ? store : tripQueueStore(account);
				const next = await withQueueLock(() =>
					queue.update(stored => stored && withoutLocations(stored, labels))
				);
				markCleared(account, labels);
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
