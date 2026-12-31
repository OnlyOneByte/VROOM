import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { expenses, odometerEntries, userProviders } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { deleteVehicleWithPhotos } from '../../photos/photo-service';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { deleteVehicleOnDev, REFERENCE_SHA } from './reference/vehicle-delete-fallback';

const DOOMED = 'car-doomed';
const KEPT = 'car-kept';
const PROVIDER = 'prov-fake';
const INSERT_CHUNK = 250;
const SMALL_CAR = 200;
const LARGE_CAR = 2000;
const PARITY_CAR = 1100;

let open: TestApp | null = null;

afterEach(() => {
  open?.close();
  open = null;
});

async function openApp(): Promise<TestApp> {
  open?.close();
  open = await createTestApp();
  return open;
}

const expenseId = (vehicleId: string, i: number) => `${vehicleId}-e${i}`;
const odometerId = (vehicleId: string, i: number) => `${vehicleId}-o${i}`;

async function seedRecords(ctx: TestApp, vehicleId: string, expenseCount: number): Promise<void> {
  await seedCar(ctx, vehicleId);
  const db = appContext().asyncDb;
  const rows = Array.from({ length: expenseCount }, (_, i) => ({
    id: expenseId(vehicleId, i),
    vehicleId,
    userId: ctx.user.id,
    createdBy: ctx.user.id,
    category: 'misc',
    date: new Date(Date.UTC(2024, 0, 1) + i * 60_000),
    expenseAmount: 1000 + i,
  }));
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    await db.insert(expenses).values(rows.slice(i, i + INSERT_CHUNK));
  }
  await db.insert(odometerEntries).values(
    [0, 1, 2].map((i) => ({
      id: odometerId(vehicleId, i),
      vehicleId,
      userId: ctx.user.id,
      createdBy: ctx.user.id,
      odometer: 1000 + i,
      recordedAt: new Date(Date.UTC(2024, 5, 1 + i)),
    }))
  );
}

async function attachPhoto(
  ctx: TestApp,
  entityType: string,
  entityId: string,
  id: string,
  status = 'active'
): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, ?, ?, 'p.jpg', 'image/jpeg', 1024)`,
    [id, ctx.user.id, entityType, entityId]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, ?, ?, ?)`,
    [`${id}-ref`, id, PROVIDER, `photos/${id}.jpg`, status]
  );
}

async function attachCarPhotos(ctx: TestApp, vehicleId: string, expenseCount: number) {
  await attachPhoto(ctx, 'vehicle', vehicleId, `${vehicleId}-v0`);
  await attachPhoto(ctx, 'vehicle', vehicleId, `${vehicleId}-v1`, 'pending');
  for (const i of [0, 1, expenseCount - 1]) {
    await attachPhoto(ctx, 'expense', expenseId(vehicleId, i), `${vehicleId}-pe${i}`);
  }
  await attachPhoto(ctx, 'odometer_entry', odometerId(vehicleId, 1), `${vehicleId}-po1`);
}

async function seedGarage(ctx: TestApp, expenseCount: number): Promise<void> {
  await appContext().asyncDb.insert(userProviders).values({
    id: PROVIDER,
    userId: ctx.user.id,
    domain: 'storage',
    providerType: 'fake',
    displayName: 'Fake',
    credentials: 'unused',
  });
  await seedRecords(ctx, DOOMED, expenseCount);
  await seedRecords(ctx, KEPT, 3);
  await attachCarPhotos(ctx, DOOMED, expenseCount);
  await attachCarPhotos(ctx, KEPT, 3);
  await attachPhoto(ctx, 'odometer_entry', expenseId(DOOMED, 0), 'wrong-type-for-doomed-id');
  await attachPhoto(ctx, 'vehicle', expenseId(DOOMED, 1), 'vehicle-type-for-doomed-expense');
}

