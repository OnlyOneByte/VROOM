import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, sql } from 'drizzle-orm';
import { PhotoRepository } from '../../api/photos/photo-repository';
import {
  PreferencesRepository,
  updatePreferencesWithCurrency,
} from '../../api/settings/repository';
import { lockForMove } from '../../api/transfers/accept';
import { ConflictError } from '../../errors';
import { changeShareRole, shareRoleId, syncBuiltInRoles } from '../../permissions/grants';
import { bunSqlConnection, openAsyncPostgres } from '../async-postgres';
import type { AsyncAppDatabase } from '../async-sqlite';
import { bunSqlStart } from '../connection';
import { rawAll } from '../dialect';
import { ACTIVE_DIALECT } from '../dialect/active';
import { lockVehicles, vehicleLocks, writeUnderLocks } from '../row-locks';
import {
  reminders,
  reminderVehicles,
  roleAssignments,
  shareNotifications,
  userPreferences,
  users,
  vehicleShares,
  vehicles,
} from '../schema';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const HOLD_MS = 300;
const TEST_TIMEOUT_MS = 30_000;

test.if(process.env.REQUIRE_POSTGRES_LOCK_TEST === '1')(
  'the row-lock run has a Postgres server to test against',
  () => {
    expect(SERVER_URL, 'set POSTGRES_LOCK_TEST_URL to a Postgres server URL').toBeTruthy();
    expect(ACTIVE_DIALECT).toBe('pg');
  }
);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'row locks hold across two backend connections on a real Postgres server',
  () => {
    const name = `vroom_locks_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    let first: AsyncAppDatabase;
    let second: AsyncAppDatabase;
    const userId = 'lock-user';
    const vehicleId = 'lock-car';

    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];

    async function open(): Promise<AsyncAppDatabase> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      const connection = bunSqlConnection(reserved);
      return openAsyncPostgres(connection).db as unknown as AsyncAppDatabase;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      first = await open();
      second = await open();
      await first
        .insert(users)
        .values({ id: userId, email: 'lock@vroom.test', displayName: 'Lock' });
      await first.insert(userPreferences).values({ userId, currencyUnit: 'USD' });
      await first.insert(vehicles).values({
        id: vehicleId,
        userId,
        make: 'Lock',
        model: 'Car',
        year: 2020,
        purchasePrice: 3000,
      });
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    async function resetCurrency(): Promise<void> {
      await first
        .update(userPreferences)
        .set({ currencyUnit: 'USD' })
        .where(eq(userPreferences.userId, userId));
      await first.update(vehicles).set({ purchasePrice: 3000 }).where(eq(vehicles.id, vehicleId));
    }

    async function purchasePrice(): Promise<number | null> {
      const [row] = await first
        .select({ price: vehicles.purchasePrice })
        .from(vehicles)
        .where(eq(vehicles.id, vehicleId));
      return row?.price ?? null;
    }

    test(
      'a write that reaches the scale check during a currency change sees the new currency',
      async () => {
        await resetCurrency();
        let wrote = false;
        let held: () => void = () => undefined;
        const locked = new Promise<void>((resolve) => {
          held = resolve;
        });
        const change = second.transaction(async (tx) => {
          await rawAll(
            tx,
            sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${userId} for update`
          );
          held();
          await sleep(HOLD_MS);
          await tx
            .update(userPreferences)
            .set({ currencyUnit: 'JPY' })
            .where(eq(userPreferences.userId, userId));
        });
        await locked;
        const started = performance.now();
        const write = new PreferencesRepository(first).writeAtScale(userId, 100, async () => {
          wrote = true;
        });
        await expect(write).rejects.toBeInstanceOf(ConflictError);
        const waited = performance.now() - started;
        await change;
        expect(wrote).toBe(false);
        expect(waited, 'the scale check waited for the currency change').toBeGreaterThan(
          HOLD_MS / 2
        );
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a currency change that starts during a write waits for it and rescales what it saved',
      async () => {
        await resetCurrency();
        let held: () => void = () => undefined;
        const writing = new Promise<void>((resolve) => {
          held = resolve;
        });
        const write = new PreferencesRepository(first).writeAtScale(userId, 100, async () => {
          await first
            .update(vehicles)
            .set({ purchasePrice: 5000 })
            .where(eq(vehicles.id, vehicleId));
          held();
          await sleep(HOLD_MS);
        });
        await writing;
        const change = updatePreferencesWithCurrency(second, userId, { currencyUnit: 'JPY' });
        await write;
        await change;
        expect(await purchasePrice()).toBe(50);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a second writer on the same car waits until the first commits',
      async () => {
        let firstDone = false;
        let held: () => void = () => undefined;
        const locked = new Promise<void>((resolve) => {
          held = resolve;
        });
        const holder = first.transaction(async (tx) => {
          await lockVehicles(tx, [vehicleId]);
          held();
          await sleep(HOLD_MS);
          firstDone = true;
        });
        await locked;
        const started = performance.now();
        let sawFirstDone = false;
        const waiter = second.transaction(async (tx) => {
          await lockVehicles(tx, [vehicleId]);
          sawFirstDone = firstDone;
        });
        await Promise.all([holder, waiter]);
        expect(sawFirstDone).toBe(true);
        expect(performance.now() - started).toBeGreaterThan(HOLD_MS / 2);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a statement sent in one pipeline with its lock waits for the lock, then reads what the holder committed',
      async () => {
        await resetCurrency();
        let held: () => void = () => undefined;
        const locked = new Promise<void>((resolve) => {
          held = resolve;
        });
        const holder = first.transaction(async (tx) => {
          await lockVehicles(tx, [vehicleId]);
          held();
          await sleep(HOLD_MS);
          await tx
            .update(userPreferences)
            .set({ currencyUnit: 'EUR' })
            .where(eq(userPreferences.userId, userId));
        });
        await locked;
        const started = performance.now();
        const [row] = await writeUnderLocks<{ currency: string }>(
          second,
          vehicleLocks([vehicleId]),
          sql`select currency_unit as currency from user_preferences where user_id = ${userId}`
        );
        await holder;
        expect(performance.now() - started).toBeGreaterThan(HOLD_MS / 2);
        expect(row?.currency).toBe('EUR');
        await resetCurrency();
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a share change and a hand-over accept on the same car do not deadlock',
      async () => {
        await first.insert(users).values({
          id: 'lock-sharee',
          email: 'lock-sharee@vroom.test',
          displayName: 'Sharee',
        });
        await first.insert(vehicleShares).values({
          id: 'lock-share',
          vehicleId,
          ownerId: userId,
          sharedWithId: 'lock-sharee',
          level: 'viewer',
          status: 'accepted',
        });
        await syncBuiltInRoles(first);
        await first.insert(roleAssignments).values({
          userId: 'lock-sharee',
          roleId: shareRoleId('viewer'),
          scopeId: vehicleId,
          grantedBy: userId,
        });
        let held: () => void = () => undefined;
        const updated = new Promise<void>((resolve) => {
          held = resolve;
        });
        const share = first.transaction(async (tx) => {
          await tx
            .update(vehicleShares)
            .set({ level: 'editor' })
            .where(eq(vehicleShares.id, 'lock-share'));
          held();
          await sleep(HOLD_MS);
          await changeShareRole(
            tx,
            { vehicleId, sharedWithId: 'lock-sharee', level: 'editor', grantedBy: userId },
            'viewer'
          );
          await tx.insert(shareNotifications).values({
            userId: 'lock-sharee',
            vehicleId,
            kind: 'role_changed',
            vehicleName: 'Lock Car',
            level: 'editor',
          });
        });
        await updated;
        const accept = second.transaction((tx) =>
          lockForMove(tx, { transfer: { id: 'none' }, vehicleId, from: userId, to: 'lock-sharee' })
        );
        const results = await Promise.allSettled([share, accept]);
        expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      "an accept's locks wait for an edit to one of the car's reminders",
      async () => {
        const [reminder] = await first
          .insert(reminders)
          .values({
            userId,
            name: 'Oil',
            type: 'expense',
            frequency: 'monthly',
            startDate: new Date(),
            nextDueDate: new Date(Date.now() + 864e6),
            expenseAmount: 4500,
            expenseCategory: 'maintenance',
          })
          .returning();
        const reminderId = reminder?.id as string;
        await first.insert(reminderVehicles).values({ reminderId, vehicleId });
        let editDone = false;
        let held: () => void = () => undefined;
        const editing = new Promise<void>((resolve) => {
          held = resolve;
        });
        const edit = first.transaction(async (tx) => {
          await tx
            .update(reminders)
            .set({ name: 'Oil change' })
            .where(eq(reminders.id, reminderId));
          held();
          await sleep(HOLD_MS);
          editDone = true;
        });
        await editing;
        let sawEditDone = false;
        const accept = second.transaction(async (tx) => {
          await lockForMove(tx, {
            transfer: { id: 'none' },
            vehicleId,
            from: userId,
            to: 'lock-sharee',
          });
          sawEditDone = editDone;
        });
        await Promise.all([edit, accept]);
        expect(sawEditDone).toBe(true);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a photo saved while the car changes owner is refused instead of landing on the new owner',
      async () => {
        await first.insert(users).values({
          id: 'lock-new-owner',
          email: 'lock-new@vroom.test',
          displayName: 'New',
        });
        let held: () => void = () => undefined;
        const locked = new Promise<void>((resolve) => {
          held = resolve;
        });
        const handOver = second.transaction(async (tx) => {
          await lockVehicles(tx, [vehicleId]);
          held();
          await sleep(HOLD_MS);
          await tx
            .update(vehicles)
            .set({ userId: 'lock-new-owner' })
            .where(eq(vehicles.id, vehicleId));
        });
        await locked;
        const photo = new PhotoRepository(first).create({
          userId,
          entityType: 'vehicle',
          entityId: vehicleId,
          fileName: 'p.jpg',
          mimeType: 'image/jpeg',
          fileSize: 1,
        });
        await expect(photo).rejects.toBeInstanceOf(ConflictError);
        await handOver;
        const saved = await rawAll(first, sql`select 1 from photos where entity_id = ${vehicleId}`);
        expect(saved).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
