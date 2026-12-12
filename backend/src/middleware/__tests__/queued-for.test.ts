import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { DEFERRED_SESSION_ROUTES } from '../../permissions/route-guard';
import {
  createTestApp,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../test-helpers/http-client';
import { seedVehicle } from '../../test-helpers/seed';
import { QUEUED_FOR_HEADER } from '../auth';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const vehicle = { make: 'Honda', model: 'Civic', year: 2020 };
const reminder = (vehicleIds: string[]) => ({
  name: 'Registration',
  type: 'notification',
  frequency: 'monthly',
  startDate: '2024-01-01T00:00:00.000Z',
  vehicleIds,
});

function send(
  path: string,
  body: object,
  queuedFor?: string,
  cookie: string | null = ctx.cookie,
  method = 'POST'
) {
  return ctx.app.request(path, {
    method,
    headers: {
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'application/json',
      ...(cookie && { Cookie: cookie }),
      ...(queuedFor !== undefined && { [QUEUED_FOR_HEADER]: queuedFor }),
    },
    body: JSON.stringify(body),
  });
}

const renamed = { name: 'Insurance' };

async function createReminder(vehicleId: string): Promise<string> {
  const res = await send('/api/v1/reminders', reminder([vehicleId]));
  return (await json<{ data: { reminder: { id: string } } }>(res)).data.reminder.id;
}

async function reminderName(id: string): Promise<string> {
  const row = (await ctx.sql.get(`SELECT name FROM reminders WHERE id = '${id}'`)) as {
    name: string;
  };
  return row.name;
}

async function count(table: string): Promise<number> {
  const row = (await ctx.sql.get(`SELECT count(*) AS n FROM ${table}`)) as { n: number };
  return Number(row.n);
}

describe('queued changes are only sent for the account that made them', () => {
  test('the routes below cover both ways a session is checked', () => {
    expect(DEFERRED_SESSION_ROUTES.has('POST /api/v1/vehicles')).toBe(true);
    expect(DEFERRED_SESSION_ROUTES.has('PUT /api/v1/reminders/:id')).toBe(false);
  });

  test('a change saved for another account is refused with a keep-and-retry code', async () => {
    const vehicleId = await seedVehicle(ctx);
    const id = await createReminder(vehicleId);
    const before = await count('vehicles');

    const car = await send('/api/v1/vehicles', vehicle, 'someone-else');
    const edit = await send(`/api/v1/reminders/${id}`, renamed, 'someone-else', ctx.cookie, 'PUT');

    for (const res of [car, edit]) {
      expect(res.status).toBe(412);
      expect(await json<{ error?: { code?: string } }>(res)).toMatchObject({
        error: { code: 'QUEUED_FOR_OTHER_ACCOUNT' },
      });
    }
    expect(await count('vehicles')).toBe(before);
    expect(await reminderName(id)).toBe('Registration');
  });

  test('a change saved for this account, or not marked at all, goes through', async () => {
    const vehicleId = await seedVehicle(ctx);
    const id = await createReminder(vehicleId);

    expect((await send('/api/v1/vehicles', vehicle, ctx.user.id)).status).toBe(201);
    const edit = await send(`/api/v1/reminders/${id}`, renamed, ctx.user.id, ctx.cookie, 'PUT');
    expect(edit.status).toBe(200);
    expect(await reminderName(id)).toBe('Insurance');
    expect((await send('/api/v1/reminders', reminder([vehicleId]))).status).toBe(201);
  });

  test('without a session the request is still refused as signed out', async () => {
    const res = await send('/api/v1/vehicles', vehicle, ctx.user.id, null);
    expect(res.status).toBe(401);
  });
});
