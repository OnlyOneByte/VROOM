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
  odometer: number;
  note: string | null;
  updatedAt: string;
}

interface ErrorBody {
  error: { code: string; details?: { updatedAt: string | null } };
}

async function createEntry(): Promise<Row> {
  const res = await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, {
    odometer: 30_000,
    recordedAt: '2024-06-01T00:00:00.000Z',
    note: 'First',
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Row>>(res)).data;
}

const put = (id: string, body: object) => ctx.authed('PUT', `/api/v1/odometer/${id}`, body);

const remove = (id: string, expected?: string) =>
  ctx.authed(
    'DELETE',
    `/api/v1/odometer/${id}${expected ? `?expectedUpdatedAt=${encodeURIComponent(expected)}` : ''}`
  );

function stored(id: string): Promise<unknown> {
  return ctx.sql.get('SELECT * FROM odometer_entries WHERE id = ?', [id]);
}

describe('PUT /odometer/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and nothing is written', async () => {
    const row = await createEntry();
    const fresh = await put(row.id, { note: 'Second', expectedUpdatedAt: row.updatedAt });
    expect(fresh.status).toBe(200);
    const current = (await json<DataEnvelope<Row>>(fresh)).data;
    const before = await stored(row.id);

    const stale = await put(row.id, { note: 'Late', expectedUpdatedAt: row.updatedAt });
    expect(stale.status).toBe(409);
    const body = await json<ErrorBody>(stale);
    expect(body.error.code).toBe('ODOMETER_CHANGED');
    expect(body.error.details?.updatedAt).toBe(current.updatedAt);
    expect(await stored(row.id)).toEqual(before);
  });

  test('a matching value saves and moves the version on', async () => {
    const row = await createEntry();
    const res = await put(row.id, { odometer: 30_500, expectedUpdatedAt: row.updatedAt });
    expect(res.status).toBe(200);
    const saved = (await json<DataEnvelope<Row>>(res)).data;
    expect(saved.odometer).toBe(30_500);
    expect(saved.updatedAt).not.toBe(row.updatedAt);
  });

  test('no value saves as before, even after other writes', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'A' });
    const res = await put(row.id, { note: 'B' });
    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<Row>>(res)).data.note).toBe('B');
  });

  test('two writes in the same second still leave the older value stale', async () => {
    const row = await createEntry();
    const first = await put(row.id, { note: 'A', expectedUpdatedAt: row.updatedAt });
    const afterFirst = (await json<DataEnvelope<Row>>(first)).data;
    const second = await put(row.id, { note: 'B', expectedUpdatedAt: afterFirst.updatedAt });
    expect(second.status).toBe(200);

    const late = await put(row.id, { note: 'C', expectedUpdatedAt: afterFirst.updatedAt });
    expect(late.status).toBe(409);
  });

  test('a write that lands between the read and the update is caught', async () => {
    const row = await createEntry();
    const seen = new Date(row.updatedAt);
    await put(row.id, { note: 'Elsewhere' });

    const update = repos().odometer.updateChecked(row.id, { note: 'Mine' }, async () => undefined, {
      seen,
      expected: seen,
    });
    await expect(update).rejects.toMatchObject({ code: 'ODOMETER_CHANGED' });
    expect(((await stored(row.id)) as { note: string }).note).toBe('Elsewhere');
  });
});

describe('odometer history rows', () => {
  test("a reading's row carries the version an edit can send back", async () => {
    const row = await createEntry();
    const history = await ctx.authed('GET', `/api/v1/odometer/${vehicleId}/history`);
    const rows = (await json<DataEnvelope<{ sourceId: string; updatedAt?: string }[]>>(history))
      .data;
    const listed = rows.find((entry) => entry.sourceId === row.id);
    expect(listed?.updatedAt).toBe(row.updatedAt);

    const res = await put(row.id, { note: 'From the list', expectedUpdatedAt: listed?.updatedAt });
    expect(res.status).toBe(200);
  });
});

describe('DELETE /odometer/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and the reading stays', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'Changed' });

    const res = await remove(row.id, row.updatedAt);
    expect(res.status).toBe(409);
    expect((await json<ErrorBody>(res)).error.code).toBe('ODOMETER_CHANGED');
    expect(await stored(row.id)).toBeTruthy();
  });

  test('a matching value deletes', async () => {
    const row = await createEntry();
    const res = await remove(row.id, row.updatedAt);
    expect(res.status).toBe(200);
    expect(await stored(row.id)).toBeFalsy();
  });

  test('a change that lands before the delete statement is caught', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'Elsewhere' });

    const deletion = repos().odometer.deleteIfUnchanged(row.id, new Date(row.updatedAt));
    await expect(deletion).rejects.toMatchObject({ code: 'ODOMETER_CHANGED' });
    expect(await stored(row.id)).toBeTruthy();
  });

  test('an unknown id is still 404', async () => {
    const res = await remove('does-not-exist', new Date().toISOString());
    expect(res.status).toBe(404);
  });
});
