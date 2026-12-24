import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, type SQL, sql } from 'drizzle-orm';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
} from '../../../app-context';
import { bunSqlConnection, openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb, AppHandle } from '../../../db/handle';
import { lockVehicles } from '../../../db/row-locks';
import {
  expenses,
  insurancePolicies,
  insuranceTerms,
  insuranceTermVehicles,
  reminders,
  userPreferences,
  users,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { backupService } from '../../sync/backup';
import { restoreService } from '../../sync/restore';
import { updatePreferencesWithCurrency } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_POLL_MS = 10;

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a currency change on a real Postgres server locks parents before children',
  () => {
    const name = `vroom_currency_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let first: AppDb;
    let second: AppDb;
    let third: AppDb;
    let restorer: AppDb;
    let installedBefore: AppContext | null = null;

    async function openPostgres() {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(bunSqlConnection(reserved)).db;
    }

    async function open(): Promise<AppDb> {
      return (await openPostgres()) as unknown as AppDb;
    }

    async function blockedOnALock(): Promise<void> {
      const deadline = Date.now() + TEST_TIMEOUT_MS / 2;
      while (Date.now() < deadline) {
        const [row] = await admin.unsafe(
          `select count(*)::int as n from pg_stat_activity where datname = $1 and wait_event_type = 'Lock'`,
          [name]
        );
        if (Number(row?.n) > 0) return;
        await Bun.sleep(WAIT_POLL_MS);
      }
      throw new Error('the currency change never waited on a lock');
    }

    async function backendPid(tx: AppHandle): Promise<number> {
      const [row] = await rawAll<{ pid: number }>(tx, sql`select pg_backend_pid() as pid`);
      return Number(row?.pid);
    }

    async function blockedBy(pid: number): Promise<void> {
      const deadline = Date.now() + TEST_TIMEOUT_MS / 2;
      while (Date.now() < deadline) {
        const [row] = await admin.unsafe(
          `select count(*)::int as n from pg_stat_activity where datname = $1 and $2 = any(pg_blocking_pids(pid))`,
          [name, pid]
        );
        if (Number(row?.n) > 0) return;
        await Bun.sleep(WAIT_POLL_MS);
      }
      throw new Error(`nothing waited on backend ${pid}`);
    }

    function holdWhile(
      hold: (tx: AppHandle) => Promise<void>,
      then: (tx: AppHandle) => Promise<void>,
      holderDb: () => AppDb = () => first
    ) {
      let markHeld: () => void = () => undefined;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        markHeld = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = holderDb().transaction(async (tx) => {
        await hold(tx);
        markHeld();
        await released;
        await then(tx);
      });
      return { held, release, holder };
    }

    async function seedOwner(owner: string): Promise<void> {
      await first
        .insert(users)
        .values({ id: owner, email: `${owner}@vroom.test`, displayName: owner });
      await first.insert(userPreferences).values({ userId: owner, currencyUnit: 'USD' });
    }

    const car = (id: string, userId: string) => ({
      id,
      userId,
      make: 'Lock',
      model: 'Car',
      year: 2020,
      purchasePrice: 300000,
    });

    async function price(id: string): Promise<number | null | undefined> {
      const [row] = await first
        .select({ price: vehicles.purchasePrice })
        .from(vehicles)
        .where(eq(vehicles.id, id));
      return row?.price;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      first = await open();
      second = await open();
      third = await open();
      try {
        installedBefore = appContext();
      } catch {
        installedBefore = null;
      }
      const restoring = await openPostgres();
      installAppContext(createPostgresAppContext(restoring));
      restorer = restoring as unknown as AppDb;
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (installedBefore) installAppContext(installedBefore);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    const DAY = new Date(Date.UTC(2024, 5, 1));

    const fuel = (
      id: string,
      userId: string,
      vehicleId: string,
      amount: number,
      group?: string
    ) => ({
      id,
      vehicleId,
      userId,
      category: 'fuel',
      date: DAY,
      expenseAmount: amount,
      groupId: group ?? null,
      groupTotal: group ? 100 : null,
    });

    async function amounts(rows: SQL): Promise<[string, number][]> {
      const found = await rawAll<{ id: string; amount: number }>(first, rows);
      return found.map((row) => [row.id, Number(row.amount)]);
    }

    const legAmounts = (userId: string) =>
      amounts(
        sql`select ${expenses.id} as id, ${expenses.expenseAmount} as amount from ${expenses} where ${expenses.userId} = ${userId} order by ${expenses.id}`
      );

    const shareAmounts = (termId: string) =>
      amounts(
        sql`select ${insuranceTermVehicles.vehicleId} as id, ${insuranceTermVehicles.premiumAmount} as amount from ${insuranceTermVehicles} where ${insuranceTermVehicles.termId} = ${termId} order by ${insuranceTermVehicles.vehicleId}`
      );

    test(
      'a car held and then deleted while the change waits on it leaves its surviving split leg and premium share rescaled as dev did',
      async () => {
        const owner = 'held-owner';
        await seedOwner(owner);
        await first.insert(vehicles).values([car('a-kept-car', owner), car('z-held-car', owner)]);
        await first
          .insert(expenses)
          .values([
            fuel('a-held-leg', owner, 'z-held-car', 50, 'held-group'),
            fuel('b-kept-leg', owner, 'a-kept-car', 50, 'held-group'),
            fuel('held-car-fuel', owner, 'z-held-car', 1000),
            fuel('kept-car-fuel', owner, 'a-kept-car', 1000),
          ]);
        await first
          .insert(insurancePolicies)
          .values({ id: `${owner}-policy`, userId: owner, company: 'Co' });
        await first.insert(insuranceTerms).values({
          id: `${owner}-term`,
          policyId: `${owner}-policy`,
          startDate: DAY,
          endDate: new Date(Date.UTC(2025, 5, 1)),
        });
        await first.insert(insuranceTermVehicles).values([
          { termId: `${owner}-term`, vehicleId: 'a-kept-car', position: 0, premiumAmount: 149 },
          { termId: `${owner}-term`, vehicleId: 'z-held-car', position: 1, premiumAmount: 149 },
        ]);
        const { held, release, holder } = holdWhile(
          async (tx) => {
            await lockVehicles(tx, ['z-held-car']);
          },
          async (tx) => {
            await tx.delete(vehicles).where(eq(vehicles.id, 'z-held-car'));
          }
        );
        await held;
        const change = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedOnALock();
        release();
        await Promise.all([holder, change]);
        expect(await price('a-kept-car')).toBe(3000);
        expect(await price('z-held-car')).toBeUndefined();
        expect(await legAmounts(owner)).toEqual([
          ['b-kept-leg', 1],
          ['kept-car-fuel', 10],
        ]);
        expect(await shareAmounts(`${owner}-term`)).toEqual([['a-kept-car', 1]]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'waiting on a car whose delete prunes an absolute split, it rescales the surviving allocation and leaves the car deleted',
      async () => {
        const owner = 'fallback-owner';
        await seedOwner(owner);
        await first.insert(vehicles).values([car('fb-held', owner), car('fb-kept', owner)]);
        const split = (allocations: { vehicleId: string; amount: number }[]) => ({
          method: 'absolute' as const,
          allocations,
        });
        await first.insert(reminders).values({
          id: 'fb-reminder',
          userId: owner,
          name: 'R',
          type: 'expense',
          frequency: 'monthly',
          startDate: DAY,
          expenseAmount: 1500,
          expenseSplitConfig: split([
            { vehicleId: 'fb-held', amount: 800 },
            { vehicleId: 'fb-kept', amount: 700 },
          ]),
        });
        const { held, release, holder } = holdWhile(
          async (tx) => {
            await lockVehicles(tx, ['fb-held']);
          },
          async (tx) => {
            await tx.delete(vehicles).where(eq(vehicles.id, 'fb-held'));
            await tx
              .update(reminders)
              .set({
                expenseAmount: 700,
                expenseSplitConfig: split([{ vehicleId: 'fb-kept', amount: 700 }]),
              })
              .where(eq(reminders.id, 'fb-reminder'));
          }
        );
        await held;
        const change = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedOnALock();
        release();
        await Promise.all([holder, change]);
        expect(await price('fb-held')).toBeUndefined();
        expect(await price('fb-kept')).toBe(3000);
        const [reminder] = await first
          .select({
            amount: reminders.expenseAmount,
            split: reminders.expenseSplitConfig,
          })
          .from(reminders)
          .where(eq(reminders.id, 'fb-reminder'));
        expect(reminder).toEqual({
          amount: 7,
          split: split([{ vehicleId: 'fb-kept', amount: 7 }]),
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car handed over while the change waits on the preferences lock is rescaled with its financing',
      async () => {
        await seedOwner('giver');
        await seedOwner('recipient');
        await first.insert(vehicles).values(car('handed-car', 'giver'));
        await first.insert(vehicleFinancing).values({
          id: 'handed-loan',
          vehicleId: 'handed-car',
          provider: 'Bank',
          originalAmount: 1000000,
          termMonths: 36,
          startDate: new Date(Date.UTC(2024, 5, 1)),
          paymentAmount: 30000,
        });
        const { held, release, holder } = holdWhile(
          async (tx) => {
            await rawAll(
              tx,
              sql`select 1 from ${userPreferences} where ${userPreferences.userId} in ('giver', 'recipient') for key share`
            );
          },
          async (tx) => {
            await tx
              .update(vehicles)
              .set({ userId: 'recipient' })
              .where(eq(vehicles.id, 'handed-car'));
          }
        );
        await held;
        const change = updatePreferencesWithCurrency(second, 'recipient', { currencyUnit: 'JPY' });
        await blockedOnALock();
        release();
        await Promise.all([holder, change]);
        expect(await price('handed-car')).toBe(3000);
        const [loan] = await first
          .select({ amount: vehicleFinancing.originalAmount })
          .from(vehicleFinancing)
          .where(eq(vehicleFinancing.id, 'handed-loan'));
        expect(loan?.amount).toBe(10000);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car added while the change waits on the preferences lock and then held for its delete leaves the surviving premium share rescaled as dev did',
      async () => {
        const owner = 'late-owner';
        const term = `${owner}-term`;
        await seedOwner(owner);
        await first.insert(vehicles).values(car('a-late-kept', owner));
        await first
          .insert(insurancePolicies)
          .values({ id: `${owner}-policy`, userId: owner, company: 'Co' });
        await first.insert(insuranceTerms).values({
          id: term,
          policyId: `${owner}-policy`,
          startDate: DAY,
          endDate: new Date(Date.UTC(2025, 5, 1)),
        });
        await first
          .insert(insuranceTermVehicles)
          .values({ termId: term, vehicleId: 'a-late-kept', position: 0, premiumAmount: 149 });
        const preferences = holdWhile(
          async (tx) => {
            await rawAll(
              tx,
              sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${owner} for key share`
            );
          },
          async () => undefined
        );
        await preferences.held;
        const change = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedOnALock();
        await third.insert(vehicles).values(car('z-late-added', owner));
        await third
          .insert(insuranceTermVehicles)
          .values({ termId: term, vehicleId: 'z-late-added', position: 1, premiumAmount: 149 });
        const removal = holdWhile(
          async (tx) => {
            await tx.delete(vehicles).where(eq(vehicles.id, 'z-late-added'));
          },
          async () => undefined,
          () => third
        );
        await removal.held;
        preferences.release();
        await preferences.holder;
        await blockedOnALock();
        removal.release();
        await Promise.all([removal.holder, change]);
        expect(await price('a-late-kept')).toBe(3000);
        expect(await price('z-late-added')).toBeUndefined();
        expect(await shareAmounts(term)).toEqual([['a-late-kept', 1]]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a car restored while the parent scan waits and then held for its delete leaves the surviving premium share and split leg rescaled as dev did',
      async () => {
        const owner = 'restored-owner';
        const term = `${owner}-term`;
        await seedOwner(owner);
        await first
          .insert(vehicles)
          .values([car('a-restored-kept', owner), car('m-restored-held', owner)]);
        await first
          .insert(insurancePolicies)
          .values({ id: `${owner}-policy`, userId: owner, company: 'Co' });
        await first.insert(insuranceTerms).values({
          id: term,
          policyId: `${owner}-policy`,
          startDate: DAY,
          endDate: new Date(Date.UTC(2025, 5, 1)),
        });
        await first
          .insert(insuranceTermVehicles)
          .values({ termId: term, vehicleId: 'a-restored-kept', position: 0, premiumAmount: 149 });
        const otherCar = holdWhile(
          async (tx) => {
            await lockVehicles(tx, ['m-restored-held']);
          },
          async () => undefined
        );
        await otherCar.held;
        const change = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedOnALock();
        await third.transaction(async (tx) => {
          await tx.insert(vehicles).values(car('z-restored-new', owner));
          await tx.insert(vehicleFinancing).values({
            id: 'restored-loan',
            vehicleId: 'z-restored-new',
            provider: 'Bank',
            originalAmount: 1000000,
            termMonths: 36,
            startDate: DAY,
            paymentAmount: 30000,
          });
          await tx
            .insert(insuranceTermVehicles)
            .values({ termId: term, vehicleId: 'z-restored-new', position: 1, premiumAmount: 149 });
          await tx
            .insert(expenses)
            .values([
              fuel('a-restored-new-leg', owner, 'z-restored-new', 50, 'restored-group'),
              fuel('z-restored-held-leg', owner, 'm-restored-held', 50, 'restored-group'),
            ]);
        });
        let deleter = 0;
        const removal = holdWhile(
          async (tx) => {
            deleter = await backendPid(tx);
            await tx.delete(vehicles).where(eq(vehicles.id, 'z-restored-new'));
          },
          async () => undefined,
          () => third
        );
        await removal.held;
        otherCar.release();
        await otherCar.holder;
        await blockedBy(deleter);
        removal.release();
        await Promise.all([removal.holder, change]);
        expect(await price('a-restored-kept')).toBe(3000);
        expect(await price('m-restored-held')).toBe(3000);
        expect(await price('z-restored-new')).toBeUndefined();
        expect(await shareAmounts(term)).toEqual([['a-restored-kept', 1]]);
        expect(await legAmounts(owner)).toEqual([['z-restored-held-leg', 1]]);
      },
      TEST_TIMEOUT_MS
    );

    async function backupWithNewExpense(owner: string, vehicleId: string, id: string) {
      await first.insert(expenses).values(fuel(id, owner, vehicleId, 1000));
      const zip = await backupService.exportAsZip(owner);
      await first.delete(expenses).where(eq(expenses.id, id));
      return zip;
    }

    test(
      'a merge restore past its currency check makes the change wait for it, so the change rescales what it restored',
      async () => {
        const owner = 'restore-first-owner';
        const other = 'restore-first-other';
        await seedOwner(owner);
        await seedOwner(other);
        await first
          .insert(vehicles)
          .values([
            car('a-restore-first', owner),
            car('z-restore-first', owner),
            car('restore-first-others-car', other),
          ]);
        const zip = await backupWithNewExpense(owner, 'a-restore-first', 'restore-first-fuel');
        const restoring = await backendPid(restorer);
        let holding = 0;
        const sameId = holdWhile(
          async (tx) => {
            holding = await backendPid(tx);
            await tx
              .insert(expenses)
              .values(fuel('restore-first-fuel', other, 'restore-first-others-car', 5));
          },
          async () => {
            throw new Error('rolled back');
          }
        );
        await sameId.held;
        const restore = restoreService.restoreFromBackup(owner, zip, 'merge');
        await blockedBy(holding);
        const change = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedBy(restoring);
        sameId.release();
        await expect(sameId.holder).rejects.toThrow('rolled back');
        expect((await restore).success).toBe(true);
        await change;
        expect(await price('a-restore-first')).toBe(3000);
        expect(await legAmounts(owner)).toEqual([['restore-first-fuel', 10]]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a merge restore that starts while the change holds the preferences row waits for it and is refused in the new currency',
      async () => {
        const owner = 'restore-late-owner';
        await seedOwner(owner);
        await first
          .insert(vehicles)
          .values([car('a-restore-late', owner), car('z-restore-late', owner)]);
        const zip = await backupWithNewExpense(owner, 'a-restore-late', 'restore-late-fuel');
        const changing = await backendPid(second);
        let holding = 0;
        const otherCar = holdWhile(
          async (tx) => {
            holding = await backendPid(tx);
            await lockVehicles(tx, ['z-restore-late']);
          },
          async () => undefined
        );
        await otherCar.held;
        const change = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedBy(holding);
        const restore = restoreService.restoreFromBackup(owner, zip, 'merge').then(
          () => null,
          (error: unknown) => (error instanceof Error ? error.message : String(error))
        );
        await blockedBy(changing);
        otherCar.release();
        await Promise.all([otherCar.holder, change]);
        expect(await restore).toStartWith('The currency changed');
        expect(await price('a-restore-late')).toBe(3000);
        expect(await price('z-restore-late')).toBe(3000);
        expect(await legAmounts(owner)).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
