import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import {
  expenses,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  userPreferences,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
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
import { shareCar } from '../../../test-helpers/members';
import { ChargeUnit, DistanceUnit, VolumeUnit } from '../../../types';

const NOW = new Date('2030-06-15T12:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY);
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

const RANGE = `startDate=${seconds(new Date('2030-01-01T00:00:00Z'))}&endDate=${seconds(new Date('2031-01-01T00:00:00Z'))}`;
const QUERY = `start=${seconds(new Date('2029-07-01T00:00:00Z'))}&end=${seconds(new Date('2030-07-01T00:00:00Z'))}`;

const GOLDEN: Record<string, unknown> = (
  await Bun.file(`${import.meta.dir}/analytics-reads-parity.cases.json`).json()
)[ON_POSTGRES ? 'postgres' : 'sqlite'];

let ctx: TestApp;
let viewer: Invitee;
let euro: Invitee;
let owner: RequestFn;

let carsMade = 0;

async function car(id: string, userId: string, extra: Partial<typeof vehicles.$inferInsert> = {}) {
  carsMade += 1;
  await appContext()
    .asyncDb.insert(vehicles)
    .values({
      id,
      userId,
      make: 'Make',
      model: id,
      year: 2020,
      createdAt: at(800 + carsMade),
      ...extra,
    });
}

async function fillups(vehicleId: string, userId: string, fuelType: string, perStep: number) {
  const rows = Array.from({ length: 30 }, (_, i) => ({
    id: `${vehicleId}-fuel-${i}`,
    vehicleId,
    userId,
    category: 'fuel',
    expenseAmount: 3000 + i * 37,
    date: new Date(at(560 - i * 19).getTime() + perStep * 60_000),
    mileage: 10_000 + i * perStep,
    volume: 9 + (i % 5) * 0.7,
    fuelType,
    missedFillup: i === 11,
    tags: i % 3 === 0 ? ['work'] : [],
  }));
  await appContext().asyncDb.insert(expenses).values(rows);
}

async function others(vehicleId: string, userId: string, shift: number) {
  const rows = [
    ['maintenance', 12_000, 400, 20_500, null],
    ['maintenance', 18_500, 200, 22_900, null],
    ['maintenance', 9_900, 40, 24_100, null],
    ['financial', 35_000, 100, null, 'financing'],
    ['financial', 35_000, 70, null, 'financing'],
    ['insurance', 22_000, 120, null, 'insurance_term'],
    ['misc', 4_500, 15, null, null],
  ] as const;
  await appContext()
    .asyncDb.insert(expenses)
    .values(
      rows.map(([category, expenseAmount, daysAgo, mileage, sourceType], i) => ({
        id: `${vehicleId}-other-${i}`,
        vehicleId,
        userId,
        category,
        expenseAmount,
        date: at(daysAgo + shift),
        mileage,
        sourceType,
        tags: i % 2 === 0 ? ['home'] : [],
      }))
    );
}

async function policy(id: string, userId: string, covered: string[]) {
  const db = appContext().asyncDb;
  await db.insert(insurancePolicies).values({ id, userId, company: `Carrier ${id}` });
  await db.insert(insuranceTerms).values([
    { id: `${id}-old`, policyId: id, startDate: at(730), endDate: at(365), totalCost: 90_000 },
    { id: `${id}-now`, policyId: id, startDate: at(365), endDate: at(-1), monthlyCost: 8_500 },
  ]);
  await db
    .insert(insuranceTermVehicles)
    .values([
      ...covered.map((vehicleId) => ({ termId: `${id}-now`, vehicleId })),
      { termId: `${id}-old`, vehicleId: covered[0] as string },
    ]);
}

async function financing(id: string, vehicleId: string) {
  await appContext()
    .asyncDb.insert(vehicleFinancing)
    .values({
      id,
      vehicleId,
      provider: `Bank ${id}`,
      originalAmount: 2_000_000,
      apr: 4.9,
      termMonths: 60,
      startDate: at(400),
      paymentAmount: 37_500,
    });
}

beforeAll(async () => {
  setSystemTime(NOW);
  ctx = await createTestApp();
  viewer = await createInvitee(ctx, 'parity-viewer');
  euro = await createInvitee(ctx, 'parity-euro');
  owner = (await requestAs(ctx, ctx.user.id)).request;
  const metric = {
    distanceUnit: DistanceUnit.KILOMETERS,
    volumeUnit: VolumeUnit.LITERS,
    chargeUnit: ChargeUnit.KWH,
  };
  await car('par-gas', ctx.user.id, { purchasePrice: 2_500_000 });
  await car('par-ev', ctx.user.id, { unitPreferences: metric });
  await car('par-co', ctx.user.id);
  await car('par-view', viewer.id);
  await car('par-eur', euro.id);
  await appContext()
    .asyncDb.insert(userPreferences)
    .values({ userId: euro.id, currencyUnit: 'EUR' });
  await fillups('par-gas', ctx.user.id, 'Regular', 310);
  await fillups('par-ev', ctx.user.id, 'Electric', 90);
  await fillups('par-co', ctx.user.id, 'Premium', 270);
  await fillups('par-view', viewer.id, 'Diesel', 420);
  await fillups('par-eur', euro.id, 'Regular', 300);
  const withOthers = [
    ['par-gas', ctx.user.id],
    ['par-co', ctx.user.id],
    ['par-view', viewer.id],
    ['par-eur', euro.id],
  ] as const;
  for (const [i, [id, userId]] of withOthers.entries()) await others(id, userId, i);
  await policy('pol-own', ctx.user.id, ['par-gas', 'par-co']);
  await policy('pol-view', viewer.id, ['par-view']);
  await financing('fin-gas', 'par-gas');
  await financing('fin-co', 'par-co');
  await shareCar(ctx, 'par-co', viewer, 'co_owner');
  await shareCar(ctx, 'par-gas', viewer, 'viewer');
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, 'viewer', 'accepted', ?)",
    ['share-par-eur', 'par-eur', euro.id, viewer.id, viewer.email]
  );
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    ['ra-par-eur', viewer.id, shareRoleId('viewer'), 'par-eur', euro.id]
  );
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  setSystemTime();
  ctx.close();
});

