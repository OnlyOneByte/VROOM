import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';

let ctx: TestApp;

const OTHER_USER = 'other-owner';

beforeEach(async () => {
  ctx = await createTestApp();
  await ctx.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${OTHER_USER}', 'other@test.invalid', 'Other Owner')`
  );
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function seedVehicle(id: string, userId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Toyota', 'Camry', 2022)`,
    [id, userId]
  );
}

async function seedExpense(id: string, vehicleId: string, userId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount)
     VALUES (?, ?, ?, 'maintenance', 1700000000, 100.0)`,
    [id, vehicleId, userId]
  );
}

async function seedOdometerEntry(id: string, vehicleId: string, userId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at)
     VALUES (?, ?, ?, 50000, 1700000000)`,
    [id, vehicleId, userId]
  );
}

async function seedPolicy(id: string, userId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO insurance_policies (id, user_id, company) VALUES (?, ?, 'Acme Mutual')`,
    [id, userId]
  );
}

async function getPhotos(entityType: string, entityId: string): Promise<Response> {
  return ctx.authed('GET', `/api/v1/photos/${entityType}/${entityId}`);
}

const cases: Array<{
  entityType: string;
  seed: (id: string, userId: string) => Promise<void>;
}> = [
  { entityType: 'vehicle', seed: (id, userId) => seedVehicle(id, userId) },
  {
    entityType: 'expense',
    seed: async (id, userId) => {
      const vehId = `veh-for-${id}`;
      await seedVehicle(vehId, userId);
      await seedExpense(id, vehId, userId);
    },
  },
  { entityType: 'insurance_policy', seed: (id, userId) => seedPolicy(id, userId) },
  {
    entityType: 'odometer_entry',
    seed: async (id, userId) => {
      const vehId = `veh-for-${id}`;
      await seedVehicle(vehId, userId);
      await seedOdometerEntry(id, vehId, userId);
    },
  },
];

describe('photo-upload ownership gate (validateEntityOwnership) per entity type', () => {
  for (const { entityType, seed } of cases) {
    describe(entityType, () => {
      test('own entity passes the gate (200, empty list)', async () => {
        const ownId = `${entityType}-own`;
        await seed(ownId, ctx.user.id);

        const res = await getPhotos(entityType, ownId);
        expect(res.status, await res.clone().text()).toBe(200);
        const body = await json<DataEnvelope<unknown[]>>(res);
        expect(Array.isArray(body.data)).toBe(true);
        expect(body.data).toHaveLength(0);
      });

      test("another user's entity is rejected (404, no existence leak)", async () => {
        const foreignId = `${entityType}-foreign`;
        await seed(foreignId, OTHER_USER);

        const res = await getPhotos(entityType, foreignId);
        expect(res.status).toBe(404);
      });

      test('a non-existent entity is rejected (404)', async () => {
        const res = await getPhotos(entityType, `${entityType}-missing`);
        expect(res.status).toBe(404);
      });
    });
  }

  test('an unknown entity type is rejected (400 ValidationError)', async () => {
    const res = await getPhotos('not_a_real_type', 'whatever');
    expect(res.status).toBe(400);
  });

  test('anonymous access is unauthorized (401)', async () => {
    const res = await ctx.anon('GET', '/api/v1/photos/vehicle/any-id');
    expect(res.status).toBe(401);
  });
});
