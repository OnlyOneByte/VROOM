import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { trips } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers } from '../../../test-helpers/members';
import { coarsenE6 } from '../../location/point';
import { activityTracker } from '../../sync/activity-tracker';

const CAR = 'checkin-car';
const POINT = { latE6: 47_606_234, lngE6: -122_332_178 };
const NOON = '2024-06-01T12:00:00.000Z';
const STARTED = '2024-06-01T09:00:00.000Z';
const ENDED = '2024-06-01T10:30:00.000Z';

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'checkins');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Draft {
  id: string;
  startLocation: string | null;
  startLatE6: number | null;
}

interface SavedTrip {
  id: string;
  startLatE6: number | null;
  endLatE6: number | null;
  locPrecision: string | null;
  startLocation: string | null;
}

async function ok<T>(pending: Promise<Response>, status = 200): Promise<T> {
  const res = await pending;
  expect(res.status, await res.clone().text()).toBe(status);
  return (await json<DataEnvelope<T>>(res)).data;
}

async function status(pending: Promise<Response>): Promise<number> {
  return (await pending).status;
}

const locationOn = (by: RequestFn, extra: object = {}) =>
  ok(by('PUT', '/api/v1/settings', { locationEnabled: true, ...extra }));

const start = (by: RequestFn, body: object = {}) =>
  by('POST', '/api/v1/trips/active', {
    vehicleId: CAR,
    startOdometer: 1000,
    purpose: 'business',
    startedAt: STARTED,
    startLatE6: POINT.latE6,
    startLngE6: POINT.lngE6,
    ...body,
  });

const end = (by: RequestFn, id: string, body: object = {}) =>
  by('POST', `/api/v1/trips/active/${id}/end`, {
    vehicleId: CAR,
    endOdometer: 1042,
    tripDate: NOON,
    endedAt: ENDED,
    endLatE6: POINT.latE6 + 5000,
    endLngE6: POINT.lngE6,
    ...body,
  });

const point = (minutes: number, extra: object = {}) => ({
  recordedAt: new Date(Date.parse(STARTED) + minutes * 60_000).toISOString(),
  ...POINT,
  kind: 'auto',
  ...extra,
});

const checkIn = (by: RequestFn, id: string, points: object[]) =>
  by('POST', `/api/v1/trips/active/${id}/checkins`, { vehicleId: CAR, points });

const saved = async (pending: Promise<Response>) => (await ok<{ saved: number }>(pending)).saved;

const stored = () =>
  ctx.sql.all<{ trip_id: string; lat_e6: unknown; loc_precision: string; created_by: unknown }>(
    'SELECT trip_id, lat_e6, loc_precision, created_by FROM trip_checkins ORDER BY recorded_at'
  );

