import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { expenses, userPreferences, vehicles } from '../../../db/schema';
import {
  createTestApp,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { answerOf, dataOf, onDev, pinnedZone } from './analytics-dev-reference';

const NOW = new Date('2030-06-15T12:00:00Z');
const SAME_INSTANT = new Date('2030-03-10T08:00:00Z');
const DAY = 86_400_000;
const seconds = (date: Date) => Math.floor(date.getTime() / 1000);
const RANGE = `startDate=${seconds(new Date('2030-01-01T00:00:00Z'))}&endDate=${seconds(new Date('2031-01-01T00:00:00Z'))}`;
const QUERY = `start=${seconds(new Date('2030-01-01T00:00:00Z'))}&end=${seconds(new Date('2031-01-01T00:00:00Z'))}`;

const SAME_DAY_ROWS = [
  ['fuel', 1, 'Regular', 10.1, null],
  ['fuel', 333, 'Regular', 10.2, null],
  ['fuel', 9_999, 'Regular', 10.3, null],
  ['maintenance', 1_001, null, null, null],
  ['maintenance', 2_002, null, null, null],
  ['maintenance', 3_003, null, null, null],
  ['financial', 7_777, null, null, 'financing'],
  ['financial', 7_777, null, null, 'financing'],
  ['insurance', 12_345, null, null, 'insurance_term'],
  ['misc', 1, null, null, null],
  ['misc', 1, null, null, null],
  ['misc', 1, null, null, null],
] as const;
const FIRST_FILL = 4_321;
const LAST_FILL = 5_000;
const TOTAL_MINOR =
  FIRST_FILL + LAST_FILL + SAME_DAY_ROWS.reduce((sum, [, amount]) => sum + amount, 0);
const FUEL_MINOR =
  FIRST_FILL +
  LAST_FILL +
  SAME_DAY_ROWS.filter(([category]) => category === 'fuel').reduce((s, [, a]) => s + a, 0);

let ctx: TestApp;
let bhd: Invitee;
let jpy: Invitee;
let owner: { request: RequestFn; cookie: string };

async function sameDayCar(id: string, userId: string) {
  const db = appContext().asyncDb;
  await db.insert(vehicles).values({
    id,
    userId,
    make: 'Make',
    model: id,
    year: 2021,
    purchasePrice: 1_234_567,
    purchaseDate: new Date('2029-01-01T00:00:00Z'),
    createdAt: new Date('2029-01-01T00:00:00Z'),
  });
  const fill = (n: string, amount: number, date: Date, mileage: number) => ({
    id: `${id}-${n}`,
    vehicleId: id,
    userId,
    category: 'fuel',
    expenseAmount: amount,
    date,
    mileage,
    volume: 11.7,
    fuelType: 'Regular',
  });
  await db.insert(expenses).values([
    fill('first', FIRST_FILL, new Date(SAME_INSTANT.getTime() - 30 * DAY), 700),
    fill('last', LAST_FILL, new Date(SAME_INSTANT.getTime() + 30 * DAY), 1_300),
    ...SAME_DAY_ROWS.map(([category, expenseAmount, fuelType, volume, sourceType], i) => ({
      id: `${id}-same-${String(SAME_DAY_ROWS.length - i).padStart(2, '0')}`,
      vehicleId: id,
      userId,
      category,
      expenseAmount,
      date: SAME_INSTANT,
      mileage: 1_000,
      volume,
      fuelType,
      sourceType,
    })),
  ]);
}

beforeAll(async () => {
  ctx = await createTestApp();
  setSystemTime(NOW);
  bhd = await createInvitee(ctx, 'same-day-bhd');
  jpy = await createInvitee(ctx, 'same-day-jpy');
  owner = await requestAs(ctx, ctx.user.id);
  await appContext()
    .asyncDb.insert(userPreferences)
    .values([
      { userId: bhd.id, currencyUnit: 'BHD' },
      { userId: jpy.id, currencyUnit: 'JPY' },
    ]);
  await sameDayCar('same-usd', ctx.user.id);
  await sameDayCar('same-bhd', bhd.id);
  await sameDayCar('same-jpy', jpy.id);
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  setSystemTime();
  ctx.close();
});

const CALLERS = [
  ['usd', 'same-usd', 100, () => owner],
  ['bhd', 'same-bhd', 1000, () => bhd],
  ['jpy', 'same-jpy', 1, () => jpy],
] as const;

const pathsFor = (car: string) => [
  `/quick-stats?${RANGE}`,
  `/quick-stats?${RANGE}&timeZone=Asia/Tokyo&ytdStart=${seconds(SAME_INSTANT)}`,
  `/vehicle-tco?vehicleId=${car}`,
  `/vehicle-tco?vehicleId=${car}&year=2030&timeZone=America/New_York`,
  `/vehicle-expenses?vehicleId=${car}&${RANGE}`,
  `/vehicle-health?vehicleId=${car}`,
  `/query/items?${QUERY}`,
  `/query/items?groupBy=category&keys=${encodeURIComponent('["maintenance","misc"]')}&${QUERY}`,
  `/summary?${RANGE}`,
];

test('same-day rows sum exactly as dev on every changed read', async () => {
  await pinnedZone('Pacific/Auckland', async () => {
    for (const [label, car, , caller] of CALLERS) {
      const { request, cookie } = caller();
      for (const path of pathsFor(car)) {
        const url = `/api/v1/analytics${path}`;
        const live = await answerOf(request, url);
        const dev = await answerOf(onDev(ctx.app, cookie), url);
        expect(dev.status, `${label} ${path}`).toBe(200);
        expect({ label, path, ...live }).toEqual({ label, path, ...dev });
      }
    }
  });
});

test('same-day totals are the integer minor-unit sums in major units', async () => {
  await pinnedZone('Pacific/Auckland', async () => {
    for (const [label, car, scale, caller] of CALLERS) {
      const { request } = caller();
      const quick = await answerOf(request, `/api/v1/analytics/quick-stats?${RANGE}`);
      expect({
        label,
        ytd: dataOf<{ ytdSpending: number }>(quick).ytdSpending,
      }).toEqual({ label, ytd: TOTAL_MINOR / scale });
      const tco = await answerOf(request, `/api/v1/analytics/vehicle-tco?vehicleId=${car}`);
      const data = dataOf<{ fuelCost: number; purchasePrice: number }>(tco);
      expect({ label, fuel: data.fuelCost, purchase: data.purchasePrice }).toEqual({
        label,
        fuel: FUEL_MINOR / scale,
        purchase: 1_234_567 / scale,
      });
    }
  });
});
