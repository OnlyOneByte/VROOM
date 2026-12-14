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
import { overrideOn, seedCar, shareCar } from '../../../test-helpers/members';
import { MAX_SERVICES } from '../annotations';

const A = 'qa-car-a';
const B = 'qa-car-b';
const START = 1704067200;
const END = 1735689600;
const DAY = 86400;
const LANDING = `metric=cost&start=${START}&end=${END}&interval=month&compare=prevPeriod&annotations=services,trips`;

interface Result {
  annotations: Array<{
    t: number;
    vehicleId: string;
    vehicleName: string;
    label: string;
    amount: number;
  }>;
  annotationsTruncated: boolean;
  trips: { count: number[]; distance: number[] };
  buckets: Array<{ start: number; end: number }>;
}

let ctx: TestApp;
let viewer: Invitee;

async function expense(
  id: string,
  car: string,
  category: string,
  date: number,
  label: string | null
) {
  await ctx.sql.run(
    'INSERT INTO expenses (id, vehicle_id, user_id, category, expense_amount, date, description) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, car, ctx.user.id, category, 1000 + (date % 977), date, label]
  );
}

async function trip(id: string, car: string, date: number, start: number, end: number) {
  await ctx.sql.run(
    "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date) VALUES (?, ?, ?, ?, ?, 'personal', ?)",
    [id, car, ctx.user.id, start, end, date]
  );
}

function monthBounds(key: string): { start: number; end: number } {
  const [year, month] = key.split('-').map(Number) as [number, number];
  return { start: Date.UTC(year, month - 1, 1) / 1000, end: Date.UTC(year, month, 1) / 1000 };
}

async function landing(request: RequestFn, extra = ''): Promise<Result> {
  const res = await request('GET', `/api/v1/analytics/query?${LANDING}${extra}`);
  expect(res.status).toBe(200);
  const data = (await json<DataEnvelope<Omit<Result, 'buckets'> & { buckets: string[] }>>(res))
    .data;
  return { ...data, buckets: data.buckets.map(monthBounds) };
}

type ServiceRow = { date: number; vehicle_id: string; description: string | null; amount: number };

async function expectedServices(cars: string[], names: Record<string, string>) {
  const marks = cars.map(() => '?').join(', ');
  const rows = await ctx.sql.all<ServiceRow>(
    `SELECT e.date, e.vehicle_id, e.description, e.expense_amount AS amount FROM expenses e
     WHERE e.vehicle_id IN (${marks}) AND e.user_id = ? AND e.category = 'maintenance'
       AND e.date >= ? AND e.date < ? ORDER BY e.date DESC, e.id DESC LIMIT ?`,
    [...cars, ctx.user.id, START, END, MAX_SERVICES + 1]
  );
  return {
    truncated: rows.length > MAX_SERVICES,
    services: rows
      .slice(0, MAX_SERVICES)
      .reverse()
      .map((r) => ({
        t: Number(r.date),
        kind: 'service',
        vehicleId: r.vehicle_id,
        vehicleName: names[r.vehicle_id] ?? 'Unknown vehicle',
        label: r.description?.trim() || 'Maintenance',
        amount: Number(r.amount) / 100,
      })),
  };
}

async function expectedTrips(cars: string[], buckets: Array<{ start: number; end: number }>) {
  const lane = { count: buckets.map(() => 0), distance: buckets.map(() => 0) };
  if (cars.length === 0) return lane;
  const marks = cars.map(() => '?').join(', ');
  const rows = await ctx.sql.all<{ date: number; distance: number }>(
    `SELECT t.trip_date AS date, t.end_odometer - t.start_odometer AS distance FROM trips t
     WHERE t.vehicle_id IN (${marks}) AND t.user_id = ? AND t.trip_date >= ? AND t.trip_date < ?`,
    [...cars, ctx.user.id, START, END]
  );
  for (const row of rows) {
    const i = buckets.findIndex((b) => Number(row.date) >= b.start && Number(row.date) < b.end);
    if (i < 0) continue;
    lane.count[i] = (lane.count[i] ?? 0) + 1;
    lane.distance[i] = (lane.distance[i] ?? 0) + Math.max(0, Number(row.distance));
  }
  return lane;
}

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, A);
  await seedCar(ctx, B);
  await ctx.sql.run("UPDATE vehicles SET nickname = 'Alpha' WHERE id = ?", [A]);
  await ctx.sql.run("UPDATE vehicles SET nickname = 'Bravo' WHERE id = ?", [B]);
  const june = 1717200000;
  await expense('qa-s1', A, 'maintenance', june, 'Oil change');
  await expense('qa-s2', A, 'maintenance', june, null);
  await expense('qa-s3', B, 'maintenance', june, '   ');
  await expense('qa-s4', B, 'maintenance', june + 40 * DAY, 'Tyres');
  await expense('qa-s5', A, 'maintenance', START - DAY, 'Before range');
  await expense('qa-f1', A, 'fuel', june, 'Fill');
  await trip('qa-t1', A, june, 100, 180);
  await trip('qa-t2', B, june + 3 * DAY, 500, 520);
  await trip('qa-t3', B, june + 90 * DAY, 900, 880);
  await trip('qa-t4', A, END + DAY, 1, 2);
  viewer = await createInvitee(ctx, 'qa-viewer');
  await shareCar(ctx, B, viewer, 'viewer');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

describe('landing chart markers read with the chart', () => {
  test('the owner gets the same services and trip lane as separate reads give', async () => {
    const names = { [A]: 'Alpha', [B]: 'Bravo' };
    const got = await landing(ctx.authed);
    const want = await expectedServices([A, B], names);
    expect(got.annotations).toEqual(want.services as Result['annotations']);
    expect(got.annotationsTruncated).toBe(want.truncated);
    expect(got.annotations.map((a) => a.label)).toContain('Maintenance');
    expect(got.trips).toEqual(await expectedTrips([A, B], got.buckets));
    expect(got.trips.count.reduce((a, b) => a + b, 0)).toBe(3);
  });

  test('one car at a time matches too', async () => {
    const got = await landing(ctx.authed, `&vehicleIds=${A}`);
    expect(got.annotations).toEqual(
      (await expectedServices([A], { [A]: 'Alpha' })).services as Result['annotations']
    );
    expect(got.trips).toEqual(await expectedTrips([A], got.buckets));
  });

  test('a viewer gets only the shared car, and no trips once trip reads are denied', async () => {
    const shared = await landing(viewer.request);
    expect(shared.annotations).toEqual(
      (await expectedServices([B], { [B]: 'Bravo' })).services as Result['annotations']
    );
    expect(shared.trips).toEqual(await expectedTrips([B], shared.buckets));
    await overrideOn(ctx, B, viewer, 'vehicle.trip.read', 'deny');
    const denied = await landing(viewer.request);
    expect(denied.trips).toEqual(await expectedTrips([], denied.buckets));
    expect(denied.annotations.length).toBe(shared.annotations.length);
  });

  test('past the marker cap it keeps the latest services and says it truncated', async () => {
    const base = 1709251200;
    for (let i = 0; i < MAX_SERVICES + 2; i++) {
      await expense(
        `qa-bulk-${String(i).padStart(4, '0')}`,
        A,
        'maintenance',
        base + (i % 7) * DAY,
        `S${i}`
      );
    }
    const got = await landing(ctx.authed);
    const want = await expectedServices([A, B], { [A]: 'Alpha', [B]: 'Bravo' });
    expect(got.annotationsTruncated).toBe(true);
    expect(got.annotations).toHaveLength(MAX_SERVICES);
    expect(got.annotations).toEqual(want.services as Result['annotations']);
  });
});
