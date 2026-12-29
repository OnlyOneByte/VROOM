import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CheckinPoint, TripDraft } from '#lib/services/active-trip-api.ts';
import { ApiError } from '#lib/utils/error-handling.ts';
import type { LocalTrip, TripQueueStore } from '../trip-queue.ts';

const { api, stores, getVehicles, currentFix, settings } = vi.hoisted(() => ({
	api: {
		list: vi.fn(),
		start: vi.fn(),
		checkIn: vi.fn(),
		end: vi.fn(),
		discard: vi.fn()
	},
	stores: new Map<string, TripQueueStore>(),
	getVehicles: vi.fn(),
	currentFix: vi.fn(),
	settings: { locationEnabled: false, locationPrecision: 'exact' }
}));

vi.mock('#lib/services/active-trip-api.ts', () => ({ activeTripApi: api }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles } }));
vi.mock('#lib/location/position.ts', async importOriginal => ({
	...(await importOriginal<typeof import('#lib/location/position.ts')>()),
	currentFix
}));
vi.mock('../trip-queue-db.ts', () => ({
	hasTripQueueDb: () => true,
	tripQueueStore: (owner: string) => stores.get(owner)
}));
vi.mock('#lib/stores/app.svelte.ts', () => ({
	appStore: { addNotification: vi.fn(), showError: vi.fn(), showSuccess: vi.fn() }
}));
vi.mock('#lib/stores/auth.svelte.ts', () => ({ authStore: { user: { id: 'u1' } } }));
vi.mock('#lib/stores/settings.svelte.ts', () => ({
	settingsStore: {
		settings,
		unitPreferences: { distanceUnit: 'miles', volumeUnit: 'gallons_us', chargeUnit: 'kwh' }
	}
}));

type Box = TripQueueStore & { current: LocalTrip | null };

function memoryStore(initial: LocalTrip | null): Box {
	const box: Box = {
		current: initial,
		async read() {
			return box.current;
		},
		async update(change) {
			const next = change(box.current);
			if (next !== undefined) box.current = next;
			return box.current;
		}
	};
	return box;
}

const point = (n: number): CheckinPoint => ({
	clientId: `p${n}`,
	recordedAt: new Date(Date.UTC(2026, 11, 1, 9, n)).toISOString(),
	latE6: 10_000_000 + n * 1000,
	lngE6: 20_000_000,
	kind: 'manual'
});

const trip = (overrides: Partial<LocalTrip> = {}): LocalTrip => ({
	clientId: 'c1',
	serverId: 'd1',
	vehicleId: 'car-1',
	vehicleName: 'Civic',
	distanceUnit: 'miles',
	startOdometer: 1000,
	purpose: 'business',
	startedAt: '2026-12-01T09:00:00.000Z',
	points: [],
	sentPoints: 0,
	end: null,
	discarded: false,
	...overrides
});

const draft = (overrides: Partial<TripDraft> = {}): TripDraft => ({
	id: 'd1',
	vehicleId: 'car-1',
	startOdometer: 1000,
	purpose: 'business',
	startedAt: '2026-12-01T09:00:00.000Z',
	startLocation: null,
	startLatE6: null,
	startLngE6: null,
	note: null,
	clientId: 'c1',
	canEnd: true,
	...overrides
});

async function controller() {
	vi.resetModules();
	return (await import('../active-trip.svelte.ts')).activeTrip;
}

function queueLocks() {
	let tail: Promise<unknown> = Promise.resolve();
	const locks = {
		request<T>(_name: string, run: () => Promise<T>): Promise<T> {
			const result = tail.then(run);
			tail = result.catch(() => undefined);
			return result;
		}
	};
	Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
	return locks;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
	vi.clearAllMocks();
	stores.clear();
	localStorage.clear();
	Object.assign(settings, { locationEnabled: false, locationPrecision: 'exact' });
	api.list.mockResolvedValue([draft()]);
	api.checkIn.mockImplementation(
		async (_id: string, _car: string, points: unknown[]) => points.length
	);
	getVehicles.mockResolvedValue([]);
});

