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
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { openAsyncPostgres } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import * as dialect from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppHandle } from '../../../db/handle';
import * as rowLocks from '../../../db/row-locks';
import { serverSettings, userPreferences, userProviders, users } from '../../../db/schema';
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { purgeAccount } from '../../auth/deletion-purge';
import { SESSION_COOKIE_NAME } from '../../auth/session-store';
import { expenseSplitWriter as expenseSplitService } from '../split-repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const ITS_CAR_LOCKS = /^select 1 from "vehicles" where "vehicles"."id" in \(/;
const ITS_PROVIDER_ROWS = /^select 1 from "user_providers"/;
const LEG_INSERT = /^insert into "expenses"/;

const nowSecond = () => Math.floor(Date.now() / 1000);
const pg = new PgDialect();
const textOf = (query: SQL) => pg.sqlToQuery(query).sql;
const unspiedRawAll = dialect.rawAll;

async function backendPidOf(db: AppHandle): Promise<number> {
  const [row] = await unspiedRawAll<{ pid: number }>(db, sql`select pg_backend_pid() as pid`);
  return row?.pid ?? -1;
}

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

interface Gate {
  reached: Promise<number>;
  release: () => void;
}

type Arm = (seen: (db: AppHandle) => Promise<void>) => { mockRestore: () => void };

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a purge overlapping split edits, split creates and reminder bookings on a real Postgres server',
  () => {
    const name = `vroom_split_purge_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    const spies: { mockRestore: () => void }[] = [];
    let previous: AppContext | undefined;
    let watcher: ReservedSQL;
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
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    beforeEach(async () => {
      await watcher.unsafe('rollback').catch(() => undefined);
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

    async function rowLockFree(table: string, id: string, strength: string): Promise<boolean> {
      try {
        await watcher.unsafe(`select 1 from ${table} where id = $1 for ${strength} nowait`, [id]);
        return true;
      } catch {
        return false;
      }
    }

    async function stillThere(userId: string): Promise<boolean> {
      return (await rowsOf('select 1 from users where id = $1', [userId])).length === 1;
    }

    function gateOn(arm: Arm): Gate {
      const reached = Promise.withResolvers<number>();
      const gate = Promise.withResolvers<void>();
      let armed = true;
      const pause = async (db: AppHandle) => {
        if (!armed) return;
        armed = false;
        reached.resolve(await backendPidOf(db));
        await gate.promise;
      };
      spies.push(arm(pause), { mockRestore: () => gate.resolve() });
      return { reached: reached.promise, release: () => gate.resolve() };
    }

    function witnessOn(arm: Arm): Promise<number> {
      const seen = Promise.withResolvers<number>();
      let armed = true;
      spies.push(
        arm(async (db) => {
          if (!armed) return;
          armed = false;
          seen.resolve(await backendPidOf(db));
        })
      );
      return seen.promise;
    }

    async function blocks(holderPid: number, pid: number): Promise<boolean> {
      const [row] = await rowsOf<{ blocked: boolean }>(
        'select $1::int = any(pg_blocking_pids($2::int)) as blocked',
        [holderPid, pid]
      );
      return row?.blocked === true;
    }

    async function untilWaitingBehind(
      holderPid: number,
      contenderPid: Promise<number>,
      contender: Promise<unknown>
    ): Promise<void> {
      const ended = contender.then(
        () => -1,
        () => -1
      );
      const pid = await Promise.race([contenderPid, ended]);
      if (pid === -1) throw new Error('The second operation ended before it reached its lock');
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        if (await blocks(holderPid, pid)) return;
      }
      throw new Error(`Backend ${pid} never waited behind the holder (backend ${holderPid})`);
    }

    function locksOn(lockOn: RegExp, targets: readonly rowLocks.LockTarget[]): boolean {
      return targets.some((target) => lockOn.test(textOf(target.rows)));
    }

    function purgeGatedBefore(lockOn: RegExp): Gate {
      const unspied = rowLocks.lockAll;
      return gateOn((pause) =>
        spyOn(rowLocks, 'lockAll').mockImplementation(async (db, targets) => {
          if (locksOn(lockOn, targets)) await pause(db);
          return unspied(db, targets);
        })
      );
    }

    function purgeSeenAtItsCarLocks(): Promise<number> {
      const unspied = rowLocks.lockAll;
      return witnessOn((seen) =>
        spyOn(rowLocks, 'lockAll').mockImplementation(async (db, targets) => {
          if (locksOn(ITS_CAR_LOCKS, targets)) await seen(db);
          return unspied(db, targets);
        })
      );
    }

    function purgeGatedHoldingTheAccount(): Gate {
      const unspied = rowLocks.lockRows;
      return gateOn((pause) =>
        spyOn(rowLocks, 'lockRows').mockImplementation(async (db, strength, queries) => {
          if (strength === 'update') await pause(db);
          return unspied(db, strength, queries);
        })
      );
    }

    function gatedAfterItsFirstLegInsert(armedWhen: () => boolean): Gate {
      const unspied = dialect.rawAll;
      return gateOn((pause) =>
        spyOn(dialect, 'rawAll').mockImplementation((async (db: AppHandle, query: SQL) => {
          const rows = await unspied(db, query);
          if (armedWhen() && LEG_INSERT.test(textOf(query))) await pause(db);
          return rows;
        }) as typeof dialect.rawAll)
      );
    }

    function seenAtItsFirstLegInsert(armedWhen: () => boolean): Promise<number> {
      const unspied = dialect.rawAll;
      return witnessOn((seen) =>
        spyOn(dialect, 'rawAll').mockImplementation((async (db: AppHandle, query: SQL) => {
          if (armedWhen() && LEG_INSERT.test(textOf(query))) await seen(db);
          return unspied(db, query);
        }) as typeof dialect.rawAll)
      );
    }

    function splitEditGatedHoldingItsLegs(): Gate {
      const unspied = expenseSplitService.updateSiblings.bind(expenseSplitService);
      return gateOn((pause) =>
        spyOn(expenseSplitService, 'updateSiblings').mockImplementation(async (tx, params) => {
          await pause(tx);
          return unspied(tx, params);
        })
      );
    }

    function splitEditSeenAtItsLocks(): Promise<number> {
      const unspied = rowLocks.lockKey;
      return witnessOn((seen) =>
        spyOn(rowLocks, 'lockKey').mockImplementation(async (db, key) => {
          if (key.startsWith('split-group:')) await seen(db);
          return unspied(db, key);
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
      const session = await appContext().sessions.create(userId, {});
      return async (method, path, body) =>
        app.request(path, {
          method,
          headers: {
            Cookie: `${SESSION_COOKIE_NAME}=${session.id}`,
            'Sec-Fetch-Site': 'same-origin',
            ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
    }

    interface LeaversSplit {
      leaver: string;
      owner: string;
      cars: [string, string, string, string];
      group: string;
    }

    async function splitByLeaver(): Promise<LeaversSplit> {
      const leaver = await account('split-leaver');
      const owner = await account('split-owner');
      const cars = (await carsOf(owner, 4)) as LeaversSplit['cars'];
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

    async function splitEditOnto({ owner, group }: LeaversSplit, vehicleIds: string[]) {
      const request = await requestAs(owner);
      return () =>
        request('PUT', `/api/v1/expenses/split/${group}`, {
          splitConfig: { method: 'even', vehicleIds },
          totalAmount: 90,
        }).then((res) => res.status);
    }

    async function creditsOf(group: string) {
      return rowsOf<{ vehicle_id: string; created_by: string | null; deleted_at: unknown }>(
        'select vehicle_id, created_by, created_by_deleted_at as deleted_at from expenses where group_id = $1 order by vehicle_id',
        [group]
      );
    }

    async function expectEveryLegCreditedToAFormerMember(group: string, cars: string[]) {
      const credits = await creditsOf(group);
      expect(credits.map((leg) => [leg.vehicle_id, leg.created_by])).toEqual(
        cars.map((car) => [car, null])
      );
      const markers = new Set(credits.map((leg) => Number(leg.deleted_at)));
      expect(markers.size).toBe(1);
      expect([...markers][0]).toBeGreaterThan(0);
    }

    test(
      'the purge holds the cars the leaver added expenses on for no key update before the provider rows, and holds no expense row',
      async () => {
        const split = await splitByLeaver();
        const [authoredA, authoredB, untouched] = split.cars;
        await appContext()
          .asyncDb.insert(userProviders)
          .values({
            id: `${split.leaver}-storage`,
            userId: split.leaver,
            domain: 'storage',
            providerType: 's3',
            displayName: 'Bucket',
            credentials: '',
            status: 'active',
          });
        const purgeGate = purgeGatedBefore(ITS_PROVIDER_ROWS);

        const purge = purgeAccount(split.leaver);
        await purgeGate.reached;

        for (const car of [authoredA, authoredB]) {
          expect(await rowLockFree('vehicles', car, 'share')).toBe(false);
          expect(await rowLockFree('vehicles', car, 'key share')).toBe(true);
          expect(await rowLockFree('expenses', `${car}-leg`, 'update')).toBe(true);
        }
        expect(await rowLockFree('vehicles', untouched, 'update')).toBe(true);
        purgeGate.release();
        expect(await purge).toBe('purged');
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split edit through the route that holds its cars and legs first: the purge, which read its cars while the edit was open, takes them after it and marks every leg, without a deadlock',
      async () => {
        const split = await splitByLeaver();
        const [carA, carB] = split.cars;
        const edit = await splitEditOnto(split, [carA, carB]);
        const before = await deadlocks();
        const editGate = splitEditGatedHoldingItsLegs();
        const purgeAtItsCarLocks = purgeSeenAtItsCarLocks();

        const edited = edit();
        const editPid = await editGate.reached;
        expect(await rowLockFree('vehicles', carA, 'no key update')).toBe(false);
        const purge = purgeAccount(split.leaver);
        await untilWaitingBehind(editPid, purgeAtItsCarLocks, purge);
        editGate.release();

        expect(await edited).toBe(200);
        expect(await purge).toBe('purged');
        await expectEveryLegCreditedToAFormerMember(split.group, [carA, carB]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split edit through the route that adds a car while the purge holds the account waits at the cars, then adds a leg with the former-member marker, without a deadlock',
      async () => {
        const split = await splitByLeaver();
        const [carA, carB, carC] = split.cars;
        const edit = await splitEditOnto(split, [carA, carB, carC]);
        const before = await deadlocks();
        const purgeGate = purgeGatedHoldingTheAccount();
        const editAtItsLocks = splitEditSeenAtItsLocks();

        const purge = purgeAccount(split.leaver);
        const purgePid = await purgeGate.reached;
        expect(await rowLockFree('vehicles', carA, 'share')).toBe(false);
        const edited = edit();
        await untilWaitingBehind(purgePid, editAtItsLocks, edited);
        purgeGate.release();

        expect(await purge).toBe('purged');
        expect(await edited).toBe(200);
        await expectEveryLegCreditedToAFormerMember(split.group, [carA, carB, carC]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split edit through the route that holds the original cars and moves every leg onto other cars makes the purge, which read those cars while the edit was open, wait behind it at its car locks; the purge then finds cars it did not lock and rolls back, and the next run marks the moved legs, without a deadlock',
      async () => {
        const split = await splitByLeaver();
        const [carA, carB, carC, carD] = split.cars;
        const edit = await splitEditOnto(split, [carC, carD]);
        const before = await deadlocks();
        const editGate = splitEditGatedHoldingItsLegs();
        const purgeAtItsCarLocks = purgeSeenAtItsCarLocks();

        const edited = edit();
        const editPid = await editGate.reached;
        expect(await rowLockFree('vehicles', carA, 'no key update')).toBe(false);
        expect(await rowLockFree('vehicles', carB, 'no key update')).toBe(false);
        const purge = purgeAccount(split.leaver);
        await untilWaitingBehind(editPid, purgeAtItsCarLocks, purge);
        editGate.release();

        expect(await edited).toBe(200);
        expect(await purge).toBe('expenses_moved');
        expect(await stillThere(split.leaver)).toBe(true);
        const kept = await creditsOf(split.group);
        expect(kept.map((leg) => [leg.vehicle_id, leg.created_by, leg.deleted_at])).toEqual([
          [carC, split.leaver, null],
          [carD, split.leaver, null],
        ]);
        expect(await purgeAccount(split.leaver)).toBe('purged');
        await expectEveryLegCreditedToAFormerMember(split.group, [carC, carD]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split edit through the route that moves every leg onto other cars while the purge holds the account waits at the cars, then puts the marker on every new leg, without a deadlock',
      async () => {
        const split = await splitByLeaver();
        const [carA, , carC, carD] = split.cars;
        const edit = await splitEditOnto(split, [carC, carD]);
        const before = await deadlocks();
        const purgeGate = purgeGatedHoldingTheAccount();
        const editAtItsLocks = splitEditSeenAtItsLocks();

        const purge = purgeAccount(split.leaver);
        const purgePid = await purgeGate.reached;
        expect(await rowLockFree('vehicles', carA, 'share')).toBe(false);
        const edited = edit();
        await untilWaitingBehind(purgePid, editAtItsLocks, edited);
        purgeGate.release();

        expect(await purge).toBe('purged');
        expect(await edited).toBe(200);
        await expectEveryLegCreditedToAFormerMember(split.group, [carC, carD]);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    interface LeaversCars {
      leaver: string;
      owner: string;
      cars: [string, string];
    }

    async function expensesByLeaver(): Promise<LeaversCars> {
      const leaver = await account('create-leaver');
      const owner = await account('create-owner');
      const cars = (await carsOf(owner, 2)) as [string, string];
      for (const car of cars) {
        await watcher.unsafe(
          "insert into expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) values ($1, $2, $3, $4, 'misc', $5, 4200)",
          [`${car}-by-leaver`, car, owner, leaver, nowSecond() - 3600]
        );
      }
      await dueNow(leaver);
      return { leaver, owner, cars };
    }

    function fallsBackAfterACurrencyChange(
      owner: string,
      afterTheMiss: () => Promise<void> = async () => undefined
    ): () => boolean {
      const repo = repos().expenses;
      const direct = repo.createSplitExpenseIfCurrency.bind(repo);
      let fellBack = false;
      spies.push(
        spyOn(repo, 'createSplitExpenseIfCurrency').mockImplementation(async (...args) => {
          await watcher.unsafe(
            "update user_preferences set currency_unit = 'EUR' where user_id = $1",
            [owner]
          );
          const guarded = await direct(...args);
          fellBack = guarded === null;
          if (fellBack) await afterTheMiss();
          return guarded;
        })
      );
      return () => fellBack;
    }

    function parkedAfterTheFastPathMiss(owner: string) {
      const missed = Promise.withResolvers<void>();
      const resumed = Promise.withResolvers<void>();
      spies.push({ mockRestore: () => resumed.resolve() });
      const fellBack = fallsBackAfterACurrencyChange(owner, async () => {
        missed.resolve();
        await resumed.promise;
      });
      return { fellBack, missed: missed.promise, resume: () => resumed.resolve() };
    }

    async function splitCreateOnto({ owner, cars: [carA, carB] }: LeaversCars) {
      const request = await requestAs(owner);
      return () =>
        request('POST', '/api/v1/expenses/split', {
          splitConfig: { method: 'even', vehicleIds: [carB, carA] },
          category: 'maintenance',
          date: new Date((nowSecond() - 600) * 1000).toISOString(),
          totalAmount: 42,
        }).then((res) => res.status);
    }

    async function expectCreatedAndCredited({ owner, cars }: LeaversCars) {
      const created = await rowsOf<{
        vehicle_id: string;
        created_by: string | null;
        deleted_at: unknown;
      }>(
        'select vehicle_id, created_by, created_by_deleted_at as deleted_at from expenses where user_id = $1 and group_id is not null order by vehicle_id',
        [owner]
      );
      expect(created.map((leg) => [leg.vehicle_id, leg.created_by, leg.deleted_at])).toEqual(
        cars.map((car) => [car, null, null])
      );
      const credits = await rowsOf<{ created_by: string | null; deleted_at: unknown }>(
        'select created_by, created_by_deleted_at as deleted_at from expenses where id in ($1, $2) order by id',
        cars.map((car) => `${car}-by-leaver`)
      );
      expect(credits.map((row) => [row.created_by, row.deleted_at === null])).toEqual(
        cars.map(() => [null, false])
      );
    }

    test(
      'a split create through the route that falls back and holds its first car takes the cars in id order, so the purge waits behind it and both finish, without a deadlock',
      async () => {
        const leavers = await expensesByLeaver();
        const [carA, carB] = leavers.cars;
        const create = await splitCreateOnto(leavers);
        const fellBack = fallsBackAfterACurrencyChange(leavers.owner);
        const before = await deadlocks();
        const createGate = gatedAfterItsFirstLegInsert(fellBack);
        const purgeAtItsCarLocks = purgeSeenAtItsCarLocks();

        const created = create();
        const createPid = await createGate.reached;
        expect(await rowLockFree('vehicles', carA, 'no key update')).toBe(false);
        expect(await rowLockFree('vehicles', carB, 'no key update')).toBe(true);
        const purge = purgeAccount(leavers.leaver);
        await untilWaitingBehind(createPid, purgeAtItsCarLocks, purge);
        createGate.release();

        expect(await created).toBe(201);
        expect(await purge).toBe('purged');
        expect(fellBack()).toBe(true);
        await expectCreatedAndCredited(leavers);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split create through the route whose fast path missed on a currency change before the purge took the account falls back while the purge holds it, waits at the cars and finishes after it, without a deadlock',
      async () => {
        const leavers = await expensesByLeaver();
        const [carA, carB] = leavers.cars;
        const create = await splitCreateOnto(leavers);
        const { fellBack, missed, resume } = parkedAfterTheFastPathMiss(leavers.owner);
        const before = await deadlocks();
        const purgeGate = purgeGatedHoldingTheAccount();
        const createAtItsFirstLeg = seenAtItsFirstLegInsert(fellBack);

        const created = create();
        await missed;
        expect(fellBack()).toBe(true);
        expect(await rowLockFree('vehicles', carA, 'update')).toBe(true);
        expect(await rowLockFree('vehicles', carB, 'update')).toBe(true);
        const purge = purgeAccount(leavers.leaver);
        const purgePid = await purgeGate.reached;
        expect(await rowLockFree('vehicles', carA, 'share')).toBe(false);
        expect(await rowLockFree('vehicles', carB, 'share')).toBe(false);
        resume();
        await untilWaitingBehind(purgePid, createAtItsFirstLeg, created);
        purgeGate.release();

        expect(await purge).toBe('purged');
        expect(await created).toBe(201);
        expect(fellBack()).toBe(true);
        await expectCreatedAndCredited(leavers);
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
          split ? JSON.stringify({ method: 'even', vehicleIds: [...cars].reverse() }) : null,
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

    function bookingGatedHoldingItsClaim(): Gate {
      const repo = repos().reminders;
      const unspied = repo.claimPeriod.bind(repo);
      return gateOn((pause) =>
        spyOn(repo, 'claimPeriod').mockImplementation(async (tx, ...rest) => {
          const claimed = await unspied(tx, ...rest);
          await pause(tx);
          return claimed;
        })
      );
    }

    function bookingSeenAtItsClaim(): Promise<number> {
      const repo = repos().reminders;
      const unspied = repo.claimPeriod.bind(repo);
      return witnessOn((seen) =>
        spyOn(repo, 'claimPeriod').mockImplementation(async (tx, ...rest) => {
          await seen(tx);
          return unspied(tx, ...rest);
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

    test(
      'a single-car booking through the trigger route that holds its claim holds its car only for key share, so the purge does not wait: it takes its car locks and finishes first, without a deadlock',
      async () => {
        const booking = await bookingOnTheLeaversCars(false);
        const [car] = booking.cars as [string];
        const trigger = await bookingRoute(booking.owner);
        const before = await deadlocks();
        const bookingGate = bookingGatedHoldingItsClaim();

        const triggered = trigger();
        await bookingGate.reached;
        expect(await rowLockFree('vehicles', car, 'update')).toBe(false);
        expect(await rowLockFree('vehicles', car, 'no key update')).toBe(true);
        expect(await purgeAccount(booking.leaver)).toBe('purged');
        bookingGate.release();

        expect(await triggered).toBe(1);
        await expectBookedAndCredited(booking, 1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a single-car booking through the trigger route that starts while the purge holds the account and its car locks does not wait, since it takes its car only for key share, which the no key update lock allows: it books and finishes first, without a deadlock',
      async () => {
        const booking = await bookingOnTheLeaversCars(false);
        const [car] = booking.cars as [string];
        const trigger = await bookingRoute(booking.owner);
        const before = await deadlocks();
        const purgeGate = purgeGatedHoldingTheAccount();

        const purge = purgeAccount(booking.leaver);
        await purgeGate.reached;
        expect(await rowLockFree('vehicles', car, 'share')).toBe(false);
        expect(await rowLockFree('vehicles', car, 'key share')).toBe(true);
        expect(await trigger()).toBe(1);
        purgeGate.release();

        expect(await purge).toBe('purged');
        await expectBookedAndCredited(booking, 1);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split booking through the trigger route that holds both cars at its claim makes the purge wait behind it at its car locks, then both finish, without a deadlock',
      async () => {
        const booking = await bookingOnTheLeaversCars(true);
        const [carA, carB] = booking.cars as [string, string];
        const trigger = await bookingRoute(booking.owner);
        const before = await deadlocks();
        const bookingGate = bookingGatedHoldingItsClaim();
        const purgeAtItsCarLocks = purgeSeenAtItsCarLocks();

        const triggered = trigger();
        const bookingPid = await bookingGate.reached;
        expect(await rowLockFree('vehicles', carA, 'no key update')).toBe(false);
        expect(await rowLockFree('vehicles', carB, 'no key update')).toBe(false);
        const purge = purgeAccount(booking.leaver);
        await untilWaitingBehind(bookingPid, purgeAtItsCarLocks, purge);
        bookingGate.release();

        expect(await triggered).toBe(2);
        expect(await purge).toBe('purged');
        await expectBookedAndCredited(booking, 2);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a split booking through the trigger route that starts while the purge holds the account and its car locks waits at the cars and books after it, without a deadlock',
      async () => {
        const booking = await bookingOnTheLeaversCars(true);
        const trigger = await bookingRoute(booking.owner);
        const before = await deadlocks();
        const purgeGate = purgeGatedHoldingTheAccount();
        const bookingAtItsClaim = bookingSeenAtItsClaim();

        const purge = purgeAccount(booking.leaver);
        const purgePid = await purgeGate.reached;
        expect(await rowLockFree('vehicles', booking.cars[0] ?? '', 'share')).toBe(false);
        const triggered = trigger();
        await untilWaitingBehind(purgePid, bookingAtItsClaim, triggered);
        purgeGate.release();

        expect(await purge).toBe('purged');
        expect(await triggered).toBe(2);
        await expectBookedAndCredited(booking, 2);
        expect(await deadlocks()).toBe(before);
      },
      TEST_TIMEOUT_MS
    );
  }
);
