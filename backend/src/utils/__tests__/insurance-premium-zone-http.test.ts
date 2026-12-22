import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { seedVehicle } from '../../test-helpers/seed';
import { termBillingMonths } from '../calculations';
import { zonedMidnight } from '../time-zone';
import { pinProcessTimeZone } from './pin-process-time-zone';

const HOUR_MS = 3_600_000;
const KIRITIMATI = 'Pacific/Kiritimati';
const FAR_EAST_ZONES = ['Pacific/Auckland', 'Etc/GMT-13', KIRITIMATI];
const SIX_MONTH_TERMS = [
  { start: '2025-01-15', end: '2025-07-15' },
  { start: '2025-10-01', end: '2026-04-01' },
];
const RENEWAL = { start: '2027-01-15', end: '2027-07-15' };

interface PolicyBody {
  id: string;
  terms: Array<{ id: string; startDate: string }>;
}

let ctx: TestApp;
let vehicleId: string;

pinProcessTimeZone('Pacific/Auckland');

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { nickname: 'Hilux' });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function localNoon(day: string, timeZone: string): Date {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  return new Date(zonedMidnight(year, month - 1, date, timeZone).getTime() + 12 * HOUR_MS);
}

function utcFieldMonths(start: Date, end: Date): number {
  return termBillingMonths(start, end);
}

function monthlyTerm(
  span: { start: string; end: string },
  encodedIn: string,
  monthlyCost: number,
  vehicleIds = [vehicleId]
) {
  return {
    startDate: localNoon(span.start, encodedIn).toISOString(),
    endDate: localNoon(span.end, encodedIn).toISOString(),
    monthlyCost,
    vehicleCoverage: { vehicleIds },
  };
}

async function storedPremium(termId: string): Promise<number> {
  const rows = (await ctx.sql.all(
    `SELECT expense_amount FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?`,
    [termId]
  )) as Array<{ expense_amount: number }>;
  return rows.reduce((sum, row) => sum + Number(row.expense_amount), 0);
}

async function storedExpenseRows(termId: string): Promise<unknown[]> {
  return ctx.sql.all(
    `SELECT * FROM expenses WHERE source_type = 'insurance_term' AND source_id = ? ORDER BY id`,
    [termId]
  );
}

async function createPolicy(
  term: ReturnType<typeof monthlyTerm> & { splitConfig?: unknown },
  timeZone?: unknown
): Promise<{ policyId: string; termId: string }> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Pacific Insurance',
    terms: [term],
    ...(timeZone === undefined ? {} : { timeZone }),
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { policyId: body.data.id, termId: body.data.terms[0]?.id as string };
}

async function updateTerm(
  target: { policyId: string; termId: string },
  updates: Record<string, unknown>
): Promise<Response> {
  return ctx.authed('PUT', `/api/v1/insurance/${target.policyId}/terms/${target.termId}`, updates);
}

async function rememberOwnerZone(timeZone: string): Promise<void> {
  await ctx.sql.run('UPDATE users SET time_zone = ? WHERE id = ?', [timeZone, ctx.user.id]);
}