describe('check-ins on a trip in progress', () => {
  test('saves points at the account precision, once per client id', async () => {
    await locationOn(ctx.authed, { locationPrecision: 'approx' });
    const draft = await ok<Draft>(start(ctx.authed), 201);
    const points = [point(5, { clientId: 'p1', accuracyM: 8 }), point(10, { kind: 'manual' })];
    expect(await saved(checkIn(ctx.authed, draft.id, points))).toBe(2);
    expect(await saved(checkIn(ctx.authed, draft.id, [points[0] as object]))).toBe(0);
    const rows = await stored();
    expect(rows.map((row) => [row.trip_id, Number(row.lat_e6), row.loc_precision])).toEqual([
      [draft.id, 47_610_000, 'approx'],
      [draft.id, 47_610_000, 'approx'],
    ]);
  });

  test('a full batch is saved in one request, rounded like the rest of the app', async () => {
    await locationOn(ctx.authed, { locationPrecision: 'city' });
    const draft = await ok<Draft>(start(ctx.authed), 201);
    const lats = Array.from({ length: 200 }, (_, i) => -33_850_000 - i * 25_000);
    const points = lats.map((latE6, i) =>
      point(i + 1, { clientId: `b${i}`, latE6, lngE6: 50_000 })
    );
    expect(await saved(checkIn(ctx.authed, draft.id, points))).toBe(200);
    const rows = await stored();
    expect(rows.map((row) => Number(row.lat_e6))).toEqual(lats.map((v) => coarsenE6(v, 'city')));
    expect(rows.every((row) => row.loc_precision === 'city')).toBe(true);
  });

  test('a client id is checked within its own trip', async () => {
    await locationOn(ctx.authed);
    const first = await ok<Draft>(start(ctx.authed), 201);
    expect(await saved(checkIn(ctx.authed, first.id, [point(5, { clientId: 'p1' })]))).toBe(1);
    await ok(end(ctx.authed, first.id), 201);
    const second = await ok<Draft>(start(ctx.authed, { startOdometer: 1042 }), 201);
    expect(await saved(checkIn(ctx.authed, second.id, [point(5, { clientId: 'p1' })]))).toBe(1);
  });

  test('a batch that saves nothing does not mark the account as changed', async () => {
    const marks = spyOn(activityTracker, 'markDataChanged');
    try {
      const draft = await ok<Draft>(start(ctx.authed), 201);
      marks.mockClear();
      expect(await saved(checkIn(ctx.authed, draft.id, [point(5)]))).toBe(0);
      expect(marks).not.toHaveBeenCalled();
      await locationOn(ctx.authed);
      marks.mockClear();
      expect(await saved(checkIn(ctx.authed, draft.id, [point(5)]))).toBe(1);
      expect(marks).toHaveBeenCalledTimes(1);
    } finally {
      marks.mockRestore();
    }
  });

  test('keeps nothing while location is off or before the trip started', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    expect(await saved(checkIn(ctx.authed, draft.id, [point(5)]))).toBe(0);
    await locationOn(ctx.authed);
    expect(await saved(checkIn(ctx.authed, draft.id, [point(-5), point(5)]))).toBe(1);
    expect(await stored()).toHaveLength(1);
  });

  test('checks the body', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    expect(await status(checkIn(ctx.authed, draft.id, []))).toBe(400);
    expect(await status(checkIn(ctx.authed, draft.id, [point(5, { kind: 'teleport' })]))).toBe(400);
    expect(await status(checkIn(ctx.authed, draft.id, [point(5, { accuracyM: 10_001 })]))).toBe(
      400
    );
    const late = { ...point(0), recordedAt: new Date(Date.now() + 3_600_000).toISOString() };
    expect(await status(checkIn(ctx.authed, draft.id, [late]))).toBe(400);
    const many = Array.from({ length: 201 }, (_, i) => point(i));
    expect(await status(checkIn(ctx.authed, draft.id, many))).toBe(400);
  });

  test('only the driver who started the trip adds check-ins', async () => {
    await locationOn(m.editor.request);
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(m.editor.request), 201);
    expect(await saved(checkIn(m.editor.request, draft.id, [point(5)]))).toBe(1);
    expect(await status(checkIn(ctx.authed, draft.id, [point(6)]))).toBe(403);
    expect(await status(checkIn(m.viewer.request, draft.id, [point(6)]))).toBe(403);
    expect(await status(checkIn(m.stranger.request, draft.id, [point(6)]))).toBe(404);
    expect(await status(checkIn(m.editor.request, 'no-such-trip', [point(6)]))).toBe(404);
    const [row] = await stored();
    expect(row?.created_by).toBe(m.editor.id);
  });
});

describe('check-ins follow their trip', () => {
  test('ending keeps them on the saved trip, deleting the trip removes them', async () => {
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(ctx.authed), 201);
    await saved(checkIn(ctx.authed, draft.id, [point(5), point(10)]));
    const trip = await ok<SavedTrip>(end(ctx.authed, draft.id), 201);
    expect((await stored()).map((row) => row.trip_id)).toEqual([trip.id, trip.id]);
    await ok(ctx.authed('DELETE', `/api/v1/trips/${trip.id}`));
    expect(await stored()).toEqual([]);
  });

  test('discarding the trip removes them', async () => {
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(ctx.authed), 201);
    await saved(checkIn(ctx.authed, draft.id, [point(5)]));
    await ok(ctx.authed('DELETE', `/api/v1/trips/active/${draft.id}?vehicleId=${CAR}`));
    expect(await stored()).toEqual([]);
  });

  test('Delete all location data removes them and says how many', async () => {
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(ctx.authed), 201);
    await saved(checkIn(ctx.authed, draft.id, [point(5), point(10)]));
    const deleted = await ok<{ checkins: number }>(
      ctx.authed('DELETE', '/api/v1/location', { labels: false })
    );
    expect(deleted.checkins).toBe(2);
    expect(await stored()).toEqual([]);
  });
});

