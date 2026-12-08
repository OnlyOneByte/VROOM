import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { flushSync } from 'svelte';
import type { LocationFix, LocationFixError } from '#lib/location/position.ts';
import type { CheckinPoint, EndTripRequest } from '#lib/services/active-trip-api.ts';
import { pathLengthM } from '../geo.ts';
import type { LocalTrip, TripQueueStore } from '../trip-queue.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import { auth } from './auth-fixture.svelte.ts';

const { api, box, watch, granted, wakeLock } = vi.hoisted(() => ({
	api: {
		list: vi.fn(),
		start: vi.fn(),
		checkIn: vi.fn(),
		end: vi.fn(),
		discard: vi.fn()
	},
	box: {
		current: null as LocalTrip | null,
		other: null as LocalTrip | null,
		gate: null as Promise<void> | null
	},
	watch: {
		onFix: null as ((fix: LocationFix) => void) | null,
		onError: null as ((reason: LocationFixError) => void) | null,
		live: 0
	},
	granted: vi.fn(async () => true),
	wakeLock: vi.fn()
}));

vi.mock('#lib/services/active-trip-api.ts', () => ({ activeTripApi: api }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles: vi.fn() } }));
vi.mock('#lib/location/position.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/location/position.ts')>()),
	locationGranted: granted,
	currentFix: vi.fn(async () => ({ latE6: 10_000_000, lngE6: 20_000_000, accuracyM: 5 })),
	watchFixes: vi.fn((onFix, onError) => {
		watch.onFix = onFix;
		watch.onError = onError;
		watch.live++;
		return () => {
			watch.live--;
		};
	})
}));
vi.mock('../trip-queue-db.ts', () => ({
	hasTripQueueDb: () => true,
	tripQueueStore: (account: string): TripQueueStore => {
		const key = account === 'u2' ? 'other' : 'current';
		return {
			read: async () => box[key],
			update: async change => {
				if (box.gate) await box.gate;
				const next = change(box[key]);
				if (next !== undefined) box[key] = next;
				return box[key];
			}
		};
	}
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: vi.fn(), showError: vi.fn(), showSuccess: vi.fn() }
}));
vi.mock('#lib/stores/auth.svelte.ts', async () => ({
	authStore: (await import('./auth-fixture.svelte.ts')).auth
}));
vi.mock('#lib/stores/settings.svelte.ts', async () => {
	const { settingsFixture } = await import('./settings-fixture.svelte.ts');
	return {
		settingsStore: {
			get settings() {
				return settingsFixture.current;
			},
			unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
		}
	};
});

import { currentFix } from '#lib/location/position.ts';
import { appStore } from '#lib/stores/app.svelte.ts';
import { settingsFixture } from './settings-fixture.svelte.ts';

const T0 = Date.UTC(2026, 11, 1, 9, 0);
const BASE = { latE6: 10_000_000, lngE6: 20_000_000 };
const at6 = (dLatE6: number) => ({ latE6: BASE.latE6 + dLatE6, lngE6: BASE.lngE6 });
const at = (minute: number) => T0 + minute * 60_000;
const near = (dLatE6: number, accuracyM = 10): LocationFix => ({
	latE6: 10_000_000 + dLatE6,
	lngE6: 20_000_000,
	accuracyM
});

const startPoint: CheckinPoint = {
	clientId: 'p0',
	recordedAt: new Date(T0).toISOString(),
	latE6: 10_000_000,
	lngE6: 20_000_000,
	kind: 'start'
};

const running = (): LocalTrip => ({
	clientId: 'c1',
	serverId: 'd1',
	vehicleId: 'car-1',
	vehicleName: 'Civic',
	distanceUnit: 'miles',
	startOdometer: 1000,
	purpose: 'business',
	startedAt: new Date(T0).toISOString(),
	points: [startPoint],
	sentPoints: 1,
	end: null,
	discarded: false
});

