import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { and, eq, sql } from 'drizzle-orm';
import { bunSqlConnection, openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import {
  expenses,
  reminders,
  reminderVehicles,
  userPreferences,
  users,
  vehicles,
} from '../../../db/schema';
import { deleteReminderUnlinkingExpenses, updateReminderIfCurrency } from '../one-statement-writes';
import { ReminderRepository } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const HOLD_MS = 300;
const TEST_TIMEOUT_MS = 30_000;
const OWNER = 'two-conn-owner';
const CARS = ['two-conn-a', 'two-conn-b', 'two-conn-c'] as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function gate(): { opened: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'one-statement reminder writes stay correct against a concurrent writer on a real Postgres server',
  () => {
    const name = `vroom_reminders_${crypto.randomUUID().replaceAll('-', '')}`;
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

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      first = await open();
      second = await open();
      await first.insert(users).values({ id: OWNER, email: 'two@vroom.test', displayName: 'Two' });
      for (const id of CARS) {
        await first
          .insert(vehicles)
          .values({ id, userId: OWNER, make: 'Two', model: 'Conn', year: 2020 });
      }
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    async function seedReminder(
      car: string
    ): Promise<{ id: string; row: string; seen: Date | null }> {
      await first
        .insert(userPreferences)
        .values({ userId: OWNER, currencyUnit: 'BHD' })
        .onConflictDoUpdate({ target: userPreferences.userId, set: { currencyUnit: 'BHD' } });
      const [reminder] = await first
        .insert(reminders)
        .values({
          userId: OWNER,
          name: 'Oil',
          type: 'expense',
          frequency: 'monthly',
          startDate: new Date(),
          nextDueDate: new Date(Date.now() + 864e6),
          expenseAmount: 12345,
          expenseCategory: 'maintenance',
        })
        .returning();
      if (!reminder) throw new Error('seed failed');
      await first.insert(reminderVehicles).values({ reminderId: reminder.id, vehicleId: car });
      return { id: reminder.id, row: await rowVersion(reminder.id), seen: reminder.updatedAt };
    }

    async function rowVersion(id: string): Promise<string> {
      const [row] = await rawAll<{ v: string }>(
        first,
        sql`select xmin::text as v from ${reminders} where ${reminders.id} = ${id}`
      );
      return row?.v ?? '';
    }

    async function linkedCars(id: string): Promise<string[]> {
      const rows = await first
        .select({ vehicleId: reminderVehicles.vehicleId })
        .from(reminderVehicles)
        .where(eq(reminderVehicles.reminderId, id));
      return rows.map((row) => row.vehicleId).sort();
    }

    async function linkedExpenses(id: string): Promise<number> {
      const rows = await first
        .select({ id: expenses.id })
        .from(expenses)
        .where(and(eq(expenses.sourceType, 'reminder'), eq(expenses.sourceId, id)));
      return rows.length;
    }

    async function materialize(handle: AppDb, id: string): Promise<void> {
      await handle.insert(expenses).values({
        vehicleId: CARS[0],
        userId: OWNER,
        category: 'maintenance',
        expenseAmount: 12345,
        date: new Date(),
        sourceType: 'reminder',
        sourceId: id,
      });
    }

    test(
      'an edit that overlaps another relink leaves the cars it reports',
      async () => {
        const reminder = await seedReminder(CARS[0]);
        const held = gate();
        const other = second.transaction(async (tx) => {
          await new ReminderRepository(tx as unknown as AppDb).updateWithVehiclesInOpenTransaction(
            { id: reminder.id, ownerId: OWNER, fields: { name: 'Other' }, vehicleIds: [CARS[1]] },
            { seen: reminder.seen }
          );
          held.open();
          await sleep(HOLD_MS);
        });
        await held.opened;
        const fast = await updateReminderIfCurrency(
          first,
          { id: reminder.id, ownerId: OWNER, fields: { name: 'Mine' }, vehicleIds: [CARS[2]] },
          { seen: reminder.seen, row: reminder.row },
          'BHD'
        );
        await other;
        expect(fast).toBeNull();
        expect(await linkedCars(reminder.id)).toEqual([CARS[1]]);
        const reread = await new ReminderRepository(first).updateWithVehicles(
          reminder.id,
          OWNER,
          { name: 'Mine' },
          [CARS[2]],
          { seen: reminder.seen }
        );
        expect(reread.vehicleIds).toEqual([CARS[2]]);
        expect(await linkedCars(reminder.id)).toEqual([CARS[2]]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a delete during a currency rescale waits on the expenses first and changes nothing',
      async () => {
        const reminder = await seedReminder(CARS[0]);
        await materialize(first, reminder.id);
        const held = gate();
        const rescale = second.transaction(async (tx) => {
          await tx.update(expenses).set({ expenseAmount: 1235 }).where(eq(expenses.userId, OWNER));
          held.open();
          await sleep(HOLD_MS);
          await tx
            .update(reminders)
            .set({ expenseAmount: 1235 })
            .where(eq(reminders.userId, OWNER));
        });
        await held.opened;
        const deleted = await deleteReminderUnlinkingExpenses(first, reminder.id, OWNER, {
          row: reminder.row,
        });
        await rescale;
        expect(deleted).toBe(false);
        expect(await linkedExpenses(reminder.id)).toBe(1);
        const [kept] = await first.select().from(reminders).where(eq(reminders.id, reminder.id));
        expect(kept?.expenseAmount).toBe(1235);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a delete that overlaps a materializing trigger keeps the reminder and every expense link',
      async () => {
        const reminder = await seedReminder(CARS[0]);
        const held = gate();
        const trigger = second.transaction(async (tx) => {
          await tx
            .update(reminders)
            .set({ lastTriggeredAt: new Date() })
            .where(eq(reminders.id, reminder.id));
          await materialize(tx as unknown as AppDb, reminder.id);
          held.open();
          await sleep(HOLD_MS);
        });
        await held.opened;
        const deleted = await deleteReminderUnlinkingExpenses(first, reminder.id, OWNER, {
          row: reminder.row,
        });
        await trigger;
        expect(deleted).toBe(false);
        expect(await linkedExpenses(reminder.id)).toBe(1);
        expect(await linkedCars(reminder.id)).toEqual([CARS[0]]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a service that overlaps a currency rescale refuses instead of mixing scales',
      async () => {
        const reminder = await seedReminder(CARS[0]);
        const held = gate();
        const rescale = second.transaction(async (tx) => {
          await tx
            .update(userPreferences)
            .set({ currencyUnit: 'USD' })
            .where(eq(userPreferences.userId, OWNER));
          await tx
            .update(reminders)
            .set({ expenseAmount: 1235 })
            .where(eq(reminders.id, reminder.id));
          held.open();
          await sleep(HOLD_MS);
        });
        await held.opened;
        const serviced = await new ReminderRepository(first).markServicedIf(
          reminder.id,
          OWNER,
          {},
          undefined,
          { row: reminder.row, currency: 'BHD' }
        );
        await rescale;
        expect(serviced).toBeNull();
      },
      TEST_TIMEOUT_MS
    );
  }
);
