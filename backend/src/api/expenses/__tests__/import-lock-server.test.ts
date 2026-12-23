import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, sql } from 'drizzle-orm';
import { bunSqlConnection, openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll, writerLock } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import { expenses, userPreferences, users, vehicles } from '../../../db/schema';
import { importLockKey } from '../import-write';
import { ExpenseRepository } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const HOLD_MS = 1500;
const SETTLE_MS = 300;
const TEST_TIMEOUT_MS = 30_000;
const USD = { seen: 'USD', fallback: 'USD' };

type ImportRows = Parameters<ExpenseRepository['importExpenses']>[0];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'CSV imports racing another connection on a real Postgres server',
  () => {
    const name = `vroom_import_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let holder: AppDb;
    let importer: AppDb;
    let accounts = 0;

    async function open(): Promise<AppDb> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(bunSqlConnection(reserved)).db as unknown as AppDb;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      holder = await open();
      importer = await open();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    async function seedAccount(): Promise<{ userId: string; vehicleId: string }> {
      const userId = `import-user-${++accounts}`;
      const vehicleId = `${userId}-car`;
      await holder
        .insert(users)
        .values({ id: userId, email: `${userId}@vroom.test`, displayName: userId });
      await holder.insert(userPreferences).values({ userId, currencyUnit: 'USD' });
      await holder.insert(vehicles).values({
        id: vehicleId,
        userId,
        make: 'Import',
        model: 'Car',
        year: 2020,
      });
      return { userId, vehicleId };
    }

    function expenseRow(vehicleId: string, n: number, keys: Record<string, unknown>) {
      return {
        vehicleId,
        category: 'misc',
        date: new Date(Date.UTC(2024, 0, 1, 12) + n * 60_000),
        expenseAmount: 1000 + n,
        ...keys,
      };
    }

    async function storedRows(userId: string) {
      return holder
        .select({
          id: expenses.id,
          clientId: expenses.clientId,
          createdAt: expenses.createdAt,
          updatedAt: expenses.updatedAt,
        })
        .from(expenses)
        .where(eq(expenses.userId, userId))
        .orderBy(expenses.clientId);
    }

    async function advisoryWaiters(): Promise<number> {
      const [row] = await admin.unsafe(
        `select count(*)::int as n from pg_locks where locktype = 'advisory' and not granted`
      );
      return Number(row?.n);
    }

    async function untilAdvisoryWaiter(): Promise<number> {
      const deadline = Date.now() + 2000;
      let waiters = await advisoryWaiters();
      while (waiters === 0 && Date.now() < deadline) {
        await sleep(20);
        waiters = await advisoryWaiters();
      }
      return waiters;
    }

    function holdImportLock(userId: string, work: (tx: AppDb) => Promise<void>) {
      const lock = writerLock(importLockKey(userId)) ?? sql`select 1`;
      const locked = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const done = holder.transaction(async (tx) => {
        await rawAll(tx, lock);
        await work(tx as unknown as AppDb);
        locked.resolve();
        await release.promise;
      });
      return { locked: locked.promise, release: release.resolve, done };
    }

    function settledWithin<T>(work: Promise<T>, ms: number): Promise<boolean> {
      return Promise.race([work.then(() => true), sleep(ms).then(() => false)]);
    }

    test(
      'a second import waits for the lock holder, then reads the key it committed',
      async () => {
        const { userId, vehicleId } = await seedAccount();
        const held = holdImportLock(userId, async (tx) => {
          await tx.insert(expenses).values({
            ...expenseRow(vehicleId, 0, { clientId: 'legacy-0' }),
            id: 'held-0',
            userId,
          });
        });
        await held.locked;
        const file = [
          expenseRow(vehicleId, 0, { clientId: 'new-0', legacyClientId: 'legacy-0' }),
        ] as ImportRows;

        const second = new ExpenseRepository(importer).importExpenses(file, userId, USD);

        expect(await untilAdvisoryWaiter()).toBe(1);
        expect(await settledWithin(second, SETTLE_MS)).toBe(false);
        held.release();
        await held.done;
        expect(await second).toEqual({ imported: 0, duplicates: 1 });
        expect((await storedRows(userId)).map(({ id, clientId }) => ({ id, clientId }))).toEqual([
          { id: 'held-0', clientId: 'new-0' },
        ]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an import queued behind the lock stamps its rows when the lock is granted',
      async () => {
        const { userId, vehicleId } = await seedAccount();
        await holder.insert(expenses).values({
          ...expenseRow(vehicleId, 0, { clientId: 'legacy-0' }),
          userId,
          createdAt: new Date(Date.now() - 3_600_000),
          updatedAt: new Date(Date.now() - 3_600_000),
        });
        const held = holdImportLock(userId, async () => undefined);
        await held.locked;
        const file = [
          expenseRow(vehicleId, 0, { clientId: 'new-0', legacyClientId: 'legacy-0' }),
          expenseRow(vehicleId, 1, { clientId: 'fresh-0' }),
        ] as ImportRows;

        const sentAt = Date.now();
        const queued = new ExpenseRepository(importer).importExpenses(file, userId, USD);
        await sleep(HOLD_MS);
        const releasedAt = Date.now();
        held.release();
        await held.done;
        const result = await queued;
        const doneAt = Date.now();

        const seconds = (ms: number) => Math.floor(ms / 1000);
        expect(seconds(releasedAt)).toBeGreaterThan(seconds(sentAt));
        expect(result).toEqual({ imported: 1, duplicates: 1 });
        const [fresh, upgraded] = await storedRows(userId);
        expect(upgraded?.clientId).toBe('new-0');
        for (const stamp of [fresh?.createdAt, fresh?.updatedAt, upgraded?.updatedAt]) {
          expect(seconds(stamp?.getTime() ?? 0)).toBeGreaterThanOrEqual(seconds(releasedAt));
          expect(seconds(stamp?.getTime() ?? 0)).toBeLessThanOrEqual(seconds(doneAt));
        }
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a duplicate-only re-import returns while a currency change holds the preference row',
      async () => {
        const { userId, vehicleId } = await seedAccount();
        const file = [0, 1, 2].map((n) =>
          expenseRow(vehicleId, n, { clientId: `key-${n}` })
        ) as ImportRows;
        const repo = new ExpenseRepository(importer);
        await repo.importExpenses(file, userId, USD);
        const locked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const currencyChange = holder.transaction(async (tx) => {
          await rawAll(
            tx,
            sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${userId} for update`
          );
          locked.resolve();
          await release.promise;
        });
        await locked.promise;

        const reimport = repo.importExpenses(file, userId, USD);
        const returnedWhileHeld = await settledWithin(reimport, 2000);
        const fresh = repo.importExpenses(
          [expenseRow(vehicleId, 3, { clientId: 'key-3' })] as ImportRows,
          userId,
          USD
        );
        const freshWaited = !(await settledWithin(fresh, SETTLE_MS));
        release.resolve();
        await currencyChange;

        expect(returnedWhileHeld).toBe(true);
        expect(await reimport).toEqual({ imported: 0, duplicates: 3 });
        expect(freshWaited).toBe(true);
        expect(await fresh).toEqual({ imported: 1, duplicates: 0 });
      },
      TEST_TIMEOUT_MS
    );
  }
);