const settle = () => new Promise(resolve => setTimeout(resolve, 0));
const kinds = () => box.current?.points.map(p => p.kind);

type Visibility = Document['visibilityState'];

let visibility: Visibility = 'visible';

let instance: (typeof import('../active-trip.svelte.ts'))['activeTrip'] | undefined;

async function controller() {
	instance ??= (await import('../active-trip.svelte.ts')).activeTrip;
	instance.reset();
	flushSync();
	return instance;
}

async function started() {
	const activeTrip = await controller();
	await activeTrip.init('u1');
	await settle();
	flushSync();
	return activeTrip;
}

async function sendFix(fix: LocationFix, minute: number) {
	vi.setSystemTime(at(minute));
	watch.onFix?.(fix);
	await settle();
	await settle();
}

function setVisible(state: Visibility) {
	visibility = state;
	document.dispatchEvent(new Event('visibilitychange'));
	flushSync();
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(T0);
	visibility = 'visible';
	vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
	Object.assign(watch, { onFix: null, onError: null, live: 0 });
	auth.user = { id: 'u1' };
	settingsFixture.current = { locationEnabled: true, locationPrecision: 'exact' };
	box.current = running();
	box.other = null;
	box.gate = null;
	granted.mockResolvedValue(true);
	api.list.mockResolvedValue([{ id: 'd1', clientId: 'c1', canEnd: true }]);
	api.checkIn.mockImplementation(
		async (_id: string, _car: string, points: unknown[]) => points.length
	);
	Object.defineProperty(navigator, 'wakeLock', {
		value: { request: wakeLock.mockResolvedValue({ released: false, release: async () => {} }) },
		configurable: true
	});
});

afterEach(() => {
	instance?.reset();
	flushSync();
	vi.useRealTimers();
	vi.restoreAllMocks();
	Reflect.deleteProperty(navigator, 'wakeLock');
});

describe('start sheet', () => {
	test('stays open when it was opened before the first load finished', async () => {
		box.current = null;
		const activeTrip = await controller();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		await activeTrip.init('u1');
		expect(activeTrip.startVehicles).toHaveLength(1);
	});

	test('closes when the first load finds a trip already running on this device', async () => {
		const activeTrip = await controller();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		expect(activeTrip.startVehicles).toHaveLength(1);
		await activeTrip.init('u1');
		expect(activeTrip.running).toBe(true);
		expect(activeTrip.startVehicles).toBeNull();
		expect(appStore.addNotification).toHaveBeenCalledWith(
			expect.objectContaining({ message: expect.stringMatching(/already in progress/) })
		);
	});

	test('closes when another account takes over before the first load', async () => {
		box.current = null;
		const activeTrip = await controller();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		auth.user = { id: 'u2' };
		flushSync();
		await activeTrip.init('u2');
		expect(activeTrip.startVehicles).toBeNull();
	});

	test('closes on an account change even when the trip store never loads for the new account', async () => {
		box.current = null;
		const activeTrip = await controller();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		auth.user = { id: 'u2' };
		flushSync();
		expect(activeTrip.startVehicles).toBeNull();
	});

	test('stays open while the account that opened it stays signed in', async () => {
		box.current = null;
		const activeTrip = await controller();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		auth.user = { id: 'u1' };
		flushSync();
		expect(activeTrip.startVehicles).toHaveLength(1);
	});

	test('closes on sign-out before the first load, so the next account never sees it', async () => {
		box.current = null;
		const activeTrip = await controller();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		auth.user = null;
		flushSync();
		expect(activeTrip.startVehicles).toBeNull();
		auth.user = { id: 'u2' };
		flushSync();
		await activeTrip.init('u2');
		expect(activeTrip.startVehicles).toBeNull();
	});

	test('closes when another account signs in', async () => {
		box.current = null;
		const activeTrip = await started();
		activeTrip.openStart([{ id: 'car-1', name: 'Civic' } as never]);
		await activeTrip.init('u2');
		expect(activeTrip.startVehicles).toBeNull();
	});
});

