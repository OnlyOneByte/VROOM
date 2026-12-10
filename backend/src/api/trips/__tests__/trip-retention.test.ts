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
import { purgeExpiredTripLocations } from '../retention';

const CAR = 'retention-car';
const POINT = { latE6: 47_606_234, lngE6: -122_332_178 };
const STARTED = '2024-06-01T09:00:00.000Z';
const ENDED = '2024-06-01T10:30:00.000Z';
const DAY = 24 * 60 * 60 * 1000;

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'retention');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function ok<T>(pending: Promise<Response>, status = 200): Promise<T> {
  const res = await pending;
  expect(res.status, await res.clone().text()).toBe(status);
  return (await json<DataEnvelope<T>>(res)).data;
}

const settings = (by: RequestFn, body: object) => by('PUT', '/api/v1/settings', body);

async function tripWithCheckins(by: RequestFn, odometer: number, end = true): Promise<string> {
  const draft = await ok<{ id: string }>(
    by('POST', '/api/v1/trips/active', {
      vehicleId: CAR,
      startOdometer: odometer,
      purpose: 'business',
      startedAt: STARTED,
    }),
    201
  );
  const point = { recordedAt: STARTED, ...POINT, kind: 'auto' };
  await ok(
    by('POST', `/api/v1/trips/active/${draft.id}/checkins`, { vehicleId: CAR, points: [point] })
  );
  if (end) {
    await ok(
      by('POST', `/api/v1/trips/active/${draft.id}/end`, {
        vehicleId: CAR,
        endOdometer: odometer + 10,
        tripDate: '2024-06-01T12:00:00.000Z',
        endedAt: ENDED,
      }),
      201
    );
  }
  return draft.id;
}

const kept = async () =>
  (
    await ctx.sql.all<{ trip_id: string }>('SELECT trip_id FROM trip_checkins ORDER BY trip_id')
  ).map((row) => row.trip_id);

const after = (days: number) => new Date(Date.now() + days * DAY);

describe('trip check-in retention', () => {
  test('each driver’s check-ins go after their own retention period', async () => {
    await ok(settings(ctx.authed, { locationEnabled: true, locationRetentionDays: 30 }));
    await ok(settings(m.editor.request, { locationEnabled: true }));
    const owners = await tripWithCheckins(ctx.authed, 1000);
    const editors = await tripWithCheckins(m.editor.request, 2000);
    expect((await kept()).sort()).toEqual([owners, editors].sort());

    expect(await purgeExpiredTripLocations(after(0))).toEqual({ checkins: 0, abandonedTrips: 0 });

    expect(await purgeExpiredTripLocations(after(29))).toEqual({ checkins: 0, abandonedTrips: 0 });
    expect((await purgeExpiredTripLocations(after(31))).checkins).toBe(1);
    expect(await kept()).toEqual([editors]);
    expect((await purgeExpiredTripLocations(after(91))).checkins).toBe(1);
    expect(await kept()).toEqual([]);
  });

  test('"Forever" keeps them', async () => {
    await ok(settings(ctx.authed, { locationEnabled: true, locationRetentionDays: null }));
    const trip = await tripWithCheckins(ctx.authed, 1000);
    await purgeExpiredTripLocations(after(4000));
    expect(await kept()).toEqual([trip]);
  });

  test('a trip left running for 30 days goes with its check-ins', async () => {
    await ok(settings(ctx.authed, { locationEnabled: true, locationRetentionDays: null }));
    await tripWithCheckins(ctx.authed, 1000, false);
    expect(await purgeExpiredTripLocations(after(0))).toEqual({ checkins: 0, abandonedTrips: 0 });
    expect(await purgeExpiredTripLocations(after(29))).toEqual({ checkins: 0, abandonedTrips: 0 });
    expect(await purgeExpiredTripLocations(after(31))).toEqual({ checkins: 1, abandonedTrips: 1 });
    expect(await ok<unknown[]>(ctx.authed('GET', '/api/v1/trips/active'))).toEqual([]);
    expect(await kept()).toEqual([]);
  });

  test('a restore keeps the account’s current retention, not the backup’s', async () => {
    const { backupService } = await import('../../sync/backup');
    const { restoreService } = await import('../../sync/restore');
    await ok(settings(ctx.authed, { locationRetentionDays: null }));
    const zip = await backupService.exportAsZip(ctx.user.id);
    await ok(settings(ctx.authed, { locationRetentionDays: 30 }));
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    const row = await ctx.sql.get<{ days: unknown }>(
      'SELECT location_retention_days AS days FROM user_preferences WHERE user_id = ?',
      [ctx.user.id]
    );
    expect(Number(row?.days)).toBe(30);
  });

  test('only 30, 90, 365 days or forever can be chosen', async () => {
    expect((await settings(ctx.authed, { locationRetentionDays: 45 })).status).toBe(400);
    const saved = await ok<{ locationRetentionDays: number | null }>(
      settings(ctx.authed, { locationRetentionDays: 365 })
    );
    expect(saved.locationRetentionDays).toBe(365);
  });
});
