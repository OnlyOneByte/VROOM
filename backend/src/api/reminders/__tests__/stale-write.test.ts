import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Row {
  id: string;
  userId: string;
  name: string;
  updatedAt: string;
}

interface ErrorBody {
  error: { code: string; details?: { updatedAt: string | null } };
}

async function createReminder(): Promise<Row> {
  const res = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Registration',
    type: 'notification',
    frequency: 'monthly',
    startDate: '2024-01-01T00:00:00.000Z',
    vehicleIds: [vehicleId],
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<{ reminder: Row }>>(res)).data.reminder;
}

async function saved(res: Response): Promise<Row> {
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<{ reminder: Row }>>(res)).data.reminder;
}

const put = (id: string, body: object) => ctx.authed('PUT', `/api/v1/reminders/${id}`, body);

const remove = (id: string, expected?: string) =>
  ctx.authed(
    'DELETE',
    `/api/v1/reminders/${id}${expected ? `?expectedUpdatedAt=${encodeURIComponent(expected)}` : ''}`
  );

function stored(id: string): Promise<unknown> {
  return ctx.sql.get('SELECT * FROM reminders WHERE id = ?', [id]);
}

describe('PUT /reminders/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and nothing is written', async () => {
    const row = await createReminder();
    const current = await saved(
      await put(row.id, { name: 'Second', expectedUpdatedAt: row.updatedAt })
    );
    const before = await stored(row.id);

    const stale = await put(row.id, { name: 'Late', expectedUpdatedAt: row.updatedAt });
    expect(stale.status).toBe(409);
    const body = await json<ErrorBody>(stale);
    expect(body.error.code).toBe('REMINDER_CHANGED');
    expect(body.error.details?.updatedAt).toBe(current.updatedAt);
    expect(await stored(row.id)).toEqual(before);
  });

  test('a matching value saves and moves the version on', async () => {
    const row = await createReminder();
    const res = await saved(
      await put(row.id, { name: 'Renewal', expectedUpdatedAt: row.updatedAt })
    );
    expect(res.name).toBe('Renewal');
    expect(res.updatedAt).not.toBe(row.updatedAt);
  });

  test('no value saves as before, even after other writes', async () => {
    const row = await createReminder();
    await saved(await put(row.id, { name: 'A' }));
    expect((await saved(await put(row.id, { name: 'B' }))).name).toBe('B');
  });

  test('two writes in the same second still leave the older value stale', async () => {
    const row = await createReminder();
    const first = await saved(await put(row.id, { name: 'A', expectedUpdatedAt: row.updatedAt }));
    await saved(await put(row.id, { name: 'B', expectedUpdatedAt: first.updatedAt }));

    const late = await put(row.id, { name: 'C', expectedUpdatedAt: first.updatedAt });
    expect(late.status).toBe(409);
  });

  test('a write that lands between the read and the update is caught', async () => {
    const row = await createReminder();
    const seen = new Date(row.updatedAt);
    await saved(await put(row.id, { name: 'Elsewhere' }));

    const update = repos().reminders.updateWithVehicles(
      row.id,
      row.userId,
      { name: 'Mine' },
      undefined,
      {
        seen,
        expected: seen,
      }
    );
    await expect(update).rejects.toMatchObject({ code: 'REMINDER_CHANGED' });
    expect(((await stored(row.id)) as { name: string }).name).toBe('Elsewhere');
  });

  test('the list carries the version an edit can send back', async () => {
    const row = await createReminder();
    const list = await ctx.authed('GET', '/api/v1/reminders');
    const rows = (await json<DataEnvelope<{ reminder: Row }[]>>(list)).data;
    const listed = rows.find((entry) => entry.reminder.id === row.id)?.reminder;
    expect(listed?.updatedAt).toBe(row.updatedAt);
    await saved(await put(row.id, { name: 'From the list', expectedUpdatedAt: listed?.updatedAt }));
  });

  test('an invalid value is a 400', async () => {
    const row = await createReminder();
    const res = await put(row.id, { name: 'X', expectedUpdatedAt: 'yesterday' });
    expect(res.status).toBe(400);
  });

  test('an unknown id is 404', async () => {
    const res = await put('does-not-exist', {
      name: 'X',
      expectedUpdatedAt: new Date().toISOString(),
    });
    expect(res.status).toBe(404);
  });
});

describe('DELETE /reminders/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and the reminder stays', async () => {
    const row = await createReminder();
    await saved(await put(row.id, { name: 'Changed' }));

    const res = await remove(row.id, row.updatedAt);
    expect(res.status).toBe(409);
    expect((await json<ErrorBody>(res)).error.code).toBe('REMINDER_CHANGED');
    expect(await stored(row.id)).toBeTruthy();
  });

  test('a matching value deletes', async () => {
    const row = await createReminder();
    const res = await remove(row.id, row.updatedAt);
    expect(res.status).toBe(200);
    expect(await stored(row.id)).toBeFalsy();
  });

  test('no value deletes as before', async () => {
    const row = await createReminder();
    await saved(await put(row.id, { name: 'Changed' }));
    expect((await remove(row.id)).status).toBe(200);
    expect(await stored(row.id)).toBeFalsy();
  });

  test('a change that lands before the delete statement is caught', async () => {
    const row = await createReminder();
    await saved(await put(row.id, { name: 'Elsewhere' }));

    const deletion = repos().reminders.deleteOwned(row.id, row.userId, new Date(row.updatedAt));
    await expect(deletion).rejects.toMatchObject({ code: 'REMINDER_CHANGED' });
    expect(await stored(row.id)).toBeTruthy();
  });

  test('an unknown id is still 404', async () => {
    const res = await remove('does-not-exist', new Date().toISOString());
    expect(res.status).toBe(404);
  });
});