describe('deleting location data', () => {
	test('drops a check-in whose location arrives after the delete started', async () => {
		const activeTrip = await started();
		let answer = (_fix: LocationFix) => {};
		vi.mocked(currentFix).mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		const manual = activeTrip.checkIn();
		await settle();
		expect(await activeTrip.clearLocations('u1', false)).toBe(true);
		answer(near(6_000));
		await manual;
		await settle();
		expect(box.current?.points).toEqual([]);
		expect(activeTrip.trip?.points).toEqual([]);
	});

	test('clears a check-in still queued behind a save when the delete started', async () => {
		const activeTrip = await started();
		let open = () => {};
		box.gate = new Promise<void>(resolve => (open = resolve));
		vi.setSystemTime(at(5));
		watch.onFix?.(near(3_000));
		await settle();
		const manual = activeTrip.checkIn();
		await settle();
		await settle();
		const clearing = activeTrip.clearLocations('u1', false);
		box.gate = null;
		open();
		await manual;
		expect(await clearing).toBe(true);
		await settle();
		expect(box.current?.points).toEqual([]);
		expect(activeTrip.gpsDistanceM).toBe(0);
	});
});

describe('deleting location data in another tab', () => {
	const civic = { id: 'car-1', name: 'Civic' } as never;
	const otherTabClears = (labels: boolean) =>
		localStorage.setItem('vroom-location-cleared:u1', JSON.stringify({ at: Date.now(), labels }));

	beforeEach(() => localStorage.clear());
	afterEach(() => localStorage.clear());

	async function startFromSheet(clearWhileOpen: boolean, labels = false) {
		box.current = null;
		const activeTrip = await started();
		if (!clearWhileOpen) otherTabClears(labels);
		vi.setSystemTime(at(2));
		activeTrip.openStart([civic]);
		vi.setSystemTime(at(3));
		if (clearWhileOpen) otherTabClears(labels);
		vi.setSystemTime(at(4));
		api.start.mockResolvedValue({ id: 'd2' });
		await activeTrip.start({
			vehicle: civic,
			startOdometer: 1000,
			purpose: 'business',
			startLocation: 'Home',
			startPoint: near(0),
			startExact: near(0)
		});
		return activeTrip;
	}

	test('a trip started from a sheet opened before the delete is saved without its location', async () => {
		await startFromSheet(true);
		expect(box.current?.points).toEqual([]);
		expect(box.current?.startPoint).toBeUndefined();
		expect(box.current?.startLocation).toBe('Home');
	});

	test('a delete that includes place names also drops the start place name', async () => {
		await startFromSheet(true, true);
		expect(box.current?.startPoint).toBeUndefined();
		expect(box.current?.startLocation).toBeUndefined();
	});

	test('a start sheet opened after the delete keeps its location', async () => {
		await startFromSheet(false);
		expect(kinds()).toEqual(['start']);
		expect(box.current?.startPoint).toEqual(BASE);
	});

	test('a trip ended from a sheet opened before the delete is sent without its location', async () => {
		const activeTrip = await started();
		activeTrip.endOpen = true;
		vi.setSystemTime(at(1));
		otherTabClears(true);
		vi.setSystemTime(at(2));
		api.end.mockResolvedValue({ id: 'd1' });
		await activeTrip.end({
			endOdometer: 1010,
			endLocation: 'Office',
			endPoint: near(100),
			endExact: near(100)
		});
		const sent = api.end.mock.calls[0]?.[2] as EndTripRequest;
		expect(sent.endOdometer).toBe(1010);
		for (const key of ['endLatE6', 'endLngE6', 'endLocation', 'gpsDistanceM']) {
			expect(sent).not.toHaveProperty(key);
		}
		const points = api.checkIn.mock.calls.flatMap(call => call[2] as CheckinPoint[]);
		expect(points.map(p => p.kind)).not.toContain('end');
	});

	test('a delete in this tab leaves the mark other tabs check', async () => {
		const activeTrip = await started();
		vi.setSystemTime(at(4));
		await activeTrip.clearLocations('u1', true);
		expect(JSON.parse(localStorage.getItem('vroom-location-cleared:u1') ?? 'null')).toEqual({
			at: at(4),
			labels: true,
			tab: expect.any(String)
		});
	});

	test('a delete in this tab writes the mark again once the stored trip is cleared', async () => {
		const activeTrip = await started();
		const mark = () => JSON.parse(localStorage.getItem('vroom-location-cleared:u1') ?? 'null');
		let open = () => {};
		box.gate = new Promise<void>(resolve => (open = resolve));
		vi.setSystemTime(at(4));
		const clearing = activeTrip.clearLocations('u1', false);
		await settle();
		expect(mark()?.at).toBe(at(4));
		vi.setSystemTime(at(5));
		box.gate = null;
		open();
		expect(await clearing).toBe(true);
		expect(box.current?.points).toEqual([]);
		expect(mark()?.at).toBe(at(5));
	});

	test('a check-in still being saved when another tab deletes is dropped', async () => {
		await started();
		let open = () => {};
		box.gate = new Promise<void>(resolve => (open = resolve));
		vi.setSystemTime(at(5));
		watch.onFix?.(near(9_300));
		await settle();
		vi.setSystemTime(at(6));
		otherTabClears(false);
		box.gate = null;
		open();
		await settle();
		await settle();
		expect(kinds()).toEqual(['start']);
	});

	test('a check-in started before another tab deletes is dropped when its location arrives', async () => {
		const activeTrip = await started();
		let answer = (_fix: LocationFix) => {};
		vi.mocked(currentFix).mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		vi.setSystemTime(at(1));
		const manual = activeTrip.checkIn();
		await settle();
		vi.setSystemTime(at(2));
		otherTabClears(false);
		vi.setSystemTime(at(3));
		answer(near(6_000));
		await manual;
		await settle();
		expect(kinds()).toEqual(['start']);
	});

	test('an end sheet reopened after a refused end counts as opened then', async () => {
		box.current = { ...running(), end: { endOdometer: 900, tripDate: 'x', endedAt: 'x' } };
		api.end.mockRejectedValueOnce(new ApiError('Odometer is below an earlier reading', 400));
		const activeTrip = await started();
		expect(activeTrip.endOpen).toBe(true);
		vi.setSystemTime(at(1));
		otherTabClears(false);
		vi.setSystemTime(at(2));
		api.end.mockResolvedValue({ id: 'd1' });
		await activeTrip.end({ endOdometer: 1010, endPoint: near(100), endExact: near(100) });
		const sent = api.end.mock.calls.at(-1)?.[2] as EndTripRequest;
		expect(sent.endOdometer).toBe(1010);
		expect(sent).not.toHaveProperty('endLatE6');
	});

	test('a delete in another tab resets the route this tab is still drawing', async () => {
		const activeTrip = await started();
		await sendFix(near(9_300), 5);
		await sendFix(near(12_000), 6);
		expect(kinds()).toEqual(['start', 'auto']);
		expect(activeTrip.gpsDistanceM).toBeGreaterThan(0);
		vi.setSystemTime(at(7));
		otherTabClears(false);
		const onStorage = vi
			.mocked(window.addEventListener)
			.mock.calls.findLast(([type]) => type === 'storage')?.[1] as (event: StorageEvent) => void;
		onStorage(new StorageEvent('storage', { key: 'vroom-location-cleared:u1' }));
		await settle();
		expect(activeTrip.trip?.points).toEqual([]);
		expect(activeTrip.gpsDistanceM).toBe(0);
		box.current = { ...running(), points: [], sentPoints: 0 };
		vi.setSystemTime(at(9));
		activeTrip.endOpen = true;
		api.end.mockResolvedValue({ id: 'd1' });
		await activeTrip.end({ endOdometer: 1010, endPoint: near(0), endExact: near(0) });
		expect(api.end.mock.calls.at(-1)?.[2]).toMatchObject({ gpsDistanceM: 0 });
	});
});

