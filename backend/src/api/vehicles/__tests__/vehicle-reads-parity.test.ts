import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { expenses } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import * as grants from '../../../permissions/grants';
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

let ctx: TestApp;
let financedCar: string;
let plainCar: string;
let viewer: Invitee;
let editor: Invitee;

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
  await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
  viewer = await createInvitee(ctx, 'reads-viewer');
  editor = await createInvitee(ctx, 'reads-editor');
  await viewer.acceptShare(financedCar, 'viewer');
  await editor.acceptShare(financedCar, 'editor');
  await editor.acceptShare(plainCar, 'viewer');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function body(request: RequestFn, path: string) {
  const res = await request('GET', path);
  return { status: res.status, body: await res.json() };
}

async function slowPath<T>(run: () => Promise<T>): Promise<T> {
  const single = spyOn(grants, 'carAtCheck').mockReturnValue(undefined);
  const list = spyOn(grants, 'readableCarsAtCheck').mockReturnValue(undefined);
  try {
    return await run();
  } finally {
    single.mockRestore();
    list.mockRestore();
  }
}

describe('vehicle page and list reads', () => {
  test('answer exactly as the per-part reads do, for owner, viewer and editor', async () => {
    const callers: [string, RequestFn][] = [
      ['owner', ctx.authed],
      ['viewer', viewer.request],
      ['editor', editor.request],
    ];
    const paths = [
      '/api/v1/vehicles',
      '/api/v1/vehicles?include=shared',
      `/api/v1/vehicles/${financedCar}`,
      `/api/v1/vehicles/${plainCar}`,
      '/api/v1/vehicles/no-such-car',
    ];
    for (const [who, request] of callers) {
      for (const path of paths) {
        const fast = await body(request, path);
        const slow = await slowPath(() => body(request, path));
        expect({ who, path, ...fast }).toEqual({ who, path, ...slow });
      }
    }
  });

  test('the owner list and a car page each take two statements', async () => {
    for (const path of ['/api/v1/vehicles', `/api/v1/vehicles/${financedCar}`]) {
      await ctx.authed('GET', path);
      const { result, live } = await traceStatements(() => ctx.authed('GET', path));
      expect(result.status).toBe(200);
      expect({ path, statements: live.sent.length }).toEqual({ path, statements: 2 });
    }
  });
});