interface Route {
  points: Record<string, unknown>[];
  hidden: boolean;
}

const routeOf = (by: RequestFn, id: string, vehicleId = CAR) =>
  by('GET', `/api/v1/trips/${id}/checkins?vehicleId=${vehicleId}`);

async function savedTrip(by: RequestFn): Promise<string> {
  await locationOn(by);
  const draft = await ok<Draft>(start(by), 201);
  await saved(checkIn(by, draft.id, [point(10, { label: 'Toll', note: 'paid' }), point(5)]));
  return (await ok<SavedTrip>(end(by, draft.id), 201)).id;
}

describe('the route of a saved trip', () => {
  test('lists its check-ins in time order without account fields', async () => {
    const id = await savedTrip(ctx.authed);
    const route = await ok<Route>(routeOf(ctx.authed, id));
    expect(route.hidden).toBe(false);
    expect(route.points.map((p) => [p.kind, p.label])).toEqual([
      ['auto', null],
      ['auto', 'Toll'],
    ]);
    expect(Object.keys(route.points[0] ?? {}).sort()).toEqual(
      [
        'accuracyM',
        'id',
        'kind',
        'label',
        'latE6',
        'lngE6',
        'locPrecision',
        'note',
        'recordedAt',
      ].sort()
    );
  });

  test('is hidden from members until the owner lets them see locations', async () => {
    const id = await savedTrip(ctx.authed);
    for (const member of [m.editor, m.viewer]) {
      expect(await ok<Route>(routeOf(member.request, id))).toEqual({ points: [], hidden: true });
    }
    const grant = await ctx.authed('PUT', '/api/v1/overrides', {
      userId: m.viewer.id,
      scope: 'vehicle',
      scopeId: CAR,
      permission: 'vehicle.location.read',
      effect: 'allow',
    });
    expect(grant.status, await grant.clone().text()).toBe(200);
    expect((await ok<Route>(routeOf(m.viewer.request, id))).points).toHaveLength(2);
    expect((await ok<Route>(routeOf(m.editor.request, id))).hidden).toBe(true);
  });

  test('a member sees the route of a trip they drove', async () => {
    const id = await savedTrip(m.editor.request);
    expect((await ok<Route>(routeOf(m.editor.request, id))).points).toHaveLength(2);
    expect((await ok<Route>(routeOf(ctx.authed, id))).points).toHaveLength(2);
    expect((await ok<Route>(routeOf(m.viewer.request, id))).hidden).toBe(true);
  });

  test('is refused to anyone else, and only answers for the trip’s own car', async () => {
    const id = await savedTrip(ctx.authed);
    expect(await status(routeOf(m.stranger.request, id))).toBe(404);
    await seedCar(ctx, 'second-car');
    expect(await status(routeOf(ctx.authed, id, 'second-car'))).toBe(404);
    expect(await status(routeOf(ctx.authed, 'no-such-trip'))).toBe(404);
    await seedCar(ctx, 'stranger-car', m.stranger.id);
    expect(await status(routeOf(ctx.authed, id, 'stranger-car'))).toBe(404);
  });

  test('a trip with no check-ins has an empty route', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    const trip = await ok<SavedTrip>(end(ctx.authed, draft.id), 201);
    expect(await ok<Route>(routeOf(ctx.authed, trip.id))).toEqual({ points: [], hidden: false });
  });
});

