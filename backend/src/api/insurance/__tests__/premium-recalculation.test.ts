import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import { zonedMidnight } from '../../../utils/time-zone';

const HOUR_MS = 3_600_000;
const UTC_PLUS_13 = 'Etc/GMT-13';
const TONGATAPU = 'Pacific/Tongatapu';
const KIRITIMATI = 'Pacific/Kiritimati';
const PAGO_PAGO = 'Pacific/Pago_Pago';
const SIX_MONTHS = { start: '2025-10-01', end: '2026-04-01' };
const MID_MONTH_SIX_MONTHS = { start: '2025-10-15', end: '2026-04-15' };
const SEPTEMBER_TO_MARCH = { start: '2025-09-30', end: '2026-03-31' };
const MUTATION = /\b(insert into|delete from)\b|\bupdate "/i;

interface PremiumCheck {
  stored: number;
  recalculated: number;
  offer: boolean;
}

interface PolicyBody {
  id: string;
  terms: Array<{ id: string; premiumShares: Array<{ vehicleId: string; amount: number }> }>;
}

interface Target {
  policyId: string;
  termId: string;
}

type Row = Record<string, unknown>;

let ctx: TestApp;
let cars: string[];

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

function monthlyTerm(zone: string, dates = SIX_MONTHS, extra: Row = {}): Row {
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

const savedBeforeTheFix = (zone = UTC_PLUS_13, dates = SIX_MONTHS) =>
  savedPolicy(monthlyTerm(zone, dates), undefined);
const savedWithItsZone = (zone = UTC_PLUS_13, dates = SIX_MONTHS) =>
  savedPolicy(monthlyTerm(zone, dates), zone);

function checkPath(target: Target, timeZone?: string): string {
  const query = timeZone === undefined ? '' : `?timeZone=${encodeURIComponent(timeZone)}`;
  return `/api/v1/insurance/${target.policyId}/terms/${target.termId}/premium-check${query}`;
}

async function checked(target: Target, timeZone = UTC_PLUS_13): Promise<PremiumCheck> {
  const res = await ctx.authed('GET', checkPath(target, timeZone));
  const body = await json<DataEnvelope<PremiumCheck>>(res);
  expect(res.status, JSON.stringify(body)).toBe(200);
  return body.data;
}

async function storedRows(target: Target) {
  return {
    term: await ctx.sql.get('SELECT * FROM insurance_terms WHERE id = ?', [target.termId]),
    policy: await ctx.sql.get('SELECT * FROM insurance_policies WHERE id = ?', [target.policyId]),
    cars: await ctx.sql.all(
      'SELECT * FROM insurance_term_vehicles WHERE term_id = ? ORDER BY vehicle_id',
      [target.termId]
    ),
    expenses: await ctx.sql.all(
      "SELECT * FROM expenses WHERE source_type = 'insurance_term' AND source_id = ? ORDER BY vehicle_id",
      [target.termId]
    ),
    audit: await ctx.sql.all('SELECT * FROM audit_events ORDER BY id'),
  };
}

describe('a premium stored one month too high under UTC+13 or UTC+14', () => {
  test('an inflated UTC+13 term is offered with the stored and the recalculated premium', async () => {
    const target = await savedBeforeTheFix();
    expect(await checked(target)).toEqual({ stored: 700, recalculated: 600, offer: true });
    expect(await checked(target, TONGATAPU)).toEqual({
      stored: 700,
      recalculated: 600,
      offer: true,
    });
  });

  test('an inflated UTC+14 term is offered too', async () => {
    const target = await savedBeforeTheFix(KIRITIMATI);
    expect(await checked(target, KIRITIMATI)).toEqual({
      stored: 700,
      recalculated: 600,
      offer: true,
    });
  });

  test('an inflated UTC+13 term opened from UTC+14 is offered', async () => {
    const target = await savedBeforeTheFix();
    expect(await checked(target, KIRITIMATI)).toEqual({
      stored: 700,
      recalculated: 600,
      offer: true,
    });
  });

  test('writes nothing, the first time a term is checked', async () => {
    const target = await savedBeforeTheFix();
    const before = await storedRows(target);
    const trace = await traceRequest(
      () => ctx.authed('GET', checkPath(target, UTC_PLUS_13)),
      false
    );
    expect(trace.status).toBe(200);
    expect([...trace.sql, ...trace.detachedSql].filter((text) => MUTATION.test(text))).toEqual([]);
    expect(await storedRows(target)).toEqual(before);
  });

  test('saving the recalculated premium through the term edit repairs it and clears the offer', async () => {
    const target = await savedBeforeTheFix();
    const res = await ctx.authed(
      'PUT',
      `/api/v1/insurance/${target.policyId}/terms/${target.termId}`,
      {
        totalCost: 600,
        splitConfig: { method: 'even', vehicleIds: cars },
        timeZone: UTC_PLUS_13,
      }
    );
    const body = await json<DataEnvelope<PolicyBody>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    const shares = body.data.terms.find((t) => t.id === target.termId)?.premiumShares ?? [];
    expect(shares.map((share) => share.amount)).toEqual([300, 300]);
    expect(await checked(target)).toEqual({ stored: 600, recalculated: 600, offer: false });
  });

  test('refuses a missing or unknown time zone instead of falling back to UTC', async () => {
    const target = await savedBeforeTheFix();
    expect((await ctx.authed('GET', checkPath(target))).status).toBe(400);
    expect((await ctx.authed('GET', checkPath(target, 'Not/AZone'))).status).toBe(400);
  });
});

describe('a premium that is not offered', () => {
  test('a correct term saved with its zone', async () => {
    const target = await savedWithItsZone();
    expect(await checked(target)).toEqual({ stored: 600, recalculated: 600, offer: false });
  });

  test('a recalculated premium equal to the stored one', async () => {
    const target = await savedBeforeTheFix(UTC_PLUS_13, MID_MONTH_SIX_MONTHS);
    expect(await checked(target, UTC_PLUS_13)).toEqual({
      stored: 600,
      recalculated: 600,
      offer: false,
    });
  });

  test('a recalculated premium above the stored one', async () => {
    const target = await savedWithItsZone();
    expect(await checked(target, 'UTC')).toEqual({ stored: 600, recalculated: 700, offer: false });
  });

  test('a term covering an archived car', async () => {
    const target = await savedBeforeTheFix();
    await ctx.sql.run('UPDATE vehicles SET archived_at = 1700000000 WHERE id = ?', [cars[1]]);
    expect(await checked(target)).toEqual({ stored: 700, recalculated: 600, offer: false });
  });

  test('a term covering a car the owner no longer has', async () => {
    const target = await savedBeforeTheFix();
    const other = await createInvitee(ctx, 'premium-check-other');
    await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [other.id, cars[1]]);
    expect((await checked(target)).offer).toBe(false);
  });

  test('a term priced by its total', async () => {
    const target = await savedPolicy(
      { ...monthlyTerm(UTC_PLUS_13), monthlyCost: undefined, totalCost: 700 },
      undefined
    );
    expect(await checked(target)).toEqual({ stored: 700, recalculated: 700, offer: false });
  });
});

