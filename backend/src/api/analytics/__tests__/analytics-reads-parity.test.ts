import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { eq } from 'drizzle-orm';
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
import { answerOf, dataOf, onDev, pinnedZone } from './analytics-dev-reference';
import { REFERENCE_COMMIT } from './reference/repos';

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
let yen: Invitee;
let usdGuest: Invitee;
let jpyGuest: Invitee;
let renamer: Invitee;
let renameGuest: Invitee;
let owner: RequestFn;
let ownerCookie: string;

const NAME_CACHE_EXPIRED = new Date(NOW.getTime() + 6_000);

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
  ctx = await createTestApp();
  setSystemTime(NOW);
  viewer = await createInvitee(ctx, 'parity-viewer');
  euro = await createInvitee(ctx, 'parity-euro');
  yen = await createInvitee(ctx, 'parity-yen');
  ({ request: owner, cookie: ownerCookie } = await requestAs(ctx, ctx.user.id));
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
    .values([
      { userId: euro.id, currencyUnit: 'EUR' },
      { userId: yen.id, currencyUnit: 'JPY', unitPreferences: metric },
    ]);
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
  await car('par-yen-sold', yen.id, {
    purchasePrice: 180_000_000,
    purchaseDate: at(900),
    salePrice: 95_000_000,
    soldAt: at(30),
    archivedAt: at(25),
  });
  await car('par-yen', yen.id, { purchaseDate: at(200), unitPreferences: metric });
  await fillups('par-yen-sold', yen.id, 'Regular', 280);
  await fillups('par-yen', yen.id, 'Premium', 330);
  await others('par-yen-sold', yen.id, 5);
  await others('par-yen', yen.id, 6);
  await policy('pol-yen', yen.id, ['par-yen']);
  await policy('pol-own', ctx.user.id, ['par-gas', 'par-co']);
  await policy('pol-view', viewer.id, ['par-view']);
  await financing('fin-gas', 'par-gas');
  await financing('fin-co', 'par-co');
  await shareCar(ctx, 'par-co', viewer, 'co_owner');
  await shareCar(ctx, 'par-gas', viewer, 'viewer');
  await shareFrom(euro.id, 'par-eur', viewer, 'viewer');
  usdGuest = await createInvitee(ctx, 'parity-usd-guest');
  jpyGuest = await createInvitee(ctx, 'parity-jpy-guest');
  await appContext()
    .asyncDb.insert(userPreferences)
    .values({ userId: jpyGuest.id, currencyUnit: 'JPY' });
  await shareFrom(yen.id, 'par-yen', usdGuest, 'co_owner');
  await shareFrom(yen.id, 'par-yen-sold', usdGuest, 'viewer');
  await shareCar(ctx, 'par-gas', jpyGuest, 'co_owner');
  await shareCar(ctx, 'par-co', jpyGuest, 'viewer');
  await seedRenameFixture();
}, SETUP_TIMEOUT_MS);

async function shareFrom(
  ownerId: string,
  vehicleId: string,
  member: Invitee,
  level: 'viewer' | 'co_owner'
) {
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, ?, 'accepted', ?)",
    [`share-${vehicleId}-${member.id}`, vehicleId, ownerId, member.id, level, member.email]
  );
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    [`ra-${vehicleId}-${member.id}`, member.id, shareRoleId(level), vehicleId, ownerId]
  );
}

async function seedRenameFixture() {
  renamer = await createInvitee(ctx, 'parity-renamer');
  renameGuest = await createInvitee(ctx, 'parity-rename-guest');
  await car('par-rn-own', renamer.id, { purchasePrice: 1_900_000 });
  await car('par-rn-co', renamer.id);
  await fillups('par-rn-own', renamer.id, 'Regular', 290);
  await fillups('par-rn-co', renamer.id, 'Premium', 260);
  await others('par-rn-own', renamer.id, 7);
  await others('par-rn-co', renamer.id, 8);
  await policy('pol-rn', renamer.id, ['par-rn-own', 'par-rn-co']);
  await financing('fin-rn', 'par-rn-own');
  await shareFrom(renamer.id, 'par-rn-co', renameGuest, 'co_owner');
  await shareFrom(renamer.id, 'par-rn-own', renameGuest, 'viewer');
}

afterAll(() => {
  setSystemTime();
  ctx.close();
});

type Who = 'owner' | 'viewer' | 'yen' | 'usdGuest' | 'jpyGuest' | 'renamer' | 'renameGuest';

