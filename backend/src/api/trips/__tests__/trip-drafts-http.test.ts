import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers } from '../../../test-helpers/members';

const CAR = 'draft-car';
const POINT = { latE6: 47_606_234, lngE6: -122_332_178 };
const NOON = '2024-06-01T12:00:00.000Z';
const STARTED = '2024-06-01T09:00:00.000Z';
const ENDED = '2024-06-01T10:30:00.000Z';

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'drafts');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Draft {
  id: string;
  vehicleId: string;
  startOdometer: number;
  startLatE6: number | null;
  startLngE6: number | null;
  startedAt: string;
  canEnd: boolean;
  userId?: string;
}

interface SavedTrip {
  id: string;
  startOdometer: number;
  endOdometer: number;
  startLatE6: number | null;
  endLatE6: number | null;
  gpsDistanceM: number | null;
  startedAt: string | null;
  endedAt: string | null;
  note: string | null;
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
    gpsDistanceM: 40_500,
    endLatE6: POINT.latE6 + 5000,
    endLngE6: POINT.lngE6,
    ...body,
  });

const active = (by: RequestFn) => ok<Draft[]>(by('GET', '/api/v1/trips/active'));

const draftCount = async () =>
  Number((await ctx.sql.get<{ n: unknown }>('SELECT COUNT(*) AS n FROM trip_drafts'))?.n);

describe('trips in progress', () => {
  test('start, list and end: the trip keeps the draft id, times and GPS distance', async () => {
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(ctx.authed, { note: 'Client visit' }), 201);
    expect(draft).toMatchObject({
      startOdometer: 1000,
      startLatE6: POINT.latE6,
      startLngE6: POINT.lngE6,
      canEnd: true,
    });
    expect((await active(ctx.authed)).map((d) => d.id)).toEqual([draft.id]);

    const trip = await ok<SavedTrip>(end(ctx.authed, draft.id), 201);
    expect(trip).toMatchObject({
      id: draft.id,
      startOdometer: 1000,
      endOdometer: 1042,
      startLatE6: POINT.latE6,
      endLatE6: POINT.latE6 + 5000,
      gpsDistanceM: 40_500,
      note: 'Client visit',
    });
    expect(new Date(trip.startedAt ?? '').toISOString()).toBe(STARTED);
    expect(new Date(trip.endedAt ?? '').toISOString()).toBe(ENDED);
    expect(await active(ctx.authed)).toEqual([]);
    const reading = await ctx.sql.get<{ odometer: unknown }>(
      'SELECT odometer FROM odometer_entries WHERE source_trip_id = ?',
      [draft.id]
    );
    expect(Number(reading?.odometer)).toBe(1042);
  });

  test('sending the end again returns the saved trip instead of failing', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    await ok(end(ctx.authed, draft.id), 201);
    const again = await ok<SavedTrip>(end(ctx.authed, draft.id));
    expect(again.id).toBe(draft.id);
    const trips = await ctx.sql.get<{ n: unknown }>('SELECT COUNT(*) AS n FROM trips');
    expect(Number(trips?.n)).toBe(1);
  });

  test('one trip per car; a retried start with the same client id gets the same trip', async () => {
    const first = await ok<Draft>(start(ctx.authed, { clientId: 'phone-1' }), 201);
    const retried = await ok<Draft>(start(ctx.authed, { clientId: 'phone-1' }), 201);
    expect(retried.id).toBe(first.id);
    expect(await status(start(ctx.authed, { clientId: 'phone-2' }))).toBe(409);
    expect(await status(start(ctx.authed))).toBe(409);
    expect(await draftCount()).toBe(1);
  });

  test('a bad end keeps the trip running', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    expect(await status(end(ctx.authed, draft.id, { endOdometer: 999 }))).toBe(400);
    expect(await status(end(ctx.authed, draft.id, { endedAt: '2024-06-01T08:00:00.000Z' }))).toBe(
      400
    );
    await ok(
      ctx.authed('POST', `/api/v1/odometer/${CAR}`, { odometer: 5000, recordedAt: NOON }),
      201
    );
    expect(await status(end(ctx.authed, draft.id, { tripDate: '2024-06-02T12:00:00.000Z' }))).toBe(
      400
    );
    expect((await active(ctx.authed)).map((d) => d.id)).toEqual([draft.id]);
  });

  test('discard removes the trip in progress once', async () => {
    const draft = await ok<Draft>(start(ctx.authed), 201);
    const path = `/api/v1/trips/active/${draft.id}?vehicleId=${CAR}`;
    await ok(ctx.authed('DELETE', path));
    expect(await status(ctx.authed('DELETE', path))).toBe(404);
    expect(await draftCount()).toBe(0);
  });

  test('points follow the account precision and are not kept while location is off', async () => {
    const off = await ok<Draft>(start(ctx.authed), 201);
    expect(off).toMatchObject({ startLatE6: null, startLngE6: null });
    await ok(ctx.authed('DELETE', `/api/v1/trips/active/${off.id}?vehicleId=${CAR}`));

    await locationOn(ctx.authed, { locationPrecision: 'approx' });
    const approx = await ok<Draft>(start(ctx.authed), 201);
    expect(approx).toMatchObject({ startLatE6: 47_610_000, startLngE6: -122_330_000 });
  });

  test('a point is checked as a pair', async () => {
    expect(await status(start(ctx.authed, { startLngE6: undefined }))).toBe(400);
    expect(await status(start(ctx.authed, { surprise: true }))).toBe(400);
  });
});

