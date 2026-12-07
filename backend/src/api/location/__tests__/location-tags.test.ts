import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const POINT = { latE6: 47_606_249, lngE6: -122_332_071 };
const DATE = '2024-06-01T12:00:00.000Z';

type Located = {
  id: string;
  latE6: number | null;
  lngE6: number | null;
  locPrecision: string | null;
};

async function ok<T>(pending: Response | Promise<Response>, status = 200): Promise<T> {
  const res = await pending;
  expect(res.status, await res.clone().text()).toBe(status);
  return (await json<DataEnvelope<T>>(res)).data;
}

const settings = (by: RequestFn, body: Record<string, unknown>) =>
  ok(by('PUT', '/api/v1/settings', body));

const addExpense = (by: RequestFn, body: Record<string, unknown> = POINT) =>
  ok<Located>(
    by('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'maintenance',
      expenseAmount: 25,
      date: DATE,
      ...body,
    }),
    201
  );

const readExpense = (by: RequestFn, id: string) => ok<Located>(by('GET', `/api/v1/expenses/${id}`));

const pointOf = (row: Located) => ({
  latE6: row.latE6,
  lngE6: row.lngE6,
  locPrecision: row.locPrecision,
});

describe('location tags are stored only on opt-in, at the account precision', () => {
  test('nothing is stored while location is off, which is the default', async () => {
    const created = await addExpense(ctx.authed);
    expect(pointOf(created)).toEqual({ latE6: null, lngE6: null, locPrecision: null });
  });

  test('turning location on stamps consent; turning it off clears it', async () => {
    const on = await settings(ctx.authed, { locationEnabled: true });
    expect(on).toMatchObject({ locationEnabled: true, locationPrecision: 'exact' });
    expect((on as { locationConsentedAt: string | null }).locationConsentedAt).not.toBeNull();
    const off = await settings(ctx.authed, { locationEnabled: false });
    expect(off).toMatchObject({ locationEnabled: false, locationConsentedAt: null });
  });

  test.each([
    ['exact', 47_606_249, -122_332_071],
    ['approx', 47_610_000, -122_330_000],
    ['city', 47_600_000, -122_300_000],
  ])(
    '%s precision is applied by the server on expenses, readings and trips',
    async (precision, lat, lng) => {
      await settings(ctx.authed, { locationEnabled: true, locationPrecision: precision });
      const expected = { latE6: lat, lngE6: lng, locPrecision: precision };

      expect(pointOf(await addExpense(ctx.authed))).toEqual(expected);
      const reading = await ok<Located & { location: string | null }>(
        ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, {
          odometer: 1000,
          recordedAt: DATE,
          location: 'Main St',
          ...POINT,
        }),
        201
      );
      expect({ ...pointOf(reading), location: reading.location }).toEqual({
        ...expected,
        location: 'Main St',
      });
      const trip = await ok<Record<string, unknown>>(
        ctx.authed('POST', '/api/v1/trips', {
          vehicleId,
          startOdometer: 1100,
          endOdometer: 1150,
          purpose: 'business',
          tripDate: DATE,
          startLatE6: POINT.latE6,
          startLngE6: POINT.lngE6,
        }),
        201
      );
      expect(trip).toMatchObject({
        startLatE6: lat,
        startLngE6: lng,
        endLatE6: null,
        endLngE6: null,
        locPrecision: precision,
      });
    }
  );

  test('a half point, an out-of-range point or a client-set precision is not stored', async () => {
    await settings(ctx.authed, { locationEnabled: true, locationPrecision: 'city' });
    const half = ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'maintenance',
      expenseAmount: 25,
      date: DATE,
      latE6: POINT.latE6,
    });
    expect((await half).status).toBe(400);
    const far = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'maintenance',
      expenseAmount: 25,
      date: DATE,
      latE6: 90_000_001,
      lngE6: 0,
    });
    expect(far.status).toBe(400);
    const forged = await addExpense(ctx.authed, { ...POINT, locPrecision: 'exact' });
    expect(pointOf(forged)).toEqual({
      latE6: 47_600_000,
      lngE6: -122_300_000,
      locPrecision: 'city',
    });
  });

  test('an edit sets, keeps or clears the point', async () => {
    await settings(ctx.authed, { locationEnabled: true });
    const created = await addExpense(ctx.authed, {});
    const edit = (body: Record<string, unknown>) =>
      ok<Located>(ctx.authed('PUT', `/api/v1/expenses/${created.id}`, body));

    expect(pointOf(await edit(POINT))).toEqual({ ...POINT, locPrecision: 'exact' });
    expect(pointOf(await edit({ description: 'Oil' }))).toEqual({
      ...POINT,
      locPrecision: 'exact',
    });
    expect(pointOf(await edit({ latE6: null, lngE6: null }))).toEqual({
      latE6: null,
      lngE6: null,
      locPrecision: null,
    });
  });
});

