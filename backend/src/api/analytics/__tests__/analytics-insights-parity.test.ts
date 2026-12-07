import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { expenses, vehicles } from '../../../db/schema';
import { shareRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  ON_POSTGRES,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { ChargeUnit, DistanceUnit, VolumeUnit } from '../../../types';

const NOW = new Date('2030-06-15T12:00:00Z');
const DAY = 86_400_000;
const seconds = (date: Date | string) => Math.floor(new Date(date).getTime() / 1000);

const GOLDEN: Record<string, unknown> = (
  await Bun.file(`${import.meta.dir}/analytics-insights-parity.cases.json`).json()
)[ON_POSTGRES ? 'postgres' : 'sqlite'];

let ctx: TestApp;
let other: Invitee;
let owner: RequestFn;
let n = 0;

async function car(id: string, userId: string, extra: Partial<typeof vehicles.$inferInsert> = {}) {
  n += 1;
  await appContext()
    .asyncDb.insert(vehicles)
    .values({ id, userId, make: 'Make', model: id, year: 2020, createdAt: new Date(n), ...extra });
}

type Row = Partial<typeof expenses.$inferInsert> & { vehicleId: string; userId: string };

async function spend(rows: Row[]) {
  await appContext()
    .asyncDb.insert(expenses)
    .values(
      rows.map((row) => ({
        id: `ins-x-${n++}`,
        category: 'fuel',
        expenseAmount: 1000,
        date: NOW,
        ...row,
      }))
    );
}

async function trip(vehicleId: string, userId: string, iso: string, from: number, to: number) {
  const id = `ins-t-${n++}`;
  const purpose = n % 3 === 0 ? 'business' : 'personal';
  await ctx.sql.run(
    'INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, vehicleId, userId, from, to, purpose, seconds(iso)]
  );
}

const STATIONS = ['Costco', 'Shell', ' shell ', 'Arco'];
const PRICES = [330, 362, 358, 351];

function gasFills(vehicleId: string, userId: string): Row[] {
  return Array.from({ length: 36 }, (_, i) => {
    const volume = 10 + (i % 4) * 0.5;
    return {
      vehicleId,
      userId,
      date: new Date(Date.UTC(2029, 0, 5) + i * 15 * DAY),
      mileage: 20_000 + i * 320,
      volume,
      fuelType: i % 9 === 0 ? 'Premium' : 'Regular',
      location: STATIONS[i % 4],
      expenseAmount: Math.round(volume * ((PRICES[i % 4] ?? 340) + (i % 5))),
    };
  });
}

function seasonalFills(vehicleId: string, userId: string, fuelType: string, perFill: number[]) {
  const [cold = 90, warm = 120] = perFill;
  let odometer = 1_000;
  return Array.from({ length: 41 * 2 }, (_, i) => {
    const date = new Date(Date.UTC(2027, Math.floor(i / 2), i % 2 === 0 ? 5 : 20, 12));
    const month = date.getUTCMonth() + 1;
    odometer += [12, 1, 2].includes(month) ? cold : warm;
    return {
      vehicleId,
      userId,
      date,
      mileage: odometer,
      volume: 30,
      fuelType,
      expenseAmount: 900 + month * 7,
    };
  });
}

function upkeep(vehicleId: string, userId: string): Row[] {
  const rows: [string, string, number, string | null, string[]][] = [
    ['maintenance', '2029-03-03', 21_000, null, []],
    ['maintenance', '2029-08-20', 34_000, 'Brake pads', []],
    ['maintenance', '2030-01-10', 52_000, 'Water pump', []],
    ['maintenance', '2030-04-02', 6_000, 'Oil change', []],
    ['maintenance', '2030-05-01', 4_000, null, ['tire-rotation']],
    ['parking', '2030-02-14', 2_500, 'Garage', []],
    ['tolls', '2029-11-11', 1_800, null, []],
    ['insurance', '2029-10-10', 90_000, 'Annual premium', []],
    ['misc', '2029-12-24', 7_700, 'Roof box', []],
  ];
  return rows.map(([category, day, expenseAmount, description, tags]) => ({
    vehicleId,
    userId,
    category,
    date: new Date(`${day}T15:00:00Z`),
    expenseAmount,
    description,
    tags,
  }));
}

beforeAll(async () => {
  setSystemTime(NOW);
  ctx = await createTestApp();
  other = await createInvitee(ctx, 'ins-other');
  owner = (await requestAs(ctx, ctx.user.id)).request;
  const metric = {
    distanceUnit: DistanceUnit.KILOMETERS,
    volumeUnit: VolumeUnit.LITERS,
    chargeUnit: ChargeUnit.KWH,
  };
  const me = ctx.user.id;
  await car('ins-gas', me, { make: 'Toyota', model: 'Camry', nickname: 'Daily' });
  await car('ins-hyb', me, { vehicleType: 'hybrid', make: 'Toyota', model: 'Prius' });
  await car('ins-ev', me, { vehicleType: 'electric', unitPreferences: metric });
  await car('ins-old', me, { archivedAt: new Date('2030-01-01T00:00:00Z') });
  await car('ins-shared', other.id, { vehicleType: 'electric' });
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, 'co_owner', 'accepted', ?)",
    ['share-ins-shared', 'ins-shared', other.id, me, 'owner@test.invalid']
  );
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    ['ra-ins-shared', me, shareRoleId('co_owner'), 'ins-shared', other.id]
  );
  await spend(gasFills('ins-gas', me));
  await spend(upkeep('ins-gas', me));
  await spend(seasonalFills('ins-hyb', me, 'Regular', [280, 360]));
  await spend(seasonalFills('ins-ev', me, 'Level 2 (AC)', [90, 120]));
  await spend([
    ...upkeep('ins-old', me).map((row) => ({
      ...row,
      expenseAmount: (row.expenseAmount ?? 0) * 3,
    })),
    ...gasFills('ins-old', me).map((row) => ({ ...row, location: 'Old Depot' })),
  ]);
  await spend([
    ...seasonalFills('ins-shared', other.id, 'Level 2 (AC)', [60, 150]),
    ...upkeep('ins-shared', other.id),
  ]);
  const trips: [string, string, number, number][] = [
    ['ins-gas', '2030-01-12', 30_000, 30_018],
    ['ins-gas', '2030-02-03', 30_100, 30_142],
    ['ins-gas', '2030-03-09', 30_200, 30_226],
    ['ins-gas', '2030-04-21', 30_300, 30_300],
    ['ins-gas', '2030-05-30', 30_400, 30_461],
    ['ins-ev', '2030-02-18', 5_000, 5_050],
    ['ins-ev', '2030-03-18', 5_100, 5_160],
    ['ins-ev', '2030-04-18', 5_200, 5_270],
    ['ins-old', '2029-12-02', 9_000, 9_900],
  ];
  for (const [id, day, from, to] of trips) await trip(id, me, `${day}T09:00:00Z`, from, to);
  await trip('ins-shared', other.id, '2030-03-01T09:00:00Z', 100, 400);
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  setSystemTime();
  ctx.close();
});

