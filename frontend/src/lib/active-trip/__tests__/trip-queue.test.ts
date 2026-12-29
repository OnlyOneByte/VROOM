import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	activeTripApi,
	type CheckinPoint,
	type StartTripRequest,
	type TripDraft
} from '#lib/services/active-trip-api.ts';
import type { Trip } from '#lib/types/index.ts';
import { ApiError, NetworkError } from '#lib/utils/error-handling.ts';
import {
	flushTrip,
	gpsDistanceOf,
	MAX_POINTS_PER_BATCH,
	type LocalTrip,
	type TripQueueApi,
	type TripQueueStore,
	withEndPoint,
	withoutLocations
} from '../trip-queue.ts';

function memoryStore(initial: LocalTrip | null): TripQueueStore & { current: LocalTrip | null } {
	const box = {
		current: initial,
		async read() {
			return box.current;
		},
		async update(change: (stored: LocalTrip | null) => LocalTrip | null | undefined) {
			const next = change(box.current);
			if (next !== undefined) box.current = next;
			return box.current;
		}
	};
	return box;
}

const point = (n: number): CheckinPoint => ({
	clientId: `p${n}`,
	recordedAt: new Date(Date.UTC(2024, 5, 1, 9, n)).toISOString(),
	latE6: 47_600_000 + n * 1000,
	lngE6: -122_300_000,
	kind: 'manual'
});

const localTrip = (overrides: Partial<LocalTrip> = {}): LocalTrip => ({
	clientId: 'client-1',
	serverId: null,
	vehicleId: 'car-1',
	vehicleName: 'Civic',
	distanceUnit: 'miles',
	startOdometer: 1000,
	purpose: 'business',
	startedAt: '2024-06-01T09:00:00.000Z',
	points: [],
	sentPoints: 0,
	end: null,
	discarded: false,
	...overrides
});

const OWNER = 'user-a';

const END = {
	endOdometer: 1042,
	tripDate: '2024-06-01T12:00:00.000Z',
	endedAt: '2024-06-01T10:00:00.000Z'
};

function recordingApi(failures: Partial<Record<keyof TripQueueApi, unknown[]>> = {}) {
	const calls: string[] = [];
	const owners: string[] = [];
	const step = async <T>(
		name: keyof TripQueueApi,
		label: string,
		owner: string,
		value: T
	): Promise<T> => {
		calls.push(label);
		owners.push(owner);
		await Promise.resolve();
		const failure = failures[name]?.shift();
		if (failure) throw failure;
		return value;
	};
	const api: TripQueueApi = {
		start: (data, owner) =>
			step('start', `start:${data.clientId}`, owner, { id: 'draft-1' } as TripDraft),
		checkIn: (id, _vehicleId, points, owner) =>
			step('checkIn', `checkins:${id}:${points.length}`, owner, points.length),
		end: (id, _vehicleId, _data, owner) => step('end', `end:${id}`, owner, { id } as Trip),
		discard: (id, _vehicleId, owner) => step('discard', `discard:${id}`, owner, undefined)
	};
	return { api, calls, owners };
}

const offline = () => new NetworkError(new TypeError('Failed to fetch'));

describe('withEndPoint', () => {
	const end = (n: number, latE6: number): CheckinPoint => ({ ...point(n), kind: 'end', latE6 });

	it('adds the end point once, even when the same end is saved again', () => {
		const once = withEndPoint([point(1)], end(2, 5));
		expect(once).toHaveLength(2);
		expect(withEndPoint(once, end(3, 5))).toBe(once);
	});

	it('adds a new end point when the car has moved since', () => {
		expect(withEndPoint([point(1), end(2, 5)], end(3, 9))).toHaveLength(3);
	});

	it('adds the end point again after a check-in, even at the first end spot', () => {
		const back = withEndPoint([point(1), end(2, 5), point(3)], end(4, 5));
		expect(back.map(p => p.clientId)).toEqual(['p1', 'p2', 'p3', 'p4']);
	});
});

describe('gpsDistanceOf', () => {
	it('measures with the unrounded fixes it is given, and the stored points otherwise', () => {
		const rounded = [
			{ ...point(1), latE6: 47_600_000 },
			{ ...point(2), latE6: 47_600_000 }
		];
		expect(gpsDistanceOf({ points: rounded })).toBe(0);
		const exact = new Map([['p2', { latE6: 47_601_000, lngE6: -122_300_000 }]]);
		expect(gpsDistanceOf({ points: rounded }, exact)).toBe(111);
	});
});