const ROUTES: [string, 'owner' | 'viewer', string][] = [
  ['summary', 'owner', `/summary?${RANGE}`],
  ['summary picked', 'owner', `/summary?${RANGE}&vehicleIds=par-gas,par-ev`],
  ['summary viewer', 'viewer', `/summary?${RANGE}&timeZone=America/New_York`],
  ['summary viewer picked', 'viewer', `/summary?${RANGE}&vehicleIds=par-co,par-eur,nope`],
  ['cross', 'owner', `/cross-vehicle?${RANGE}`],
  ['cross viewer', 'viewer', `/cross-vehicle?${RANGE}&timeZone=Asia/Tokyo`],
  ['cross viewer picked', 'viewer', `/cross-vehicle?${RANGE}&vehicleIds=par-gas`],
  ['financing', 'owner', '/financing'],
  ['financing viewer', 'viewer', '/financing'],
  ['insurance', 'owner', '/insurance'],
  ['insurance picked', 'owner', '/insurance?vehicleIds=par-co'],
  ['insurance viewer', 'viewer', '/insurance'],
  ['insurance viewer picked', 'viewer', '/insurance?vehicleIds=par-co,par-view'],
  ['fuel stats', 'owner', `/fuel-stats?${RANGE}`],
  ['fuel stats car', 'owner', `/fuel-stats?${RANGE}&vehicleId=par-ev`],
  ['fuel stats shared car', 'viewer', `/fuel-stats?${RANGE}&vehicleId=par-co`],
  ['fuel stats viewer', 'viewer', `/fuel-stats?${RANGE}&vehicleIds=par-view`],
  ['query cost', 'owner', `/query?metric=cost&${QUERY}`],
  [
    'query cost vehicles',
    'viewer',
    `/query?metric=cost&groupBy=vehicle&compare=prevYear&include=all&${QUERY}`,
  ],
  ['query tags', 'owner', `/query?metric=cost&groupBy=tag&${QUERY}`],
  ['query efficiency', 'viewer', `/query?metric=efficiency&groupBy=vehicle&${QUERY}`],
  ['query distance', 'owner', `/query?metric=distance&groupBy=vehicle&interval=none&${QUERY}`],
  ['query no start', 'owner', '/query?metric=costPerDistance&vehicleIds=par-gas,par-co'],
  ['query charging', 'owner', `/query?metric=volume&energy=electric&${QUERY}`],
];

function normalized(body: unknown): unknown {
  const text = JSON.stringify(body)
    .replaceAll(viewer.id, 'VIEWER')
    .replaceAll(euro.id, 'EURO')
    .replaceAll(ctx.user.id, 'OWNER');
  return JSON.parse(text, (_key, value) =>
    typeof value === 'number' ? Number(value.toPrecision(10)) : value
  );
}

const isCarId = (value: unknown) => typeof value === 'string' && value.startsWith('par-');

function withCarListsSorted(value: unknown): unknown {
  if (Array.isArray(value)) {
    const items = value.map(withCarListsSorted);
    const carList = items.every(
      (item) => isCarId(item) || (item && typeof item === 'object' && 'vehicleId' in item)
    );
    return carList
      ? items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
      : items;
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, withCarListsSorted(inner)])
    );
  }
  return value;
}

const comparable = (value: unknown) => (ON_POSTGRES ? withCarListsSorted(value) : value);

test('analytics reads answer exactly as before the round-trip work', async () => {
  const actual: Record<string, unknown> = {};
  for (const [label, who, path] of ROUTES) {
    const request = who === 'owner' ? owner : viewer.request;
    const res = await request('GET', `/api/v1/analytics${path}`);
    actual[label] = { status: res.status, body: normalized(await res.json()) };
  }
  for (const [label] of ROUTES) {
    expect(comparable(actual[label]), label).toEqual(comparable(GOLDEN[label]));
  }
});
