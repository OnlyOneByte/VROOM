import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, sql } from 'drizzle-orm';
import { bunSqlConnection, openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb, AppHandle } from '../../../db/handle';
import { lockVehicles } from '../../../db/row-locks';
import { expenses, userPreferences, users, vehicleFinancing, vehicles } from '../../../db/schema';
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

    async function open(): Promise<AppDb> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(bunSqlConnection(reserved)).db as unknown as AppDb;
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

    function holdWhile(
      hold: (tx: AppHandle) => Promise<void>,
      then: (tx: AppHandle) => Promise<void>
    ) {
      let markHeld: () => void = () => undefined;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        markHeld = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = first.transaction(async (tx) => {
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
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    test(
      'a car held and then deleted, cascading to its expense, while the change waits on it',
      async () => {
        await seedOwner('held-owner');
        await first
          .insert(vehicles)
          .values([car('held-car', 'held-owner'), car('kept-car', 'held-owner')]);
        await first.insert(expenses).values(
          ['held-car', 'kept-car'].map((vehicleId) => ({
            id: `${vehicleId}-fuel`,
            vehicleId,
            userId: 'held-owner',
            category: 'fuel',
            date: new Date(Date.UTC(2024, 5, 1)),
            expenseAmount: 1000,
          }))
        );
        const { held, release, holder } = holdWhile(
          async (tx) => {
            await lockVehicles(tx, ['held-car']);
          },
          async (tx) => {
            await tx.delete(vehicles).where(eq(vehicles.id, 'held-car'));
          }
        );
        await held;
        const change = updatePreferencesWithCurrency(
          second,
          'held-owner',
          { currencyUnit: 'JPY' },
          'USD'
        );
        await blockedOnALock();
        release();
        await Promise.all([holder, change]);
        expect(await price('kept-car')).toBe(3000);
        expect(await price('held-car')).toBeUndefined();
        const left = await rawAll<{ id: string; amount: number }>(
          first,
          sql`select ${expenses.id} as id, ${expenses.expenseAmount} as amount from ${expenses} where ${expenses.userId} = 'held-owner'`
        );
        expect(left.map((row) => [row.id, Number(row.amount)])).toEqual([['kept-car-fuel', 10]]);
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
        const change = updatePreferencesWithCurrency(
          second,
          'recipient',
          { currencyUnit: 'JPY' },
          'USD'
        );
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
  }
);