describe('automatic check-ins', () => {
	test('keep a point every 5 minutes or 1 km, only when the fix is accurate', async () => {
		const activeTrip = await started();
		expect(watch.live).toBe(1);
		expect(activeTrip.autoCheckin).toBe('live');

		await sendFix(near(100), 1);
		expect(kinds()).toEqual(['start']);
		await sendFix(near(200), 5);
		expect(kinds()).toEqual(['start', 'auto']);
		await sendFix(near(9_300), 6);
		expect(kinds()).toEqual(['start', 'auto', 'auto']);
		await sendFix(near(30_000, 150), 30);
		expect(kinds()).toHaveLength(3);

		expect(api.checkIn).toHaveBeenCalled();
		const sent = api.checkIn.mock.calls.flatMap(call => call[2] as CheckinPoint[]);
		expect(sent.map(p => p.kind)).toEqual(['auto', 'auto']);
	});

	test('follow the cadence saved for the account', async () => {
		settingsFixture.current = {
			locationEnabled: true,
			locationPrecision: 'exact',
			checkinSettings: { intervalMin: 15, distanceM: 5000, wakeLock: false }
		};
		await started();
		await sendFix(near(9_300), 10);
		expect(kinds()).toEqual(['start']);
		await sendFix(near(9_300), 15);
		expect(kinds()).toEqual(['start', 'auto']);
	});

	test('store points at the account precision, and measure from the unrounded fix', async () => {
		settingsFixture.current = { locationEnabled: true, locationPrecision: 'approx' };
		const activeTrip = await started();
		await sendFix(near(4_600), 5);
		expect(box.current?.points[1]?.latE6).toBe(10_000_000);
		expect(activeTrip.gpsDistanceM).toBe(511);
	});

	test('discarding the trip drops the unrounded fixes and the route between points', async () => {
		settingsFixture.current = { locationEnabled: true, locationPrecision: 'approx' };
		const activeTrip = await started();
		await sendFix(near(4_600), 5);
		await sendFix(near(7_000), 6);
		expect(activeTrip.gpsDistanceM).toBe(pathLengthM([BASE, at6(4_600), at6(7_000)]));

		let release = () => {};
		api.discard.mockReturnValue(new Promise<void>(resolve => (release = resolve)));
		const discarding = activeTrip.discard();
		try {
			await settle();
			expect(activeTrip.trip?.discarded).toBe(true);
			expect(activeTrip.gpsDistanceM).toBe(0);
		} finally {
			release();
			await discarding;
		}
	});

	test('fixes between kept points count toward the distance, but not small jitter', async () => {
		const activeTrip = await started();
		await sendFix(near(50), 0.5);
		expect(activeTrip.gpsDistanceM).toBe(0);
		await sendFix(near(3_000), 1);
		await sendFix(near(6_000), 2);
		expect(kinds()).toEqual(['start']);
		const out = pathLengthM([BASE, at6(3_000), at6(6_000)]);
		expect(activeTrip.gpsDistanceM).toBe(out);

		await sendFix(near(0), 5);
		expect(kinds()).toEqual(['start', 'auto']);
		const loop = pathLengthM([BASE, at6(3_000), at6(6_000), BASE]);
		expect(activeTrip.gpsDistanceM).toBe(loop);

		await sendFix(near(3_000), 6);
		const back = pathLengthM([BASE, at6(3_000), BASE]);
		expect(activeTrip.gpsDistanceTo(near(0), near(0))).toBe(loop + back);
		api.end.mockResolvedValue({ id: 'd1' });
		await activeTrip.end({ endOdometer: 1001 });
		const tail = pathLengthM([BASE, at6(3_000)]);
		expect(api.end.mock.calls[0]?.[2]).toMatchObject({ gpsDistanceM: loop + tail });
	});

	test('never ask for permission on their own', async () => {
		granted.mockResolvedValue(false);
		const activeTrip = await started();
		expect(watch.live).toBe(0);
		expect(activeTrip.autoCheckin).toBe('off');

		await activeTrip.checkIn();
		await settle();
		flushSync();
		expect(watch.live).toBe(1);
	});

	test('stay off while location is off or on a demo account', async () => {
		settingsFixture.current = { locationEnabled: false };
		await started();
		expect(watch.live).toBe(0);
		expect(granted).not.toHaveBeenCalled();

		settingsFixture.current = { locationEnabled: true, locationPrecision: 'exact' };
		auth.user = { id: 'u1', demo: true } as typeof auth.user;
		await started();
		expect(watch.live).toBe(0);
	});

	test('stop while VROOM is hidden and take a resume point on return after a gap', async () => {
		await started();
		setVisible('hidden');
		expect(watch.live).toBe(0);
		vi.setSystemTime(at(0.5));
		setVisible('visible');
		expect(watch.live).toBe(1);
		await sendFix(near(100), 0.6);
		expect(kinds()).toEqual(['start']);

		setVisible('hidden');
		vi.setSystemTime(at(2));
		setVisible('visible');
		await sendFix(near(100, 150), 2.1);
		expect(kinds()).toEqual(['start']);
		await sendFix(near(100), 2.2);
		expect(kinds()).toEqual(['start', 'resume']);
		await sendFix(near(200), 2.3);
		expect(kinds()).toEqual(['start', 'resume']);
	});

	test('show that they stopped when location access is blocked', async () => {
		const activeTrip = await started();
		watch.onError?.('timeout');
		flushSync();
		expect(activeTrip.autoCheckin).toBe('live');
		watch.onError?.('blocked');
		flushSync();
		expect(watch.live).toBe(0);
		expect(activeTrip.autoCheckin).toBe('blocked');
	});

	test('stop when the trip ends, and at sign-out', async () => {
		const activeTrip = await started();
		await activeTrip.end({ endOdometer: 1010 });
		await settle();
		flushSync();
		expect(watch.live).toBe(0);
		expect(activeTrip.autoCheckin).toBe('off');

		box.current = running();
		const again = await started();
		expect(watch.live).toBe(1);
		auth.user = null;
		flushSync();
		expect(watch.live).toBe(0);
		expect(again.trip).toBeNull();
	});

	test('keep the screen on from the start when the account asks for it', async () => {
		settingsFixture.current = {
			locationEnabled: true,
			locationPrecision: 'exact',
			checkinSettings: { intervalMin: 5, distanceM: 1000, wakeLock: true }
		};
		box.current = null;
		const activeTrip = await started();
		api.start.mockResolvedValue({ id: 'd2' });
		await activeTrip.start({
			vehicle: { id: 'car-1', name: 'Civic' } as never,
			startOdometer: 1000,
			purpose: 'business'
		});
		await settle();
		expect(wakeLock).toHaveBeenCalledWith('screen');
		expect(activeTrip.keepAwake).toBe(true);
	});

	test('start once location is turned on after the trip screen loaded', async () => {
		settingsFixture.current = {};
		await started();
		expect(watch.live).toBe(0);
		settingsFixture.current = { locationEnabled: true, locationPrecision: 'exact' };
		flushSync();
		await settle();
		flushSync();
		expect(watch.live).toBe(1);
	});

	test('a hidden gap with no trip running does not make the next first fix a resume', async () => {
		box.current = null;
		const activeTrip = await started();
		setVisible('hidden');
		vi.setSystemTime(at(3));
		setVisible('visible');
		api.start.mockResolvedValue({ id: 'd2' });
		vi.setSystemTime(at(10));
		await activeTrip.start({
			vehicle: { id: 'car-1', name: 'Civic' } as never,
			startOdometer: 1000,
			purpose: 'business',
			startPoint: near(0),
			startExact: near(0)
		});
		await settle();
		flushSync();
		expect(watch.live).toBe(1);
		await sendFix(near(20), 10.1);
		expect(kinds()).toEqual(['start']);
	});

	test('a write still in flight at an account switch leaves the next account alone', async () => {
		const activeTrip = await started();
		await sendFix(near(3_000), 1);
		await sendFix(near(6_000), 2);
		let open = () => {};
		box.gate = new Promise<void>(resolve => (open = resolve));
		vi.setSystemTime(at(5));
		watch.onFix?.(near(0));
		await settle();
		auth.user = { id: 'u2' };
		flushSync();
		box.gate = null;
		box.other = { ...running(), clientId: 'c2' };
		await activeTrip.init('u2');
		await settle();
		open();
		await settle();
		await settle();
		flushSync();
		expect(activeTrip.trip?.clientId).toBe('c2');
		expect(activeTrip.gpsDistanceM).toBe(0);
	});

	test('a manual check-in queued behind an automatic one stays with its own account', async () => {
		const activeTrip = await started();
		await sendFix(near(3_000), 1);
		let open = () => {};
		box.gate = new Promise<void>(resolve => (open = resolve));
		vi.setSystemTime(at(5));
		watch.onFix?.(near(6_000));
		await settle();
		const manual = activeTrip.checkIn();
		await settle();
		await settle();
		auth.user = { id: 'u2' };
		flushSync();
		box.gate = null;
		box.other = { ...running(), clientId: 'c2' };
		await activeTrip.init('u2');
		await settle();
		open();
		await manual;
		await settle();
		expect(box.other?.points.map(p => p.kind)).toEqual(['start']);
	});

	test('a location that arrives after an account switch is not checked in', async () => {
		const activeTrip = await started();
		let answer = (_fix: LocationFix) => {};
		vi.mocked(currentFix).mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
		const manual = activeTrip.checkIn();
		await settle();
		auth.user = { id: 'u2' };
		flushSync();
		box.other = { ...running(), clientId: 'c2' };
		await activeTrip.init('u2');
		await settle();
		answer(near(6_000));
		await manual;
		await settle();
		expect(box.other?.points.map(p => p.kind)).toEqual(['start']);
		expect(kinds()).toEqual(['start']);
	});

	test('stop when the account becomes a demo account mid-trip', async () => {
		await started();
		expect(watch.live).toBe(1);
		auth.user = { id: 'u1', demo: true } as typeof auth.user;
		flushSync();
		expect(watch.live).toBe(0);
	});

	test('clear the stopped notice when location is turned off', async () => {
		const activeTrip = await started();
		watch.onError?.('blocked');
		flushSync();
		expect(activeTrip.autoCheckin).toBe('blocked');
		settingsFixture.current = { locationEnabled: false };
		flushSync();
		expect(activeTrip.autoCheckin).toBe('off');
	});

	test('a manual check-in during an automatic one keeps both and counts the route once', async () => {
		const activeTrip = await started();
		await sendFix(near(3_000), 1);
		let open = () => {};
		box.gate = new Promise<void>(resolve => (open = resolve));
		vi.setSystemTime(at(5));
		watch.onFix?.(near(6_000));
		await settle();
		const manual = activeTrip.checkIn();
		await settle();
		box.gate = null;
		open();
		await manual;
		await settle();
		expect(kinds()).toEqual(['start', 'auto', 'manual']);
		const route = pathLengthM([BASE, at6(3_000), at6(6_000), BASE]);
		expect(activeTrip.gpsDistanceM).toBe(route);
	});
});