describe('withoutLocations', () => {
	const located = localTrip({
		startLocation: 'Home',
		startPoint: { latE6: 1, lngE6: 2 },
		points: [point(1), point(2)],
		sentPoints: 1,
		end: { ...END, endLocation: 'Office', endLatE6: 3, endLngE6: 4, gpsDistanceM: 900 }
	});

	it('drops every point and keeps place names when labels stay', () => {
		const cleared = withoutLocations(located, false);
		expect(cleared).toMatchObject({ startLocation: 'Home', points: [], sentPoints: 0 });
		expect(cleared.startPoint).toBeUndefined();
		expect(cleared.end).toEqual({ ...END, endLocation: 'Office' });
	});

	it('drops place names too when labels go', () => {
		const cleared = withoutLocations(located, true);
		expect(cleared.startLocation).toBeUndefined();
		expect(cleared.end).toEqual(END);
		expect(cleared).toMatchObject({ clientId: 'client-1', startOdometer: 1000 });
	});
});

describe('flushTrip', () => {
	it('sends the start, then the check-ins, then the end', async () => {
		const store = memoryStore(localTrip({ points: [point(1), point(2)], end: END }));
		const recorder = recordingApi();
		const outcome = await flushTrip(store, recorder.api, OWNER);
		expect(outcome).toEqual({ kind: 'saved', trip: { id: 'draft-1' } });
		expect(recorder.calls).toEqual(['start:client-1', 'checkins:draft-1:2', 'end:draft-1']);
		expect(store.current).toBeNull();
	});

	it('never sends the end before the start is acknowledged', async () => {
		const store = memoryStore(localTrip({ end: END }));
		const recorder = recordingApi({ start: [offline()] });
		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('waiting');
		expect(recorder.calls).toEqual(['start:client-1']);
		expect(store.current?.end).toEqual(END);

		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('saved');
		expect(recorder.calls).toEqual(['start:client-1', 'start:client-1', 'end:draft-1']);
	});

	it('does not send the start again once it is acknowledged', async () => {
		const store = memoryStore(localTrip({ end: END }));
		const recorder = recordingApi({ end: [offline()] });
		await flushTrip(store, recorder.api, OWNER);
		await flushTrip(store, recorder.api, OWNER);
		expect(recorder.calls).toEqual(['start:client-1', 'end:draft-1', 'end:draft-1']);
	});

	it('sends check-ins in batches and resumes after the last one acknowledged', async () => {
		const points = Array.from({ length: MAX_POINTS_PER_BATCH + 5 }, (_, i) => point(i));
		const store = memoryStore(localTrip({ serverId: 'draft-1', points }));
		const recorder = recordingApi({ checkIn: [undefined, offline()] });
		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('waiting');
		expect(store.current?.sentPoints).toBe(MAX_POINTS_PER_BATCH);
		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('synced');
		expect(recorder.calls).toEqual([
			`checkins:draft-1:${MAX_POINTS_PER_BATCH}`,
			'checkins:draft-1:5',
			'checkins:draft-1:5'
		]);
	});

	it('keeps points added while a batch is in flight', async () => {
		const store = memoryStore(localTrip({ serverId: 'draft-1', points: [point(1)] }));
		const batches: number[] = [];
		const api: TripQueueApi = {
			...recordingApi().api,
			async checkIn(_id, _vehicleId, sent) {
				batches.push(sent.length);
				if (batches.length === 1) {
					await store.update(
						stored => stored && { ...stored, points: [...stored.points, point(2)] }
					);
				}
				return sent.length;
			}
		};
		await flushTrip(store, api, OWNER);
		expect(batches).toEqual([1, 1]);
		expect(store.current?.points).toHaveLength(2);
		expect(store.current?.sentPoints).toBe(2);
	});

	it('keeps the trip and clears the end when the server refuses the end', async () => {
		const store = memoryStore(localTrip({ serverId: 'draft-1', end: END }));
		const refused = new ApiError('Odometer is below an earlier reading', 400);
		const recorder = recordingApi({ end: [refused] });
		const outcome = await flushTrip(store, recorder.api, OWNER);
		expect(outcome).toEqual({ kind: 'rejected', step: 'end', error: refused, kept: true });
		expect(store.current).toMatchObject({ serverId: 'draft-1', end: null });
	});

	it('drops the trip when it is no longer in progress on the server', async () => {
		const store = memoryStore(localTrip({ serverId: 'draft-1', points: [point(1)] }));
		const recorder = recordingApi({ checkIn: [new ApiError('Not found', 404)] });
		const outcome = await flushTrip(store, recorder.api, OWNER);
		expect(outcome).toMatchObject({ kind: 'rejected', step: 'checkins', kept: false });
		expect(store.current).toBeNull();
	});

	it('skips a batch the server refuses and carries on', async () => {
		const store = memoryStore(localTrip({ serverId: 'draft-1', points: [point(1)], end: END }));
		const recorder = recordingApi({ checkIn: [new ApiError('Bad point', 400)] });
		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('saved');
		expect(recorder.calls).toEqual(['checkins:draft-1:1', 'end:draft-1']);
	});

	it('keeps a refused start and its check-ins, and stops sending until it is cleared', async () => {
		const store = memoryStore(localTrip({ points: [point(1)] }));
		const recorder = recordingApi({ start: [new ApiError('A trip is already in progress', 409)] });
		expect(await flushTrip(store, recorder.api, OWNER)).toMatchObject({
			kind: 'rejected',
			step: 'start',
			kept: true
		});
		expect(store.current).toMatchObject({
			points: [point(1)],
			refused: expect.stringContaining('already in progress')
		});

		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('synced');
		expect(recorder.calls).toEqual(['start:client-1']);

		await store.update(stored => stored && { ...stored, refused: null });
		await flushTrip(store, recorder.api, OWNER);
		expect(recorder.calls).toEqual(['start:client-1', 'start:client-1', 'checkins:draft-1:1']);
	});

	it('discards the server copy of a start whose reply never arrived, asking without the location', async () => {
		const store = memoryStore(
			localTrip({
				startTried: true,
				discarded: true,
				startLocation: 'Home',
				startPoint: { latE6: 1, lngE6: 2 }
			})
		);
		const recorder = recordingApi();
		const sent: StartTripRequest[] = [];
		const api: TripQueueApi = {
			...recorder.api,
			start: (data, owner) => {
				sent.push(data);
				return recorder.api.start(data, owner);
			}
		};
		expect((await flushTrip(store, api, OWNER)).kind).toBe('discarded');
		expect(recorder.calls).toEqual(['start:client-1', 'discard:draft-1']);
		expect(sent[0]).not.toHaveProperty('startLatE6');
		expect(sent[0]).not.toHaveProperty('startLngE6');
		expect(sent[0]).not.toHaveProperty('startLocation');
		expect(store.current).toBeNull();
	});

	it('never counts more points as sent than the trip holds', async () => {
		const store = memoryStore(localTrip({ serverId: 'draft-1', points: [point(1), point(2)] }));
		const api: TripQueueApi = {
			...recordingApi().api,
			async checkIn(_id, _vehicleId, sent) {
				await store.update(stored => stored && { ...stored, points: [], sentPoints: 0 });
				return sent.length;
			}
		};
		await flushTrip(store, api, OWNER);
		expect(store.current?.sentPoints).toBe(0);
		await store.update(stored => stored && { ...stored, points: [point(3)] });
		const recorder = recordingApi();
		await flushTrip(store, recorder.api, OWNER);
		expect(recorder.calls).toEqual(['checkins:draft-1:1']);
	});

	it('discards a trip the server never saw without a request', async () => {
		const store = memoryStore(localTrip({ discarded: true, points: [point(1)] }));
		const recorder = recordingApi();
		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('discarded');
		expect(recorder.calls).toEqual([]);
		expect(store.current).toBeNull();
	});

	it('treats a discard of a trip already gone as done', async () => {
		const store = memoryStore(localTrip({ serverId: 'draft-1', discarded: true }));
		const recorder = recordingApi({ discard: [new ApiError('Not found', 404)] });
		expect((await flushTrip(store, recorder.api, OWNER)).kind).toBe('discarded');
		expect(store.current).toBeNull();
	});

	it('reports idle with nothing queued and synced with a running trip', async () => {
		const recorder = recordingApi();
		expect(await flushTrip(memoryStore(null), recorder.api, OWNER)).toEqual({ kind: 'idle' });
		const running = memoryStore(localTrip({ serverId: 'draft-1' }));
		expect(await flushTrip(running, recorder.api, OWNER)).toEqual({ kind: 'synced' });
		expect(recorder.calls).toEqual([]);
	});
});

