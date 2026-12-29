import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, type SQL, sql } from 'drizzle-orm';
import { ExpenseRepository } from '../../api/expenses/repository';
import { expenseSplitWriter as expenseSplitService } from '../../api/expenses/split-repository';
import { InsurancePolicyRepository } from '../../api/insurance/repository';
import { OdometerRepository } from '../../api/odometer/repository';
import { PhotoRefRepository } from '../../api/photos/photo-ref-repository';
import { PhotoRepository } from '../../api/photos/photo-repository';
import { ReminderRepository } from '../../api/reminders/repository';
import {
  PreferencesRepository,
  updatePreferencesWithCurrency,
} from '../../api/settings/repository';
import { lockForMove } from '../../api/transfers/accept';
import { ConflictError } from '../../errors';
import { changeShareRole, shareRoleId, syncBuiltInRoles } from '../../permissions/grants';
import { bunSqlConnection, openAsyncPostgres } from '../async-postgres';
import { bunSqlStart } from '../connection';
import { rawAll } from '../dialect';
import { ACTIVE_DIALECT } from '../dialect/active';
import type { AppDb } from '../handle';
import { lockVehicles, vehicleLocks, writeUnderLocks } from '../row-locks';
import {
  expenses,
  photos,
  reminders,
  reminderVehicles,
  roleAssignments,
  shareNotifications,
  userPreferences,
  userProviders,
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
    let first: AppDb;
    let second: AppDb;
    let third: AppDb;
    const userId = 'lock-user';
    const vehicleId = 'lock-car';

    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];

    async function open(): Promise<AppDb> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      const connection = bunSqlConnection(reserved);
      return openAsyncPostgres(connection).db as unknown as AppDb;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      first = await open();
      second = await open();
      third = await open();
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

    async function duringHandOver(write: () => Promise<unknown>) {
      await first
        .insert(users)
        .values({ id: 'lock-new-owner', email: 'lock-new@vroom.test', displayName: 'New' })
        .onConflictDoNothing();
      await first.update(vehicles).set({ userId }).where(eq(vehicles.id, vehicleId));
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
      const [outcome] = await Promise.allSettled([write()]);
      await handOver;
      return outcome;
    }

    const expenseRow = () => ({
      vehicleId,
      userId,
      category: 'fuel',
      expenseAmount: 100,
      date: new Date(),
    });

    async function seededExpense() {
      const [row] = await first.insert(expenses).values(expenseRow()).returning();
      if (!row) throw new Error('seed failed');
      return row;
    }

    async function seededPhoto() {
      const [row] = await first
        .insert(photos)
        .values({
          userId,
          entityType: 'vehicle',
          entityId: vehicleId,
          fileName: 'p.jpg',
          mimeType: 'image/jpeg',
          fileSize: 1,
        })
        .returning();
      if (!row) throw new Error('seed failed');
      return row;
    }

    const reminderRow = () => ({
      userId,
      name: 'Oil',
      type: 'expense' as const,
      frequency: 'monthly' as const,
      startDate: new Date(),
      nextDueDate: new Date(Date.now() + 864e6),
      expenseAmount: 4500,
      expenseCategory: 'maintenance',
    });

    const splitRow = () => ({
      splitConfig: { method: 'even' as const, vehicleIds: [vehicleId] },
      category: 'fuel',
      date: new Date(),
      totalAmount: 100,
    });

    const termOn = (car: string) => ({
      startDate: new Date('2027-01-01'),
      endDate: new Date('2027-07-01'),
      vehicleCoverage: { vehicleIds: [car] },
    });

    type WriteCase = [string, () => Promise<unknown>];

    const skippedDuringHandOver: WriteCase[] = [
      [
        'a one-statement expense save',
        () => new ExpenseRepository(first).createIfCurrency(expenseRow(), 'USD', 'USD'),
      ],
      [
        'a one-statement expense edit',
        async () => {
          const row = await seededExpense();
          const seen = {
            updatedAt: row.updatedAt,
            ownerId: userId,
            vehicleId: row.vehicleId,
            currency: 'USD',
            fallbackCurrency: 'USD',
          };
          return new ExpenseRepository(first).updateIfUnchanged(row.id, { description: 'x' }, seen);
        },
      ],
      [
        'a one-statement odometer reading',
        () =>
          new OdometerRepository(first).createIfClearlyInOrder(
            { vehicleId, userId, odometer: 1000, recordedAt: new Date() },
            { vehicleId, mileage: 1000, date: new Date(), timeZone: 'UTC' }
          ),
      ],
      [
        'a one-statement reminder save',
        () =>
          new ReminderRepository(first).createWithVehiclesIfCurrency(
            reminderRow(),
            [vehicleId],
            userId,
            'USD'
          ),
      ],
      [
        'a one-statement split expense save',
        () =>
          new ExpenseRepository(first).createSplitExpenseIfCurrency(
            splitRow(),
            { ownerId: userId, createdBy: null },
            'USD',
            'USD'
          ),
      ],
    ];

    for (const [name, write] of skippedDuringHandOver) {
      test(
        `${name} that runs while the car changes owner saves nothing`,
        async () => {
          const outcome = await duringHandOver(write);
          expect(outcome).toEqual({ status: 'fulfilled', value: null });
        },
        TEST_TIMEOUT_MS
      );
    }

    const refusedDuringHandOver: WriteCase[] = [
      ['an expense save', () => new ExpenseRepository(first).createIdempotent(expenseRow())],
      [
        'an expense edit',
        async () => {
          const row = await seededExpense();
          return new ExpenseRepository(first).update(
            row.id,
            { description: 'x' },
            null,
            undefined,
            userId
          );
        },
      ],
      [
        'an odometer reading',
        () =>
          new OdometerRepository(first).createChecked(
            { vehicleId, userId, odometer: 1000, recordedAt: new Date() },
            async () => undefined
          ),
      ],
      [
        'a reminder link',
        () => new ReminderRepository(first).createWithVehicles(reminderRow(), [vehicleId]),
      ],
      [
        'an insurance term link',
        () =>
          new InsurancePolicyRepository(first).create(
            {
              company: 'Lock',
              terms: [
                {
                  startDate: new Date('2026-01-01'),
                  endDate: new Date('2026-07-01'),
                  vehicleCoverage: { vehicleIds: [vehicleId] },
                },
              ],
            },
            userId
          ),
      ],
      [
        'a split expense save',
        () =>
          new ExpenseRepository(first).createSplitExpense(splitRow(), {
            ownerId: userId,
            createdBy: null,
          }),
      ],
      [
        'an added insurance term',
        async () => {
          const policies = new InsurancePolicyRepository(first);
          const policy = await policies.create({ company: 'Added', terms: [] }, userId);
          return policies.addTerm(policy.id, termOn(vehicleId), userId);
        },
      ],
      ['a photo delete', async () => new PhotoRepository(first).deleteOwned(await seededPhoto())],
      [
        'an upload completion',
        async () => {
          const photo = await seededPhoto();
          await first
            .insert(userProviders)
            .values({
              id: 'lock-store',
              userId,
              domain: 'storage',
              providerType: 's3',
              displayName: 'Lock',
              credentials: '{}',
            })
            .onConflictDoNothing();
          return new PhotoRefRepository(first).createOnOwnedCar(photo, {
            photoId: photo.id,
            providerId: 'lock-store',
            storageRef: 'lock.jpg',
            status: 'active',
          });
        },
      ],
    ];

    for (const [name, write] of refusedDuringHandOver) {
      test(
        `${name} that runs while the car changes owner is refused`,
        async () => {
          const outcome = await duringHandOver(write);
          expect(outcome.status).toBe('rejected');
          expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
        },
        TEST_TIMEOUT_MS
      );
    }

    test(
      'a queued photo ref that runs while the car changes owner is not written',
      async () => {
        let photoId = '';
        await first
          .insert(userProviders)
          .values({
            id: 'lock-store',
            userId,
            domain: 'storage',
            providerType: 's3',
            displayName: 'Lock',
            credentials: '{}',
          })
          .onConflictDoNothing();
        const outcome = await duringHandOver(async () => {
          const photo = await seededPhoto();
          photoId = photo.id;
          return new PhotoRefRepository(first).createIfCarOwned(photo, {
            photoId,
            providerId: 'lock-store',
            storageRef: '',
            status: 'pending',
          });
        });
        expect(outcome).toEqual({ status: 'fulfilled', value: false });
        const refs = await rawAll(first, sql`select 1 from photo_refs where photo_id = ${photoId}`);
        expect(refs).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );

    async function editThenHandOver(blocker: SQL, edit: () => Promise<unknown>, extra?: SQL) {
      let held: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => {
        held = resolve;
      });
      let release: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const block = third.transaction(async (tx) => {
        await rawAll(tx, blocker);
        held();
        await released;
      });
      await locked;
      const editing = edit();
      await sleep(HOLD_MS);
      const handOver = second.transaction(async (tx) => {
        await lockForMove(tx, {
          transfer: { id: 'none' },
          vehicleId,
          from: userId,
          to: 'lock-new-owner',
        });
        if (extra) await rawAll(tx, extra);
        await tx
          .update(vehicles)
          .set({ userId: 'lock-new-owner' })
          .where(eq(vehicles.id, vehicleId));
      });
      await sleep(HOLD_MS);
      release();
      await block;
      const outcomes = await Promise.allSettled([editing, handOver]);
      return outcomes.map((outcome) => outcome.status);
    }

    test(
      'a reminder edit that relinks the car and a hand-over of that car do not deadlock',
      async () => {
        await first.update(vehicles).set({ userId }).where(eq(vehicles.id, vehicleId));
        const [reminder] = await first.insert(reminders).values(reminderRow()).returning();
        const reminderId = reminder?.id as string;
        await first.insert(reminderVehicles).values({ reminderId, vehicleId });
        const statuses = await editThenHandOver(
          sql`select 1 from reminder_vehicles where reminder_id = ${reminderId} for update`,
          () =>
            new ReminderRepository(first).updateWithVehicles(reminderId, userId, { name: 'x' }, [
              vehicleId,
            ])
        );
        expect(statuses).toEqual(['fulfilled', 'fulfilled']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an insurance term edit that relinks the car and a hand-over of that car do not deadlock',
      async () => {
        await first.update(vehicles).set({ userId }).where(eq(vehicles.id, vehicleId));
        const policies = new InsurancePolicyRepository(first);
        const policy = await policies.create(
          {
            company: 'Relink',
            terms: [
              {
                startDate: new Date('2026-01-01'),
                endDate: new Date('2026-07-01'),
                vehicleCoverage: { vehicleIds: [vehicleId] },
              },
            ],
          },
          userId
        );
        const termId = policy.terms[0]?.id as string;
        const statuses = await editThenHandOver(
          sql`select 1 from insurance_term_vehicles where term_id = ${termId} for update`,
          () =>
            policies.updateTerm(
              policy.id,
              termId,
              { vehicleCoverage: { vehicleIds: [vehicleId] } },
              userId
            ),
          sql`delete from insurance_term_vehicles where vehicle_id = ${vehicleId}`
        );
        expect(statuses).toEqual(['fulfilled', 'fulfilled']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an insurance cost edit that replaces its premiums and a hand-over of the car do not deadlock',
      async () => {
        await first.update(vehicles).set({ userId }).where(eq(vehicles.id, vehicleId));
        const policies = new InsurancePolicyRepository(first);
        const policy = await policies.create(
          { company: 'Cost', terms: [termOn(vehicleId)] },
          userId
        );
        const termId = policy.terms[0]?.id as string;
        const premium = { ...expenseRow(), sourceType: 'insurance_term', sourceId: termId };
        await first.insert(expenses).values(premium);
        const premiums = sql`source_type = 'insurance_term' and source_id = ${termId}`;
        const statuses = await editThenHandOver(
          sql`select 1 from expenses where ${premiums} for update`,
          () =>
            first.transaction(async (tx) => {
              await policies.updateTerm(policy.id, termId, { totalCost: 200 }, userId);
              await rawAll(tx, sql`delete from expenses where ${premiums}`);
              await new ExpenseRepository(first).createIdempotent(premium);
            }),
          sql`delete from expenses where source_type = 'insurance_term' and vehicle_id = ${vehicleId}`
        );
        expect(statuses).toEqual(['fulfilled', 'fulfilled']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split expense edit that adds a leg on the car and a hand-over of the car do not deadlock',
      async () => {
        await first.update(vehicles).set({ userId }).where(eq(vehicles.id, vehicleId));
        const others = ['lock-car-a', 'lock-car-b'];
        await first
          .insert(vehicles)
          .values(others.map((id) => ({ id, userId, make: 'Lock', model: id, year: 2020 })))
          .onConflictDoNothing();
        const groupId = `lock-group-${crypto.randomUUID()}`;
        const legs = await first
          .insert(expenses)
          .values(
            others.map((car) => ({
              ...expenseRow(),
              vehicleId: car,
              groupId,
              groupTotal: 200,
              splitMethod: 'even' as const,
            }))
          )
          .returning();
        const lastLeg = legs[legs.length - 1]?.id as string;
        const statuses = await editThenHandOver(
          sql`select 1 from expenses where id = ${lastLeg} for update`,
          () =>
            new ExpenseRepository(first).updateSplitExpense(
              groupId,
              { splitConfig: { method: 'even', vehicleIds: [...others, vehicleId] } },
              userId
            ),
          sql`update expenses set updated_at = updated_at where group_id = ${groupId}`
        );
        expect(statuses).toEqual(['fulfilled', 'fulfilled']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a reminder period that books a split expense and a hand-over of the car do not deadlock',
      async () => {
        await first.update(vehicles).set({ userId }).where(eq(vehicles.id, vehicleId));
        await first
          .insert(users)
          .values({ id: 'lock-pause', email: 'lock-pause@vroom.test', displayName: 'Pause' })
          .onConflictDoNothing();
        const [reminder] = await first.insert(reminders).values(reminderRow()).returning();
        if (!reminder) throw new Error('seed failed');
        await first.insert(reminderVehicles).values({ reminderId: reminder.id, vehicleId });
        const book = () =>
          first.transaction(async (tx) => {
            const claimed = await new ReminderRepository(first).claimPeriod(
              tx,
              reminder.id,
              reminder.nextDueDate as Date,
              new Date(Date.now() + 2 * 864e6),
              new Date(),
              { ownerId: userId, cars: [vehicleId] }
            );
            await rawAll(tx, sql`select 1 from users where id = 'lock-pause' for update`);
            if (!claimed) return;
            await expenseSplitService.createSiblings(tx, {
              groupId: `lock-booked-${reminder.id}`,
              userId,
              splitMethod: 'even',
              groupTotal: 100,
              allocations: [{ vehicleId, amount: 100 }],
              category: 'maintenance',
              date: new Date(),
              sourceType: 'reminder',
              sourceId: reminder.id,
            });
          });
        const statuses = await editThenHandOver(
          sql`select 1 from users where id = 'lock-pause' for update`,
          book
        );
        expect(statuses).toEqual(['fulfilled', 'fulfilled']);
      },
      TEST_TIMEOUT_MS
    );
  }
);
