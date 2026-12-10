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
  nickname: string | null;
  updatedAt: string;
}

interface ErrorBody {
  error: { code: string; details?: { updatedAt: string | null } };
}

async function current(): Promise<Row> {
  const res = await ctx.authed('GET', `/api/v1/vehicles/${vehicleId}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row>>(res)).data;
}

async function saved(res: Response): Promise<Row> {
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row>>(res)).data;
}

const put = (body: object) => ctx.authed('PUT', `/api/v1/vehicles/${vehicleId}`, body);

function stored(): Promise<unknown> {
  return ctx.sql.get('SELECT * FROM vehicles WHERE id = ?', [vehicleId]);
}

describe('PUT /vehicles/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and nothing is written', async () => {
    const row = await current();
    const latest = await saved(await put({ nickname: 'Second', expectedUpdatedAt: row.updatedAt }));
    const before = await stored();

    const stale = await put({ nickname: 'Late', expectedUpdatedAt: row.updatedAt });
    expect(stale.status).toBe(409);
    const body = await json<ErrorBody>(stale);
    expect(body.error.code).toBe('VEHICLE_CHANGED');
    expect(body.error.details?.updatedAt).toBe(latest.updatedAt);
    expect(await stored()).toEqual(before);
  });

  test('a matching value saves and moves the version on', async () => {
    const row = await current();
    const res = await saved(await put({ nickname: 'Daily', expectedUpdatedAt: row.updatedAt }));
    expect(res.nickname).toBe('Daily');
    expect(res.updatedAt).not.toBe(row.updatedAt);
  });

  test('no value saves as before, even after other writes', async () => {
    await saved(await put({ nickname: 'A' }));
    expect((await saved(await put({ nickname: 'B' }))).nickname).toBe('B');
  });

  test('two writes in the same second still leave the older value stale', async () => {
    const row = await current();
    const first = await saved(await put({ nickname: 'A', expectedUpdatedAt: row.updatedAt }));
    await saved(await put({ nickname: 'B', expectedUpdatedAt: first.updatedAt }));

    const late = await put({ nickname: 'C', expectedUpdatedAt: first.updatedAt });
    expect(late.status).toBe(409);
  });

  test('a write that lands between the read and the update is caught', async () => {
    const row = await current();
    const seen = new Date(row.updatedAt);
    await saved(await put({ nickname: 'Elsewhere' }));

    const update = repos().vehicles.updateChecked(
      vehicleId,
      { nickname: 'Mine' },
      {
        seen,
        expected: seen,
      }
    );
    await expect(update).rejects.toMatchObject({ code: 'VEHICLE_CHANGED' });
    expect(((await stored()) as { nickname: string }).nickname).toBe('Elsewhere');
  });

  test('the list carries the version an edit can send back', async () => {
    const row = await current();
    const list = await ctx.authed('GET', '/api/v1/vehicles');
    const rows = (await json<DataEnvelope<Row[]>>(list)).data;
    const listed = rows.find((vehicle) => vehicle.id === vehicleId);
    expect(listed?.updatedAt).toBe(row.updatedAt);
    await saved(await put({ nickname: 'From the list', expectedUpdatedAt: listed?.updatedAt }));
  });

  test('an unknown id is still 404', async () => {
    const res = await ctx.authed('PUT', '/api/v1/vehicles/does-not-exist', {
      nickname: 'X',
      expectedUpdatedAt: new Date().toISOString(),
    });
    expect(res.status).toBe(404);
  });
});