describe('trip points', () => {
  test('an edit sends both ends together, and the precision follows the points', async () => {
    await settings(ctx.authed, { locationEnabled: true, locationPrecision: 'city' });
    const trip = await ok<{ id: string }>(
      ctx.authed('POST', '/api/v1/trips', {
        vehicleId,
        startOdometer: 1000,
        endOdometer: 1010,
        purpose: 'personal',
        tripDate: DATE,
        startLatE6: POINT.latE6,
        startLngE6: POINT.lngE6,
        endLatE6: POINT.latE6,
        endLngE6: POINT.lngE6,
      }),
      201
    );
    const path = `/api/v1/trips/${trip.id}`;
    const oneEnd = await ctx.authed('PUT', path, { startLatE6: null, startLngE6: null });
    expect(oneEnd.status).toBe(400);

    const edited = await ok<Record<string, unknown>>(
      ctx.authed('PUT', path, {
        startLatE6: null,
        startLngE6: null,
        endLatE6: POINT.latE6,
        endLngE6: POINT.lngE6,
      })
    );
    expect(edited).toMatchObject({
      startLatE6: null,
      endLatE6: 47_600_000,
      locPrecision: 'city',
    });
  });
});

describe('people a car is shared with', () => {
  let member: Invitee;

  beforeEach(async () => {
    member = await createInvitee(ctx, 'loc-member');
    await member.acceptShare(vehicleId, 'editor');
    await settings(ctx.authed, { locationEnabled: true });
    await settings(member.request, { locationEnabled: true });
  });

  test("don't see the owner's points, even as co-owner", async () => {
    const owners = await addExpense(ctx.authed);
    expect(pointOf(await readExpense(member.request, owners.id))).toEqual({
      latE6: null,
      lngE6: null,
      locPrecision: null,
    });
    const coOwner = await createInvitee(ctx, 'loc-co-owner');
    await coOwner.acceptShare(vehicleId, 'co_owner');
    expect((await readExpense(coOwner.request, owners.id)).latE6).toBeNull();
  });

  test('see their own points, and the owner sees them too', async () => {
    const mine = await addExpense(member.request);
    expect(pointOf(mine)).toEqual({ ...POINT, locPrecision: 'exact' });
    expect(pointOf(await readExpense(member.request, mine.id))).toEqual(pointOf(mine));
    expect(pointOf(await readExpense(ctx.authed, mine.id))).toEqual(pointOf(mine));

    const other = await createInvitee(ctx, 'loc-other');
    await other.acceptShare(vehicleId, 'viewer');
    expect((await readExpense(other.request, mine.id)).latE6).toBeNull();
  });

  test("can't set or clear a point on an entry someone else added", async () => {
    const owners = await addExpense(ctx.authed);
    const plain = await addExpense(ctx.authed, {});
    const edit = (id: string, body: Record<string, unknown>) =>
      ok<Located>(member.request('PUT', `/api/v1/expenses/${id}`, body));

    await edit(owners.id, { latE6: null, lngE6: null, description: 'Edited' });
    await edit(plain.id, { ...POINT, description: 'Edited' });

    expect(pointOf(await readExpense(ctx.authed, owners.id))).toEqual({
      ...POINT,
      locPrecision: 'exact',
    });
    expect((await readExpense(ctx.authed, plain.id)).latE6).toBeNull();
    expect((await readExpense(ctx.authed, plain.id)) as unknown).toMatchObject({
      description: 'Edited',
    });
  });

  test('see points once the owner grants it, in lists, readings and trips too', async () => {
    const owners = await addExpense(ctx.authed);
    await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, {
      odometer: 900,
      recordedAt: DATE,
      ...POINT,
    });
    await ctx.authed('POST', '/api/v1/trips', {
      vehicleId,
      startOdometer: 1000,
      endOdometer: 1010,
      purpose: 'personal',
      tripDate: DATE,
      endLatE6: POINT.latE6,
      endLngE6: POINT.lngE6,
    });
    const listed = async () => ({
      expenses: await ok<Located[]>(
        member.request('GET', `/api/v1/expenses?vehicleId=${vehicleId}`)
      ),
      odometer: (
        await ok<(Located & { odometer: number })[]>(
          member.request('GET', `/api/v1/odometer/${vehicleId}`)
        )
      ).filter((row) => row.odometer === 900),
      trips: await ok<{ endLatE6: number | null }[]>(
        member.request('GET', `/api/v1/trips?vehicleId=${vehicleId}`)
      ),
    });

    const hidden = await listed();
    expect(hidden.expenses.find((row) => row.id === owners.id)?.latE6).toBeNull();
    expect(hidden.odometer.map((row) => row.latE6)).toEqual([null]);
    expect(hidden.trips.map((row) => row.endLatE6)).toEqual([null]);

    const grant = await ctx.authed('PUT', '/api/v1/overrides', {
      userId: member.id,
      scope: 'vehicle',
      scopeId: vehicleId,
      permission: 'vehicle.location.read',
      effect: 'allow',
    });
    expect(grant.status, await grant.clone().text()).toBe(200);

    const shown = await listed();
    expect(shown.expenses.find((row) => row.id === owners.id)?.latE6).toBe(POINT.latE6);
    expect(shown.odometer.map((row) => row.latE6)).toEqual([POINT.latE6]);
    expect(shown.trips.map((row) => row.endLatE6)).toEqual([POINT.latE6]);
  });
});

