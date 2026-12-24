import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ConflictError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';

const TIMEOUT_MS = 30_000;
const USER = 'source-owner';
const TERM = 'source-term';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a source delete that overlaps a photo upload on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let carId = '';
    let expenseId = '';
    let round = 0;

    async function expense(source?: string): Promise<string> {
      const res = await owner('POST', '/api/v1/expenses', {
        vehicleId: carId,
        category: 'maintenance',
        date: '2024-03-01T00:00:00.000Z',
        expenseAmount: 25,
      });
      expect(res.status).toBe(201);
      const id = ((await res.json()) as { data: { id: string } }).data.id;
      if (source) {
        await server.query(
          "update expenses set category = 'financial', source_type = 'insurance_term', source_id = ? where id = ?",
          [source, id]
        );
      }
      return id;
    }

    const photo = (entityId: string) => {
      round++;
      return {
        id: `held-photo-${round}`,
        userId: USER,
        entityType: 'expense',
        entityId,
        fileName: 'receipt.jpg',
        mimeType: 'image/jpeg',
        fileSize: 10,
      };
    };

    function uploadHeldOpen(entityId: string) {
      const stored = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      const done = appContext().asyncDb.transaction(async () => {
        await repos().photos.create(photo(entityId));
        stored.resolve();
        await gate.promise;
      });
      done.catch(() => stored.resolve());
      return { stored: stored.promise, release: () => gate.resolve(), done };
    }

    async function deleteWhileUploadHolds(entityId: string, remove: () => Promise<unknown>) {
      const upload = uploadHeldOpen(entityId);
      await upload.stored;
      const removing = remove();
      await server.untilBlocked(1);
      upload.release();
      await upload.done;
      return removing;
    }

    const photosOf = (entityId: string) =>
      server.query('select id from photos where entity_id = ?', [entityId]);

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn(USER);
      const car = await owner('POST', '/api/v1/vehicles', { make: 'Src', model: 'A', year: 2021 });
      carId = ((await car.json()) as { data: { id: string } }).data.id;
      const res = await owner('POST', '/api/v1/expenses', {
        vehicleId: carId,
        category: 'financial',
        date: '2024-02-01T00:00:00.000Z',
        expenseAmount: 40,
      });
      expenseId = ((await res.json()) as { data: { id: string } }).data.id;
      await server.query(
        "update expenses set source_type = 'insurance_term', source_id = ? where id = ?",
        [TERM, expenseId]
      );
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'leaves no photo behind for an expense deleted during the upload',
      async () => {
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [carId],
          [
            () =>
              repos()
                .photos.create({
                  id: 'source-photo',
                  userId: USER,
                  entityType: 'expense',
                  entityId: expenseId,
                  fileName: 'receipt.jpg',
                  mimeType: 'image/jpeg',
                  fileSize: 10,
                })
                .then(
                  () => 'stored',
                  (error: unknown) => (error instanceof ConflictError ? 'refused' : String(error))
                ),
            () => repos().expenses.deleteBySource('insurance_term', TERM, USER).then(String),
          ],
          50
        );
        expect(outcomes).toEqual(['refused', '1']);
        const left = await server.query('select id from photos where entity_id = ?', [expenseId]);
        expect(left).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'a source delete that waits on an upload in flight removes the photo it committed',
      async () => {
        const source = 'source-term-held';
        const id = await expense(source);
        const deleted = await deleteWhileUploadHolds(id, () =>
          repos().expenses.deleteBySource('insurance_term', source, USER)
        );
        expect(deleted).toBe(1);
        expect(await photosOf(id)).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'an expense delete that waits on an upload in flight removes the photo it committed',
      async () => {
        const id = await expense();
        const response = (await deleteWhileUploadHolds(id, () =>
          owner('DELETE', `/api/v1/expenses/${id}`)
        )) as Response;
        expect(response.status).toBe(200);
        expect(await server.query('select id from expenses where id = ?', [id])).toEqual([]);
        expect(await photosOf(id)).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'an expense delete that waits on a move to another car is refused and deletes nothing',
      async () => {
        const id = await expense();
        await repos().photos.create(photo(id));
        const car = await owner('POST', '/api/v1/vehicles', {
          make: 'Src',
          model: 'Moved',
          year: 2023,
        });
        const otherCar = ((await car.json()) as { data: { id: string } }).data.id;
        const [status] = await server.whileHolding(
          'update expenses set vehicle_id = ? where id = ?',
          [otherCar, id],
          [() => owner('DELETE', `/api/v1/expenses/${id}`).then((r) => r.status)]
        );
        expect(status).toBe(409);
        expect(await server.query('select vehicle_id from expenses where id = ?', [id])).toEqual([
          { vehicle_id: otherCar },
        ]);
        expect(await photosOf(id)).toHaveLength(1);
      },
      TIMEOUT_MS
    );

    test(
      'a car delete that waits on an upload in flight removes the photo it committed',
      async () => {
        const car = await owner('POST', '/api/v1/vehicles', {
          make: 'Src',
          model: 'Gone',
          year: 2022,
        });
        const doomedCar = ((await car.json()) as { data: { id: string } }).data.id;
        const res = await owner('POST', '/api/v1/expenses', {
          vehicleId: doomedCar,
          category: 'maintenance',
          date: '2024-03-01T00:00:00.000Z',
          expenseAmount: 25,
        });
        const id = ((await res.json()) as { data: { id: string } }).data.id;
        const response = (await deleteWhileUploadHolds(id, () =>
          owner('DELETE', `/api/v1/vehicles/${doomedCar}`)
        )) as Response;
        expect(response.status).toBe(200);
        expect(await photosOf(id)).toEqual([]);
      },
      TIMEOUT_MS
    );
  }
);
