import { afterAll, beforeAll, expect, setSystemTime, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import {
  expenses,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  vehicles,
} from '../../../db/schema';
import {
  createTestApp,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { answerOf, dataOf, onDev, pinnedZone } from './analytics-dev-reference';
import { REFERENCE_COMMIT } from './reference/repos';

const NOW = new Date('2030-06-15T03:00:00Z');
const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(NOW.getTime() - daysAgo * DAY);
const NAME_CACHE_EXPIRED = new Date(NOW.getTime() + 6_000);

let ctx: TestApp;
let owner: RequestFn;
let ownerCookie: string;
let guest: Invitee;

async function car(id: string, model: string, createdDaysAgo: number) {
  await appContext()
    .asyncDb.insert(vehicles)
    .values({
      id,
      userId: ctx.user.id,
      make: 'Make',
      model,
      year: 2021,
      createdAt: at(createdDaysAgo),
    });
}

async function maintenance(vehicleId: string, rows: [number, number | null][]) {
  await appContext()
    .asyncDb.insert(expenses)
    .values(
      rows.map(([daysAgo, mileage], i) => ({
        id: `${vehicleId}-m-${i}`,
        vehicleId,
        userId: ctx.user.id,
        category: 'maintenance',
        expenseAmount: 10_000 + i * 113,
        date: at(daysAgo),
        mileage,
      }))
    );
}

async function policy(
  id: string,
  userId: string,
  vehicleId: string,
  term: { start: Date; end: Date },
  isActive = true
) {
  const db = appContext().asyncDb;
  await db.insert(insurancePolicies).values({ id, userId, company: `Carrier ${id}`, isActive });
  await db.insert(insuranceTerms).values({
    id: `${id}-t`,
    policyId: id,
    startDate: term.start,
    endDate: term.end,
    totalCost: 60_000,
  });
  await db.insert(insuranceTermVehicles).values({ termId: `${id}-t`, vehicleId });
}

beforeAll(async () => {
  ctx = await createTestApp();
  setSystemTime(NOW);
  ({ request: owner, cookie: ownerCookie } = await requestAs(ctx, ctx.user.id));
  guest = await createInvitee(ctx, 'health-guest');
  await car('vh-a', 'Alpha', 900);
  await car('vh-b', 'Bravo', 800);
  await maintenance('vh-a', [
    [400, 20_000],
    [300, null],
    [300, 25_000],
    [180, 31_000],
    [60, 30_500],
    [5, 36_000],
  ]);
  await maintenance('vh-b', [[200, 12_000]]);
  await policy('hp-a', ctx.user.id, 'vh-a', { start: at(100), end: at(-200) });
  await policy('hp-b-ended', ctx.user.id, 'vh-b', {
    start: at(300),
    end: new Date('2030-06-14T23:00:00Z'),
  });
  await policy('hp-b-off', ctx.user.id, 'vh-b', { start: at(100), end: at(-200) }, false);
  await policy('hp-b-guest', guest.id, 'vh-b', { start: at(100), end: at(-200) });
  await shareCar(ctx, 'vh-a', guest, 'co_owner');
  await shareCar(ctx, 'vh-b', guest, 'viewer');
}, SETUP_TIMEOUT_MS);

afterAll(() => {
  setSystemTime();
  ctx.close();
});

const CASES: [string, 'owner' | 'guest', string][] = [
  ['insured car', 'owner', 'vh-a'],
  ['uninsured car', 'owner', 'vh-b'],
  ['term still in force west of UTC', 'owner', 'vh-b&timeZone=America/Los_Angeles'],
  ['co-owner reads the insured car', 'guest', 'vh-a&timeZone=Asia/Tokyo'],
  ['viewer reads the car their own policy covers', 'guest', 'vh-b'],
];

const cookieOf = (who: 'owner' | 'guest') => (who === 'owner' ? ownerCookie : guest.cookie);
const liveOf = (who: 'owner' | 'guest') => (who === 'owner' ? owner : guest.request);

interface Health {
  vehicleName: string;
  insuranceCoverage: number;
}

async function answersMatchDev(phase: string): Promise<Record<string, Health>> {
  const seen: Record<string, Health> = {};
  for (const [label, who, query] of CASES) {
    const path = `/api/v1/analytics/vehicle-health?vehicleId=${query}`;
    const live = await answerOf(liveOf(who), path);
    const dev = await answerOf(onDev(ctx.app, cookieOf(who)), path);
    expect(dev.status, `${phase} ${label}`).toBe(200);
    expect({ phase, label, ...live }).toEqual({ phase, label, ...dev });
    seen[label] = dataOf<Health>(dev);
  }
  return seen;
}

async function rename(vehicleId: string, nickname: string | null, model: string) {
  await appContext()
    .asyncDb.update(vehicles)
    .set({ nickname, model })
    .where(eq(vehicles.id, vehicleId));
}

test(`vehicle health answers as dev at ${REFERENCE_COMMIT.slice(0, 7)} for both cars, across a rename`, async () => {
  await pinnedZone('Pacific/Auckland', async () => {
    try {
      const before = await answersMatchDev('before');
      expect(before['insured car']?.insuranceCoverage).toBe(100);
      expect(before['uninsured car']?.insuranceCoverage).toBe(0);
      expect(before['term still in force west of UTC']?.insuranceCoverage).toBe(100);
      await rename('vh-a', 'Daily', 'Alpha');
      await rename('vh-b', null, 'Bravo Two');
      const warm = await answersMatchDev('warm');
      expect(warm).toEqual(before);
      setSystemTime(NAME_CACHE_EXPIRED);
      const expired = await answersMatchDev('expired');
      expect(expired['insured car']?.vehicleName).toBe('Daily');
      expect(expired['uninsured car']?.vehicleName).toBe('2021 Make Bravo Two');
      expect(expired['co-owner reads the insured car']?.vehicleName).toBe('Daily');
    } finally {
      setSystemTime(NOW);
    }
  });
});
