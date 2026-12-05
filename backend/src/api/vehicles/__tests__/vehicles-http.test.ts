// createTestApp() must run before any DB-bound import: import only the harness and bun:test.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface VehicleRow {
  id: string;
  make: string;
  licensePlate: string | null;
  nickname: string | null;
  vin: string | null;
  purchasePrice: number | null;
}

async function seedFullVehicle(): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/vehicles', {
    make: 'Toyota',
    model: 'Camry',
    year: 2022,
    licensePlate: 'ABC-123',
    nickname: 'Daily',
    vin: '1HGCM82633A004352',
    purchasePrice: 25000,
  });
  const body = await json<DataEnvelope<VehicleRow>>(res);
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  return body.data.id;
}

describe('vehicle update HTTP route — clear-optional-field semantics', () => {
  test('explicit null clears a vehicle field; omitting it preserves the prior value', async () => {
    const id = await seedFullVehicle();

    const partial = await ctx.authed('PUT', `/api/v1/vehicles/${id}`, { make: 'Honda' });
    const partialBody = await json<DataEnvelope<VehicleRow>>(partial);
    expect(partial.status, JSON.stringify(partialBody)).toBe(200);
    expect(partialBody.data.make).toBe('Honda');
    expect(partialBody.data.nickname).toBe('Daily');
    expect(partialBody.data.licensePlate).toBe('ABC-123');
    expect(partialBody.data.purchasePrice).toBe(25000);

    const cleared = await ctx.authed('PUT', `/api/v1/vehicles/${id}`, {
      licensePlate: null,
      nickname: null,
      vin: null,
      purchasePrice: null,
    });
    const clearedBody = await json<DataEnvelope<VehicleRow>>(cleared);
    expect(cleared.status, JSON.stringify(clearedBody)).toBe(200);
    expect(clearedBody.data.licensePlate).toBeNull();
    expect(clearedBody.data.nickname).toBeNull();
    expect(clearedBody.data.vin).toBeNull();
    expect(clearedBody.data.purchasePrice).toBeNull();
  });
});

describe('vehicle license-plate uniqueness is per-user, not global', () => {
  async function seedForeignVehicleWithPlate(plate: string): Promise<void> {
    await ctx.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('other-user', 'other@test.invalid', 'Other')`
    );
    await ctx.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year, license_plate)
       VALUES ('foreign-veh', 'other-user', 'Honda', 'Civic', 2020, ?)`,
      [plate]
    );
  }

  test('CREATE with a plate another tenant owns succeeds', async () => {
    await seedForeignVehicleWithPlate('SHARED-9');

    const res = await ctx.authed('POST', '/api/v1/vehicles', {
      make: 'Toyota',
      model: 'Corolla',
      year: 2023,
      licensePlate: 'SHARED-9',
    });
    const body = await json<DataEnvelope<VehicleRow>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    expect(body.data.licensePlate).toBe('SHARED-9');
  });

  test('CREATE with a plate the same user already owns returns 409', async () => {
    await seedFullVehicle();

    const res = await ctx.authed('POST', '/api/v1/vehicles', {
      make: 'Mazda',
      model: 'CX-5',
      year: 2024,
      licensePlate: 'ABC-123',
    });
    expect(res.status).toBe(409);
  });

  test('UPDATE to a plate another tenant owns succeeds', async () => {
    await seedForeignVehicleWithPlate('SHARED-9');
    const id = await seedFullVehicle();

    const res = await ctx.authed('PUT', `/api/v1/vehicles/${id}`, { licensePlate: 'SHARED-9' });
    const body = await json<DataEnvelope<VehicleRow>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.licensePlate).toBe('SHARED-9');
  });

  test('UPDATE re-saving a vehicle without changing its plate does not 409 against itself', async () => {
    const id = await seedFullVehicle();

    const res = await ctx.authed('PUT', `/api/v1/vehicles/${id}`, {
      licensePlate: 'ABC-123',
      nickname: 'Renamed',
    });
    const body = await json<DataEnvelope<VehicleRow>>(res);
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.licensePlate).toBe('ABC-123');
  });

  test('UPDATE to a plate the same user owns on another vehicle returns 409', async () => {
    await seedFullVehicle();
    const idB = await ctx
      .authed('POST', '/api/v1/vehicles', {
        make: 'Kia',
        model: 'Niro',
        year: 2023,
        licensePlate: 'XYZ-789',
      })
      .then((r) => json<DataEnvelope<VehicleRow>>(r))
      .then((b) => b.data.id);

    const res = await ctx.authed('PUT', `/api/v1/vehicles/${idB}`, { licensePlate: 'ABC-123' });
    expect(res.status).toBe(409);
  });
});