describe('trips in progress on a shared car', () => {
  test('the driver who started it, or the owner, ends or discards it', async () => {
    const draft = await ok<Draft>(start(m.editor.request), 201);
    expect(draft.canEnd).toBe(true);
    const owners = await active(ctx.authed);
    expect(owners.map((d) => [d.id, d.canEnd])).toEqual([[draft.id, true]]);

    const viewers = await active(m.viewer.request);
    expect(viewers.map((d) => [d.id, d.canEnd])).toEqual([[draft.id, false]]);
    expect(await status(end(m.viewer.request, draft.id))).toBe(403);
    expect(await status(start(m.viewer.request))).toBe(403);
    expect(await status(m.stranger.request('GET', `/api/v1/trips/active?vehicleId=${CAR}`))).toBe(
      404
    );

    await ok(ctx.authed('DELETE', `/api/v1/trips/active/${draft.id}?vehicleId=${CAR}`));
    const own = await ok<Draft>(start(ctx.authed), 201);
    expect(await status(end(m.editor.request, own.id))).toBe(403);
    expect(
      await status(m.editor.request('DELETE', `/api/v1/trips/active/${own.id}?vehicleId=${CAR}`))
    ).toBe(403);
    const trip = await ok<SavedTrip>(end(ctx.authed, own.id), 201);
    expect(trip.id).toBe(own.id);
  });

  test("members don't see where someone else's trip started without Show locations", async () => {
    await locationOn(ctx.authed);
    await ok<Draft>(start(ctx.authed), 201);
    const [seen] = await active(m.editor.request);
    expect(seen).toMatchObject({ startLatE6: null, startLngE6: null });
    expect(seen?.userId).toBeUndefined();
  });

  test('a member ending their trip saves it on the owner with them as author', async () => {
    const draft = await ok<Draft>(start(m.editor.request), 201);
    await ok(end(m.editor.request, draft.id), 201);
    const row = await ctx.sql.get<{ user_id: string; created_by: string }>(
      'SELECT user_id, created_by FROM trips WHERE id = ?',
      [draft.id]
    );
    expect(row).toEqual({ user_id: ctx.user.id, created_by: m.editor.id });
  });
});

describe('DELETE /api/v1/location and trips in progress', () => {
  test('clears the start point of a running trip', async () => {
    await locationOn(ctx.authed);
    const draft = await ok<Draft>(start(ctx.authed, { startLocation: 'Home' }), 201);
    const deleted = await ok<{ drafts: number }>(
      ctx.authed('DELETE', '/api/v1/location', { labels: true })
    );
    expect(deleted.drafts).toBe(1);
    const row = await ctx.sql.get<{ lat: unknown; label: unknown }>(
      'SELECT start_lat_e6 AS lat, start_location AS label FROM trip_drafts WHERE id = ?',
      [draft.id]
    );
    expect(row).toEqual({ lat: null, label: null });
  });
});
