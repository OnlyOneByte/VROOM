import { afterAll, beforeAll, describe, expect, setSystemTime, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, type SQL, sql } from 'drizzle-orm';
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
import { updatePreferencesWithCurrency } from '../repository';
import { DEV_SHA, devUpdatePreferencesWithCurrency } from './reference/currency-change-dev';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_POLL_MS = 10;
const SAVE_WAIT_MS = 2_000;
const STORED_AT_S = 1_743_342_200;
const HELD_FROM_S = 1_743_342_307;
const RELEASED_AT_S = 1_743_342_310;

type CurrencyChange = typeof updatePreferencesWithCurrency;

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
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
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

    const CHANGES = [
      ['this change', updatePreferencesWithCurrency],
      [`dev ${DEV_SHA.slice(0, 7)}`, devUpdatePreferencesWithCurrency],
    ] as const;

    async function ownerWithCarAndFuel(owner: string): Promise<void> {
      await seedOwner(owner);
      await first.insert(vehicles).values(car(`${owner}-car`, owner));
      await first.insert(expenses).values({
        ...fuel(`${owner}-fuel`, owner, `${owner}-car`, 1000),
        updatedAt: new Date(STORED_AT_S * 1000),
      });
    }

    async function storedFuel(owner: string) {
      const [row] = await first
        .select({ amount: expenses.expenseAmount, updatedAt: expenses.updatedAt })
        .from(expenses)
        .where(eq(expenses.id, `${owner}-fuel`));
      return { amount: row?.amount, updatedAt: (row?.updatedAt?.getTime() ?? 0) / 1000 };
    }

    async function stampAfterHeldCar(owner: string, change: CurrencyChange) {
      await ownerWithCarAndFuel(owner);
      const { held, release, holder } = holdWhile(
        async (tx) => {
          await lockVehicles(tx, [`${owner}-car`]);
        },
        async () => undefined
      );
      await held;
      try {
        setSystemTime(new Date(HELD_FROM_S * 1000));
        const changed = change(second, owner, { currencyUnit: 'JPY' });
        await blockedOnALock();
        setSystemTime(new Date(RELEASED_AT_S * 1000));
        release();
        await Promise.all([holder, changed]);
      } finally {
        setSystemTime();
      }
      return storedFuel(owner);
    }

    test(
      'a rescaled expense is stamped with the time the change got past a held car lock, as dev stamped it',
      async () => {
        const stamped = [];
        for (const [label, change] of CHANGES) {
          stamped.push(await stampAfterHeldCar(`stamp-${label.split(' ')[0]}`, change));
        }
        expect(stamped).toEqual([
          { amount: 10, updatedAt: RELEASED_AT_S },
          { amount: 10, updatedAt: RELEASED_AT_S },
        ]);
      },
      TEST_TIMEOUT_MS
    );

    async function saveWhileCarLocked(owner: string, change: CurrencyChange) {
      await ownerWithCarAndFuel(owner);
      const { held, release, holder } = holdWhile(
        async (tx) => {
          await rawAll(
            tx,
            sql`select 1 from ${expenses} where ${expenses.id} = ${`${owner}-fuel`} for no key update`
          );
        },
        async () => undefined
      );
      await held;
      const changed = change(second, owner, { currencyUnit: 'JPY' });
      await blockedOnALock();
      const saved = third
        .insert(expenses)
        .values(fuel(`${owner}-saved`, owner, `${owner}-car`, 1000))
        .then(() => 'saved');
      const outcome = await Promise.race([saved, Bun.sleep(SAVE_WAIT_MS).then(() => 'waiting')]);
      release();
      await Promise.all([holder, changed, saved]);
      return outcome;
    }

    test(
      'an expense saved for a car the change has locked is not held up by the change, as on dev',
      async () => {
        const outcomes = [];
        for (const [label, change] of CHANGES) {
          outcomes.push(await saveWhileCarLocked(`saved-${label.split(' ')[0]}`, change));
        }
        expect(outcomes).toEqual(['saved', 'saved']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'two currency changes on an account with no preferences row serialize on the row the first one creates, so amounts convert once',
      async () => {
        const owner = 'no-prefs-owner';
        await first
          .insert(users)
          .values({ id: owner, email: `${owner}@vroom.test`, displayName: owner });
        await first.insert(vehicles).values(car('no-prefs-car', owner));
        await first.insert(expenses).values(fuel('no-prefs-fuel', owner, 'no-prefs-car', 1000));
        let changing = 0;
        const firstChange = holdWhile(
          async (tx) => {
            changing = await backendPid(tx);
            await updatePreferencesWithCurrency(first, owner, { currencyUnit: 'JPY' });
          },
          async () => undefined
        );
        await firstChange.held;
        const secondChange = updatePreferencesWithCurrency(second, owner, { currencyUnit: 'JPY' });
        await blockedBy(changing);
        firstChange.release();
        await Promise.all([firstChange.holder, secondChange]);
        expect(await price('no-prefs-car')).toBe(3000);
        expect(await legAmounts(owner)).toEqual([['no-prefs-fuel', 10]]);
        const rows = await first
          .select({ currency: userPreferences.currencyUnit })
          .from(userPreferences)
          .where(eq(userPreferences.userId, owner));
        expect(rows).toEqual([{ currency: 'JPY' }]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