async function idsOf(ctx: TestApp, table: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`);
  return rows.map((row) => row.id);
}

async function deleteAndObserve(remove: (ctx: TestApp) => Promise<unknown>) {
  const ctx = await openApp();
  await seedGarage(ctx, PARITY_CAR);
  const deletedFiles: string[] = [];
  const create = spyOn(getStorageProviderRegistry(), 'createProviderInstance').mockImplementation(
    async () =>
      ({
        type: 'fake',
        delete: async (ref: unknown) => {
          deletedFiles.push(JSON.stringify(ref));
        },
      }) as never
  );
  try {
    await remove(ctx);
  } finally {
    create.mockRestore();
  }
  return {
    deletedFiles: deletedFiles.sort(),
    vehicles: await idsOf(ctx, 'vehicles'),
    expenses: await idsOf(ctx, 'expenses'),
    odometer: await idsOf(ctx, 'odometer_entries'),
    photos: await idsOf(ctx, 'photos'),
    photoRefs: await idsOf(ctx, 'photo_refs'),
  };
}

async function traceCarDelete(expenseCount: number) {
  const ctx = await openApp();
  await seedGarage(ctx, expenseCount);
  return traceRequest(() => ctx.authed('DELETE', `/api/v1/vehicles/${DOOMED}`), false);
}

const ALL_EXPENSE_COLUMNS = /^select .*"expense_amount".* from "expenses"/i;

describe('DELETE /api/v1/vehicles/:id statement count', () => {
  test(
    'is the same at 200 and 2,000 expenses on the car and never reads full expense rows',
    async () => {
      const small = await traceCarDelete(SMALL_CAR);
      const large = await traceCarDelete(LARGE_CAR);
      expect([small.status, large.status]).toEqual([200, 200]);
      expect(large.statements, JSON.stringify(large.repeated)).toBe(small.statements);
      expect(large.roundTrips).toBe(small.roundTrips);
      expect(large.sql.filter((text) => ALL_EXPENSE_COLUMNS.test(text))).toEqual([]);
    },
    SETUP_TIMEOUT_MS * 2
  );
});

describe(`car delete deletes the same rows and files as dev (${REFERENCE_SHA.slice(0, 7)})`, () => {
  test(
    'the route',
    async () => {
      const dev = await deleteAndObserve((ctx) => deleteVehicleOnDev(DOOMED, ctx.user.id));
      const route = await deleteAndObserve(async (ctx) => {
        const res = await ctx.authed('DELETE', `/api/v1/vehicles/${DOOMED}`);
        expect(res.status, await res.text()).toBe(200);
      });
      expect(route).toEqual(dev);
      expect(dev.vehicles).toEqual([KEPT]);
      expect(dev.photos).toContain('wrong-type-for-doomed-id');
      expect(dev.photos).toContain('vehicle-type-for-doomed-expense');
      expect(dev.deletedFiles).toHaveLength(5);
    },
    SETUP_TIMEOUT_MS * 2
  );

  test(
    'the fallback the route takes on SQLite, run on this engine',
    async () => {
      const dev = await deleteAndObserve((ctx) => deleteVehicleOnDev(DOOMED, ctx.user.id));
      const fallback = await deleteAndObserve((ctx) =>
        deleteVehicleWithPhotos(DOOMED, ctx.user.id, () =>
          repos().vehicles.deleteOwned(DOOMED, ctx.user.id)
        )
      );
      expect(fallback).toEqual(dev);
    },
    SETUP_TIMEOUT_MS * 2
  );
});

describe('id lookups by vehicle', () => {
  test('select only the id column and return every id for the car', async () => {
    const ctx = await openApp();
    await seedGarage(ctx, SMALL_CAR);
    const lookups = {
      expenses: () => repos().expenses.findIdsByVehicleId(DOOMED),
      odometer_entries: () => repos().odometer.findIdsByVehicleId(DOOMED),
    };
    for (const [table, lookup] of Object.entries(lookups)) {
      const { result, live } = await traceStatements(lookup);
      const expected = await ctx.sql.all<{ id: string }>(
        `SELECT id FROM ${table} WHERE vehicle_id = ? ORDER BY id`,
        [DOOMED]
      );
      expect([...result].sort()).toEqual(expected.map((row) => row.id));
      expect(live.sent.map((text) => text.replace(/\s+/g, ' '))).toEqual([
        `select "id" from "${table}" where "${table}"."vehicle_id" = ${live.sent[0]?.includes('$1') ? '$1' : '?'}`,
      ]);
    }
  });
});