const ROUTES: [string, Who, string][] = [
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
  ['items', 'owner', `/query/items?${QUERY}`],
  [
    'items by category',
    'owner',
    `/query/items?groupBy=category&keys=${encodeURIComponent('["maintenance","misc"]')}&${QUERY}`,
  ],
  [
    'items viewer by vehicle',
    'viewer',
    `/query/items?groupBy=vehicle&include=all&keys=${encodeURIComponent('["par-co","par-view"]')}&${QUERY}`,
  ],
  ['items viewer picked', 'viewer', `/query/items?vehicleIds=par-gas,par-eur,nope&${QUERY}`],
  ['quick stats', 'owner', `/quick-stats?${RANGE}`],
  [
    'quick stats zoned',
    'owner',
    `/quick-stats?${RANGE}&timeZone=Pacific/Auckland&ytdStart=${seconds(new Date('2029-06-01T00:00:00Z'))}`,
  ],
  ['quick stats viewer', 'viewer', `/quick-stats?${RANGE}`],
  ['health', 'owner', '/vehicle-health?vehicleId=par-gas'],
  ['health shared car', 'viewer', '/vehicle-health?vehicleId=par-co&timeZone=Asia/Tokyo'],
  ['health uninsured', 'owner', '/vehicle-health?vehicleId=par-ev'],
  ['tco', 'owner', '/vehicle-tco?vehicleId=par-gas'],
  ['tco year', 'owner', '/vehicle-tco?vehicleId=par-gas&year=2030&timeZone=America/New_York'],
  ['tco viewer', 'viewer', '/vehicle-tco?vehicleId=par-gas'],
  ['tco co-owner', 'viewer', '/vehicle-tco?vehicleId=par-co&year=2029'],
  ['vehicle expenses', 'owner', `/vehicle-expenses?vehicleId=par-ev&${RANGE}`],
  [
    'vehicle expenses viewer',
    'viewer',
    `/vehicle-expenses?vehicleId=par-gas&${RANGE}&timeZone=Asia/Tokyo`,
  ],
  ['vehicle expenses own car', 'viewer', `/vehicle-expenses?vehicleId=par-view&${RANGE}`],
  ['quick stats yen', 'yen', `/quick-stats?${RANGE}&timeZone=Asia/Tokyo`],
  ['health sold', 'yen', '/vehicle-health?vehicleId=par-yen-sold'],
  ['health yen', 'yen', '/vehicle-health?vehicleId=par-yen&timeZone=Asia/Tokyo'],
  ['tco sold', 'yen', '/vehicle-tco?vehicleId=par-yen-sold'],
  [
    'tco sold year',
    'yen',
    '/vehicle-tco?vehicleId=par-yen-sold&year=2029&timeZone=Pacific/Auckland',
  ],
  ['tco yen', 'yen', '/vehicle-tco?vehicleId=par-yen&year=2030'],
  ['vehicle expenses yen', 'yen', `/vehicle-expenses?vehicleId=par-yen&${RANGE}`],
  ['vehicle expenses sold', 'yen', `/vehicle-expenses?vehicleId=par-yen-sold&${RANGE}`],
  ['items yen', 'yen', `/query/items?includeArchived=1&${QUERY}`],
  ['items yen current', 'yen', `/query/items?${QUERY}`],
  ['tco yen car, usd co-owner', 'usdGuest', '/vehicle-tco?vehicleId=par-yen'],
  ['tco yen car year, usd co-owner', 'usdGuest', '/vehicle-tco?vehicleId=par-yen&year=2030'],
  ['tco sold yen car, usd viewer', 'usdGuest', '/vehicle-tco?vehicleId=par-yen-sold'],
  [
    'vehicle expenses yen car, usd co-owner',
    'usdGuest',
    `/vehicle-expenses?vehicleId=par-yen&${RANGE}`,
  ],
  [
    'vehicle expenses sold yen car, usd viewer',
    'usdGuest',
    `/vehicle-expenses?vehicleId=par-yen-sold&${RANGE}&timeZone=Asia/Tokyo`,
  ],
  ['health yen car, usd co-owner', 'usdGuest', '/vehicle-health?vehicleId=par-yen'],
  ['quick stats usd guest', 'usdGuest', `/quick-stats?${RANGE}`],
  [
    'items usd guest',
    'usdGuest',
    `/query/items?groupBy=vehicle&include=all&includeArchived=1&${QUERY}`,
  ],
  ['tco usd car, yen co-owner', 'jpyGuest', '/vehicle-tco?vehicleId=par-gas'],
  ['tco usd car year, yen viewer', 'jpyGuest', '/vehicle-tco?vehicleId=par-co&year=2029'],
  [
    'vehicle expenses usd car, yen co-owner',
    'jpyGuest',
    `/vehicle-expenses?vehicleId=par-gas&${RANGE}`,
  ],
  [
    'vehicle expenses usd car, yen viewer',
    'jpyGuest',
    `/vehicle-expenses?vehicleId=par-co&${RANGE}`,
  ],
  ['quick stats yen guest', 'jpyGuest', `/quick-stats?${RANGE}`],
];

const caller = (who: Who): { request: RequestFn; cookie: string } => {
  if (who === 'owner') return { request: owner, cookie: ownerCookie };
  const invitees = { viewer, yen, usdGuest, jpyGuest, renamer, renameGuest };
  return invitees[who];
};

const requester = (who: Who): RequestFn => caller(who).request;

const devRequester = (who: Who): RequestFn => onDev(ctx.app, caller(who).cookie);

