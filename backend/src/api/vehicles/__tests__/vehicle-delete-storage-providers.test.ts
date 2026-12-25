import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { userProviders } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { logger } from '../../../utils/logger';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await ctx.sql.run(
    "INSERT INTO users (id, email, display_name) VALUES ('other', 'o@test.invalid', 'O')"
  );
  await appContext()
    .asyncDb.insert(userProviders)
    .values([
      {
        id: 'prov-mine',
        userId: ctx.user.id,
        domain: 'storage',
        providerType: 'fake',
        displayName: 'Mine',
        credentials: 'unused',
        config: { photoRootPath: 'car-photos', folders: { vehicle: 'cars' } },
        lastSyncAt: new Date('2024-05-01T10:00:00.000Z'),
        failureCount: 2,
      },
      {
        id: 'prov-theirs',
        userId: 'other',
        domain: 'storage',
        providerType: 'fake',
        displayName: 'Theirs',
        credentials: 'unused',
      },
    ]);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function attachPhoto(
  entityType: string,
  entityId: string,
  id: string,
  providerId: string,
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
    [`${id}-ref`, id, providerId, `photos/${id}.jpg`, status]
  );
}

async function createExpense(vehicleId: string): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'maintenance',
    expenseAmount: 50,
    date: '2024-06-01T00:00:00.000Z',
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<{ id: string }>>(res)).data.id;
}

describe('deleting a car removes its stored photo files', () => {
  test('only through providers the owner has, each built from its full saved row', async () => {
    const vehicleId = await seedVehicle(ctx, { nickname: 'Gone' });
    await attachPhoto('vehicle', vehicleId, 'v1', 'prov-mine');
    await attachPhoto('vehicle', vehicleId, 'v2', 'prov-mine', 'pending');
    await attachPhoto('expense', await createExpense(vehicleId), 'e1', 'prov-theirs');
    const [saved] = await appContext()
      .asyncDb.select()
      .from(userProviders)
      .where(eq(userProviders.id, 'prov-mine'));

    const built: unknown[] = [];
    const deletedFiles: string[] = [];
    const create = spyOn(getStorageProviderRegistry(), 'createProviderInstance').mockImplementation(
      async (row) => {
        built.push(row);
        return {
          type: 'fake',
          delete: async ({ externalId }: { externalId: string }) => {
            deletedFiles.push(externalId);
          },
        } as never;
      }
    );
    const warn = spyOn(logger, 'warn');
    try {
      const res = await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}`);
      expect(res.status, await res.text()).toBe(200);
      const missing = warn.mock.calls
        .filter(([message]) => message === 'Failed to get provider for photo delete')
        .map(([, meta]) => (meta as { providerId: string }).providerId)
        .sort();
      expect(missing).toEqual(['prov-theirs']);
    } finally {
      create.mockRestore();
      warn.mockRestore();
    }

    expect(built).toEqual([saved]);
    expect(deletedFiles).toEqual(['photos/v1.jpg']);
    const left = await ctx.sql.get('SELECT COUNT(*) AS n FROM photos');
    expect(Number((left as { n: number }).n)).toBe(0);
  });

  test.skipIf(ON_POSTGRES)(
    'a car handed over before the delete runs is kept with its photos and stored files',
    async () => {
      const vehicleId = await seedVehicle(ctx, { nickname: 'Handed over' });
      const expenseId = await createExpense(vehicleId);
      await attachPhoto('vehicle', vehicleId, 'v1', 'prov-mine');
      await attachPhoto('expense', expenseId, 'e1', 'prov-mine');
      const deletedFiles: string[] = [];
      const create = spyOn(
        getStorageProviderRegistry(),
        'createProviderInstance'
      ).mockImplementation(
        async () =>
          ({
            type: 'fake',
            delete: async ({ externalId }: { externalId: string }) => {
              deletedFiles.push(externalId);
            },
          }) as never
      );
      const handOver = spyOn(repos().vehicles, 'deleteInOneStatement').mockImplementationOnce(
        async () => {
          await ctx.sql.run("UPDATE vehicles SET user_id = 'other' WHERE id = ?", [vehicleId]);
          return null;
        }
      );
      try {
        const res = await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}`);
        expect(res.status).toBe(404);
      } finally {
        handOver.mockRestore();
        create.mockRestore();
      }

      expect(deletedFiles).toEqual([]);
      expect(await ctx.sql.all('SELECT user_id FROM vehicles WHERE id = ?', [vehicleId])).toEqual([
        { user_id: 'other' },
      ]);
      expect(await ctx.sql.all('SELECT id FROM expenses WHERE id = ?', [expenseId])).toEqual([
        { id: expenseId },
      ]);
      expect(await ctx.sql.all('SELECT id FROM photos ORDER BY id')).toEqual([
        { id: 'e1' },
        { id: 'v1' },
      ]);
      expect(await ctx.sql.all('SELECT id FROM photo_refs ORDER BY id')).toEqual([
        { id: 'e1-ref' },
        { id: 'v1-ref' },
      ]);
    }
  );

  test('a car with no photos builds no provider', async () => {
    const vehicleId = await seedVehicle(ctx, { nickname: 'Bare' });
    const create = spyOn(getStorageProviderRegistry(), 'createProviderInstance');
    try {
      const res = await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}`);
      expect(res.status).toBe(200);
      expect(create).not.toHaveBeenCalled();
    } finally {
      create.mockRestore();
    }
  });
});
