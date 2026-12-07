import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { CheckinPoint, TripDraft } from '#lib/services/active-trip-api.ts';
import type { LocalTrip, TripQueueStore } from '../trip-queue.ts';

const { api, stores, getVehicles } = vi.hoisted(() => ({
	api: {
		list: vi.fn(),
		start: vi.fn(),
		checkIn: vi.fn(),
		end: vi.fn(),
		discard: vi.fn()
	},
	stores: new Map<string, TripQueueStore>(),
	getVehicles: vi.fn()
}));

vi.mock('#lib/services/active-trip-api.ts', () => ({ activeTripApi: api }));
vi.mock('#lib/services/vehicle-api.ts', () => ({ vehicleApi: { getVehicles } }));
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
		settings: { locationEnabled: false },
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

beforeEach(() => {
	vi.clearAllMocks();
	stores.clear();
	api.list.mockResolvedValue([draft()]);
	api.checkIn.mockImplementation(
		async (_id: string, _car: string, points: unknown[]) => points.length
	);
	getVehicles.mockResolvedValue([]);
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

	test('drops a started trip the server no longer has', async () => {
		const box = memoryStore(trip({ serverId: 'gone' }));
		stores.set('u1', box);
		api.list.mockResolvedValue([]);
		const activeTrip = await controller();

		await activeTrip.init('u1');

		expect(box.current).toBeNull();
		expect(activeTrip.trip).toBeNull();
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

	test('reset forgets the trip and stops listening', async () => {
		stores.set('u1', memoryStore(trip()));
		const activeTrip = await controller();
		await activeTrip.init('u1');

		activeTrip.reset();

		expect(activeTrip.trip).toBeNull();
		expect(vi.mocked(window.removeEventListener)).toHaveBeenCalledWith(
			'online',
			expect.any(Function)
		);
	});
});