describe('a far-east client that sends its zone saves six-month premiums', () => {
  for (const zone of FAR_EAST_ZONES) {
    for (const span of SIX_MONTH_TERMS) {
      const label = `${zone} ${span.start} → ${span.end}`;

      test(`creating ${label} stores six months`, async () => {
        const { termId } = await createPolicy(monthlyTerm(span, zone, 100), zone);
        expect(await storedPremium(termId)).toBe(60_000);
      });

      test(`recalculating ${label} after a cost change stores six months`, async () => {
        const target = await createPolicy(monthlyTerm(span, zone, 100), zone);
        const res = await updateTerm(target, { monthlyCost: 120, timeZone: zone });
        expect(res.status, await res.text()).toBe(200);
        expect(await storedPremium(target.termId)).toBe(72_000);
      });
    }

    test(`adding a renewal in ${zone} stores six months`, async () => {
      const { policyId } = await createPolicy(monthlyTerm(SIX_MONTH_TERMS[1], zone, 100), zone);
      const renewal = monthlyTerm(RENEWAL, zone, 110);
      const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/terms`, {
        ...renewal,
        timeZone: zone,
      });
      const body = await json<DataEnvelope<PolicyBody>>(res);
      expect(res.status, JSON.stringify(body)).toBe(201);
      const added = body.data.terms.find((t) => t.startDate === renewal.startDate);
      expect(await storedPremium(added?.id as string)).toBe(66_000);
    });
  }

  test('a local 24-month term passes the term-length limit', async () => {
    const { termId } = await createPolicy(
      monthlyTerm({ start: '2026-03-01', end: '2028-03-01' }, KIRITIMATI, 100),
      KIRITIMATI
    );
    expect(await storedPremium(termId)).toBe(240_000);
  });
});

describe('without a usable zone from the client, saves bill as before', () => {
  const devCases = [
    ...FAR_EAST_ZONES.flatMap((zone) =>
      SIX_MONTH_TERMS.map((span) => ({ encodedIn: zone, span, timeZone: undefined as unknown }))
    ),
    ...SIX_MONTH_TERMS.map((span) => ({ encodedIn: KIRITIMATI, span, timeZone: 'Not/AZone' })),
    ...SIX_MONTH_TERMS.map((span) => ({ encodedIn: KIRITIMATI, span, timeZone: 42 as unknown })),
    ...SIX_MONTH_TERMS.map((span) => ({
      encodedIn: 'America/Los_Angeles',
      span,
      timeZone: 'America/Los_Angeles',
    })),
    ...SIX_MONTH_TERMS.map((span) => ({
      encodedIn: 'America/Los_Angeles',
      span,
      timeZone: undefined as unknown,
    })),
  ];

  for (const { encodedIn, span, timeZone } of devCases) {
    test(`${encodedIn} ${span.start} → ${span.end} sent with ${String(timeZone)} matches the UTC-field count`, async () => {
      const term = monthlyTerm(span, encodedIn, 100);
      const devMonths = utcFieldMonths(new Date(term.startDate), new Date(term.endDate));
      const { termId } = await createPolicy(term, timeZone);
      expect(await storedPremium(termId)).toBe(10_000 * devMonths);
    });
  }

  test('the far-east cases are the ones the UTC-field count inflates', () => {
    const inflated = FAR_EAST_ZONES.flatMap((zone) =>
      SIX_MONTH_TERMS.map((span) =>
        utcFieldMonths(localNoon(span.start, zone), localNoon(span.end, zone))
      )
    );
    expect(inflated).toEqual([7, 7, 6, 7, 6, 7]);
    for (const span of SIX_MONTH_TERMS) {
      const la = 'America/Los_Angeles';
      expect(utcFieldMonths(localNoon(span.start, la), localNoon(span.end, la))).toBe(6);
    }
  });

  test('an update without a zone recalculates with the UTC-field count', async () => {
    const target = await createPolicy(monthlyTerm(SIX_MONTH_TERMS[1], KIRITIMATI, 100));
    const res = await updateTerm(target, { monthlyCost: 120 });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedPremium(target.termId)).toBe(84_000);
  });
});

describe('the remembered reminder zone does not decide the billing calendar', () => {
  test('a UTC client saving Mar 30 to Apr 30 bills one month even if Kiritimati is remembered', async () => {
    await rememberOwnerZone(KIRITIMATI);
    const { termId } = await createPolicy(
      monthlyTerm({ start: '2025-03-30', end: '2025-04-30' }, 'UTC', 100),
      'UTC'
    );
    expect(await storedPremium(termId)).toBe(10_000);
  });

  test('a remembered Kiritimati zone without a client zone keeps the UTC-field count', async () => {
    await rememberOwnerZone(KIRITIMATI);
    const { termId } = await createPolicy(monthlyTerm(SIX_MONTH_TERMS[1], KIRITIMATI, 100));
    expect(await storedPremium(termId)).toBe(70_000);
  });
});

describe('terms stored with the UTC-field count stay editable', () => {
  let secondVehicleId: string;
  let legacy: { policyId: string; termId: string };

  beforeEach(async () => {
    secondVehicleId = await seedVehicle(ctx, { nickname: 'Corolla' });
    legacy = await createPolicy({
      ...monthlyTerm(SIX_MONTH_TERMS[1], KIRITIMATI, 100, [vehicleId, secondVehicleId]),
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId, amount: 400 },
          { vehicleId: secondVehicleId, amount: 300 },
        ],
      },
    });
  });

  test('an unrelated edit keeps the fixed-dollar split and every expense row unchanged', async () => {
    const before = await storedExpenseRows(legacy.termId);
    expect(await storedPremium(legacy.termId)).toBe(70_000);
    const res = await updateTerm(legacy, { policyNumber: 'KI-1', timeZone: KIRITIMATI });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedExpenseRows(legacy.termId)).toEqual(before);
  });

  test('resending the same dates and cost keeps the stored premium', async () => {
    const before = await storedExpenseRows(legacy.termId);
    const term = monthlyTerm(SIX_MONTH_TERMS[1], KIRITIMATI, 100);
    const res = await updateTerm(legacy, {
      startDate: term.startDate,
      endDate: term.endDate,
      monthlyCost: 100,
      agentName: 'Teuea',
      timeZone: KIRITIMATI,
    });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedExpenseRows(legacy.termId)).toEqual(before);
  });

  test('a new fixed split is checked against the stored premium', async () => {
    const res = await updateTerm(legacy, {
      timeZone: KIRITIMATI,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId, amount: 350 },
          { vehicleId: secondVehicleId, amount: 350 },
        ],
      },
    });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedPremium(legacy.termId)).toBe(70_000);
  });

  test('changing the cost validates the split against the recalculated premium', async () => {
    const stale = await updateTerm(legacy, { monthlyCost: 120, timeZone: KIRITIMATI });
    expect(stale.status).toBe(400);
    expect(await storedPremium(legacy.termId)).toBe(70_000);

    const res = await updateTerm(legacy, {
      monthlyCost: 120,
      timeZone: KIRITIMATI,
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId, amount: 400 },
          { vehicleId: secondVehicleId, amount: 320 },
        ],
      },
    });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedPremium(legacy.termId)).toBe(72_000);
  });

  test('changing only the covered vehicles keeps the stored premium', async () => {
    const res = await updateTerm(legacy, {
      timeZone: KIRITIMATI,
      vehicleCoverage: { vehicleIds: [vehicleId] },
      splitConfig: { method: 'even', vehicleIds: [vehicleId] },
    });
    expect(res.status, await res.text()).toBe(200);
    expect(await storedPremium(legacy.termId)).toBe(70_000);
  });
});