function normalized(body: unknown): unknown {
  const text = JSON.stringify(body)
    .replaceAll(viewer.id, 'VIEWER')
    .replaceAll(euro.id, 'EURO')
    .replaceAll(yen.id, 'YEN')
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
  await pinnedZone('UTC', async () => {
    const actual: Record<string, unknown> = {};
    const captured = ROUTES.filter(([label]) => label in GOLDEN);
    expect(captured.length).toBe(Object.keys(GOLDEN).length);
    for (const [label, who, path] of captured) {
      const res = await requester(who)('GET', `/api/v1/analytics${path}`);
      actual[label] = { status: res.status, body: normalized(await res.json()) };
    }
    for (const [label] of captured) {
      expect(comparable(actual[label]), label).toEqual(comparable(GOLDEN[label]));
    }
  });
});

async function liveAndDev(who: Who, path: string) {
  const url = `/api/v1/analytics${path}`;
  const live = await answerOf(requester(who), url);
  const dev = await answerOf(devRequester(who), url);
  return { live, dev };
}

test(`every analytics read answers exactly as dev at ${REFERENCE_COMMIT.slice(0, 7)}`, async () => {
  await pinnedZone('Pacific/Auckland', async () => {
    for (const [label, who, path] of ROUTES) {
      const { live, dev } = await liveAndDev(who, path);
      expect(dev.status, label).toBe(200);
      expect(dev.headers, label).toContainEqual(['cache-control', 'private, no-store']);
      expect({ label, ...live }).toEqual({ label, ...dev });
    }
  });
});

const YEN_CAR_FUEL_MINOR = Array.from({ length: 30 }, (_, i) => 3000 + i * 37).reduce(
  (sum, amount) => sum + amount,
  0
);

test("a USD co-owner reads a yen car's spend in the yen owner's units, as dev does", async () => {
  const { live, dev } = await liveAndDev('usdGuest', '/vehicle-tco?vehicleId=par-yen');
  expect(dataOf<{ fuelCost: number }>(dev).fuelCost).toBe(YEN_CAR_FUEL_MINOR);
  expect(live).toEqual(dev);
});

const NAMED: [string, Who, string][] = [
  ['health', 'renamer', '/vehicle-health?vehicleId=par-rn-own'],
  ['health shared car', 'renameGuest', '/vehicle-health?vehicleId=par-rn-co'],
  ['tco', 'renamer', '/vehicle-tco?vehicleId=par-rn-own'],
  ['tco year', 'renamer', '/vehicle-tco?vehicleId=par-rn-co&year=2030'],
  ['tco viewer', 'renameGuest', '/vehicle-tco?vehicleId=par-rn-own'],
  ['tco co-owner', 'renameGuest', '/vehicle-tco?vehicleId=par-rn-co'],
  ['vehicle expenses', 'renamer', `/vehicle-expenses?vehicleId=par-rn-own&${RANGE}`],
  ['vehicle expenses co-owner', 'renameGuest', `/vehicle-expenses?vehicleId=par-rn-co&${RANGE}`],
  ['items by vehicle', 'renamer', `/query/items?groupBy=vehicle&include=all&${QUERY}`],
  ['items guest', 'renameGuest', `/query/items?groupBy=vehicle&include=all&${QUERY}`],
  ['quick stats', 'renamer', `/quick-stats?${RANGE}`],
  ['financing', 'renamer', '/financing'],
  ['cross', 'renamer', `/cross-vehicle?${RANGE}`],
];

async function namedAnswersMatchDev(phase: string): Promise<Record<string, string>> {
  const names: Record<string, string> = {};
  for (const [label, who, path] of NAMED) {
    const { live, dev } = await liveAndDev(who, path);
    expect(dev.status, `${phase} ${label}`).toBe(200);
    expect({ phase, label, ...live }).toEqual({ phase, label, ...dev });
    const named = dataOf<{ vehicleName?: string }>(dev).vehicleName;
    if (named !== undefined) names[label] = named;
  }
  return names;
}

async function rename(vehicleId: string, nickname: string | null, model: string) {
  await appContext()
    .asyncDb.update(vehicles)
    .set({ nickname, model })
    .where(eq(vehicles.id, vehicleId));
}

test('vehicle names match dev after a rename, with the name cache warm and after it expires', async () => {
  await pinnedZone('Pacific/Auckland', async () => {
    try {
      const before = await namedAnswersMatchDev('before');
      await rename('par-rn-own', 'Renamed own', 'par-rn-own');
      await rename('par-rn-co', null, 'Renamed co');
      const warm = await namedAnswersMatchDev('warm');
      expect(warm).toEqual(before);
      setSystemTime(NAME_CACHE_EXPIRED);
      const expired = await namedAnswersMatchDev('expired');
      expect(expired.health).toBe('Renamed own');
      expect(expired['health shared car']).toBe('2020 Make Renamed co');
    } finally {
      setSystemTime(NOW);
      await rename('par-rn-own', null, 'par-rn-own');
      await rename('par-rn-co', null, 'par-rn-co');
    }
  });
});