afterEach(() => {
	Reflect.deleteProperty(navigator, 'locks');
});

describe('activeTrip', () => {
	test('a write that lands after a flush last looked is sent by another pass', async () => {
		const box = memoryStore(trip({ points: [point(1)] }));
		const read = box.read;
		let injected = false;
		const activeTrip = await controller();
		box.read = async () => {
			const seen = await read();
			if (!injected && seen && seen.sentPoints === seen.points.length && seen.points.length > 0) {
				injected = true;
				box.current = { ...seen, points: [...seen.points, point(2)] };
				void activeTrip.flush();
			}
			return seen;
		};
		stores.set('u1', box);

		await activeTrip.init('u1');
		await activeTrip.flush();

		expect(
			api.checkIn.mock.calls.map(call => (call[2] as CheckinPoint[]).map(p => p.clientId))
		).toEqual([['p1'], ['p2']]);
		expect(box.current?.sentPoints).toBe(2);
	});

	test('replays the queued trip as the account whose queue it is', async () => {
		const ended = {
			endOdometer: 1042,
			tripDate: '2026-12-01',
			endedAt: '2026-12-01T10:00:00.000Z'
		};
		const box = memoryStore(trip({ serverId: null, points: [point(1)], end: ended }));
		stores.set('u1', box);
		api.list.mockResolvedValue([]);
		api.start.mockResolvedValue(draft({ id: 'd9' }));
		api.end.mockResolvedValue({ id: 't1' });
		const activeTrip = await controller();

		await activeTrip.init('u1');
		await activeTrip.flush();

		expect(api.start.mock.calls.map(call => call.at(-1))).toEqual(['u1']);
		expect(api.checkIn.mock.calls.map(call => call.at(-1))).toEqual(['u1']);
		expect(api.end.mock.calls.map(call => call.at(-1))).toEqual(['u1']);
		expect(box.current).toBeNull();
	});

	test('keeps the queued trip when another account holds the session', async () => {
		const signedIn = 'u2';
		const asSession = <T>(owner: unknown, value: T) =>
			owner === undefined || owner === signedIn
				? Promise.resolve(value)
				: Promise.reject(new ApiError('Queued for another account', 412));
		api.list.mockImplementation((owner?: string) => asSession(owner, []));
		api.checkIn.mockImplementation((...args: unknown[]) => asSession(args[3], 1));
		const queued = trip({ points: [point(1)] });
		const box = memoryStore(queued);
		stores.set('u1', box);
		const activeTrip = await controller();

		await activeTrip.init('u1');

		expect(box.current).toEqual(queued);
		expect(activeTrip.trip).toMatchObject({ clientId: 'c1', serverId: 'd1' });
		expect(activeTrip.waiting).toBe(true);
		expect(api.list.mock.calls).toEqual([['u1']]);
		activeTrip.reset();
	});

	test('drops a started trip the server no longer has', async () => {
		const box = memoryStore(trip({ serverId: 'gone' }));
		stores.set('u1', box);
		api.list.mockResolvedValue([]);
		const activeTrip = await controller();

		await activeTrip.init('u1');

		expect(box.current).toBeNull();
		expect(activeTrip.trip).toBeNull();
	});

	test('keeps a trip whose server copy changed while the drafts were being checked', async () => {
		const box = memoryStore(trip({ serverId: 'old' }));
		const read = box.read;
		box.read = async () => {
			const seen = await read();
			if (api.list.mock.calls.length > 0 && seen?.serverId === 'old') {
				box.current = { ...seen, serverId: 'new' };
			}
			return seen;
		};
		stores.set('u1', box);
		api.list.mockResolvedValue([]);
		const activeTrip = await controller();

		await activeTrip.init('u1');

		expect(box.current).toMatchObject({ clientId: 'c1', serverId: 'new' });
	});

	test('picks up a trip started on another device', async () => {
		const box = memoryStore(null);
		stores.set('u1', box);
		getVehicles.mockResolvedValue([{ id: 'car-1', make: 'Honda', model: 'Civic', year: 2019 }]);
		const activeTrip = await controller();

		await activeTrip.init('u1');

		expect(box.current).toMatchObject({ serverId: 'd1', clientId: 'c1', points: [] });
		expect(activeTrip.trip?.vehicleName).toContain('Civic');
	});

	test('switching account hides the previous trip at once', async () => {
		stores.set('u1', memoryStore(trip()));
		let release: (value: LocalTrip | null) => void = () => {};
		const pending = memoryStore(null);
		const gate = new Promise<LocalTrip | null>(resolve => (release = resolve));
		pending.read = () => gate;
		stores.set('u2', pending);
		const activeTrip = await controller();
		await activeTrip.init('u1');
		expect(activeTrip.trip).not.toBeNull();

		api.list.mockResolvedValue([]);
		const switching = activeTrip.init('u2');
		expect(activeTrip.trip).toBeNull();
		release(null);
		await switching;
		expect(activeTrip.trip).toBeNull();
	});

	test('a refused start waits for Try again, then sends the start', async () => {
		const box = memoryStore(trip({ serverId: null, refused: 'A trip is already in progress.' }));
		stores.set('u1', box);
		api.list.mockResolvedValue([]);
		api.start.mockResolvedValue(draft({ id: 'd9' }));
		const activeTrip = await controller();

		await activeTrip.init('u1');
		expect(api.start).not.toHaveBeenCalled();

		await activeTrip.retry();
		expect(api.start).toHaveBeenCalledOnce();
		expect(box.current).toMatchObject({ serverId: 'd9', refused: null });
	});

	test('clearing location data waits for a send in progress', async () => {
		const locks = queueLocks();
		const box = memoryStore(trip({ points: [point(1)], sentPoints: 1 }));
		stores.set('u1', box);
		const activeTrip = await controller();
		await activeTrip.init('u1');

		let release = () => {};
		void locks.request('vroom-trip-queue', () => new Promise<void>(r => (release = r)));
		const clearing = activeTrip.clearLocations('u1', false);
		await settle();
		expect(box.current?.points).toHaveLength(1);

		release();
		expect(await clearing).toBe(true);
		expect(box.current?.points).toEqual([]);
	});

	test('measures the GPS distance from unrounded fixes but stores only rounded points', async () => {
		Object.assign(settings, { locationEnabled: true, locationPrecision: 'city' });
		const box = memoryStore(trip());
		stores.set('u1', box);
		const activeTrip = await controller();
		await activeTrip.init('u1');

		currentFix.mockResolvedValueOnce({ latE6: 10_001_234, lngE6: 20_004_321, accuracyM: 5 });
		await activeTrip.checkIn();
		currentFix.mockResolvedValueOnce({ latE6: 10_011_234, lngE6: 20_004_321, accuracyM: 5 });
		await activeTrip.checkIn();

		expect(box.current?.points.map(p => [p.latE6, p.lngE6])).toEqual([
			[10_000_000, 20_000_000],
			[10_000_000, 20_000_000]
		]);
		const stored: number[] = [];
		JSON.parse(JSON.stringify(box.current), (_key, value: unknown) => {
			if (typeof value === 'number') stored.push(value);
			return value;
		});
		expect(stored.filter(n => /1234|4321/.test(String(n)))).toEqual([]);
		expect(activeTrip.gpsDistanceM).toBe(1112);

		api.end.mockResolvedValue({ id: 't1' });
		await activeTrip.end({
			endOdometer: 1002,
			endPoint: { latE6: 10_000_000, lngE6: 20_000_000, accuracyM: 5 },
			endExact: { latE6: 10_021_234, lngE6: 20_004_321, accuracyM: 5 }
		});
		expect(api.end.mock.calls[0]?.[2]).toMatchObject({ gpsDistanceM: 2224 });
	});
});
