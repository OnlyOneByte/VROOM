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

const CAR = 'places-car';
const HERE = { latE6: 47_606_200, lngE6: -122_332_100 };
const near = (metres: number) => ({
  latE6: HERE.latE6 + Math.round(metres * 9),
  lngE6: HERE.lngE6,
});

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'places');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Place = { label: string; distanceM: number; uses: number };

async function ok<T>(pending: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await pending;
  expect(res.status, await res.clone().text()).toBe(status);
  return (await json<DataEnvelope<T>>(res)).data;
}

const turnOn = (by: RequestFn) => ok(by('PUT', '/api/v1/settings', { locationEnabled: true }));

const tagExpense = (by: RequestFn, location: string, point: object) =>
  ok<{ id: string }>(
    by('POST', '/api/v1/expenses', {
      vehicleId: CAR,
      category: 'fuel',
      expenseAmount: 40,
      volume: 10,
      mileage: 1000,
      date: '2024-06-01T12:00:00.000Z',
      location,
      ...point,
    }),
    201
  );

const placesFor = (by: RequestFn, point: object = HERE) =>
  ok<Place[]>(by('POST', '/api/v1/location/places', point));

describe('POST /api/v1/location/places', () => {
  test('suggests labels used within 150 m, nearest first, merging repeats', async () => {
    await turnOn(ctx.authed);
    await tagExpense(ctx.authed, 'Corner Fuel', near(40));
    await tagExpense(ctx.authed, 'corner fuel ', near(20));
    await tagExpense(ctx.authed, 'Car Wash', near(100));
    await tagExpense(ctx.authed, 'Too far', near(300));
    await ok(
      ctx.authed('POST', `/api/v1/odometer/${CAR}`, {
        odometer: 1200,
        recordedAt: '2024-06-02T12:00:00.000Z',
        location: 'Home',
        ...near(5),
      }),
      201
    );
    await ok(
      ctx.authed('POST', '/api/v1/trips', {
        vehicleId: CAR,
        startOdometer: 1200,
        endOdometer: 1250,
        purpose: 'personal',
        tripDate: '2024-06-03',
        endLocation: 'Office',
        startLatE6: null,
        startLngE6: null,
        endLatE6: near(130).latE6,
        endLngE6: near(130).lngE6,
      }),
      201
    );

    const places = await placesFor(ctx.authed);
    expect(places.map((p) => p.label)).toEqual(['Home', 'Corner Fuel', 'Car Wash', 'Office']);
    expect(places[1]).toEqual({ label: 'Corner Fuel', distanceM: 20, uses: 2 });
    for (const place of places)
      expect(Object.keys(place).sort()).toEqual(['distanceM', 'label', 'uses']);
  });

  test('suggests nothing while location tags are off', async () => {
    await turnOn(ctx.authed);
    await tagExpense(ctx.authed, 'Corner Fuel', near(10));
    await ok(ctx.authed('PUT', '/api/v1/settings', { locationEnabled: false }));
    expect(await placesFor(ctx.authed)).toEqual([]);
  });

  test('only suggests places from entries you added yourself', async () => {
    await turnOn(ctx.authed);
    await turnOn(m.editor.request);
    await tagExpense(ctx.authed, 'Owner place', near(10));
    await tagExpense(m.editor.request, 'Editor place', near(20));

    expect((await placesFor(ctx.authed)).map((p) => p.label)).toEqual(['Owner place']);
    expect((await placesFor(m.editor.request)).map((p) => p.label)).toEqual(['Editor place']);
  });

  test("does not suggest a former member's places to the owner", async () => {
    await turnOn(ctx.authed);
    await turnOn(m.editor.request);
    const legacy = await tagExpense(ctx.authed, 'Owner place', near(10));
    const former = await tagExpense(m.editor.request, 'Editor place', near(20));
    await ctx.sql.run('UPDATE expenses SET created_by = NULL WHERE id = ?', [legacy.id]);
    await ctx.sql.run(
      'UPDATE expenses SET created_by = NULL, created_by_deleted_at = 1700000500 WHERE id = ?',
      [former.id]
    );

    expect(await placesFor(ctx.authed)).toEqual([
      expect.objectContaining({ label: 'Owner place', uses: 1 }),
    ]);
  });

  test('a name used many times nearby does not crowd out a nearer place', async () => {
    await turnOn(ctx.authed);
    for (let i = 0; i < 205; i++) await tagExpense(ctx.authed, 'Home', near(111));
    await tagExpense(ctx.authed, 'Corner Fuel', near(0));

    expect(await placesFor(ctx.authed)).toEqual([
      { label: 'Corner Fuel', distanceM: 0, uses: 1 },
      { label: 'Home', distanceM: 111, uses: 205 },
    ]);
  }, 60_000);

  test('shows the most used spelling of a name, then the earliest', async () => {
    await turnOn(ctx.authed);
    await tagExpense(ctx.authed, 'Corner Fuel', near(10));
    await tagExpense(ctx.authed, 'corner fuel', near(20));
    await tagExpense(ctx.authed, 'corner fuel', near(30));

    expect(await placesFor(ctx.authed)).toEqual([{ label: 'corner fuel', distanceM: 10, uses: 3 }]);
  });

  test('suggestions and deletes follow current vehicle access', async () => {
    await turnOn(ctx.authed);
    await turnOn(m.editor.request);
    await tagExpense(m.editor.request, 'Editor place', near(20));
    await ctx.sql.run('DELETE FROM vehicle_shares WHERE shared_with_id = ?', [m.editor.id]);

    expect(await placesFor(m.editor.request)).toEqual([]);
    const cleared = await ok<{ expenses: number }>(
      m.editor.request('DELETE', '/api/v1/location', { labels: false })
    );
    expect(cleared.expenses).toBe(0);
    const [row] = await ctx.sql.all<{ lat: unknown }>(
      'SELECT lat_e6 AS lat FROM expenses WHERE location = ?',
      ['Editor place']
    );
    expect(row?.lat).not.toBeNull();
  });

  for (const status of ['pending', 'declined']) {
    test(`a ${status} share gives no suggestions and clears nothing`, async () => {
      await turnOn(ctx.authed);
      await turnOn(m.editor.request);
      await tagExpense(m.editor.request, 'Editor place', near(20));
      await ctx.sql.run('UPDATE vehicle_shares SET status = ? WHERE shared_with_id = ?', [
        status,
        m.editor.id,
      ]);

      expect(await placesFor(m.editor.request)).toEqual([]);
      const cleared = await ok<{ expenses: number }>(
        m.editor.request('DELETE', '/api/v1/location', { labels: false })
      );
      expect(cleared.expenses).toBe(0);
    });
  }

  test('a spelling with no created time loses the tie on every database', async () => {
    await turnOn(ctx.authed);
    await tagExpense(ctx.authed, 'Corner Fuel', near(10));
    await tagExpense(ctx.authed, 'corner fuel', near(20));
    await ctx.sql.run('UPDATE expenses SET created_at = NULL WHERE location = ?', ['Corner Fuel']);

    expect(await placesFor(ctx.authed)).toEqual([{ label: 'corner fuel', distanceM: 10, uses: 2 }]);
  });

  test('finds places on the other side of the 180th meridian', async () => {
    await turnOn(ctx.authed);
    await tagExpense(ctx.authed, 'East side', { latE6: -17_000_000, lngE6: -179_999_700 });
    await tagExpense(ctx.authed, 'Far east', { latE6: -17_000_000, lngE6: -179_990_000 });

    const west = await placesFor(ctx.authed, { latE6: -17_000_000, lngE6: 179_999_700 });
    expect(west.map((p) => p.label)).toEqual(['East side']);
    expect(west[0]?.distanceM).toBeLessThan(80);
  });

  test('rejects points out of range', async () => {
    const res = await ctx.authed('POST', '/api/v1/location/places', {
      latE6: 91_000_000,
      lngE6: 0,
    });
    expect(res.status).toBe(400);
  });
});
