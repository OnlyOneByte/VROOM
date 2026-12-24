import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { appContext, repos } from '../../../app-context';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { AppError } from '../../../errors';
import { activityChecksSettled } from '../../../middleware/activity';
import {
  openServerApp,
  SERVER_URL,
  type ServerApp,
} from '../../../test-helpers/postgres-server-app';
import { backupService } from '../backup';
import { restoreService } from '../restore';
import { pauseFirstCallBefore, RECORDS_CONFLICT, reachedWithin } from './money-lock-fixtures';

const TIMEOUT_MS = 30_000;
const USER = 'restore-split-user';
const SCALE_CHANGED = 'The currency changed while this was being saved. Reload and try again';
const OFFER_CHANGED = 'This offer changed in the meantime. Reload and try again.';
const CAR_CHANGED = 'This car changed owners or was removed while saving. Reload and try again.';

type Request = Awaited<ReturnType<ServerApp['signIn']>>;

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

    async function carOf(request: Request = owner): Promise<string> {
      round++;
      const res = await request('POST', '/api/v1/vehicles', {
        make: 'Rest',
        model: `Split ${round}`,
        year: 2020,
      });
      expect(res.status).toBe(201);
      return ((await res.json()) as { data: { id: string } }).data.id;
    }

    async function splitOf(request: Request = owner) {
      const cars = [await carOf(request), await carOf(request)];
      const res = await request('POST', '/api/v1/expenses/split', {
        splitConfig: { method: 'even', vehicleIds: cars },
        category: 'maintenance',
        date: '2024-02-01T00:00:00.000Z',
        totalAmount: 30,
      });
      expect(res.status).toBe(201);
      return { cars, groupId: ((await res.json()) as { data: { groupId: string } }).data.groupId };
    }

    async function splitWithReading() {
      const { cars, groupId } = await splitOf();
      const readingId = `restore-reading-${round}`;
      await server.query(
        'insert into odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) values (?, ?, ?, 1000, 1704110400)',
        [readingId, cars[0] ?? '', USER]
      );
      return { cars, groupId, readingId, zip: await backupService.exportAsZip(USER) };
    }

    const restoring =
      (zip: Buffer, userId = USER) =>
      () =>
        restoreService.restoreFromBackup(userId, zip, 'replace').then(
          () => 'restored',
          (error: unknown) =>
            error instanceof AppError ? `${error.statusCode} ${error.message}` : String(error)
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
        const vehicleId = await carOf();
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

    let accounts = 0;

    async function account(): Promise<{ id: string; request: Request }> {
      const id = `restore-split-account-${++accounts}`;
      return { id, request: await server.signIn(id) };
    }

    const setCurrencyRow = (userId: string, currency: string) =>
      server.query('update user_preferences set currency_unit = ? where user_id = ?', [
        currency,
        userId,
      ]);

    async function backupIn(userId: string, currency: string): Promise<Buffer> {
      const [previous] = await currencies(userId);
      await setCurrencyRow(userId, currency);
      const zip = await backupService.exportAsZip(userId);
      await setCurrencyRow(userId, previous ?? 'USD');
      return zip;
    }

    const legs = async (groupId: string) =>
      (
        await server.query<{ amount: number }>(
          'select expense_amount::int as amount from expenses where group_id = ? order by vehicle_id',
          [groupId]
        )
      ).map((row) => row.amount);

    const currencies = async (userId: string) =>
      (
        await server.query<{ currency: string }>(
          'select currency_unit as currency from user_preferences where user_id = ?',
          [userId]
        )
      ).map((row) => row.currency);

    const dropSettingsRow = (userId: string) =>
      server.query('delete from user_preferences where user_id = ?', [userId]);

    const responseOutcome = async (response: Response) =>
      response.ok
        ? String(response.status)
        : `${response.status} ${((await response.json()) as { error: { message: string } }).error.message}`;

    const editTo =
      (request: Request, { cars, groupId }: { cars: string[]; groupId: string }) =>
      () =>
        request('PUT', `/api/v1/expenses/split/${groupId}`, {
          splitConfig: { method: 'even', vehicleIds: cars },
          totalAmount: 12,
        }).then(responseOutcome);

    const behindWaiters =
      <T>(count: number, run: () => Promise<T>) =>
      async () => {
        await server.untilBlocked(count);
        return run();
      };

    const setLanguage = (userId: string, language: string) =>
      server.query('update user_preferences set language = ? where user_id = ?', [
        language,
        userId,
      ]);

    async function withoutSettingsRow(userId: string): Promise<void> {
      await activityChecksSettled();
      await dropSettingsRow(userId);
      expect(await currencies(userId), 'the account has no settings row').toEqual([]);
    }

    async function tupleLocksOn(table: 'vehicles' | 'user_preferences') {
      const rows = await server.query<{ granted: boolean; n: number }>(
        `select granted, count(*)::int as n from pg_locks where locktype = 'tuple' and relation = '${table}'::regclass group by granted`
      );
      return {
        queueHeads: rows.find((row) => row.granted)?.n ?? 0,
        queued: rows.find((row) => !row.granted)?.n ?? 0,
      };
    }

    test(
      'a split edit that waits on a replace into another currency is refused',
      async () => {
        const { id, request } = await account();
        const split = await splitOf(request);
        const zip = await backupIn(id, 'JPY');
        const backupLegs = await legs(split.groupId);
        expect(await currencies(id)).toEqual(['USD']);
        const outcomes = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [id],
          [restoring(zip, id), behindWaiters(1, editTo(request, split))],
          0,
          2
        );
        expect({
          outcomes,
          legs: await legs(split.groupId),
          currency: await currencies(id),
        }).toEqual({
          outcomes: ['restored', `409 ${SCALE_CHANGED}`],
          legs: backupLegs,
          currency: ['JPY'],
        });
      },
      TIMEOUT_MS
    );

    const legCars = async (groupId: string) =>
      (
        await server.query<{ car: string }>(
          'select vehicle_id as car from expenses where group_id = ? order by vehicle_id',
          [groupId]
        )
      ).map((row) => row.car);

    test(
      "a split edit that waits on a same-currency replace moving a leg to a car its editor can't write is refused",
      async () => {
        const { id, request } = await account();
        const editor = await account();
        const split = await splitOf(request);
        const [kept, moved] = split.cars;
        const otherCar = await carOf(request);
        for (const vehicleId of split.cars) {
          const invite = await request('POST', '/api/v1/shares', {
            vehicleId,
            email: `${editor.id}@vroom.test`,
            level: 'editor',
          });
          const shareId = ((await invite.json()) as { data: { id: string } }).data.id;
          const accepted = await editor.request('POST', `/api/v1/shares/${shareId}/accept`);
          expect(accepted.status).toBe(200);
        }
        expect(await currencies(id), 'the account has a USD settings row').toEqual(['USD']);
        const moveLeg = (from: string, to: string) =>
          server.query('update expenses set vehicle_id = ? where group_id = ? and vehicle_id = ?', [
            to,
            split.groupId,
            from,
          ]);
        await moveLeg(moved ?? '', otherCar);
        const zip = await backupService.exportAsZip(id);
        const backupCars = await legCars(split.groupId);
        const backupLegs = await legs(split.groupId);
        await moveLeg(otherCar, moved ?? '');
        expect(await legCars(split.groupId)).toEqual([kept, moved].sort());
        expect(backupCars).toEqual([kept, otherCar].sort());
        const outcomes = await server.whileHolding(
          'select 1 from user_preferences where user_id = ? for update',
          [id],
          [restoring(zip, id), behindWaiters(1, editTo(editor.request, split))],
          0,
          2
        );
        expect({
          outcomes,
          cars: await legCars(split.groupId),
          legs: await legs(split.groupId),
          currency: await currencies(id),
        }).toEqual({
          outcomes: ['restored', `409 ${CAR_CHANGED}`],
          cars: backupCars,
          legs: backupLegs,
          currency: ['USD'],
        });
      },
      TIMEOUT_MS
    );

    test(
      'a split edit in an account with no settings row holds the replace off',
      async () => {
        const { id, request } = await account();
        const split = await splitOf(request);
        const zip = await backupIn(id, 'JPY');
        const backupLegs = await legs(split.groupId);
        await withoutSettingsRow(id);
        const paused = pauseFirstCallBefore(repos().expenses, 'updateSplitExpense');
        try {
          const edit = editTo(request, split)();
          expect(await reachedWithin(paused.reached), 'the edit paused').toBe(true);
          const restore = restoring(zip, id)();
          const replaceWaited = await server.untilBlocked(1).then(
            () => true,
            () => false
          );
          const settingsQueue = await tupleLocksOn('user_preferences');
          paused.resume();
          const outcomes = await Promise.all([restore, edit]);
          expect({
            replaceWaited,
            settingsQueue,
            outcomes,
            legs: await legs(split.groupId),
          }).toEqual({
            replaceWaited: true,
            settingsQueue: { queueHeads: 1, queued: 0 },
            outcomes: ['restored', '200'],
            legs: backupLegs,
          });
        } finally {
          paused.restore();
        }
      },
      TIMEOUT_MS
    );

    test(
      'a split edit that creates the settings row after the replace checked for it rolls the replace back',
      async () => {
        const { id, request } = await account();
        const split = await splitOf(request);
        const zip = await backupIn(id, 'JPY');
        await withoutSettingsRow(id);
        let rowsWhenEditStarts: string[] | undefined;
        const before = await server.deadlocks();
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [[...split.cars].sort()[0] ?? ''],
          [
            restoring(zip, id),
            behindWaiters(1, async () => {
              rowsWhenEditStarts = await currencies(id);
              return editTo(request, split)();
            }),
          ],
          0,
          2
        );
        expect({
          rowsWhenEditStarts,
          outcomes,
          deadlocks: (await server.deadlocks()) - before,
          legs: await legs(split.groupId),
          currency: await currencies(id),
        }).toEqual({
          rowsWhenEditStarts: [],
          outcomes: [`409 ${RECORDS_CONFLICT}`, '200'],
          deadlocks: 0,
          legs: [600, 600],
          currency: ['USD'],
        });
      },
      TIMEOUT_MS
    );

    test(
      'an acceptance and a replace by an owner with no settings row both settle',
      async () => {
        const seller = await account();
        const buyer = await account();
        const vehicleId = await carOf(seller.request);
        await withoutSettingsRow(seller.id);
        const zip = await backupService.exportAsZip(seller.id);
        const invite = await seller.request('POST', '/api/v1/shares', {
          vehicleId,
          email: `${buyer.id}@vroom.test`,
          level: 'editor',
        });
        const shareId = ((await invite.json()) as { data: { id: string } }).data.id;
        expect((await buyer.request('POST', `/api/v1/shares/${shareId}/accept`)).status).toBe(200);
        const offer = await seller.request('POST', '/api/v1/transfers', {
          vehicleId,
          toUserId: buyer.id,
        });
        expect(offer.status, await offer.clone().text()).toBe(201);
        const transferId = ((await offer.json()) as { data: { id: string } }).data.id;
        await withoutSettingsRow(seller.id);
        let carQueue: Awaited<ReturnType<typeof tupleLocksOn>> | undefined;
        const accept = behindWaiters(1, async () => {
          const response = buyer
            .request('POST', `/api/v1/transfers/${transferId}/accept`)
            .then(responseOutcome);
          await server.untilBlocked(2);
          carQueue = await tupleLocksOn('vehicles');
          return response;
        });
        const before = await server.deadlocks();
        const outcomes = await server.whileHolding(
          'select 1 from vehicles where id = ? for update',
          [vehicleId],
          [restoring(zip, seller.id), accept],
          0,
          2
        );
        expect({
          carQueue,
          outcomes,
          deadlocks: (await server.deadlocks()) - before,
        }).toEqual({
          carQueue: { queueHeads: 1, queued: 1 },
          outcomes: ['restored', `409 ${OFFER_CHANGED}`],
          deadlocks: 0,
        });
      },
      TIMEOUT_MS
    );

    test(
      "a replace that locked a settings row writes the backup's currency onto it",
      async () => {
        const { id, request } = await account();
        await carOf(request);
        expect(await currencies(id)).toEqual(['USD']);
        await setLanguage(id, 'fr');
        const zip = await backupIn(id, 'KWD');
        await setLanguage(id, 'es');
        expect(await restoring(zip, id)()).toBe('restored');
        expect(
          await server.query(
            'select currency_unit, language from user_preferences where user_id = ?',
            [id]
          )
        ).toEqual([{ currency_unit: 'KWD', language: 'fr' }]);
      },
      TIMEOUT_MS
    );
  }
);
