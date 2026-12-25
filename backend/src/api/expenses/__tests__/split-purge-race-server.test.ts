import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from 'bun:test';
import type { ReservedSQL } from 'bun';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import * as rowLocks from '../../../db/row-locks';
import { serverSettings, userPreferences, userProviders, users } from '../../../db/schema';
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { purgeAccount } from '../../auth/deletion-purge';
import { expenseSplitService } from '../split-service';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const STILL_RUNNING = 'still running' as const;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const nowSecond = () => Math.floor(Date.now() / 1000);

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

interface Gate {
  reached: Promise<void>;
  release: () => void;
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a purge overlapping split edits and reminder bookings on a real Postgres server',
  () => {
    const name = `vroom_split_purge_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    const spies: { mockRestore: () => void }[] = [];
    let previous: AppContext | undefined;
    let watcher: ReservedSQL;
    let holder: ReservedSQL;
    let blocker: ReservedSQL;
    let serial = 0;

    async function reserve(): Promise<ReservedSQL> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return reserved;
    }

    beforeAll(async () => {
      try {
        previous = appContext();
      } catch {
        previous = undefined;
      }
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      const connected = await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect();
      const pooled = openAsyncPostgres(Array.isArray(connected) ? connected : [connected]);
      installAppContext(createPostgresAppContext(pooled.db));
      const db = appContext().asyncDb;
      await syncBuiltInRoles(db);
      await db
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      watcher = await reserve();
      holder = await reserve();
      blocker = await reserve();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    beforeEach(async () => {
      await holder.unsafe('rollback').catch(() => undefined);
      await blocker.unsafe('rollback').catch(() => undefined);
    });

    afterEach(() => {
      for (const spy of spies.splice(0)) spy.mockRestore();
    });

    async function account(label: string): Promise<string> {
      const id = `${label}-${++serial}`;
      const db = appContext().asyncDb;
      await db.insert(users).values({ id, email: `${id}@vroom.test`, displayName: id });
      await assignServerRole(db, id, 'member');
      await db.insert(userPreferences).values({ userId: id }).onConflictDoNothing();
      return id;
    }

    async function carsOf(owner: string, count: number): Promise<string[]> {
      const cars = Array.from({ length: count }, (_, i) => `${owner}-car-${i}`);
      for (const car of cars) {
        await watcher.unsafe(
          "insert into vehicles (id, user_id, make, model, year) values ($1, $2, 'VW', 'Up', 2020)",
          [car, owner]
        );
      }
      return cars;
    }

    async function dueNow(userId: string): Promise<void> {
      await watcher.unsafe(
        'update users set deletion_requested_at = $1, deletion_due_at = $2 where id = $3',
        [nowSecond() - 604_860, nowSecond() - 60, userId]
      );
    }

    async function rowsOf<T>(query: string, params: unknown[]): Promise<T[]> {
      return (await watcher.unsafe(query, params)) as T[];
    }

    async function deadlocks(): Promise<number> {
      const [row] = await rowsOf<{ n: number }>(
        'select deadlocks::int as n from pg_stat_database where datname = current_database()',
        []
      );
      return row?.n ?? -1;
    }

    async function waitsOn(table: string): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const [row] = await rowsOf<{ n: number }>(
          "select count(distinct a.pid)::int as n from pg_stat_activity a join pg_locks l on l.pid = a.pid join pg_class c on c.oid = l.relation where a.datname = current_database() and a.wait_event_type = 'Lock' and l.locktype = 'tuple' and c.relname = $1",
          [table]
        );
        if ((row?.n ?? 0) >= 1) return true;
        await sleep(20);
      }
      return false;
    }

    async function rowLockFree(table: string, id: string, strength: string): Promise<boolean> {
      try {
        await watcher.unsafe(`select 1 from ${table} where id = $1 for ${strength} nowait`, [id]);
        return true;
      } catch {
        return false;
      }
    }

    function settledSoon<T>(work: Promise<T>): Promise<T | typeof STILL_RUNNING> {
      const timedOut = sleep(WAIT_LIMIT_MS).then((): typeof STILL_RUNNING => STILL_RUNNING);
      return Promise.race<T | typeof STILL_RUNNING>([work, timedOut]);
    }

    function gateOn(arm: (pause: () => Promise<void>) => { mockRestore: () => void }): Gate {
      const reached = Promise.withResolvers<void>();
      const gate = Promise.withResolvers<void>();
      let armed = true;
      const pause = async () => {
        if (!armed) return;
        armed = false;
        reached.resolve();
        await gate.promise;
      };
      spies.push(arm(pause), { mockRestore: () => gate.resolve() });
      return { reached: reached.promise, release: () => gate.resolve() };
    }

    function purgeGatedHoldingTheAccount(): Gate {
      const unspied = rowLocks.lockRows;
      return gateOn((pause) =>
        spyOn(rowLocks, 'lockRows').mockImplementation(async (db, strength, queries) => {
          if (strength === 'update') await pause();
          return unspied(db, strength, queries);
        })
      );
    }

    function splitEditGatedHoldingItsLegs(): Gate {
      const unspied = expenseSplitService.updateSiblings.bind(expenseSplitService);
      return gateOn((pause) =>
        spyOn(expenseSplitService, 'updateSiblings').mockImplementation(async (tx, params) => {
          await pause();
          return unspied(tx, params);
        })
      );
    }

    async function requestAs(
      userId: string
    ): Promise<(method: string, path: string, body?: unknown) => Promise<Response>> {
      const { app } = await import('../../../app');
      const { CONFIG } = await import('../../../config');
      const config = CONFIG as unknown as { disableRateLimit: boolean };
      const saved = config.disableRateLimit;
      config.disableRateLimit = true;
      spies.push({ mockRestore: () => (config.disableRateLimit = saved) });
      const session = await appContext().lucia.createSession(userId, {});
      const cookie = appContext().lucia.createSessionCookie(session.id);
      return async (method, path, body) =>
        app.request(path, {
          method,
          headers: {
            Cookie: `${cookie.name}=${cookie.value}`,
            'Sec-Fetch-Site': 'same-origin',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }

    interface LeaversSplit {
      leaver: string;
      owner: string;
      cars: string[];
      group: string;
    }

    async function splitByLeaver(): Promise<LeaversSplit> {
      const leaver = await account('split-leaver');
      const owner = await account('split-owner');
      const cars = await carsOf(owner, 3);
      const group = `${owner}-split`;
      for (const car of cars.slice(0, 2)) {
        await watcher.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount, group_id, group_total, split_method, updated_at) values ($1, $2, $3, $4, 'maintenance', $5, 4200, $6, 8400, 'even', $5)",
          [`${car}-leg`, car, owner, leaver, nowSecond() - 3600, group]
        );
      }
      await dueNow(leaver);
      return { leaver, owner, cars, group };
    }

    async function splitEditOntoEveryCar({ owner, cars, group }: LeaversSplit) {
      const request = await requestAs(owner);
      return () =>
        request('PUT', `/api/v1/expenses/split/${group}`, {
          splitConfig: { method: 'even', vehicleIds: cars },
          totalAmount: 84,
        }).then((res) => res.status);
    }

    async function creditsOf(group: string) {
      return rowsOf<{ vehicle_id: string; created_by: string | null; deleted_at: unknown }>(
        'select vehicle_id, created_by, created_by_deleted_at as deleted_at from expenses where group_id = $1 order by vehicle_id',
        [group]
      );
    }

    async function expectEveryLegCreditedToAFormerMember({ cars, group }: LeaversSplit) {
      const credits = await creditsOf(group);
      expect(credits.map((leg) => [leg.vehicle_id, leg.created_by])).toEqual(
        cars.map((car) => [car, null])
      );
      const markers = new Set(credits.map((leg) => Number(leg.deleted_at)));
      expect(markers.size).toBe(1);
      expect([...markers][0]).toBeGreaterThan(0);
    }

    test(
      'the purge holds the cars the leaver added expenses on for share after the preferences and before the provider rows, and holds no expense row',
      async () => {
        const split = await splitByLeaver();
        const [authoredA, authoredB, untouched] = split.cars as [string, string, string];
        const provider = `${split.leaver}-storage`;
        await appContext().asyncDb.insert(userProviders).values({
          id: provider,
          userId: split.leaver,
          domain: 'storage',
          providerType: 's3',
          displayName: 'Bucket',
          credentials: '',
          status: 'active',
        });

        await blocker.unsafe('begin');
        await blocker.unsafe('select 1 from user_providers where id = $1 for update', [provider]);
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from user_preferences where user_id = $1 for update', [
          split.leaver,
        ]);
        const purge = purgeAccount(split.leaver);
        expect(await waitsOn('user_preferences')).toBe(true);
        expect(await rowLockFree('vehicles', authoredA, 'no key update')).toBe(true);
        await holder.unsafe('commit');
        expect(await waitsOn('user_providers')).toBe(true);
        for (const car of [authoredA, authoredB]) {
          expect(await rowLockFree('vehicles', car, 'no key update')).toBe(false);
          expect(await rowLockFree('vehicles', car, 'share')).toBe(true);
        }
        expect(await rowLockFree('vehicles', untouched, 'update')).toBe(true);
        for (const car of [authoredA, authoredB]) {
          expect(await rowLockFree('expenses', `${car}-leg`, 'update')).toBe(true);
        }
        await blocker.unsafe('commit');
        expect(await purge).toBe('purged');
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split edit through the route that holds its cars and legs while the purge waits behind a held transaction keeps the purge at the cars, and its added leg is credited to a former member, without a deadlock',
      async () => {
        const split = await splitByLeaver();
        const edit = await splitEditOntoEveryCar(split);
        const before = await deadlocks();
        const editGate = splitEditGatedHoldingItsLegs();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from user_preferences where user_id = $1 for update', [
          split.leaver,
        ]);
        const purge = purgeAccount(split.leaver);
        expect(await waitsOn('user_preferences')).toBe(true);
        const edited = edit();
        await editGate.reached;
        expect(await rowLockFree('vehicles', split.cars[0] ?? '', 'share')).toBe(false);
        await holder.unsafe('commit');
        expect(await waitsOn('vehicles')).toBe(true);
        editGate.release();
        expect(await edited).toBe(200);
        expect(await purge).toBe('purged');
        await expectEveryLegCreditedToAFormerMember(split);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split edit through the route that starts while the purge holds the account waits at the cars, then adds a leg credited to a former member, without a deadlock',
      async () => {
        const split = await splitByLeaver();
        const edit = await splitEditOntoEveryCar(split);
        const before = await deadlocks();
        const purgeGate = purgeGatedHoldingTheAccount();
        await holder.unsafe('begin');
        await holder.unsafe('select 1 from user_preferences where user_id = $1 for update', [
          split.owner,
        ]);
        const edited = edit();
        expect(await waitsOn('user_preferences')).toBe(true);
        const purge = purgeAccount(split.leaver);
        await purgeGate.reached;
        await holder.unsafe('commit');
        expect(await waitsOn('vehicles')).toBe(true);
        purgeGate.release();
        expect(await purge).toBe('purged');
        expect(await edited).toBe(200);
        await expectEveryLegCreditedToAFormerMember(split);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    interface Booking {
      leaver: string;
      owner: string;
      cars: string[];
      reminder: string;
    }

    async function bookingOnTheLeaversCars(split: boolean): Promise<Booking> {
      const leaver = await account('booking-leaver');
      const owner = await account('booking-owner');
      const cars = await carsOf(owner, split ? 2 : 1);
      for (const car of cars) {
        await watcher.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) values ($1, $2, $3, $4, 'fuel', $5, 4200)",
          [`${car}-by-leaver`, car, owner, leaver, nowSecond() - 3600]
        );
      }
      const reminder = `${owner}-reminder`;
      await watcher.unsafe(
        "insert into reminders (id, user_id, name, type, frequency, start_date, next_due_date, expense_amount, expense_category, expense_split_config) values ($1, $2, 'Tax', 'expense', 'monthly', $3, $3, 1000, 'misc', $4::jsonb)",
        [
          reminder,
          owner,
          nowSecond() - 86_400,
          split ? JSON.stringify({ method: 'even', vehicleIds: cars }) : null,
        ]
      );
      for (const car of cars) {
        await watcher.unsafe(
          'insert into reminder_vehicles (reminder_id, vehicle_id) values ($1, $2)',
          [reminder, car]
        );
      }
      await dueNow(leaver);
      return { leaver, owner, cars, reminder };
    }

    async function bookingRoute(owner: string): Promise<() => Promise<number>> {
      const request = await requestAs(owner);
      return async () => {
        const res = await request('POST', '/api/v1/reminders/trigger');
        const body = (await res.json()) as { data?: { createdExpenses: unknown[] } };
        expect(res.status).toBe(200);
        return body.data?.createdExpenses.length ?? -1;
      };
    }

    function bookingGatedHoldingItsCars(split: boolean): Gate {
      if (split) {
        const unspied = expenseSplitService.createSiblings.bind(expenseSplitService);
        return gateOn((pause) =>
          spyOn(expenseSplitService, 'createSiblings').mockImplementation(async (tx, params) => {
            const created = await unspied(tx, params);
            await pause();
            return created;
          })
        );
      }
      const repo = repos().reminders;
      const unspied = repo.claimPeriod.bind(repo);
      return gateOn((pause) =>
        spyOn(repo, 'claimPeriod').mockImplementation(async (...args) => {
          const claimed = await unspied(...args);
          await pause();
          return claimed;
        })
      );
    }

    async function expectBookedAndCredited({ cars, reminder }: Booking, booked: number) {
      const legs = await rowsOf<{ n: number }>(
        "select count(*)::int as n from expenses where source_type = 'reminder' and source_id = $1",
        [reminder]
      );
      expect(legs[0]?.n).toBe(booked);
      const credits = await rowsOf<{ created_by: string | null; deleted_at: unknown }>(
        `select created_by, created_by_deleted_at as deleted_at from expenses where id in (${cars.map((_, i) => `$${i + 1}`).join(', ')}) order by id`,
        cars.map((car) => `${car}-by-leaver`)
      );
      expect(credits.map((row) => [row.created_by, row.deleted_at === null])).toEqual(
        cars.map(() => [null, false])
      );
    }

    for (const [kind, split, booked] of [
      ['a split booking', true, 2],
      ['a single-car booking', false, 1],
    ] as const) {
      test(
        `${kind} through the trigger route that holds its cars lets the purge take its car locks and finish, without a deadlock`,
        async () => {
          const booking = await bookingOnTheLeaversCars(split);
          const trigger = await bookingRoute(booking.owner);
          const before = await deadlocks();
          const bookingGate = bookingGatedHoldingItsCars(split);
          const triggered = trigger();
          await bookingGate.reached;
          const purge = purgeAccount(booking.leaver);
          expect(await settledSoon(purge)).toBe('purged');
          bookingGate.release();
          expect(await triggered).toBe(booked);
          await expectBookedAndCredited(booking, booked);
          expect(await deadlocks()).toBe(before);
        },
        TEST_TIMEOUT_MS
      );

      test(
        `${kind} through the trigger route that starts while the purge holds the account and its car locks books and finishes, without a deadlock`,
        async () => {
          const booking = await bookingOnTheLeaversCars(split);
          const trigger = await bookingRoute(booking.owner);
          const before = await deadlocks();
          const purgeGate = purgeGatedHoldingTheAccount();
          const purge = purgeAccount(booking.leaver);
          await purgeGate.reached;
          expect(await rowLockFree('vehicles', booking.cars[0] ?? '', 'no key update')).toBe(false);
          expect(await settledSoon(trigger())).toBe(booked);
          purgeGate.release();
          expect(await purge).toBe('purged');
          await expectBookedAndCredited(booking, booked);
          expect(await deadlocks()).toBe(before);
        },
        TEST_TIMEOUT_MS
      );
    }
  }
);