describe('flushTrip replays as the queue owner', () => {
	const sent: { method: string; path: string; queuedFor: string | null }[] = [];

	function serve(status: (path: string) => number) {
		sent.length = 0;
		const fetch = vi.fn(async (url: string, init: globalThis.RequestInit) => {
			const path = new URL(url, 'http://localhost').pathname;
			const headers = new Headers(init.headers);
			sent.push({ method: init.method ?? 'GET', path, queuedFor: headers.get('X-Queued-For') });
			const code = status(path);
			const data = path.endsWith('/checkins') ? { saved: 1 } : { id: 'draft-1' };
			const body = code === 412 ? { error: { message: 'Queued for another account' } } : { data };
			return new Response(JSON.stringify(body), {
				status: code,
				headers: { 'content-type': 'application/json' }
			});
		});
		vi.stubGlobal('fetch', fetch);
	}

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it('sends X-Queued-For with the owner on the start, check-ins and end', async () => {
		serve(() => 200);
		const store = memoryStore(localTrip({ points: [point(1)], end: END }));
		expect((await flushTrip(store, activeTripApi, OWNER)).kind).toBe('saved');
		expect(sent.map(r => `${r.method} ${r.path}`)).toEqual([
			'POST /api/v1/trips/active',
			'POST /api/v1/trips/active/draft-1/checkins',
			'POST /api/v1/trips/active/draft-1/end'
		]);
		expect(sent.map(r => r.queuedFor)).toEqual([OWNER, OWNER, OWNER]);
	});

	it('sends X-Queued-For with the owner on a discard and the draft lookup before it', async () => {
		serve(() => 200);
		const store = memoryStore(localTrip({ startTried: true, discarded: true }));
		expect((await flushTrip(store, activeTripApi, OWNER)).kind).toBe('discarded');
		expect(sent.map(r => `${r.method} ${r.path}`)).toEqual([
			'POST /api/v1/trips/active',
			'DELETE /api/v1/trips/active/draft-1'
		]);
		expect(sent.map(r => r.queuedFor)).toEqual([OWNER, OWNER]);
	});

	it('passes the owner to every queue call', async () => {
		const recorder = recordingApi();
		await flushTrip(memoryStore(localTrip({ points: [point(1)], end: END })), recorder.api, OWNER);
		const discarding = memoryStore(localTrip({ serverId: 'draft-2', discarded: true }));
		await flushTrip(discarding, recorder.api, OWNER);
		expect(recorder.calls).toEqual([
			'start:client-1',
			'checkins:draft-1:1',
			'end:draft-1',
			'discard:draft-2'
		]);
		expect(recorder.owners).toEqual([OWNER, OWNER, OWNER, OWNER]);
	});

	it.each([
		['start', localTrip({ points: [point(1)], end: END }), '/api/v1/trips/active'],
		[
			'checkins',
			localTrip({ serverId: 'draft-1', points: [point(1)], end: END }),
			'/api/v1/trips/active/draft-1/checkins'
		],
		['end', localTrip({ serverId: 'draft-1', end: END }), '/api/v1/trips/active/draft-1/end'],
		[
			'discard',
			localTrip({ serverId: 'draft-1', points: [point(1)], discarded: true }),
			'/api/v1/trips/active/draft-1'
		]
	] as const)('keeps the stored trip when the %s replay gets a 412', async (step, queued, path) => {
		serve(requested => (requested === path ? 412 : 200));
		const store = memoryStore(queued);
		expect(await flushTrip(store, activeTripApi, OWNER)).toMatchObject({ kind: 'waiting', step });
		expect(store.current).toEqual(step === 'start' ? { ...queued, startTried: true } : queued);
	});

	it('keeps the stored trip when the draft lookup before a discard gets a 412', async () => {
		serve(() => 412);
		const queued = localTrip({ startTried: true, discarded: true, points: [point(1)] });
		const store = memoryStore(queued);
		expect(await flushTrip(store, activeTripApi, OWNER)).toMatchObject({
			kind: 'waiting',
			step: 'discard'
		});
		expect(store.current).toEqual(queued);
	});
});
