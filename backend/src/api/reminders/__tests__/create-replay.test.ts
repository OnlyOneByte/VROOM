import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { logger } from '../../../utils/logger';

const financial = {
  type: 'expense',
  actionMode: 'automatic',
  expenseCategory: 'financial',
  expenseAmount: 120,
};

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const reminder = (vehicleIds: string[], clientId?: string) => ({
  name: 'Registration',
  type: 'notification',
  frequency: 'monthly',
  startDate: '2024-01-01T00:00:00.000Z',
  vehicleIds,
  ...(clientId && { clientId }),
});

async function post(body: object) {
  const res = await ctx.authed('POST', '/api/v1/reminders', body);
  return {
    status: res.status,
    body: await json<DataEnvelope<{ reminder: { id: string }; vehicleIds: string[] }>>(res),
  };
}

async function count(): Promise<number> {
  const row = (await ctx.sql.get('SELECT count(*) AS n FROM reminders')) as { n: number };
  return Number(row.n);
}

describe('reminder POST with a client id', () => {
  test('sending the same reminder twice saves it once and returns the first copy', async () => {
    const vehicleId = await seedVehicle(ctx);
    const first = await post(reminder([vehicleId], 'phone-1'));
    const again = await post(reminder([vehicleId], 'phone-1'));

    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.data.reminder.id).toBe(first.body.data.reminder.id);
    expect(again.body.data.vehicleIds).toEqual([vehicleId]);
    expect(await count()).toBe(1);
  });

  test('two identical sends at the same time save one reminder and both get it back', async () => {
    const vehicleId = await seedVehicle(ctx);
    const [a, b] = await Promise.all([
      post(reminder([vehicleId], 'phone-1')),
      post(reminder([vehicleId], 'phone-1')),
    ]);

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.data.reminder.id).toBe(a.body.data.reminder.id);
    expect(await count()).toBe(1);
  });

  test('a client id already used for other cars is refused', async () => {
    const vehicleId = await seedVehicle(ctx);
    const otherId = await seedVehicle(ctx, { make: 'Honda' });
    await post(reminder([vehicleId], 'phone-1'));

    const reused = await post(reminder([otherId], 'phone-1'));
    expect(reused.status).toBe(409);
    expect(await count()).toBe(1);
  });

  test('a client id already used by someone else on the same car is refused', async () => {
    const vehicleId = await seedVehicle(ctx);
    const member = await createInvitee(ctx, 'replay-member');
    await member.acceptShare(vehicleId, 'editor');
    await post(reminder([vehicleId], 'phone-1'));

    const reused = await member.request(
      'POST',
      '/api/v1/reminders',
      reminder([vehicleId], 'phone-1')
    );
    expect(reused.status).toBe(409);
    expect(await count()).toBe(1);
  });

  test('a resend is checked against the saved reminder, not the resent body', async () => {
    const vehicleId = await seedVehicle(ctx);
    const member = await createInvitee(ctx, 'replay-member');
    await member.acceptShare(vehicleId, 'editor');
    const first = await member.request(
      'POST',
      '/api/v1/reminders',
      reminder([vehicleId], 'phone-1')
    );
    const id = (await json<DataEnvelope<{ reminder: { id: string } }>>(first)).data.reminder.id;
    const restricted = await member.request('POST', '/api/v1/reminders', {
      ...reminder([vehicleId]),
      ...financial,
    });
    expect(restricted.status).toBe(404);
    const edited = await ctx.authed('PUT', `/api/v1/reminders/${id}`, financial);
    expect(edited.status).toBe(200);

    const again = await member.request(
      'POST',
      '/api/v1/reminders',
      reminder([vehicleId], 'phone-1')
    );
    expect(again.status).toBe(404);
    expect(JSON.stringify(await json(again))).not.toContain('120');
    expect(await count()).toBe(1);
  });

  test('a resend the caller may no longer see is 404, even with other cars', async () => {
    const vehicleId = await seedVehicle(ctx);
    const otherId = await seedVehicle(ctx, { make: 'Honda' });
    const member = await createInvitee(ctx, 'replay-member');
    await member.acceptShare(vehicleId, 'editor');
    await member.acceptShare(otherId, 'editor');
    const first = await member.request(
      'POST',
      '/api/v1/reminders',
      reminder([vehicleId], 'phone-1')
    );
    const id = (await json<DataEnvelope<{ reminder: { id: string } }>>(first)).data.reminder.id;
    expect((await ctx.authed('PUT', `/api/v1/reminders/${id}`, financial)).status).toBe(200);

    const again = await member.request('POST', '/api/v1/reminders', reminder([otherId], 'phone-1'));
    expect(again.status).toBe(404);
  });

  test("a member's resend returns the same reminder as the first send", async () => {
    const vehicleId = await seedVehicle(ctx);
    const member = await createInvitee(ctx, 'replay-member');
    await member.acceptShare(vehicleId, 'editor');
    const body = {
      ...reminder([vehicleId], 'phone-1'),
      ...financial,
      expenseCategory: 'maintenance',
      expenseAmount: 42.5,
    };
    const send = async () =>
      json<DataEnvelope<{ reminder: Record<string, unknown>; vehicleIds: string[] }>>(
        await member.request('POST', '/api/v1/reminders', body)
      );
    const first = await send();
    const again = await send();

    expect(again.data).toEqual(first.data);
    expect(again.data.reminder.userId).toBeUndefined();
    expect(again.data.reminder.expenseAmount).toBe(42.5);
  });

  test('a resend is shown at the currency in use when it is answered', async () => {
    const vehicleId = await seedVehicle(ctx);
    const body = { ...reminder([vehicleId], 'phone-1'), ...financial, expenseAmount: 1200 };
    const first = await post(body);
    const findReplay = repos().reminders.findReplay.bind(repos().reminders);
    const switchCurrency = spyOn(repos().reminders, 'findReplay').mockImplementation(
      async (...args) => {
        await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
        return findReplay(...args);
      }
    );
    try {
      const again = await ctx.authed('POST', '/api/v1/reminders', body);
      const shown = await json<DataEnvelope<{ reminder: { expenseAmount: number } }>>(again);
      const list = await ctx.authed('GET', '/api/v1/reminders');
      const [stored] = (await json<DataEnvelope<{ reminder: { expenseAmount: number } }[]>>(list))
        .data;
      expect(again.status).toBe(201);
      expect(first.body.data.reminder.id).toBeTruthy();
      expect(shown.data.reminder.expenseAmount).toBe(stored?.reminder.expenseAmount as number);
    } finally {
      switchCurrency.mockRestore();
    }
  });

  test('a resend is not logged as an error', async () => {
    const vehicleId = await seedVehicle(ctx);
    await post(reminder([vehicleId], 'phone-1'));
    const errors = spyOn(logger, 'error');
    try {
      expect((await post(reminder([vehicleId], 'phone-1'))).status).toBe(201);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  test('reminders without a client id are each saved', async () => {
    const vehicleId = await seedVehicle(ctx);
    await post(reminder([vehicleId]));
    await post(reminder([vehicleId]));
    expect(await count()).toBe(2);
  });
});