describe('DELETE /api/v1/location', () => {
  test('leaves entries without a location untouched', async () => {
    await settings(ctx.authed, { locationEnabled: true });
    const plain = await addExpense(ctx.authed, { location: 'Kept label' });
    const located = await addExpense(ctx.authed);
    await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, { odometer: 900, recordedAt: DATE });
    await ctx.authed('POST', '/api/v1/trips', {
      vehicleId,
      startOdometer: 1000,
      endOdometer: 1010,
      purpose: 'personal',
      tripDate: DATE,
    });
    const stamps = async () =>
      ctx.sql.all<{ id: string; updated_at: unknown }>(
        `SELECT id, updated_at FROM expenses WHERE id <> ?
         UNION ALL SELECT id, updated_at FROM odometer_entries
         UNION ALL SELECT id, updated_at FROM trips ORDER BY id`,
        [located.id]
      );
    const before = await stamps();
    expect(before.map((row) => row.id)).toContain(plain.id);

    const deleted = await ok<{ expenses: number; odometer: number; trips: number; drafts: number }>(
      ctx.authed('DELETE', '/api/v1/location', { labels: false })
    );

    expect(deleted).toEqual({ expenses: 1, odometer: 0, trips: 0, drafts: 0 });
    expect(await stamps()).toEqual(before);
    expect((await readExpense(ctx.authed, located.id)).latE6).toBeNull();
  });

  test('clears every point the account owns or added, and labels only when asked', async () => {
    const member = await createInvitee(ctx, 'loc-delete');
    await member.acceptShare(vehicleId, 'editor');
    await settings(ctx.authed, { locationEnabled: true });
    const owners = await addExpense(ctx.authed, { ...POINT, location: 'Shell' });
    await settings(member.request, { locationEnabled: true });
    const members = await addExpense(member.request);

    const kept = await ok<{ expenses: number }>(
      member.request('DELETE', '/api/v1/location', { labels: false })
    );
    expect(kept.expenses).toBe(1);
    expect((await readExpense(ctx.authed, members.id)).latE6).toBeNull();
    expect((await readExpense(ctx.authed, owners.id)).latE6).toBe(POINT.latE6);

    await ok(ctx.authed('DELETE', '/api/v1/location', { labels: true }));
    const cleared = await ok<Located & { location: string | null }>(
      ctx.authed('GET', `/api/v1/expenses/${owners.id}`)
    );
    expect({ ...pointOf(cleared), location: cleared.location }).toEqual({
      latE6: null,
      lngE6: null,
      locPrecision: null,
      location: null,
    });
  });
});
