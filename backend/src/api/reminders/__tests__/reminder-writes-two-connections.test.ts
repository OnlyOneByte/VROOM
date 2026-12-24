import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { and, eq, sql } from 'drizzle-orm';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import {
  type AsyncPgDatabase,
  bunSqlConnection,
  openAsyncPostgres,
  type PgConnection,
} from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import {
  expenses,
  reminders,
  reminderVehicles,
  roleAssignments,
  serverSettings,
  userPreferences,
  users,
  vehicleShares,
  vehicles,
} from '../../../db/schema';
import {
  assignServerRole,
  endVehicleMembership,
  shareRoleId,
  syncBuiltInRoles,
} from '../../../permissions/grants';
import { rescaleOwnedMoney } from '../../settings/currency-rescale';
import { ReminderRepository } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const SETTLE_MS = 150;
const TEST_TIMEOUT_MS = 30_000;
const OWNER = 'locked-owner';
const CAR = 'locked-car';
const VIEWED_CAR = 'locked-viewed-car';
const DUE = new Date('2025-07-15T12:00:00.000Z');
const NEXT_DUE = new Date('2025-08-15T12:00:00.000Z');
const LOCK_STATEMENT = /^with "locked_0" as /i;
const CLAIM_STATEMENT = /^update "reminders" set "next_due_date"/i;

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

function tracked<T>(work: Promise<T>): { done: Promise<T>; settled: () => boolean } {
  let finished = false;
  const done = work.finally(() => {
    finished = true;
  });
  return { done, settled: () => finished };
}

interface Watch {
  pattern: RegExp;
  seen: () => void;
}

class Dispatches {
  private readonly watches = new Set<Watch>();

  wrap(inner: PgConnection): PgConnection {
    return {
      query: (text, params, rowMode) => {
        for (const watch of [...this.watches]) {
          if (!watch.pattern.test(text)) continue;
          this.watches.delete(watch);
          watch.seen();
        }
        return inner.query(text, params, rowMode);
      },
    };
  }

  next(pattern: RegExp): Promise<void> {
    return new Promise((resolve) => this.watches.add({ pattern, seen: resolve }));
  }
}

interface Server {
  request(path: string, init?: RequestInit): Response | Promise<Response>;
}

