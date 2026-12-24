import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import {
  type Members,
  memberDriverId,
  overrideOn,
  seedCar,
  seedMembers,
} from '../../../test-helpers/members';
import { oneStatementTrip } from '../../trips/service';

let ctx: TestApp;
let m: Members;
let backfilled: string;
const CAR = 'race-car';
const READING = 'race-reading';
const TRIP = 'race-trip';

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'race');
  expect(
    (await ctx.authed('PUT', `/api/v1/vehicles/${CAR}/car-share`, { enabled: true })).status
  ).toBe(200);
  await overrideOn(ctx, CAR, m.editor, 'vehicle.driver.record', 'deny');
  const coOwnerDriver = await memberDriverId(ctx, CAR, m.coOwner.id);
  if (!coOwnerDriver) throw new Error('the co-owner has no driver on the car');
  backfilled = coOwnerDriver;
  await ctx.sql.run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, created_by) VALUES (?, ?, ?, 2000, ?, ?)',
    [READING, CAR, ctx.user.id, 1_714_521_600, ctx.user.id]
  );
  await ctx.sql.run(
    "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date, created_by) VALUES (?, ?, ?, 1000, 1100, 'business', ?, ?)",
    [TRIP, CAR, ctx.user.id, 1_714_521_600, ctx.user.id]
  );
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const driverOf = async (table: string, id: string) =>
  ((await ctx.sql.get(`SELECT driver_id AS v FROM ${table} WHERE id = ?`, [id])) as { v: unknown })
    .v;

type Loader = { findById(id: string): Promise<unknown> };

function backfillAfterTheRead(loader: Loader, table: string): { mockRestore(): void } {
  const real = loader.findById.bind(loader);
  const spy = spyOn(loader, 'findById').mockImplementation(async (id: string) => {
    spy.mockRestore();
    const seen = await real(id);
    await ctx.sql.run(`UPDATE ${table} SET driver_id = ? WHERE id = ?`, [backfilled, id]);
    return seen;
  });
  return spy;
}

const routes = [
  {
    name: 'PUT /odometer/:id',
    table: 'odometer_entries',
    id: READING,
    path: `/api/v1/odometer/${READING}`,
    refusal: 403,
    loader: () => repos().odometer as Loader,
    fallback: () => spyOn(repos().odometer, 'updateInOneStatement').mockResolvedValue(null),
  },
  {
    name: 'PUT /trips/:id',
    table: 'trips',
    id: TRIP,
    path: `/api/v1/trips/${TRIP}`,
    refusal: 409,
    loader: () => repos().trips as Loader,
    fallback: () => spyOn(oneStatementTrip, 'update').mockResolvedValue(null),
  },
];

const paths = [
  { name: 'one-statement path', spies: (): { mockRestore(): void }[] => [] },
  { name: 'locked fallback', spies: (route: (typeof routes)[number]) => [route.fallback()] },
];

describe('an edit racing a driver backfill is checked against the backfilled row', () => {
  for (const route of routes) {
    test(`${route.name}: without driver.record, clearing an unassigned driver still works`, async () => {
      const res = await m.editor.request('PUT', route.path, { driverId: null, note: 'none' });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await driverOf(route.table, route.id)).toBeNull();
    });

    for (const path of paths) {
      test(`${route.name} on the ${path.name} refuses to clear a driver the backfill just assigned`, async () => {
        const active = [backfillAfterTheRead(route.loader(), route.table), ...path.spies(route)];
        let status: number;
        try {
          status = (await m.editor.request('PUT', route.path, { driverId: null, note: 'race' }))
            .status;
        } finally {
          for (const spy of active) spy.mockRestore();
        }

        expect(status).toBe(route.refusal);
        expect(await driverOf(route.table, route.id)).toBe(backfilled);
      });
    }
  }
});