describe('the stored dates carry no zone, so the check reads them in the zone it is asked from', () => {
  test('a term saved from Pago Pago reads like the inflated Tonga term from Tonga, and as correct from Pago Pago', async () => {
    const pagoPago = await savedWithItsZone(PAGO_PAGO, SEPTEMBER_TO_MARCH);
    const tonga = await savedBeforeTheFix(TONGATAPU);
    const rowDates = 'SELECT start_date, end_date FROM insurance_terms WHERE id = ?';
    expect(await ctx.sql.get(rowDates, [pagoPago.termId])).toEqual(
      await ctx.sql.get(rowDates, [tonga.termId])
    );
    expect(await checked(pagoPago, PAGO_PAGO)).toEqual({
      stored: 700,
      recalculated: 700,
      offer: false,
    });
    expect(await checked(pagoPago, TONGATAPU)).toEqual(await checked(tonga, TONGATAPU));
  });
});

describe('only the owner can check', () => {
  test('a co-owner of a covered car gets 404', async () => {
    const target = await savedBeforeTheFix();
    const member = await createInvitee(ctx, 'premium-check-member');
    await member.acceptShare(cars[0] as string, 'co_owner');
    expect((await member.request('GET', checkPath(target, UTC_PLUS_13))).status).toBe(404);
  });

  test('another account is refused', async () => {
    const target = await savedBeforeTheFix();
    const stranger = await createInvitee(ctx, 'premium-check-stranger');
    const res = await stranger.request('GET', checkPath(target, UTC_PLUS_13));
    expect([403, 404]).toContain(res.status);
  });

  test('a term of another policy is a 404', async () => {
    const target = await savedBeforeTheFix();
    const other = await savedBeforeTheFix();
    const res = await ctx.authed(
      'GET',
      checkPath({ policyId: other.policyId, termId: target.termId }, UTC_PLUS_13)
    );
    expect(res.status).toBe(404);
  });
});
