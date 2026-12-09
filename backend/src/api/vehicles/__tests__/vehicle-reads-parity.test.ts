import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { expenses, vehicleShares, vehicles } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import * as auth from '../../../middleware/auth';
import * as grants from '../../../permissions/grants';
import * as routeGuard from '../../../permissions/route-guard';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { AnalyticsInsightsRepository } from '../../analytics/insights';

let ctx: TestApp;
let financedCar: string;
let plainCar: string;
let viewer: Invitee;
let editor: Invitee;
let hidden: Invitee;
let coOwner: Invitee;
let pending: Invitee;
const RANGE = 'startDate=1704067200&endDate=1735689600';

async function addFinancing(vehicleId: string): Promise<string> {
  const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${vehicleId}/financing`, {
    financingType: 'loan',
    provider: 'Credit Union',
    originalAmount: 20000,
    apr: 5,
    termMonths: 60,
    startDate: '2024-01-01',
    paymentAmount: 380,
    paymentFrequency: 'monthly',
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

beforeEach(async () => {
  ctx = await createTestApp();
  plainCar = await seedVehicle(ctx, { nickname: 'plain' });
  financedCar = await seedVehicle(ctx, { nickname: 'financed' });
  const financingId = await addFinancing(financedCar);
  for (const [i, day] of ['2024-02-01', '2024-03-01', '2024-03-01'].entries()) {
    await appContext()
      .asyncDb.insert(expenses)
      .values({
        id: `payment-${i}`,
        vehicleId: financedCar,
        userId: ctx.user.id,
        category: 'financial',
        date: new Date(`${day}T12:00:00Z`),
        expenseAmount: 38000,
        sourceType: 'financing',
        sourceId: financingId,
      });
  }
  for (const [vehicleId, start] of [
    [financedCar, 1000],
    [plainCar, 5000],
  ] as const) {
    const trip = await ctx.authed('POST', '/api/v1/trips', {
      vehicleId,
      startOdometer: start,
      endOdometer: start + 100,
      purpose: 'business',
      tripDate: '2024-06-20T13:30:00.000Z',
    });
    expect(trip.status).toBe(201);
  }
  for (const [day, mileage] of [
    ['2024-07-01', 5200],
    ['2024-08-01', 5500],
  ] as const) {
    const fill = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId: plainCar,
      category: 'fuel',
      expenseAmount: 45,
      date: `${day}T12:00:00.000Z`,
      mileage,
      volume: 10,
      fuelType: 'regular',
    });
    expect(fill.status).toBe(201);
  }
  const reminder = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Registration',
    type: 'notification',
    frequency: 'monthly',
    startDate: '2024-06-01T00:00:00.000Z',
    vehicleIds: [plainCar, financedCar],
  });
  expect(reminder.status).toBe(201);
  await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
  viewer = await createInvitee(ctx, 'reads-viewer');
  editor = await createInvitee(ctx, 'reads-editor');
  await viewer.acceptShare(financedCar, 'viewer');
  await editor.acceptShare(financedCar, 'editor');
  await editor.acceptShare(plainCar, 'viewer');
  hidden = await createInvitee(ctx, 'reads-hidden');
  await hidden.acceptShare(financedCar, 'viewer');
  const [share] = await appContext()
    .asyncDb.select({ id: vehicleShares.id })
    .from(vehicleShares)
    .where(eq(vehicleShares.sharedWithId, hidden.id));
  const hide = await ctx.authed('PUT', `/api/v1/shares/${share?.id}/financials`, { show: false });
  expect(hide.status).toBe(200);
  coOwner = await createInvitee(ctx, 'reads-co-owner');
  await coOwner.acceptShare(plainCar, 'co_owner');
  pending = await createInvitee(ctx, 'reads-pending');
  const invite = await ctx.authed('POST', '/api/v1/shares', {
    vehicleId: financedCar,
    email: pending.email,
    level: 'viewer',
  });
  expect(invite.status).toBe(201);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function body(request: RequestFn, path: string) {
  const res = await request('GET', path);
  return { status: res.status, body: await res.json() };
}

async function slowPath<T>(run: () => Promise<T>): Promise<T> {
  const spies = [
    spyOn(grants, 'carAtCheck').mockReturnValue(undefined),
    spyOn(grants, 'readableCarsAtCheck').mockReturnValue(undefined),
    spyOn(grants, 'memberCarsAtCheck').mockReturnValue(undefined),
    spyOn(auth, 'preferencesAtCheck').mockReturnValue(undefined),
  ];
  try {
    return await run();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe('vehicle page and list reads', () => {
  test('answer exactly as the per-part reads do, for every kind of member', async () => {
    const callers: [string, RequestFn][] = [
      ['owner', ctx.authed],
      ['viewer', viewer.request],
      ['editor', editor.request],
      ['viewer without financials', hidden.request],
      ['co-owner', coOwner.request],
      ['pending invitee', pending.request],
    ];
    const paths = [
      '/api/v1/vehicles',
      '/api/v1/vehicles?include=shared',
      `/api/v1/vehicles/${financedCar}`,
      `/api/v1/vehicles/${plainCar}`,
      '/api/v1/vehicles/no-such-car',
      '/api/v1/expenses',
      `/api/v1/expenses?vehicleId=${financedCar}`,
      `/api/v1/expenses?vehicleId=${financedCar}&limit=1&offset=1`,
      `/api/v1/expenses?vehicleId=${financedCar}&offset=500`,
      '/api/v1/expenses/summary',
      `/api/v1/expenses/summary?vehicleId=${financedCar}&period=1y`,
      '/api/v1/trips',
      `/api/v1/trips?vehicleId=${financedCar}&offset=500`,
      '/api/v1/trips/summary',
      '/api/v1/settings',
      `/api/v1/vehicles/${plainCar}/stats`,
      `/api/v1/vehicles/${financedCar}/stats?period=all`,
      '/api/v1/reminders',
      `/api/v1/reminders?vehicleId=${plainCar}`,
      `/api/v1/reminders?vehicleId=${financedCar}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}&vehicleId=${plainCar}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}&vehicleId=${financedCar}`,
    ];
    for (const [who, request] of callers) {
      for (const path of paths) {
        const fast = await body(request, path);
        const slow = await slowPath(() => body(request, path));
        expect({ who, path, ...fast }).toEqual({ who, path, ...slow });
      }
    }
  });

  test('answer the same when the session check is not deferred', async () => {
    const paths = [
      '/api/v1/vehicles',
      '/api/v1/vehicles?include=shared',
      `/api/v1/vehicles/${financedCar}`,
      `/api/v1/expenses?vehicleId=${financedCar}`,
      '/api/v1/expenses/summary',
      '/api/v1/trips',
      '/api/v1/settings',
      `/api/v1/vehicles/${financedCar}/stats`,
      `/api/v1/reminders?vehicleId=${financedCar}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}&vehicleId=${plainCar}`,
    ];
    for (const [who, request] of [
      ['owner', ctx.authed],
      ['editor', editor.request],
    ] as [string, RequestFn][]) {
      for (const path of paths) {
        const deferred = await body(request, path);
        const eager = spyOn(routeGuard, 'defersSession').mockReturnValue(false);
        try {
          const notDeferred = await body(request, path);
          expect({ who, path, ...notDeferred }).toEqual({ who, path, ...deferred });
        } finally {
          eager.mockRestore();
        }
      }
    }
  });

  test('export, insights and an archived car answer exactly as the per-part reads do', async () => {
    const archivedCar = await seedVehicle(ctx, { nickname: 'archived' });
    for (const [vehicleId, day, amount, mileage] of [
      [plainCar, '2024-09-01', 60, 5800],
      [archivedCar, '2024-09-15', 80, 1000],
    ] as const) {
      const fill = await ctx.authed('POST', '/api/v1/expenses', {
        vehicleId,
        category: 'fuel',
        expenseAmount: amount,
        date: `${day}T12:00:00.000Z`,
        mileage,
        volume: 12,
        fuelType: 'regular',
        description: `fill ${day}`,
      });
      expect(fill.status).toBe(201);
    }
    const archive = await ctx.authed('PUT', `/api/v1/vehicles/${archivedCar}/archive`, {});
    expect(archive.status).toBe(200);
    const window = 'start=1704067200&end=1735689600';
    const paths = [
      '/api/v1/expenses/export',
      `/api/v1/expenses/export?vehicleId=${plainCar}`,
      `/api/v1/expenses/export?vehicleId=${financedCar}`,
      `/api/v1/expenses/export?vehicleId=${archivedCar}`,
      `/api/v1/analytics/insights?${window}`,
      `/api/v1/analytics/insights?${window}&timeZone=America/New_York`,
      `/api/v1/analytics/insights?${window}&vehicleIds=${plainCar},${financedCar}`,
      `/api/v1/analytics/insights?${window}&vehicleIds=${archivedCar}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}`,
      `/api/v1/analytics/fuel-advanced?${RANGE}&vehicleId=${archivedCar}`,
    ];
    const read = async (request: RequestFn, path: string) => {
      const res = await request('GET', path);
      return { status: res.status, body: await res.text() };
    };
    const unfolded = () =>
      spyOn(
        AnalyticsInsightsRepository.prototype as unknown as { monthsOf: () => null },
        'monthsOf'
      ).mockReturnValue(null);
    for (const [who, request] of [
      ['owner', ctx.authed],
      ['editor', editor.request],
      ['co-owner', coOwner.request],
    ] as [string, RequestFn][]) {
      for (const path of paths) {
        const fast = await read(request, path);
        const spy = unfolded();
        try {
          const slow = await slowPath(() => read(request, path));
          expect({ who, path, ...fast }).toEqual({ who, path, ...slow });
        } finally {
          spy.mockRestore();
        }
      }
    }
    const insights = await read(ctx.authed, `/api/v1/analytics/insights?${window}`);
    expect(insights.body).toContain('The largest expense was “fill 2024-09-01”');
  });

  test('cars created in the same second keep their insertion order', async () => {
    const createdAt = new Date('2025-01-01T00:00:00Z');
    for (const [id, nickname] of [
      ['zz-tied-first', 'first'],
      ['aa-tied-second', 'second'],
    ]) {
      await appContext().asyncDb.insert(vehicles).values({
        id,
        userId: ctx.user.id,
        make: 'Make',
        model: 'Model',
        year: 2020,
        nickname,
        createdAt,
      });
    }
    const order = (list: unknown) =>
      (list as { data: { id: string }[] }).data
        .map((v) => v.id)
        .filter((id) => id.includes('-tied-'));
    const expected =
      ACTIVE_DIALECT === 'sqlite'
        ? ['zz-tied-first', 'aa-tied-second']
        : ['aa-tied-second', 'zz-tied-first'];
    const fast = await body(ctx.authed, '/api/v1/vehicles');
    const slow = await slowPath(() => body(ctx.authed, '/api/v1/vehicles'));
    expect(order(fast.body)).toEqual(expected);
    expect(order(slow.body)).toEqual(expected);
  });

  test('a page past the end still reports the total', async () => {
    const res = await ctx.authed('GET', `/api/v1/expenses?vehicleId=${financedCar}&offset=500`);
    const page = (await res.json()) as { data: unknown[]; pagination: { totalCount: number } };
    expect(res.status).toBe(200);
    expect(page.data).toEqual([]);
    expect(page.pagination.totalCount).toBe(3);
  });

  test('the dashboard reads each take two statements or fewer', async () => {
    const paths = [
      '/api/v1/vehicles',
      `/api/v1/vehicles/${financedCar}`,
      '/api/v1/expenses',
      '/api/v1/trips',
      '/api/v1/settings',
    ];
    for (const path of paths) {
      await ctx.authed('GET', path);
      const { result, live } = await traceStatements(() => ctx.authed('GET', path));
      expect(result.status).toBe(200);
      expect({ path, ok: live.sent.length <= 2 }).toEqual({ path, ok: true });
    }
  });
});
