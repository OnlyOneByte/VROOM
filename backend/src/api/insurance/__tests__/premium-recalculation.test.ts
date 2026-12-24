import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import { zonedMidnight } from '../../../utils/time-zone';
import * as fastWrites from '../fast-writes';
import { transactionPathSwitch } from './transaction-path';

const HOUR_MS = 3_600_000;
const UTC_PLUS_13 = 'Etc/GMT-13';
const KIRITIMATI = 'Pacific/Kiritimati';
const SIX_MONTHS = { start: '2025-10-01', end: '2026-04-01' };
const ACTION = 'insurance.premium_recalculated';

interface Recalculation {
  termId: string;
  storedPremium: number;
  recalculatedPremium: number;
}

interface PolicyBody {
  id: string;
  terms: Array<{
    id: string;
    vehicles: Array<{ vehicleId: string; premiumAmount: number | null }>;
  }>;
}

interface ExpenseRow {
  id: string;
  vehicle_id: string;
  expense_amount: number;
  split_method: string | null;
  group_total: number | null;
}

let ctx: TestApp;
let cars: string[];
const transactionPath = transactionPathSwitch();

beforeEach(async () => {
  ctx = await createTestApp();
  cars = [
    await seedVehicle(ctx, { nickname: 'Hilux' }),
    await seedVehicle(ctx, { nickname: 'Corolla' }),
  ];
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function localNoon(day: string, timeZone: string): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const midnight = zonedMidnight(year, month - 1, date, timeZone).getTime();
  return new Date(midnight + 12 * HOUR_MS).toISOString();
}

async function savedPolicy(
  zone: string,
  sentZone: string | undefined
): Promise<{ policyId: string; termId: string }> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Pacific Insurance',
    terms: [
      {
        startDate: localNoon(SIX_MONTHS.start, zone),
        endDate: localNoon(SIX_MONTHS.end, zone),
        monthlyCost: 100,
        vehicleCoverage: { vehicleIds: cars },
      },
    ],
    ...(sentZone === undefined ? {} : { timeZone: sentZone }),
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { policyId: body.data.id, termId: body.data.terms[0]?.id as string };
}

const savedBeforeTheFix = (zone = UTC_PLUS_13) => savedPolicy(zone, undefined);
const savedWithItsZone = (zone = UTC_PLUS_13) => savedPolicy(zone, zone);

async function preview(policyId: string, timeZone?: string): Promise<Response> {
  const query = timeZone === undefined ? '' : `?timeZone=${encodeURIComponent(timeZone)}`;
  return ctx.authed('GET', `/api/v1/insurance/${policyId}/premium-recalculations${query}`);
}

async function offered(policyId: string, timeZone?: string): Promise<Recalculation[]> {
  const res = await preview(policyId, timeZone);
  const body = await json<DataEnvelope<Recalculation[]>>(res);
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.data;
}

function confirmPath(target: { policyId: string; termId: string }): string {
  return `/api/v1/insurance/${target.policyId}/terms/${target.termId}/premium-recalculation`;
}

function confirm(
  target: { policyId: string; termId: string },
  body: Record<string, unknown>
): Promise<Response> {
  return ctx.authed('POST', confirmPath(target), body);
}

async function stored(termId: string) {
  const expenses = (await ctx.sql.all(
    `SELECT id, vehicle_id, expense_amount, split_method, group_total FROM expenses
      WHERE source_type = 'insurance_term' AND source_id = ? ORDER BY vehicle_id`,
    [termId]
  )) as ExpenseRow[];
  const terms = (await ctx.sql.all(
    'SELECT premium_total, monthly_cost, total_cost, start_date, end_date FROM insurance_terms WHERE id = ?',
    [termId]
  )) as Array<{ premium_total: number | null }>;
  const shares = await ctx.sql.all(
    'SELECT vehicle_id, premium_amount FROM insurance_term_vehicles WHERE term_id = ? ORDER BY vehicle_id',
    [termId]
  );
  return {
    expenses: expenses.map((row) => ({
      ...row,
      expense_amount: Number(row.expense_amount),
      group_total: row.group_total === null ? null : Number(row.group_total),
    })),
    premiumTotal: Number(terms[0]?.premium_total),
    shares: (shares as Array<{ vehicle_id: string; premium_amount: unknown }>).map((row) => ({
      vehicleId: row.vehicle_id,
      amount: row.premium_amount === null ? null : Number(row.premium_amount),
    })),
    term: terms[0],
  };
}