describe('ending and restarting a trip in progress', () => {
  test('a finer precision chosen mid-trip does not relabel the coarse start', async () => {
    await locationOn(ctx.authed, { locationPrecision: 'city' });
    const draft = await ok<Draft>(start(ctx.authed), 201);
    await locationOn(ctx.authed, { locationPrecision: 'exact' });
    const trip = await ok<SavedTrip>(end(ctx.authed, draft.id), 201);
    expect(trip).toMatchObject({
      startLatE6: 47_600_000,
      endLatE6: 47_600_000,
      locPrecision: 'city',
    });
  });

  test('a start sent again after its trip ended does not open a new trip', async () => {
    const draft = await ok<Draft>(start(ctx.authed, { clientId: 'phone-1' }), 201);
    await ok(end(ctx.authed, draft.id), 201);
    const res = await start(ctx.authed, { clientId: 'phone-1' });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('already ended');
    expect(await ok<Draft[]>(ctx.authed('GET', '/api/v1/trips/active'))).toEqual([]);
  });

  test('a client id another driver used for an ended trip starts a new trip', async () => {
    const draft = await ok<Draft>(start(ctx.authed, { clientId: 'phone-1' }), 201);
    await ok(end(ctx.authed, draft.id), 201);
    const other = await ok<Draft>(
      start(m.editor.request, { clientId: 'phone-1', startOdometer: 1042 }),
      201
    );
    expect(other.id).not.toBe(draft.id);
  });

  test('a member’s start sent again after their trip ended does not open a new trip', async () => {
    const draft = await ok<Draft>(start(m.editor.request, { clientId: 'phone-2' }), 201);
    await ok(end(m.editor.request, draft.id), 201);
    const res = await start(m.editor.request, { clientId: 'phone-2' });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('already ended');
    expect(await ok<Draft[]>(ctx.authed('GET', '/api/v1/trips/active'))).toEqual([]);
  });

  test('two drivers on one account can use the same client id on different cars', async () => {
    await seedCar(ctx, 'second-car');
    await ok<Draft>(start(ctx.authed, { clientId: 'phone-1', vehicleId: 'second-car' }), 201);
    await ok<Draft>(start(m.editor.request, { clientId: 'phone-1' }), 201);
  });

  test('another account’s trips never change how a start is answered', async () => {
    await seedCar(ctx, 'stranger-car', m.stranger.id);
    await appContext()
      .asyncDb.insert(trips)
      .values({
        vehicleId: 'stranger-car',
        userId: m.stranger.id,
        startOdometer: 1,
        endOdometer: 2,
        purpose: 'business',
        tripDate: new Date(NOON),
        clientId: 'phone-9',
      });
    const draft = await ok<Draft>(start(ctx.authed, { clientId: 'phone-9' }), 201);
    expect((await ok<Draft>(start(ctx.authed, { clientId: 'phone-9' }), 201)).id).toBe(draft.id);
    await ok(end(ctx.authed, draft.id), 201);
    const replayed = await start(ctx.authed, { clientId: 'phone-9' });
    expect(replayed.status).toBe(409);
    expect(await replayed.text()).toContain('already ended');
  });

  test('two ends sent together both get the saved trip', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    const results = await Promise.all([end(ctx.authed, draft.id), end(ctx.authed, draft.id)]);
    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([200, 201]);
    for (const res of results) {
      expect((await json<DataEnvelope<SavedTrip>>(res)).data.id).toBe(draft.id);
    }
  });
});

describe('place names of a trip in progress', () => {
  test('are hidden from members without Show locations until the trip ends', async () => {
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(ctx.authed, { startLocation: 'Home' }), 201);
    const [seen] = await ok<Draft[]>(
      m.editor.request('GET', `/api/v1/trips/active?vehicleId=${CAR}`)
    );
    expect(seen).toMatchObject({ id: draft.id, startLocation: null, startLatE6: null });
    const [own] = await ok<Draft[]>(ctx.authed('GET', '/api/v1/trips/active'));
    expect(own?.startLocation).toBe('Home');

    await ok(end(ctx.authed, draft.id, { endLocation: 'Office' }), 201);
    const trips = await ok<SavedTrip[]>(m.editor.request('GET', `/api/v1/trips?vehicleId=${CAR}`));
    expect(trips[0]?.startLocation).toBe('Home');
  });
});
