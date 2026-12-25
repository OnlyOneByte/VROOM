import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { lockVehicles } from '../../../db/row-locks';
import { photoRefs, userProviders } from '../../../db/schema';
import { ConflictError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import * as storageRegistry from '../../providers/domains/storage/registry';

const TIMEOUT_MS = 30_000;
const USER = 'source-owner';
const RECIPIENT = 'source-recipient';
const PROVIDER = 'source-storage';
const TERM = 'source-term';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a source delete that overlaps a photo upload on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let recipient: Awaited<ReturnType<ServerApp['signIn']>>;
    let registry: storageRegistry.StorageProviderRegistry;
    let registrySpy: { mockRestore: () => void } | undefined;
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
      registry = new storageRegistry.StorageProviderRegistry(appContext().asyncDb);
      registrySpy = spyOn(storageRegistry, 'getStorageProviderRegistry').mockReturnValue(registry);
      owner = await server.signIn(USER);
      recipient = await server.signIn(RECIPIENT);
      await appContext().asyncDb.insert(userProviders).values({
        id: PROVIDER,
        userId: USER,
        domain: 'storage',
        providerType: 'fake',
        displayName: 'Receipts',
        credentials: 'unused',
      });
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

    afterAll(() => {
      registrySpy?.mockRestore();
      return server?.close();
    });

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

    async function newCar(model: string): Promise<string> {
      const res = await owner('POST', '/api/v1/vehicles', { make: 'Src', model, year: 2024 });
      expect(res.status).toBe(201);
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function expenseOn(vehicleId: string, extra: Record<string, unknown> = {}) {
      const res = await owner('POST', '/api/v1/expenses', {
        vehicleId,
        category: 'maintenance',
        date: '2024-03-01T00:00:00.000Z',
        expenseAmount: 25,
        ...extra,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function storedReceipt(expenseId: string): Promise<string> {
      const stored = photo(expenseId);
      await repos().photos.create(stored);
      await appContext()
        .asyncDb.insert(photoRefs)
        .values({
          id: `${stored.id}-ref`,
          photoId: stored.id,
          providerId: PROVIDER,
          storageRef: `photos/${stored.id}.jpg`,
          status: 'active',
        });
      return stored.id;
    }

    function watchStoredDeletes() {
      const deleted: string[] = [];
      const spy = spyOn(registry, 'createProviderInstance').mockImplementation(
        async () =>
          ({
            type: 'fake',
            delete: async ({ externalId }: { externalId: string }) => {
              deleted.push(externalId);
            },
          }) as never
      );
      return { deleted, restore: () => spy.mockRestore() };
    }

    function pauseAfterTheMoveWrites() {
      const expenses = repos().expenses;
      const update = expenses.update.bind(expenses);
      const written = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      const spy = spyOn(expenses, 'update').mockImplementationOnce(async (...args) => {
        const row = await update(...args);
        written.resolve();
        await resume.promise;
        return row;
      });
      return {
        written: written.promise,
        resume: () => resume.resolve(),
        restore: () => {
          written.resolve();
          resume.resolve();
          spy.mockRestore();
        },
      };
    }

    const carOf = (expenseId: string) =>
      server.query('select vehicle_id from expenses where id = ?', [expenseId]);

    const isUnlocked = (vehicleId: string) =>
      server.query('select 1 from vehicles where id = ? for update nowait', [vehicleId]).then(
        () => true,
        () => false
      );

    function holdCar(vehicleId: string) {
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const done = appContext().asyncDb.transaction(async (tx) => {
        await lockVehicles(tx, [vehicleId]);
        held.resolve();
        await release.promise;
      });
      done.catch(() => held.resolve());
      return { held: held.promise, release: () => release.resolve(), done };
    }

    const move = (expenseId: string, body: Record<string, unknown>) =>
      owner('PUT', `/api/v1/expenses/${expenseId}`, body).then((r) => r.status);

    test(
      'a receipt survives when its expense moves during a car delete',
      async () => {
        const from = await newCar('Doomed');
        const to = await newCar('Kept');
        const id = await expenseOn(from, { mileage: 1000 });
        const receipt = await storedReceipt(id);
        const pause = pauseAfterTheMoveWrites();
        const stored = watchStoredDeletes();
        try {
          const moving = move(id, { vehicleId: to, mileage: 1000 }).finally(pause.restore);
          await pause.written;
          const deleting = owner('DELETE', `/api/v1/vehicles/${from}`).then((r) => r.status);
          await server.untilBlocked(1);
          pause.resume();
          expect(await Promise.all([moving, deleting])).toEqual([200, 200]);
        } finally {
          pause.restore();
          stored.restore();
        }
        expect(await carOf(id)).toEqual([{ vehicle_id: to }]);
        expect(await server.query('select entity_id from photos where id = ?', [receipt])).toEqual([
          { entity_id: id },
        ]);
        expect(
          await server.query('select storage_ref from photo_refs where photo_id = ?', [receipt])
        ).toEqual([{ storage_ref: `photos/${receipt}.jpg` }]);
        expect(stored.deleted).toEqual([]);
      },
      TIMEOUT_MS
    );

    const movePaths = [
      ['in one statement', {}],
      ['in a transaction', { mileage: 1000 }],
    ] as const;

    for (const [path, reading] of movePaths) {
      test(
        `moving an expense ${path} waits on a lock of its old car`,
        async () => {
          const from = await newCar('Held');
          const to = await newCar('Target');
          const id = await expenseOn(from, reading);
          const [status] = await server.whileHolding(
            'select 1 from vehicles where id = ? for update',
            [from],
            [() => move(id, { vehicleId: to, ...reading })]
          );
          expect(status).toBe(200);
          expect(await carOf(id)).toEqual([{ vehicle_id: to }]);
        },
        TIMEOUT_MS
      );

      test(
        `moving an expense ${path} waits on the lower-id car before it touches the other`,
        async () => {
          const [lower, higher] = [await newCar('Lower'), await newCar('Higher')].sort();
          const from = higher as string;
          const to = lower as string;
          const id = await expenseOn(from, reading);
          const hold = holdCar(to);
          await hold.held;
          let settled = false;
          const moving = move(id, { vehicleId: to, ...reading }).finally(() => {
            settled = true;
          });
          let free: boolean;
          try {
            await server.untilBlocked(1, () => settled);
            free = await isUnlocked(from);
          } finally {
            hold.release();
            await hold.done;
          }
          expect([await moving, free]).toEqual([200, true]);
          expect(await carOf(id)).toEqual([{ vehicle_id: to }]);
        },
        TIMEOUT_MS
      );
    }

    test(
      'an edit that submits no car refuses when another transaction moves its expense',
      async () => {
        const from = await newCar('Edited');
        const to = await newCar('Moved To');
        const id = await expenseOn(from, { mileage: 1000 });
        const [status] = await server.whileHolding(
          'update expenses set vehicle_id = ? where id = ?',
          [to, id],
          [() => move(id, { description: 'stale edit', mileage: 1200 })]
        );
        expect(status).toBe(409);
        expect(
          await server.query('select vehicle_id, description from expenses where id = ?', [id])
        ).toEqual([{ vehicle_id: to, description: null }]);
      },
      TIMEOUT_MS
    );

    test(
      'two opposite mileage-bearing moves both finish',
      async () => {
        const a = await newCar('Swap A');
        const b = await newCar('Swap B');
        const first = await expenseOn(a, { mileage: 1000 });
        const second = await expenseOn(b, { mileage: 2000, date: '2024-03-02T00:00:00.000Z' });
        const before = await server.deadlocks();
        const statuses = await server.raceOn(
          'vehicles',
          [a, b],
          [
            () => move(first, { vehicleId: b, mileage: 1000 }),
            () => move(second, { vehicleId: a, mileage: 2000 }),
          ],
          0,
          2
        );
        expect(statuses).toEqual([200, 200]);
        expect(await server.deadlocks()).toBe(before);
        expect([...(await carOf(first)), ...(await carOf(second))]).toEqual([
          { vehicle_id: b },
          { vehicle_id: a },
        ]);
      },
      TIMEOUT_MS
    );

    test(
      'a car delete that waits through a hand-over deletes nothing',
      async () => {
        const handed = await newCar('Handed');
        const id = await expenseOn(handed);
        const receipt = await storedReceipt(id);
        const stored = watchStoredDeletes();
        try {
          const [status] = await server.whileHolding(
            'update vehicles set user_id = ? where id = ?',
            [RECIPIENT, handed],
            [() => owner('DELETE', `/api/v1/vehicles/${handed}`).then((r) => r.status)]
          );
          expect(status).toBe(404);
        } finally {
          stored.restore();
        }
        expect(await server.query('select user_id from vehicles where id = ?', [handed])).toEqual([
          { user_id: RECIPIENT },
        ]);
        expect(await carOf(id)).toEqual([{ vehicle_id: handed }]);
        expect(await server.query('select id from photos where id = ?', [receipt])).toEqual([
          { id: receipt },
        ]);
        expect(stored.deleted).toEqual([]);
      },
      TIMEOUT_MS
    );

    test(
      'a car delete and an acceptance of that car both settle',
      async () => {
        const offered = await newCar('Offered');
        await expenseOn(offered);
        const invite = await owner('POST', '/api/v1/shares', {
          vehicleId: offered,
          email: `${RECIPIENT}@vroom.test`,
          level: 'editor',
        });
        expect(invite.status).toBe(201);
        const shareId = ((await invite.json()) as { data: { id: string } }).data.id;
        expect((await recipient('POST', `/api/v1/shares/${shareId}/accept`)).status).toBe(200);
        const offer = await owner('POST', '/api/v1/transfers', {
          vehicleId: offered,
          toUserId: RECIPIENT,
        });
        expect(offer.status, await offer.clone().text()).toBe(201);
        const transferId = ((await offer.json()) as { data: { id: string } }).data.id;
        const before = await server.deadlocks();
        const statuses = await server.whileHolding(
          'select 1 from vehicle_transfers where id = ? for update',
          [transferId],
          [
            () => recipient('POST', `/api/v1/transfers/${transferId}/accept`).then((r) => r.status),
            async () => {
              await server.untilBlocked(1);
              return (await owner('DELETE', `/api/v1/vehicles/${offered}`)).status;
            },
          ],
          0,
          2
        );
        expect(statuses).toEqual([200, 404]);
        expect(await server.deadlocks()).toBe(before);
        expect(await server.query('select user_id from vehicles where id = ?', [offered])).toEqual([
          { user_id: RECIPIENT },
        ]);
      },
      TIMEOUT_MS
    );
  }
);