async function auditRows() {
  return (await ctx.sql.all(
    'SELECT actor_user_id, actor_kind, action, target_type, target_id, details FROM audit_events WHERE action = ?',
    [ACTION]
  )) as Record<string, unknown>[];
}

const premiumSum = (rows: { expense_amount: number }[]) =>
  rows.reduce((sum, row) => sum + row.expense_amount, 0);

describe('a premium stored one month too high under UTC+13', () => {
  test('the preview shows the stored and the recalculated premium side by side', async () => {
    const target = await savedBeforeTheFix();
    expect(premiumSum((await stored(target.termId)).expenses)).toBe(70_000);
    expect(await offered(target.policyId, UTC_PLUS_13)).toEqual([
      { termId: target.termId, storedPremium: 700, recalculatedPremium: 600 },
    ]);
  });

  test('the preview writes nothing', async () => {
    const target = await savedBeforeTheFix();
    const before = await stored(target.termId);
    await offered(target.policyId, UTC_PLUS_13);
    await offered(target.policyId, UTC_PLUS_13);
    expect(await stored(target.termId)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('a UTC+14 premium is offered too', async () => {
    const target = await savedBeforeTheFix(KIRITIMATI);
    expect(await offered(target.policyId, KIRITIMATI)).toEqual([
      { termId: target.termId, storedPremium: 700, recalculatedPremium: 600 },
    ]);
  });

  test('without a usable zone from the client nothing is offered', async () => {
    const target = await savedBeforeTheFix();
    expect(await offered(target.policyId)).toEqual([]);
    expect(await offered(target.policyId, 'Not/AZone')).toEqual([]);
  });

  for (const [path, forced] of [
    ['usual path, one statement on Postgres', false],
    ['transaction path', true],
  ] as const) {
    describe(`confirming on the ${path}`, () => {
      beforeEach(() => {
        if (forced) transactionPath.use();
      });

      test('repairs the premium, its split and the per-car shares, and the preview empties', async () => {
        const target = await savedBeforeTheFix();
        const res = await confirm(target, {
          timeZone: UTC_PLUS_13,
          storedPremium: 700,
          recalculatedPremium: 600,
        });
        const body = await json<DataEnvelope<PolicyBody>>(res);
        expect(res.status, JSON.stringify(body)).toBe(200);
        const after = await stored(target.termId);
        expect(after.expenses.map((row) => row.expense_amount)).toEqual([30_000, 30_000]);
        expect(after.premiumTotal).toBe(60_000);
        const expectedShares = [...cars].sort().map((vehicleId) => ({ vehicleId, amount: 30_000 }));
        expect(after.shares).toEqual(expectedShares);
        const responseShares = (body.data.terms[0]?.vehicles ?? [])
          .map((car) => ({ vehicleId: car.vehicleId, amount: car.premiumAmount }))
          .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
        expect(responseShares).toEqual(expectedShares.map((s) => ({ ...s, amount: 300 })));
        expect(await offered(target.policyId, UTC_PLUS_13)).toEqual([]);
      });

      test('rewrites the rows although dates, costs and split are unchanged', async () => {
        const target = await savedBeforeTheFix();
        const before = await stored(target.termId);
        const res = await confirm(target, {
          timeZone: UTC_PLUS_13,
          storedPremium: 700,
          recalculatedPremium: 600,
        });
        expect(res.status, await res.text()).toBe(200);
        const after = await stored(target.termId);
        expect(after.term).toEqual({ ...before.term, premium_total: 60_000 } as typeof after.term);
        const oldIds = new Set(before.expenses.map((row) => row.id));
        expect(after.expenses.some((row) => oldIds.has(row.id))).toBe(false);
        expect(after.expenses.map(({ id: _id, ...row }) => row)).toEqual(
          before.expenses.map(({ id: _id, ...row }) => ({
            ...row,
            expense_amount: 30_000,
            group_total: row.group_total === null ? null : 60_000,
          }))
        );
      });

      test('records one audit row naming the owner and the term', async () => {
        const target = await savedBeforeTheFix();
        await confirm(target, {
          timeZone: UTC_PLUS_13,
          storedPremium: 700,
          recalculatedPremium: 600,
        });
        expect(await auditRows()).toEqual([
          {
            actor_user_id: ctx.user.id,
            actor_kind: 'user',
            action: ACTION,
            target_type: 'insurance_term',
            target_id: target.termId,
            details: JSON.stringify({ policyId: target.policyId }),
          },
        ]);
      });

      test('a value other than the one shown is refused and nothing changes', async () => {
        const target = await savedBeforeTheFix();
        const before = await stored(target.termId);
        for (const body of [
          { timeZone: UTC_PLUS_13, storedPremium: 700, recalculatedPremium: 650 },
          { timeZone: UTC_PLUS_13, storedPremium: 690, recalculatedPremium: 600 },
          { timeZone: 'UTC', storedPremium: 700, recalculatedPremium: 600 },
        ]) {
          const res = await confirm(target, body);
          expect(res.status, await res.text()).toBe(409);
        }
        expect(await stored(target.termId)).toEqual(before);
        expect(await auditRows()).toEqual([]);
      });

      test('a term edited after the preview is refused and keeps the edit', async () => {
        const target = await savedBeforeTheFix();
        expect(await offered(target.policyId, UTC_PLUS_13)).toHaveLength(1);
        const edit = await ctx.authed(
          'PUT',
          `/api/v1/insurance/${target.policyId}/terms/${target.termId}`,
          { monthlyCost: 90 }
        );
        expect(edit.status, await edit.text()).toBe(200);
        const edited = await stored(target.termId);
        const res = await confirm(target, {
          timeZone: UTC_PLUS_13,
          storedPremium: 700,
          recalculatedPremium: 600,
        });
        expect(res.status, await res.text()).toBe(409);
        expect(await stored(target.termId)).toEqual(edited);
        expect(await auditRows()).toEqual([]);
      });

      test('a term covering an archived car is read-only', async () => {
        const target = await savedBeforeTheFix();
        await ctx.sql.run('UPDATE vehicles SET archived_at = 1700000000 WHERE id = ?', [cars[0]]);
        const before = await stored(target.termId);
        const res = await confirm(target, {
          timeZone: UTC_PLUS_13,
          storedPremium: 700,
          recalculatedPremium: 600,
        });
        expect(res.status, await res.text()).toBe(400);
        expect(await stored(target.termId)).toEqual(before);
        expect(await auditRows()).toEqual([]);
      });

      test('confirming twice repairs once', async () => {
        const target = await savedBeforeTheFix();
        const body = { timeZone: UTC_PLUS_13, storedPremium: 700, recalculatedPremium: 600 };
        expect((await confirm(target, body)).status).toBe(200);
        const repaired = await stored(target.termId);
        expect((await confirm(target, body)).status).toBe(409);
        expect(await stored(target.termId)).toEqual(repaired);
        expect(await auditRows()).toHaveLength(1);
      });
    });
  }
});

describe('a premium stored correctly', () => {
  test('is not offered', async () => {
    const target = await savedWithItsZone();
    expect(premiumSum((await stored(target.termId)).expenses)).toBe(60_000);
    expect(await offered(target.policyId, UTC_PLUS_13)).toEqual([]);
  });

  test('a confirm call changes nothing', async () => {
    const target = await savedWithItsZone();
    const before = await stored(target.termId);
    const res = await confirm(target, {
      timeZone: UTC_PLUS_13,
      storedPremium: 600,
      recalculatedPremium: 600,
    });
    expect(res.status, await res.text()).toBe(409);
    expect(await stored(target.termId)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('a term priced by its total is not offered', async () => {
    const res = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Total Mutual',
      terms: [
        {
          startDate: localNoon(SIX_MONTHS.start, UTC_PLUS_13),
          endDate: localNoon(SIX_MONTHS.end, UTC_PLUS_13),
          totalCost: 700,
          vehicleCoverage: { vehicleIds: cars },
        },
      ],
    });
    const body = await json<DataEnvelope<PolicyBody>>(res);
    expect(res.status).toBe(201);
    expect(await offered(body.data.id, UTC_PLUS_13)).toEqual([]);
  });
});

describe('only someone who can edit the policy can confirm', () => {
  test('a co-owner of a covered car can neither preview nor confirm', async () => {
    const target = await savedBeforeTheFix();
    const before = await stored(target.termId);
    const member = await createInvitee(ctx, 'recalc-member');
    await member.acceptShare(cars[0] as string, 'co_owner');
    const read = await member.request(
      'GET',
      `/api/v1/insurance/${target.policyId}/premium-recalculations?timeZone=${UTC_PLUS_13}`
    );
    expect(read.status).toBe(404);
    const write = await member.request('POST', confirmPath(target), {
      timeZone: UTC_PLUS_13,
      storedPremium: 700,
      recalculatedPremium: 600,
    });
    expect(write.status).toBe(404);
    expect(await stored(target.termId)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('another account cannot confirm', async () => {
    const target = await savedBeforeTheFix();
    const before = await stored(target.termId);
    const stranger = await createInvitee(ctx, 'recalc-stranger');
    const write = await stranger.request('POST', confirmPath(target), {
      timeZone: UTC_PLUS_13,
      storedPremium: 700,
      recalculatedPremium: 600,
    });
    expect([403, 404]).toContain(write.status);
    expect(await stored(target.termId)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('a term of another policy is a 404', async () => {
    const target = await savedBeforeTheFix();
    const other = await savedBeforeTheFix();
    const res = await confirm(
      { policyId: other.policyId, termId: target.termId },
      { timeZone: UTC_PLUS_13, storedPremium: 700, recalculatedPremium: 600 }
    );
    expect(res.status).toBe(404);
    expect(await auditRows()).toEqual([]);
  });
});

describe.if(ON_POSTGRES)('on the one-statement path', () => {
  test('a premium changed between the check and the write is refused and kept', async () => {
    const target = await savedBeforeTheFix();
    const { applyPlan } = fastWrites;
    const raced = spyOn(fastWrites, 'applyPlan').mockImplementation(async (...args) => {
      await ctx.sql.run(
        "UPDATE expenses SET expense_amount = 40000 WHERE source_type = 'insurance_term' AND source_id = ? AND vehicle_id = ?",
        [target.termId, cars[0]]
      );
      return applyPlan(...args);
    });
    try {
      const res = await confirm(target, {
        timeZone: UTC_PLUS_13,
        storedPremium: 700,
        recalculatedPremium: 600,
      });
      expect(res.status, await res.text()).toBe(409);
      expect(raced).toHaveBeenCalledTimes(1);
    } finally {
      raced.mockRestore();
    }
    expect(premiumSum((await stored(target.termId)).expenses)).toBe(75_000);
    expect(await auditRows()).toEqual([]);
  });

  test('the repair and its audit row are one statement, no more round trips than a term edit', async () => {
    const target = await savedBeforeTheFix();
    const trace = await traceRequest(
      () =>
        confirm(target, { timeZone: UTC_PLUS_13, storedPremium: 700, recalculatedPremium: 600 }),
      false
    );
    expect(trace.status).toBe(200);
    const writes = trace.sql.filter((text) => /insert into "audit_events"/i.test(text));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/insert into "expenses"/i);
    const edit = await traceRequest(
      () =>
        ctx.authed('PUT', `/api/v1/insurance/${target.policyId}/terms/${target.termId}`, {
          monthlyCost: 90,
          timeZone: UTC_PLUS_13,
        }),
      false
    );
    expect(edit.status).toBe(200);
    expect(trace.roundTrips).toBe(edit.roundTrips);
  });
});
