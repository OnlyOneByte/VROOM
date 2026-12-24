import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { expenses } from '../../../db/schema';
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
import * as auditLog from '../../audit/audit-log';
import { applyPlan } from '../fast-writes';
import { readPolicies } from '../policy-reads';
import { planPremiumRepair, premiumRepair } from '../premium-recalculation';
import { transactionPathSwitch } from './transaction-path';

const HOUR_MS = 3_600_000;
const UTC_PLUS_13 = 'Etc/GMT-13';
const KIRITIMATI = 'Pacific/Kiritimati';
const SIX_MONTHS = { start: '2025-10-01', end: '2026-04-01' };
const RENEWAL = { start: '2026-05-01', end: '2026-11-01' };
const ACTION = 'insurance.premium_recalculated';
const MUTATION = /\b(insert into|delete from)\b|\bupdate "/i;
const DOMAIN_ROWS = /"(insurance_\w+|expenses|audit_events|photos|photo_refs)"/;

interface ShareOffer {
  vehicleId: string;
  storedPremium: number;
  recalculatedPremium: number;
}

interface Recalculation {
  termId: string;
  revision: string;
  storedPremium: number;
  recalculatedPremium: number;
  shares: ShareOffer[];
}

interface PolicyBody {
  id: string;
  terms: Array<{
    id: string;
    startDate: string;
    vehicles: Array<{ vehicleId: string; premiumAmount: number | null }>;
  }>;
}

interface Target {
  policyId: string;
  termId: string;
}

type Row = Record<string, unknown>;

interface PremiumRow extends Row {
  id: string;
  vehicle_id: string;
  split_method: string | null;
}

let ctx: TestApp;
let cars: string[];
let byId: string[];
const transactionPath = transactionPathSwitch();