type Level = 'viewer' | 'editor' | 'co_owner';

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'reminder writes lock the reminder, its links and cars before authorizing, on a real Postgres server',
  () => {
    const name = `vroom_reminder_locks_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let served: AppDb;
    let other: AppDb;
    let server: Server;
    let previous: AppContext | null = null;
    let people = 0;
    const servedSent = new Dispatches();
    const otherSent = new Dispatches();

    async function connect(sent: Dispatches): Promise<AsyncPgDatabase> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(sent.wrap(bunSqlConnection(reserved))).db;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      try {
        previous = appContext();
      } catch {
        previous = null;
      }
      const context = createPostgresAppContext(await connect(servedSent));
      installAppContext(context);
      served = context.asyncDb;
      other = (await connect(otherSent)) as unknown as AppDb;
      ({ app: server } = await import('../../../app'));
      await syncBuiltInRoles(served);
      await served
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      await served.insert(users).values({ id: OWNER, email: 'owner@locks.test', displayName: 'O' });
      await served.insert(userPreferences).values({ userId: OWNER, currencyUnit: 'USD' });
      await assignServerRole(served, OWNER, 'member');
      await served
        .insert(vehicles)
        .values({ id: CAR, userId: OWNER, make: 'Lock', model: 'Step', year: 2020 });
      await served
        .insert(vehicles)
        .values({ id: VIEWED_CAR, userId: OWNER, make: 'Lock', model: 'View', year: 2021 });
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    async function cookieFor(userId: string): Promise<string> {
      const { lucia } = appContext();
      const cookie = lucia.createSessionCookie((await lucia.createSession(userId, {})).id);
      return `${cookie.name}=${cookie.value}`;
    }

    async function share(id: string, car: string, level: Level): Promise<void> {
      await served.insert(vehicleShares).values({
        id: `share-${car}-${id}`,
        vehicleId: car,
        ownerId: OWNER,
        sharedWithId: id,
        level,
        status: 'accepted',
        invitedEmail: `${id}@locks.test`,
      });
      await served
        .insert(roleAssignments)
        .values({ userId: id, roleId: shareRoleId(level), scopeId: car, grantedBy: OWNER });
    }

    async function member(level: Level): Promise<{ id: string; cookie: string }> {
      const id = `locked-${level}-${++people}`;
      await served.insert(users).values({ id, email: `${id}@locks.test`, displayName: id });
      await assignServerRole(served, id, 'member');
      await share(id, CAR, level);
      return { id, cookie: await cookieFor(id) };
    }

    async function seedReminder(cars: readonly string[] = [CAR]): Promise<string> {
      const [reminder] = await served
        .insert(reminders)
        .values({
          userId: OWNER,
          name: 'Oil',
          type: 'expense',
          frequency: 'monthly',
          startDate: new Date('2025-01-15T12:00:00.000Z'),
          nextDueDate: DUE,
          timeZone: 'UTC',
          expenseAmount: 12345,
          expenseCategory: 'maintenance',
        })
        .returning();
      if (!reminder) throw new Error('seed failed');
      for (const vehicleId of cars) {
        await served.insert(reminderVehicles).values({ reminderId: reminder.id, vehicleId });
      }
      return reminder.id;
    }

    async function stored(id: string, handle: AppDb = served) {
      return {
        reminder: await handle.select().from(reminders).where(eq(reminders.id, id)),
        cars: await handle
          .select({ vehicleId: reminderVehicles.vehicleId })
          .from(reminderVehicles)
          .where(eq(reminderVehicles.reminderId, id)),
        linkedExpenses: await handle
          .select({ id: expenses.id })
          .from(expenses)
          .where(and(eq(expenses.sourceType, 'reminder'), eq(expenses.sourceId, id))),
      };
    }

    function send(cookie: string, method: string, path: string, body?: object) {
      return Promise.resolve(
        server.request(path, {
          method,
          headers: {
            Cookie: cookie,
            'Sec-Fetch-Site': 'same-origin',
            'Content-Type': 'application/json',
          },
          ...(body && { body: JSON.stringify(body) }),
        })
      );
    }

    async function materialize(handle: AppDb, id: string): Promise<boolean> {
      const claimed = await new ReminderRepository(handle).claimPeriod(
        handle,
        id,
        DUE,
        NEXT_DUE,
        new Date(),
        { ownerId: OWNER, cars: [CAR] }
      );
      if (!claimed) return false;
      await handle.insert(expenses).values({
        vehicleId: CAR,
        userId: OWNER,
        category: 'maintenance',
        expenseAmount: 12345,
        date: DUE,
        sourceType: 'reminder',
        sourceId: id,
      });
      return true;
    }

    const WRITES: Array<{
      name: string;
      level: Level;
      method: string;
      path: (id: string) => string;
      body?: object;
    }> = [
      {
        name: 'an edit by an editor',
        level: 'editor',
        method: 'PUT',
        path: (id) => `/api/v1/reminders/${id}`,
        body: { name: 'By editor' },
      },
      {
        name: 'a service by an editor',
        level: 'editor',
        method: 'POST',
        path: (id) => `/api/v1/reminders/${id}/mark-serviced?timeZone=UTC`,
      },
      {
        name: 'a delete by a co-owner',
        level: 'co_owner',
        method: 'DELETE',
        path: (id) => `/api/v1/reminders/${id}`,
      },
    ];

    async function heldUntilLocked<T>(
      hold: (tx: AppDb, held: () => void, release: Promise<void>) => Promise<T>,
      request: () => Promise<Response>,
      lockedBy: Promise<void> = servedSent.next(LOCK_STATEMENT)
    ): Promise<{ held: T; answer: Response }> {
      const held = gate();
      const release = gate();
      const holder = other.transaction((tx) =>
        hold(tx as unknown as AppDb, held.open, release.opened)
      );
      try {
        await held.opened;
        const sent = tracked(request());
        await lockedBy;
        await sleep(SETTLE_MS);
        expect(sent.settled()).toBe(false);
        release.open();
        const result = await holder;
        return { held: result, answer: await sent.done };
      } finally {
        release.open();
        await holder.catch(() => undefined);
      }
    }

    for (const write of WRITES) {
      test(
        `${write.name} whose share ends while it waits for the car answers as a non-member and stores nothing`,
        async () => {
          const id = await seedReminder();
          const person = await member(write.level);
          const before = await stored(id);
          const { answer } = await heldUntilLocked(
            async (tx, held, release) => {
              await rawAll(
                tx,
                sql`select 1 from ${vehicles} where ${vehicles.id} = ${CAR} for update`
              );
              await endVehicleMembership(tx, CAR, person.id);
              await tx
                .delete(vehicleShares)
                .where(
                  and(eq(vehicleShares.vehicleId, CAR), eq(vehicleShares.sharedWithId, person.id))
                );
              held();
              await release;
            },
            () => send(person.cookie, write.method, write.path(id), write.body)
          );
          const afterwards = await send(person.cookie, write.method, write.path(id), write.body);
          expect(answer.status).toBe(404);
          expect(await answer.json()).toEqual(await afterwards.json());
          expect(await stored(id)).toEqual(before);
        },
        TEST_TIMEOUT_MS
      );
    }

    for (const write of WRITES) {
      test(
        `a ${write.method} by a co-owner after the owner moved the reminder to a car they only view is refused and stores nothing`,
        async () => {
          const id = await seedReminder();
          const person = await member('co_owner');
          await share(person.id, VIEWED_CAR, 'viewer');
          const { held: relinked, answer } = await heldUntilLocked(
            async (tx, held, release) => {
              await rawAll(
                tx,
                sql`select 1 from ${vehicles} where ${vehicles.id} = ${CAR} for update`
              );
              await tx.delete(reminderVehicles).where(eq(reminderVehicles.reminderId, id));
              await tx.insert(reminderVehicles).values({ reminderId: id, vehicleId: VIEWED_CAR });
              await tx
                .update(reminders)
                .set({ updatedAt: new Date('2025-06-10T12:00:00.000Z') })
                .where(eq(reminders.id, id));
              const state = await stored(id, tx);
              held();
              await release;
              return state;
            },
            () => send(person.cookie, write.method, write.path(id), write.body)
          );
          const afterwards = await send(person.cookie, write.method, write.path(id), write.body);
          expect([403, 404]).toContain(answer.status);
          expect(answer.status).toBe(afterwards.status);
          expect(await answer.json()).toEqual(await afterwards.json());
          expect(relinked.cars).toEqual([{ vehicleId: VIEWED_CAR }]);
          expect(await stored(id)).toEqual(relinked);
        },
        TEST_TIMEOUT_MS
      );
    }

    async function changeCurrency(tx: AppDb): Promise<void> {
      await rescaleOwnedMoney(tx, OWNER, 100, 1);
      await tx
        .update(userPreferences)
        .set({ currencyUnit: 'JPY' })
        .where(eq(userPreferences.userId, OWNER));
    }

    async function lockOwnerPreferences(tx: AppDb): Promise<void> {
      await rawAll(
        tx,
        sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${OWNER} for update`
      );
    }

    test(
      'an edit by an editor waits for an owner currency change, then saves without a deadlock',
      async () => {
        const [edit] = WRITES;
        if (!edit) throw new Error('no edit case');
        const id = await seedReminder();
        const person = await member(edit.level);
        try {
          const { answer } = await heldUntilLocked(
            async (tx, held, release) => {
              await lockOwnerPreferences(tx);
              held();
              await release;
              await changeCurrency(tx);
            },
            () => send(person.cookie, edit.method, edit.path(id), edit.body)
          );
          expect(answer.status).toBe(200);
        } finally {
          await served
            .update(userPreferences)
            .set({ currencyUnit: 'USD' })
            .where(eq(userPreferences.userId, OWNER));
        }
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a service by an editor waits for an owner currency change, then saves without a deadlock',
      async () => {
        const service = WRITES[1];
        if (!service) throw new Error('no service case');
        const id = await seedReminder();
        const person = await member(service.level);
        try {
          const { answer } = await heldUntilLocked(
            async (tx, held, release) => {
              await lockOwnerPreferences(tx);
              held();
              await release;
              await changeCurrency(tx);
            },
            () => send(person.cookie, service.method, service.path(id))
          );
          expect(answer.status).toBe(200);
        } finally {
          await served
            .update(userPreferences)
            .set({ currencyUnit: 'USD' })
            .where(eq(userPreferences.userId, OWNER));
        }
      },
      TEST_TIMEOUT_MS
    );

    for (const [name, method, path] of [
      ['a delete', 'DELETE', (id: string) => `/api/v1/reminders/${id}`],
      ['a service', 'POST', (id: string) => `/api/v1/reminders/${id}/mark-serviced?timeZone=UTC`],
    ] as const) {
      test(
        `${name} of a two-car reminder waits for a currency change that rescales the second car first, without a deadlock`,
        async () => {
          const id = await seedReminder([CAR, VIEWED_CAR]);
          const owner = await cookieFor(OWNER);
          try {
            const { answer } = await heldUntilLocked(
              async (tx, held, release) => {
                await lockOwnerPreferences(tx);
                await tx
                  .update(vehicles)
                  .set({ updatedAt: new Date() })
                  .where(eq(vehicles.id, VIEWED_CAR));
                held();
                await release;
                await tx
                  .update(vehicles)
                  .set({ updatedAt: new Date() })
                  .where(eq(vehicles.id, CAR));
                await changeCurrency(tx);
              },
              () => send(owner, method, path(id))
            );
            expect(answer.status).toBe(200);
          } finally {
            await served
              .update(userPreferences)
              .set({ currencyUnit: 'USD' })
              .where(eq(userPreferences.userId, OWNER));
          }
        },
        TEST_TIMEOUT_MS
      );
    }

    for (const write of WRITES) {
      test(
        `${write.name} whose share ends while it waits for the reminder's links reads the grants after the wait and stores nothing`,
        async () => {
          const id = await seedReminder();
          const person = await member(write.level);
          const before = await stored(id);
          const { answer } = await heldUntilLocked(
            async (tx, held, release) => {
              await rawAll(
                tx,
                sql`select 1 from ${reminderVehicles} where ${reminderVehicles.reminderId} = ${id} for update`
              );
              await endVehicleMembership(tx, CAR, person.id);
              await tx
                .delete(vehicleShares)
                .where(
                  and(eq(vehicleShares.vehicleId, CAR), eq(vehicleShares.sharedWithId, person.id))
                );
              held();
              await release;
            },
            () => send(person.cookie, write.method, write.path(id), write.body)
          );
          expect(answer.status).toBe(404);
          expect(await stored(id)).toEqual(before);
        },
        TEST_TIMEOUT_MS
      );

      test(
        `${write.name} whose account is disabled while it waits for the car is refused and stores nothing`,
        async () => {
          const id = await seedReminder();
          const person = await member(write.level);
          const before = await stored(id);
          const { answer } = await heldUntilLocked(
            async (tx, held, release) => {
              await rawAll(
                tx,
                sql`select 1 from ${vehicles} where ${vehicles.id} = ${CAR} for update`
              );
              await tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, person.id));
              held();
              await release;
            },
            () => send(person.cookie, write.method, write.path(id), write.body)
          );
          expect([403, 404]).toContain(answer.status);
          expect(await stored(id)).toEqual(before);
        },
        TEST_TIMEOUT_MS
      );
    }

    test(
      'a delete that waits behind a materializing claim unlinks the new expense before it deletes',
      async () => {
        const id = await seedReminder();
        const owner = await cookieFor(OWNER);
        const { answer } = await heldUntilLocked(
          async (tx, held, release) => {
            expect(await materialize(tx, id)).toBe(true);
            held();
            await release;
          },
          () => send(owner, 'DELETE', `/api/v1/reminders/${id}`)
        );
        expect(answer.status).toBe(200);
        const after = await stored(id);
        expect(after.reminder).toEqual([]);
        expect(after.linkedExpenses).toEqual([]);
        const [kept] = await served
          .select({ sourceId: expenses.sourceId })
          .from(expenses)
          .where(eq(expenses.userId, OWNER));
        expect(kept).toEqual({ sourceId: null });
        await served.delete(expenses).where(eq(expenses.userId, OWNER));
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a materializing claim that waits behind a delete books nothing for the deleted reminder',
      async () => {
        const id = await seedReminder();
        const owner = await cookieFor(OWNER);
        const inside = gate();
        const release = gate();
        const clearSource = repos().expenses.clearSource.bind(repos().expenses);
        const paused = spyOn(repos().expenses, 'clearSource').mockImplementationOnce(
          async (...args) => {
            inside.open();
            await release.opened;
            return clearSource(...args);
          }
        );
        try {
          const request = tracked(send(owner, 'DELETE', `/api/v1/reminders/${id}`));
          await inside.opened;
          const claimSent = otherSent.next(CLAIM_STATEMENT);
          const trigger = tracked(
            other.transaction((tx) => materialize(tx as unknown as AppDb, id))
          );
          await claimSent;
          await sleep(SETTLE_MS);
          expect(trigger.settled()).toBe(false);
          release.open();
          expect((await request.done).status).toBe(200);
          expect(await trigger.done).toBe(false);
        } finally {
          release.open();
          paused.mockRestore();
        }
        const after = await stored(id);
        expect(after.reminder).toEqual([]);
        expect(after.linkedExpenses).toEqual([]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
