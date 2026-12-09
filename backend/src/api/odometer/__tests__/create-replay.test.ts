import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const reading = (odometer: number, clientId?: string) => ({
  odometer,
  recordedAt: '2024-06-01T00:00:00.000Z',
  ...(clientId && { clientId }),
});

async function post(vehicleId: string, body: object) {
  const res = await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, body);
  return { status: res.status, body: await json<DataEnvelope<{ id: string }>>(res) };
}

async function rows(vehicleId: string): Promise<number> {
  const row = (await ctx.sql.get(
    'SELECT count(*) AS n FROM odometer_entries WHERE vehicle_id = ?',
    [vehicleId]
  )) as { n: number };
  return Number(row.n);
}

describe('odometer POST with a client id', () => {
  test('sending the same reading twice saves it once and returns the first copy', async () => {
    const vehicleId = await seedVehicle(ctx);
    const first = await post(vehicleId, reading(30_000, 'phone-1'));
    const again = await post(vehicleId, reading(30_000, 'phone-1'));

    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await rows(vehicleId)).toBe(1);
  });

  test('a replay that would now fail the order check still returns the saved reading', async () => {
    const vehicleId = await seedVehicle(ctx);
    const first = await post(vehicleId, reading(30_000, 'phone-1'));
    await ctx.sql.run(
      "INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) SELECT 'early', id, user_id, 35000, 1716206400 FROM vehicles WHERE id = ?",
      [vehicleId]
    );
    const fresh = await post(vehicleId, reading(30_000));
    expect(fresh.status).toBe(400);

    const again = await post(vehicleId, reading(30_000, 'phone-1'));
    expect(again.status).toBe(201);
    expect(again.body.data.id).toBe(first.body.data.id);
    expect(await rows(vehicleId)).toBe(2);
  });

  test('two identical sends at the same time save one reading and both get it back', async () => {
    const vehicleId = await seedVehicle(ctx);
    const [a, b] = await Promise.all([
      post(vehicleId, reading(30_000, 'phone-1')),
      post(vehicleId, reading(30_000, 'phone-1')),
    ]);

    expect([a.status, b.status]).toEqual([201, 201]);
    expect(b.body.data.id).toBe(a.body.data.id);
    expect(await rows(vehicleId)).toBe(1);
  });

  test('a client id already used on another car is refused', async () => {
    const vehicleId = await seedVehicle(ctx);
    const otherId = await seedVehicle(ctx, { make: 'Honda' });
    await post(vehicleId, reading(30_000, 'phone-1'));

    const reused = await post(otherId, reading(10_000, 'phone-1'));
    expect(reused.status).toBe(409);
    expect(await rows(otherId)).toBe(0);
  });

  test('readings without a client id are each saved', async () => {
    const vehicleId = await seedVehicle(ctx);
    await post(vehicleId, reading(30_000));
    await post(vehicleId, reading(30_000));
    expect(await rows(vehicleId)).toBe(2);
  });
});