const YEAR = { start: seconds('2029-06-15T00:00:00Z'), end: seconds('2030-06-16T00:00:00Z') };
const CASES: [
  string,
  { start: number; end: number; vehicleIds?: string; timeZone?: string; locale?: string },
][] = [
  ['year', YEAR],
  ['all time', { start: 1, end: YEAR.end }],
  ['picked', { ...YEAR, vehicleIds: 'ins-gas,ins-old,ins-shared,nope' }],
  ['electric only', { start: 1, end: YEAR.end, vehicleIds: 'ins-ev' }],
  ['south', { start: 1, end: YEAR.end, timeZone: 'Australia/Sydney' }],
  ['german', { ...YEAR, timeZone: 'Europe/Berlin', locale: 'de-DE' }],
  ['past', { start: seconds('2028-01-01T00:00:00Z'), end: seconds('2029-07-01T00:00:00Z') }],
  ['empty', { start: seconds('2020-01-01T00:00:00Z'), end: seconds('2021-01-01T00:00:00Z') }],
];

function pathOf(query: Record<string, string | number | undefined>): string {
  const params = Object.entries(query).flatMap(([key, value]) =>
    value === undefined ? [] : [`${key}=${encodeURIComponent(String(value))}`]
  );
  return `/api/v1/analytics/insights?${params.join('&')}`;
}

test('insights answer exactly as before the round-trip work', async () => {
  const actual: Record<string, unknown> = {};
  for (const [label, query] of CASES) {
    const res = await owner('GET', pathOf(query));
    actual[label] = { status: res.status, body: await res.json() };
  }
  for (const [label] of CASES) expect(actual[label], label).toEqual(GOLDEN[label]);
});

test('the repository answers the same without the request preload', async () => {
  for (const [label, query] of CASES) {
    const res = await owner('GET', pathOf(query));
    const { data } = (await res.json()) as { data: unknown };
    const direct = await repos().analyticsInsights.insights(ctx.user.id, {
      start: query.start,
      end: query.end,
      vehicleIds: query.vehicleIds?.split(','),
      timeZone: query.timeZone ?? 'UTC',
      locale: query.locale ?? 'en-US',
    });
    expect(direct, label).toEqual(data as typeof direct);
  }
});
