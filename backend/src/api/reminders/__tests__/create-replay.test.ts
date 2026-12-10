import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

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

  test('reminders without a client id are each saved', async () => {
    const vehicleId = await seedVehicle(ctx);
    await post(reminder([vehicleId]));
    await post(reminder([vehicleId]));
    expect(await count()).toBe(2);
  });
});
