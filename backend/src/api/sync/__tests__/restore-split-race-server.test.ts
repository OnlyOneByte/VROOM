import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../backup';
import { restoreService } from '../restore';

const TIMEOUT_MS = 30_000;
const USER = 'restore-split-user';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a replace restore that overlaps split edits on a pooled Postgres server',
  () => {
    let server: ServerApp;
    let owner: Awaited<ReturnType<ServerApp['signIn']>>;
    let round = 0;

    beforeAll(async () => {
      server = await openServerApp();
      owner = await server.signIn(USER);
      expect((await owner('PUT', '/api/v1/settings', { currencyUnit: 'USD' })).status).toBe(200);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    async function car(): Promise<string> {
      round++;
      const res = await owner('POST', '/api/v1/vehicles', {
        make: 'Rest',
        model: `Split ${round}`,
        year: 2020,
      });
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function splitWithReading() {
      const cars = [await car(), await car()];
      const res = await owner('POST', '/api/v1/expenses/split', {
        splitConfig: { method: 'even', vehicleIds: cars },
        category: 'maintenance',
        date: '2024-02-01T00:00:00.000Z',
        totalAmount: 30,
      });
      expect(res.status).toBe(201);
      const groupId = ((await res.json()) as { data: { groupId: string } }).data.groupId;
      const readingId = `restore-reading-${round}`;
      await server.query(
        'insert into odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) values (?, ?, ?, 1000, 1704110400)',
        [readingId, cars[0] ?? '', USER]
      );
      return { cars, groupId, readingId, zip: await backupService.exportAsZip(USER) };
    }

    const restoring = (zip: Buffer) => () =>
      restoreService.restoreFromBackup(USER, zip, 'replace').then(
        () => 'restored',
        (error: unknown) => String(error)
      );

    test(
      'a split delete during the restore waits for it and both finish',
      async () => {
        const { groupId, readingId, zip } = await splitWithReading();
        const outcomes = await server.whileHolding(
          'select 1 from odometer_entries where id = ? for update',
          [readingId],
          [
            restoring(zip),
            () =>
              owner('DELETE', `/api/v1/expenses/split/${groupId}`).then((r) => String(r.status)),
          ],
          150
        );
        expect(outcomes).toEqual(['restored', '200']);
      },
      TIMEOUT_MS
    );

    test(
      'a split edit during the restore waits for it and both finish',
      async () => {
        const { cars, groupId, readingId, zip } = await splitWithReading();
        const outcomes = await server.whileHolding(
          'select 1 from odometer_entries where id = ? for update',
          [readingId],
          [
            restoring(zip),
            () =>
              owner('PUT', `/api/v1/expenses/split/${groupId}`, {
                splitConfig: { method: 'even', vehicleIds: cars },
                totalAmount: 40,
              }).then((r) => String(r.status)),
          ],
          150
        );
        expect(outcomes).toEqual(['restored', '200']);
      },
      TIMEOUT_MS
    );

    test(
      'a photo upload in flight on a car makes the restore wait, so its wipe sees the photo',
      async () => {
        const vehicleId = await car();
        const zip = await backupService.exportAsZip(USER);
        const res = await owner('POST', '/api/v1/expenses', {
          vehicleId,
          category: 'maintenance',
          date: '2024-03-01T00:00:00.000Z',
          expenseAmount: 12,
        });
        expect(res.status).toBe(201);
        const expenseId = ((await res.json()) as { data: { id: string } }).data.id;
        const stored = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const upload = appContext().asyncDb.transaction(async () => {
          await repos().photos.create({
            id: `restore-photo-${round}`,
            userId: USER,
            entityType: 'expense',
            entityId: expenseId,
            fileName: 'receipt.jpg',
            mimeType: 'image/jpeg',
            fileSize: 10,
          });
          stored.resolve();
          await gate.promise;
        });
        await stored.promise;
        const restore = restoring(zip)();
        await server.untilBlocked(1);
        gate.resolve();
        await upload;
        expect(await restore).toBe('restored');
        expect(
          await server.query('select id from photos where entity_id = ?', [expenseId])
        ).toEqual([]);
      },
      TIMEOUT_MS
    );
  }
);
