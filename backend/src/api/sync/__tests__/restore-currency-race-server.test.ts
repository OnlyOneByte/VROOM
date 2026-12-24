import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { ConflictError } from '../../../errors';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../backup';
import { restoreService } from '../restore';

const TIMEOUT_MS = 30_000;
const USER = 'restore-user';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a restore that overlaps a currency change on a pooled Postgres server',
  () => {
    let server: ServerApp;

    beforeAll(async () => {
      server = await openServerApp();
      const owner = await server.signIn(USER);
      expect((await owner('PUT', '/api/v1/settings', { currencyUnit: 'USD' })).status).toBe(200);
      const car = await owner('POST', '/api/v1/vehicles', {
        make: 'Rest',
        model: 'Ore',
        year: 2020,
      });
      expect(car.status).toBeLessThan(300);
    }, TIMEOUT_MS);

    afterAll(() => server?.close());

    test(
      'waits for a currency change in flight and then refuses the backup',
      async () => {
        const zip = await backupService.exportAsZip(USER);
        const [outcome] = await server.whileHolding(
          "with held as (select 1 from user_preferences where user_id = ? for update) update user_preferences set currency_unit = 'JPY' where user_id = ? and exists (select 1 from held)",
          [USER, USER],
          [
            () =>
              restoreService.restoreFromBackup(USER, zip, 'replace').then(
                () => 'restored',
                (error: unknown) => (error instanceof ConflictError ? 'refused' : String(error))
              ),
          ]
        );
        expect(outcome).toBe('refused');
      },
      TIMEOUT_MS
    );

    async function accountWithReading(id: string) {
      const user = await server.signIn(id);
      expect((await user('PUT', '/api/v1/settings', { currencyUnit: 'JPY' })).status).toBe(200);
      const car = await user('POST', '/api/v1/vehicles', { make: 'Yen', model: 'Car', year: 2020 });
      const carId = ((await car.json()) as { data: { id: string } }).data.id;
      const expense = await user('POST', '/api/v1/expenses', {
        vehicleId: carId,
        category: 'maintenance',
        date: '2024-02-01T00:00:00.000Z',
        expenseAmount: 500,
      });
      expect(expense.status).toBe(201);
      const inYen = await backupService.exportAsZip(id);
      expect((await user('PUT', '/api/v1/settings', { currencyUnit: 'USD' })).status).toBe(200);
      const readingId = `${id}-reading`;
      await server.query(
        'insert into odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) values (?, ?, ?, 1000, 1704110400)',
        [readingId, carId, id]
      );
      return { user, inYen, readingId };
    }

    async function account(id: string) {
      const [row] = await server.query<{ currency: string; amount: number }>(
        'select p.currency_unit as currency, e.expense_amount::int as amount from user_preferences p join expenses e on e.user_id = p.user_id where p.user_id = ?',
        [id]
      );
      return row;
    }

    const outcomeOf = (restore: Promise<unknown>) =>
      restore.then(
        () => 'restored',
        (error: unknown) => (error instanceof ConflictError ? 'refused' : String(error))
      );

    test(
      'a merge that waits on a replace restore checks the currency the replace wrote',
      async () => {
        const id = 'restore-merge-user';
        const { inYen, readingId } = await accountWithReading(id);
        const inDollars = await backupService.exportAsZip(id);
        const outcomes = await server.whileHolding(
          'select 1 from odometer_entries where id = ? for update',
          [readingId],
          [
            () => outcomeOf(restoreService.restoreFromBackup(id, inYen, 'replace')),
            () => outcomeOf(restoreService.restoreFromBackup(id, inDollars, 'merge')),
          ],
          150,
          2
        );
        expect(outcomes).toEqual(['restored', 'refused']);
        expect(await account(id)).toEqual({ currency: 'JPY', amount: 500 });
      },
      TIMEOUT_MS
    );

    test(
      'a currency change that waits on a replace restore rescales from the restored currency',
      async () => {
        const id = 'restore-rescale-user';
        const { user, inYen, readingId } = await accountWithReading(id);
        const outcomes = await server.whileHolding(
          'select 1 from odometer_entries where id = ? for update',
          [readingId],
          [
            () => outcomeOf(restoreService.restoreFromBackup(id, inYen, 'replace')),
            () =>
              user('PUT', '/api/v1/settings', { currencyUnit: 'USD' }).then((r) =>
                String(r.status)
              ),
          ],
          150,
          2
        );
        expect(outcomes).toEqual(['restored', '200']);
        expect(await account(id)).toEqual({ currency: 'USD', amount: 50_000 });
      },
      TIMEOUT_MS
    );
  }
);
