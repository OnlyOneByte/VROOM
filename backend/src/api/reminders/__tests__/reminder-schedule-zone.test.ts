import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { reminderTriggerService } from '../trigger-service';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { make: 'Mazda', model: 'CX-5', year: 2020 });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function createMonthEnd(): Promise<{ id: string; body: Record<string, unknown> }> {
  const res = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Parking permit',
    type: 'notification',
    frequency: 'monthly',
    startDate: '2027-01-31',
    timeZone: 'Pacific/Auckland',
    vehicleIds: [vehicleId],
  });
  const body =
    await json<DataEnvelope<{ reminder: Record<string, unknown> & { id: string } }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return { id: body.data.reminder.id, body: body.data.reminder };
}

async function storedRow(id: string): Promise<{ zone: string | null; due: string }> {
  const row = (await ctx.sql.get('SELECT time_zone, next_due_date FROM reminders WHERE id = ?', [
    id,
  ])) as { time_zone: string | null; next_due_date: number };
  return { zone: row.time_zone, due: new Date(row.next_due_date * 1000).toISOString() };
}

describe("a reminder's schedule follows the zone it was created in", () => {
  test('a month-end reminder made in UTC+13 keeps its day when triggered from UTC-8', async () => {
    const { id, body } = await createMonthEnd();
    expect(body).not.toHaveProperty('timeZone');
    expect(await storedRow(id)).toEqual({
      zone: 'Pacific/Auckland',
      due: '2027-01-30T23:00:00.000Z',
    });

    await reminderTriggerService.processOverdueReminders(
      ctx.user.id,
      'America/Los_Angeles',
      new Date('2027-02-01T00:00:00.000Z')
    );

    expect((await storedRow(id)).due).toBe('2027-02-27T23:00:00.000Z');
  });

  test('an edit from another zone keeps the zone unless the start date changes', async () => {
    const { id } = await createMonthEnd();
    const put = (body: Record<string, unknown>) =>
      ctx.authed('PUT', `/api/v1/reminders/${id}`, { timeZone: 'America/Los_Angeles', ...body });

    expect((await put({ name: 'Permit' })).status).toBe(200);
    expect((await storedRow(id)).zone).toBe('Pacific/Auckland');

    expect((await put({ startDate: '2027-03-15' })).status).toBe(200);
    expect((await storedRow(id)).zone).toBe('America/Los_Angeles');
  });

  test('a start date sent without a zone is scheduled in UTC, where it is stored', async () => {
    const { id } = await createMonthEnd();

    const res = await ctx.authed('PUT', `/api/v1/reminders/${id}`, { startDate: '2027-03-31' });

    expect(res.status).toBe(200);
    expect(await storedRow(id)).toEqual({ zone: 'UTC', due: '2027-03-31T12:00:00.000Z' });
  });

  test('a reminder created without a zone is scheduled in UTC', async () => {
    const res = await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Parking permit',
      type: 'notification',
      frequency: 'monthly',
      startDate: '2027-01-31',
      vehicleIds: [vehicleId],
    });
    const body = await json<DataEnvelope<{ reminder: { id: string } }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);

    expect(await storedRow(body.data.reminder.id)).toEqual({
      zone: 'UTC',
      due: '2027-01-31T12:00:00.000Z',
    });
  });
});