beforeEach(async () => {
  ctx = await createTestApp();
  cars = [
    await seedVehicle(ctx, { nickname: 'Hilux' }),
    await seedVehicle(ctx, { nickname: 'Corolla' }),
  ];
  byId = [...cars].sort();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function localNoon(day: string, timeZone: string): string {
  const [year, month, date] = day.split('-').map(Number) as [number, number, number];
  const midnight = zonedMidnight(year, month - 1, date, timeZone).getTime();
  return new Date(midnight + 12 * HOUR_MS).toISOString();
}

function sixMonthTerm(zone: string, extra: Row = {}, dates = SIX_MONTHS): Row {
  return {
    startDate: localNoon(dates.start, zone),
    endDate: localNoon(dates.end, zone),
    monthlyCost: 100,
    vehicleCoverage: { vehicleIds: cars },
    ...extra,
  };
}

async function savedPolicy(term: Row, sentZone: string | undefined): Promise<Target> {
  const res = await ctx.authed('POST', '/api/v1/insurance', {
    company: 'Pacific Insurance',
    terms: [term],
    ...(sentZone === undefined ? {} : { timeZone: sentZone }),
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { policyId: body.data.id, termId: body.data.terms[0]?.id as string };
}

const savedBeforeTheFix = (zone = UTC_PLUS_13, extra: Row = {}) =>
  savedPolicy(sixMonthTerm(zone, extra), undefined);
const savedWithItsZone = (zone = UTC_PLUS_13) => savedPolicy(sixMonthTerm(zone), zone);

async function renewedWithItsZone(policyId: string): Promise<string> {
  const res = await ctx.authed('POST', `/api/v1/insurance/${policyId}/terms`, {
    ...sixMonthTerm(UTC_PLUS_13, {}, RENEWAL),
    timeZone: UTC_PLUS_13,
  });
  const body = await json<DataEnvelope<PolicyBody>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  const renewal = body.data.terms.find(
    (term) => term.startDate === localNoon(RENEWAL.start, UTC_PLUS_13)
  );
  return renewal?.id as string;
}

function preview(policyId: string, timeZone?: string): Promise<Response> {
  const query = timeZone === undefined ? '' : `?timeZone=${encodeURIComponent(timeZone)}`;
  return ctx.authed('GET', `/api/v1/insurance/${policyId}/premium-recalculations${query}`);
}

async function offered(policyId: string, timeZone = UTC_PLUS_13): Promise<Recalculation[]> {
  const res = await preview(policyId, timeZone);
  const body = await json<DataEnvelope<Recalculation[]>>(res);
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.data;
}

async function offerFor(target: Target, timeZone = UTC_PLUS_13): Promise<Recalculation> {
  const offer = (await offered(target.policyId, timeZone)).find((o) => o.termId === target.termId);
  expect(offer).toBeDefined();
  return offer as Recalculation;
}

function confirmPath(target: Target): string {
  return `/api/v1/insurance/${target.policyId}/terms/${target.termId}/premium-recalculation`;
}

function confirm(target: Target, body: Row): Promise<Response> {
  return ctx.authed('POST', confirmPath(target), body);
}

function confirmedBody(offer: Recalculation, timeZone = UTC_PLUS_13): Row {
  return {
    timeZone,
    revision: offer.revision,
    storedPremium: offer.storedPremium,
    recalculatedPremium: offer.recalculatedPremium,
  };
}

const numeric = (value: unknown) => (value === null ? null : Number(value));

async function premiumRows(termId: string) {
  const rows = (await ctx.sql.all(
    `SELECT id, vehicle_id, expense_amount, split_method, group_total, group_id, description, tags
       FROM expenses WHERE source_type = 'insurance_term' AND source_id = ? ORDER BY vehicle_id`,
    [termId]
  )) as PremiumRow[];
  return rows.map((row) => ({
    ...row,
    expense_amount: Number(row.expense_amount),
    group_total: numeric(row.group_total),
  }));
}

async function stored(target: Target) {
  const term = await ctx.sql.get(
    `SELECT premium_total, monthly_cost, total_cost, start_date, end_date, coverage_notes,
            first_due_date, updated_at FROM insurance_terms WHERE id = ?`,
    [target.termId]
  );
  const policy = await ctx.sql.get('SELECT updated_at FROM insurance_policies WHERE id = ?', [
    target.policyId,
  ]);
  const shares = (await ctx.sql.all(
    'SELECT vehicle_id, premium_amount FROM insurance_term_vehicles WHERE term_id = ? ORDER BY vehicle_id',
    [target.termId]
  )) as Row[];
  const expenseUpdates = await ctx.sql.all(
    `SELECT id, updated_at FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?
      ORDER BY vehicle_id`,
    [target.termId]
  );
  return {
    term,
    policy,
    expenses: await premiumRows(target.termId),
    expenseUpdates,
    shares: shares.map((row) => ({
      vehicleId: row.vehicle_id,
      amount: numeric(row.premium_amount),
    })),
    photos: await ctx.sql.all(
      "SELECT id, entity_id FROM photos WHERE entity_type = 'expense' ORDER BY id"
    ),
  };
}

async function auditRows() {
  return (await ctx.sql.all(
    'SELECT actor_user_id, actor_kind, action, target_type, target_id, details FROM audit_events WHERE action = ?',
    [ACTION]
  )) as Row[];
}

const premiumSum = (rows: { expense_amount: number }[]) =>
  rows.reduce((sum, row) => sum + row.expense_amount, 0);

const evenShares = (stored: number, recalculated: number) =>
  cars.map((vehicleId) => ({
    vehicleId,
    storedPremium: stored,
    recalculatedPremium: recalculated,
  }));

async function attachReceipt(expenseId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES ('recalc-prov', ?, 'storage', 'fake', 'Fake storage', 'unused', 'active')`,
    [ctx.user.id]
  );
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('recalc-receipt', ?, 'expense', ?, 'receipt.jpg', 'image/jpeg', 1024)`,
    [ctx.user.id, expenseId]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES ('recalc-ref', 'recalc-receipt', 'recalc-prov', 'files/receipt.jpg', 'active')`
  );
}

describe('the preview of a premium stored one month too high under UTC+13', () => {
  test('shows the stored and the recalculated premium, and each car share, side by side', async () => {
    const target = await savedBeforeTheFix();
    expect(premiumSum((await stored(target)).expenses)).toBe(70_000);
    const offers = await offered(target.policyId);
    expect(offers).toEqual([
      {
        termId: target.termId,
        revision: expect.any(String),
        storedPremium: 700,
        recalculatedPremium: 600,
        shares: evenShares(350, 300),
      },
    ]);
  });

  test('offers a UTC+14 term too', async () => {
    const target = await savedBeforeTheFix(KIRITIMATI);
    expect(await offered(target.policyId, KIRITIMATI)).toMatchObject([
      { termId: target.termId, storedPremium: 700, recalculatedPremium: 600 },
    ]);
  });

  test('writes nothing: no insert, update or delete of any insurance, expense or audit row', async () => {
    const target = await savedBeforeTheFix();
    const before = await stored(target);
    const trace = await traceRequest(() => preview(target.policyId, UTC_PLUS_13), false);
    expect(trace.status).toBe(200);
    const writes = [...trace.sql, ...trace.detachedSql].filter((text) => MUTATION.test(text));
    expect(writes.filter((text) => DOMAIN_ROWS.test(text))).toEqual([]);
    await offered(target.policyId);
    expect(await stored(target)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('refuses a missing or unknown time zone instead of falling back to UTC', async () => {
    const target = await savedWithItsZone();
    expect((await preview(target.policyId)).status).toBe(400);
    expect((await preview(target.policyId, 'Not/AZone')).status).toBe(400);
  });

  test('in a policy with an affected and a correct term, offers only the affected one', async () => {
    const affected = await savedBeforeTheFix();
    const correct = await renewedWithItsZone(affected.policyId);
    expect(premiumSum(await premiumRows(correct))).toBe(60_000);
    const offers = await offered(affected.policyId);
    expect(offers.map((offer) => offer.termId)).toEqual([affected.termId]);
  });
});

describe('a premium stored correctly', () => {
  test('is not offered under its own zone or under UTC', async () => {
    const target = await savedWithItsZone();
    expect(premiumSum((await stored(target)).expenses)).toBe(60_000);
    expect(await offered(target.policyId, UTC_PLUS_13)).toEqual([]);
    expect(await offered(target.policyId, 'UTC')).toEqual([]);
  });

  test('cannot be raised back to the inflated amount by a confirm call', async () => {
    const target = await savedWithItsZone();
    const before = await stored(target);
    const raised = { revision: 'any', storedPremium: 600, recalculatedPremium: 700 };
    for (const timeZone of ['UTC', UTC_PLUS_13]) {
      const res = await confirm(target, { ...raised, timeZone });
      expect(res.status, await res.text()).toBe(409);
    }
    expect((await confirm(target, raised)).status).toBe(400);
    expect((await confirm(target, { ...raised, timeZone: 'Not/AZone' })).status).toBe(400);
    expect(await stored(target)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('a term priced by its total is not offered', async () => {
    const target = await savedPolicy(
      { ...sixMonthTerm(UTC_PLUS_13), monthlyCost: undefined, totalCost: 700 },
      undefined
    );
    expect(await offered(target.policyId)).toEqual([]);
  });

  test('a term whose second car was handed over with its costs is not offered', async () => {
    for (const target of [await savedWithItsZone(), await savedBeforeTheFix()]) {
      const handedOver = cars[1] as string;
      await ctx.sql.run(
        'DELETE FROM insurance_term_vehicles WHERE term_id = ? AND vehicle_id = ?',
        [target.termId, handedOver]
      );
      await ctx.sql.run(
        `UPDATE expenses SET source_type = NULL, source_id = NULL
          WHERE source_type = 'insurance_term' AND source_id = ? AND vehicle_id = ?`,
        [target.termId, handedOver]
      );
      expect(await offered(target.policyId)).toEqual([]);
    }
  });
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
      const res = await confirm(target, confirmedBody(await offerFor(target)));
      const body = await json<DataEnvelope<PolicyBody>>(res);
      expect(res.status, JSON.stringify(body)).toBe(200);
      const after = await stored(target);
      expect(after.expenses.map((row) => row.expense_amount)).toEqual([30_000, 30_000]);
      expect(after.expenses.map((row) => row.group_total)).toEqual([60_000, 60_000]);
      expect(Number(after.term?.premium_total)).toBe(60_000);
      const expectedShares = byId.map((vehicleId) => ({ vehicleId, amount: 30_000 }));
      expect(after.shares).toEqual(expectedShares);
      const responseShares = (body.data.terms[0]?.vehicles ?? [])
        .map((car) => ({ vehicleId: car.vehicleId, amount: car.premiumAmount }))
        .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));
      expect(responseShares).toEqual(expectedShares.map((s) => ({ ...s, amount: 300 })));
      expect(await offered(target.policyId)).toEqual([]);
    });

    test('keeps the premium expenses, their receipt, description and tags', async () => {
      const target = await savedBeforeTheFix();
      const [first] = await premiumRows(target.termId);
      const expenseId = first?.id as string;
      await attachReceipt(expenseId);
      await appContext()
        .asyncDb.update(expenses)
        .set({ description: 'Paid at the branch', tags: ['insurance', 'pacific'] })
        .where(eq(expenses.id, expenseId));
      const before = await stored(target);
      const res = await confirm(target, confirmedBody(await offerFor(target)));
      expect(res.status, await res.text()).toBe(200);
      const after = await stored(target);
      expect(after.photos).toEqual(before.photos);
      expect(after.photos).toEqual([{ id: 'recalc-receipt', entity_id: expenseId }]);
      expect(await ctx.sql.all("SELECT id FROM photo_refs WHERE id = 'recalc-ref'")).toHaveLength(
        1
      );
      expect(after.expenses).toEqual(
        before.expenses.map((row) => ({ ...row, expense_amount: 30_000, group_total: 60_000 }))
      );
      expect(after.term).toMatchObject({
        start_date: before.term?.start_date,
        end_date: before.term?.end_date,
        monthly_cost: before.term?.monthly_cost,
        coverage_notes: before.term?.coverage_notes,
      });
    });

    test('a fixed-amount split is shown and saved in proportion', async () => {
      const target = await savedBeforeTheFix(UTC_PLUS_13, {
        splitConfig: {
          method: 'absolute',
          allocations: [
            { vehicleId: cars[0], amount: 500 },
            { vehicleId: cars[1], amount: 200 },
          ],
        },
      });
      const offer = await offerFor(target);
      expect(offer.shares).toEqual([
        { vehicleId: cars[0], storedPremium: 500, recalculatedPremium: 428.58 },
        { vehicleId: cars[1], storedPremium: 200, recalculatedPremium: 171.42 },
      ]);
      const res = await confirm(target, confirmedBody(offer));
      expect(res.status, await res.text()).toBe(200);
      const after = await premiumRows(target.termId);
      const amountOf = (car: string) => after.find((row) => row.vehicle_id === car)?.expense_amount;
      expect([amountOf(cars[0] as string), amountOf(cars[1] as string)]).toEqual([42_858, 17_142]);
      expect(after.map((row) => row.split_method)).toEqual(['absolute', 'absolute']);
      const edit = await ctx.authed(
        'PUT',
        `/api/v1/insurance/${target.policyId}/terms/${target.termId}`,
        { agentName: 'Mele', timeZone: UTC_PLUS_13 }
      );
      expect(edit.status, await edit.text()).toBe(200);
    });

    test('records one audit row naming the owner and the term', async () => {
      const target = await savedBeforeTheFix();
      await confirm(target, confirmedBody(await offerFor(target)));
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

    test('a value, zone or revision other than the one shown is refused and nothing changes', async () => {
      const target = await savedBeforeTheFix();
      const shown = confirmedBody(await offerFor(target));
      const before = await stored(target);
      for (const body of [
        { ...shown, recalculatedPremium: 650 },
        { ...shown, storedPremium: 690 },
        { ...shown, timeZone: 'UTC' },
        { ...shown, timeZone: KIRITIMATI },
        { ...shown, revision: 'not-the-preview' },
      ]) {
        const res = await confirm(target, body);
        expect(res.status, await res.text()).toBe(409);
      }
      expect(await stored(target)).toEqual(before);
      expect(await auditRows()).toEqual([]);
    });

    test('amounts with more digits than the currency has are refused, not rounded', async () => {
      const target = await savedBeforeTheFix();
      const shown = confirmedBody(await offerFor(target));
      const before = await stored(target);
      const res = await confirm(target, {
        ...shown,
        storedPremium: 700.001,
        recalculatedPremium: 600.001,
      });
      expect(res.status, await res.text()).toBe(400);
      expect(await stored(target)).toEqual(before);
      expect(await auditRows()).toEqual([]);
    });

    test('a term edited after the preview is refused and keeps the edit', async () => {
      const target = await savedBeforeTheFix();
      const shown = confirmedBody(await offerFor(target));
      const edit = await ctx.authed(
        'PUT',
        `/api/v1/insurance/${target.policyId}/terms/${target.termId}`,
        { vehicleCoverage: { vehicleIds: [cars[0]] } }
      );
      expect(edit.status, await edit.text()).toBe(200);
      const edited = await stored(target);
      expect(premiumSum(edited.expenses)).toBe(70_000);
      const res = await confirm(target, shown);
      expect(res.status, await res.text()).toBe(409);
      expect(await stored(target)).toEqual(edited);
      expect(await auditRows()).toEqual([]);
    });

    test('a term covering an archived car is read-only', async () => {
      const target = await savedBeforeTheFix();
      const shown = confirmedBody(await offerFor(target));
      await ctx.sql.run('UPDATE vehicles SET archived_at = 1700000000 WHERE id = ?', [cars[0]]);
      const before = await stored(target);
      const res = await confirm(target, shown);
      expect(res.status, await res.text()).toBe(400);
      expect(await stored(target)).toEqual(before);
      expect(await auditRows()).toEqual([]);
    });

    test('confirming twice repairs once', async () => {
      const target = await savedBeforeTheFix();
      const body = confirmedBody(await offerFor(target));
      expect((await confirm(target, body)).status).toBe(200);
      const repaired = await stored(target);
      expect((await confirm(target, body)).status).toBe(409);
      expect(await stored(target)).toEqual(repaired);
      expect(await auditRows()).toHaveLength(1);
    });

    test('leaves every other term of the policy as it was', async () => {
      const target = await savedBeforeTheFix();
      const sibling = {
        policyId: target.policyId,
        termId: await renewedWithItsZone(target.policyId),
      };
      await ctx.sql.run(
        `UPDATE insurance_terms SET coverage_notes = 'Glass included', coverage_description = NULL,
           first_due_date = 1767225600 WHERE id = ?`,
        [sibling.termId]
      );
      await ctx.sql.run(
        "DELETE FROM expenses WHERE source_type = 'insurance_term' AND source_id = ?",
        [sibling.termId]
      );
      const before = await stored(sibling);
      const res = await confirm(target, confirmedBody(await offerFor(target)));
      expect(res.status, await res.text()).toBe(200);
      const after = await stored(sibling);
      expect({ ...after, policy: null }).toEqual({ ...before, policy: null });
    });

    test.if(forced || !ON_POSTGRES)(
      'premium rows gone by the time of the write are a conflict and are not recreated',
      async () => {
        const target = await savedBeforeTheFix();
        const shown = confirmedBody(await offerFor(target));
        const before = await stored(target);
        const reprice = repos().insurancePolicies.repriceTermPremium.bind(
          repos().insurancePolicies
        );
        const raced = spyOn(repos().insurancePolicies, 'repriceTermPremium').mockImplementation(
          async (...args) => {
            await appContext()
              .asyncDb.delete(expenses)
              .where(
                and(eq(expenses.sourceType, 'insurance_term'), eq(expenses.sourceId, target.termId))
              );
            return reprice(...args);
          }
        );
        try {
          const res = await confirm(target, shown);
          expect(res.status, await res.text()).toBe(409);
          expect(raced).toHaveBeenCalledTimes(1);
        } finally {
          raced.mockRestore();
        }
        expect(await stored(target)).toEqual(before);
        expect(await auditRows()).toEqual([]);
      }
    );

    test.if(forced || !ON_POSTGRES)(
      'a failed audit insert leaves the premium and the shares as they were',
      async () => {
        const target = await savedBeforeTheFix();
        const shown = confirmedBody(await offerFor(target));
        const before = await stored(target);
        const refused = spyOn(auditLog, 'recordAudit').mockRejectedValue(new Error('audit down'));
        try {
          const res = await confirm(target, shown);
          expect(res.status).toBe(500);
          expect(refused).toHaveBeenCalledTimes(1);
        } finally {
          refused.mockRestore();
        }
        expect(await stored(target)).toEqual(before);
        expect(await auditRows()).toEqual([]);
      }
    );
  });
}

describe('only someone who can edit the policy can confirm', () => {
  test('a co-owner of a covered car can neither preview nor confirm', async () => {
    const target = await savedBeforeTheFix();
    const shown = confirmedBody(await offerFor(target));
    const before = await stored(target);
    const member = await createInvitee(ctx, 'recalc-member');
    await member.acceptShare(cars[0] as string, 'co_owner');
    const read = await member.request(
      'GET',
      `/api/v1/insurance/${target.policyId}/premium-recalculations?timeZone=${UTC_PLUS_13}`
    );
    expect(read.status).toBe(404);
    const write = await member.request('POST', confirmPath(target), shown);
    expect(write.status).toBe(404);
    expect(await stored(target)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('another account can neither preview nor confirm', async () => {
    const target = await savedBeforeTheFix();
    const shown = confirmedBody(await offerFor(target));
    const before = await stored(target);
    const stranger = await createInvitee(ctx, 'recalc-stranger');
    const read = await stranger.request(
      'GET',
      `/api/v1/insurance/${target.policyId}/premium-recalculations?timeZone=${UTC_PLUS_13}`
    );
    expect([403, 404]).toContain(read.status);
    const write = await stranger.request('POST', confirmPath(target), shown);
    expect([403, 404]).toContain(write.status);
    expect(await stored(target)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('a term of another policy is a 404', async () => {
    const target = await savedBeforeTheFix();
    const other = await savedBeforeTheFix();
    const shown = confirmedBody(await offerFor(target));
    const res = await confirm({ policyId: other.policyId, termId: target.termId }, shown);
    expect(res.status).toBe(404);
    expect(await auditRows()).toEqual([]);
  });
});

describe.if(ON_POSTGRES)('on the one-statement path', () => {
  test('premium rows missing from the write roll the whole statement back, audit row included', async () => {
    const target = await savedBeforeTheFix();
    const loaded = await readPolicies({ policyId: target.policyId });
    const policy = loaded.policies[0];
    const term = policy?.terms.find((t) => t.id === target.termId);
    const repair = term && premiumRepair(term, UTC_PLUS_13);
    expect(repair).toBeTruthy();
    if (!policy || !repair) return;
    const plan = planPremiumRepair(policy, repair, ctx.user.id, new Date());
    await ctx.sql.run(
      "DELETE FROM expenses WHERE source_type = 'insurance_term' AND source_id = ? AND vehicle_id = ?",
      [target.termId, cars[1]]
    );
    const before = await stored(target);
    const written = await applyPlan(
      plan,
      { userId: ctx.user.id, policyId: target.policyId },
      loaded.items
    );
    expect(written).toBeNull();
    expect(await stored(target)).toEqual(before);
    expect(await auditRows()).toEqual([]);
  });

  test('the repair and its audit row are one statement, no more round trips than a term edit', async () => {
    const target = await savedBeforeTheFix();
    const shown = confirmedBody(await offerFor(target));
    const trace = await traceRequest(() => confirm(target, shown), false);
    expect(trace.status).toBe(200);
    const writes = trace.sql.filter((text) => /insert into "audit_events"/i.test(text));
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatch(/update "expenses"/i);
    expect(writes[0]).not.toMatch(/delete from "expenses"/i);
    const edit = await traceRequest(
      () =>
        ctx.authed('PUT', `/api/v1/insurance/${target.policyId}/terms/${target.termId}`, {
          monthlyCost: 90,
          timeZone: UTC_PLUS_13,
        }),
      false
    );
    expect(edit.status).toBe(200);
    expect(trace.roundTrips).toBeLessThanOrEqual(edit.roundTrips);
  });
});
