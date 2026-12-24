import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq } from 'drizzle-orm';
import { app } from '../../../app';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { openAsyncPostgres, type PgConnection } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import * as rowLocks from '../../../db/row-locks';
import { serverSettings, userProviders, users, vehicles } from '../../../db/schema';
import { ConflictError } from '../../../errors';
import { activityChecksSettled } from '../../../middleware/activity';
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import * as currencyRescale from '../../settings/currency-rescale';
import { restoreService } from '../restore';
import {
  BACKUP_CAR,
  BACKUP_EXPENSE,
  backupOf,
  CURRENCY_AND_BACKUP_PUT,
  CURRENCY_CHANGED,
  changeLlmDefault,
  disableReceiptDestination,
  expectConflict,
  fulfilledValue,
  GEO_AND_LLM_DEFAULTS,
  MIXED_CURRENCY_PUT,
  moneyState,
  PHOTO_BACKUP,
  PHOTO_PROVIDER,
  pauseCallAfter,
  pauseFirstCallAfter,
  pauseFirstCallBefore,
  photosOffReceiptsOff,
  RECORDS_CONFLICT,
  reachedWithin,
  rejectionOf,
  SEED_CAR,
  SEED_EXPENSE,
  savedProviderSettings,
  savedSettings,
  seedDefaultProviders,
  seedMoney,
  seedStorageDestinations,
  setCurrency,
} from './money-lock-fixtures';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const FALLBACK_MS = 5_000;
const LOCK_SQL = 'select pg_advisory_xact_lock(hashtextextended($1, 0))';
const PREFERENCES_INSERT = /^insert into "user_preferences"/i;
const PREFERENCES_UPDATE = /^update "user_preferences"/i;
const CAR_WRITE = /^insert into "expenses"| for (key share|share|no key update|update)\b/i;
const SETTINGS_ROW_LOCK = /^select 1 as found from "user_preferences".* for no key update$/i;
const DEADLOCK = '40P01';
const RESTORE_SETTINGS_LOCK = /^select 1 as found from "user_preferences" where .* for update$/i;
const RESTORE_CARS_LOCK =
  /^with "locked_0" as \(select 1 from "vehicles" where .* for update\) select/i;

interface Entry {
  connection: number;
  text: string;
  params: unknown[];
  handed: number;
  settled?: number;
  rows?: number;
  failed?: boolean;
}

const log: Entry[] = [];
const serverErrors: string[] = [];
const listeners = new Set<() => void>();
let sequence = 0;

const notify = () => {
  for (const listener of [...listeners]) listener();
};

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function sqlState(error: unknown): string {
  const { errno, code } = error as { errno?: unknown; code?: unknown };
  if (typeof errno === 'string') return errno;
  return typeof code === 'string' ? code : String(error);
}

function loggingStatements(connection: PgConnection, index: number): PgConnection {
  return {
    async query(text, params, rowMode) {
      const entry: Entry = { connection: index, text, params: [...params], handed: ++sequence };
      log.push(entry);
      notify();
      try {
        const rows = await connection.query(text, params, rowMode);
        entry.rows = rows.length;
        return rows;
      } catch (error) {
        entry.failed = true;
        throw error;
      } finally {
        entry.settled = ++sequence;
        notify();
      }
    },
  };
}

function recordingServerErrors(connection: PgConnection): PgConnection {
  return {
    async query(text, params, rowMode) {
      try {
        return await connection.query(text, params, rowMode);
      } catch (error) {
        serverErrors.push(sqlState(error));
        throw error;
      }
    },
  };
}

type GateResult = 'gate' | 'settled' | 'timeout';

function until(condition: () => boolean, settled: () => boolean): Promise<GateResult> {
  return new Promise((resolve) => {
    const finish = (result: GateResult) => {
      clearTimeout(timer);
      listeners.delete(check);
      resolve(result);
    };
    const check = () => {
      if (condition()) finish('gate');
      else if (settled()) finish('settled');
    };
    const timer = setTimeout(() => finish('timeout'), FALLBACK_MS);
    listeners.add(check);
    check();
  });
}

function watched<T>(promise: Promise<T>) {
  const state = { settled: false };
  const done = promise.finally(() => {
    state.settled = true;
    notify();
  });
  done.catch(() => undefined);
  return { done, isSettled: () => state.settled };
}

const isBegin = (entry: Entry) => /^BEGIN\b/.test(entry.text);
const isEnd = (entry: Entry) => entry.text === 'COMMIT' || entry.text === 'ROLLBACK';
const onConnection = (connection: number) => log.filter((e) => e.connection === connection);

function openTransactions(): Entry[] {
  const open: Entry[] = [];
  for (const connection of new Set(log.map((entry) => entry.connection))) {
    const control = onConnection(connection).filter((e) => isBegin(e) || isEnd(e));
    const last = control.at(-1);
    if (last && isBegin(last)) open.push(last);
  }
  return open;
}

function transactionOf(entry: Entry): Entry[] {
  const lane = onConnection(entry.connection);
  const at = lane.indexOf(entry);
  let start = at;
  while (start >= 0 && !isBegin(lane[start] as Entry)) start -= 1;
  let end = at;
  while (end < lane.length && !isEnd(lane[end] as Entry)) end += 1;
  return lane.slice(start, end + 1);
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'restore and currency change from two backend connections on a real Postgres server',
  () => {
    const name = `vroom_restore_currency_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    let observerClient: InstanceType<typeof Bun.SQL> | undefined;
    let observer: ReservedSQL;
    let previous: AppContext | undefined;
    let serial = 0;
    let userId = '';
    let cookie = '';

    beforeAll(async () => {
      try {
        previous = appContext();
      } catch {
        previous = undefined;
      }
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      const connected = await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect();
      const pooled = openAsyncPostgres(
        (Array.isArray(connected) ? connected : [connected]).map((connection, index) =>
          recordingServerErrors(loggingStatements(connection, index))
        )
      );
      installAppContext(createPostgresAppContext(pooled.db));
      const db = appContext().asyncDb;
      await syncBuiltInRoles(db);
      await db
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      observerClient = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      observer = await observerClient.reserve();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      observer?.release();
      await observerClient?.close();
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    afterEach(async () => {
      await activityChecksSettled();
      await observer.unsafe('delete from users where id = $1', [userId]);
    });

    async function freshUser(): Promise<void> {
      userId = `restore-currency-user-${++serial}`;
      const db = appContext().asyncDb;
      await db
        .insert(users)
        .values({ id: userId, email: `${userId}@vroom.test`, displayName: 'R' });
      await assignServerRole(db, userId, 'member');
      const session = await appContext().lucia.createSession(userId, {});
      const sessionCookie = appContext().lucia.createSessionCookie(session.id);
      cookie = `${sessionCookie.name}=${sessionCookie.value}`;
    }

    async function seededUsdAccount(backupCurrency: string, backupExpense: number) {
      await freshUser();
      await setCurrency(userId, 'USD');
      const zip = await backupOf(userId, backupCurrency, backupExpense);
      await seedMoney(userId);
      return zip;
    }

    async function noRowAccount(backupExpense: number) {
      await freshUser();
      return backupOf(userId, 'KWD', backupExpense);
    }

    const send = (method: string, path: string, body?: unknown) =>
      sendSweepCall(app, cookie, method, path, body === undefined ? {} : { body });
    const changeToYen = () => send('PUT', '/api/v1/settings', { currencyUnit: 'JPY' });
    const key = () => `account-currency:${userId}`;
    const isAccountLock = (entry: Entry) =>
      entry.text === LOCK_SQL && entry.params.length === 1 && entry.params[0] === key();

    function startWindow(): void {
      log.length = 0;
      serverErrors.length = 0;
    }

    function heldTransaction(): Entry {
      const open = openTransactions();
      expect(open, 'exactly one pooled connection holds an open transaction').toHaveLength(1);
      return open[0] as Entry;
    }

    async function observerSeesLockHeld(): Promise<void> {
      const [row] = (await observer.unsafe(
        'select pg_try_advisory_lock(hashtextextended($1, 0)) as got',
        [key()]
      )) as { got: boolean }[];
      if (row?.got) {
        await observer.unsafe('select pg_advisory_unlock(hashtextextended($1, 0))', [key()]);
      }
      expect(row?.got, 'the holder still holds the account lock').toBe(false);
    }

    const unsettledOffHolder = (holder: Entry, matches: (entry: Entry) => boolean) => () =>
      log.find((e) => e.connection !== holder.connection && matches(e) && e.settled === undefined);

    type Hold = { reached: Promise<void>; resume: () => void; restore: () => void };

    interface RaceSpec<A, B> {
      hold: Hold;
      first: () => Promise<A>;
      between?: () => Promise<void>;
      second: () => Promise<B>;
      gate: (entry: Entry) => boolean;
    }

    interface RaceResult<A, B> {
      first: PromiseSettledResult<A>;
      second: PromiseSettledResult<B>;
      gate: GateResult;
      gateEntry: Entry | undefined;
      holder: Entry;
    }

    async function race<A, B>(spec: RaceSpec<A, B>): Promise<RaceResult<A, B>> {
      startWindow();
      try {
        const first = watched(spec.first());
        expect(await reachedWithin(spec.hold.reached), 'the first transaction paused').toBe(true);
        const holder = heldTransaction();
        if (spec.between) {
          expect(await reachedWithin(spec.between()), 'the write between settled').toBe(true);
        }
        const second = watched(spec.second());
        const waiting = unsettledOffHolder(holder, spec.gate);
        const gate = await until(() => waiting() !== undefined, second.isSettled);
        const gateEntry = gate === 'gate' ? waiting() : undefined;
        try {
          if (gate === 'gate') await observerSeesLockHeld();
        } finally {
          spec.hold.resume();
        }
        const [a, b] = await Promise.allSettled([first.done, second.done]);
        await activityChecksSettled();
        return { first: a, second: b, gate, gateEntry, holder };
      } finally {
        spec.hold.restore();
      }
    }

    async function statusOf(outcome: PromiseSettledResult<Response>): Promise<number> {
      expect(outcome.status).toBe('fulfilled');
      const res = (outcome as PromiseFulfilledResult<Response>).value;
      const status = res.status;
      expect(status, await res.text()).toBeLessThan(300);
      return status;
    }

    function postgresReleasesLocksAt(transaction: Entry[]): Entry {
      const end = transaction.at(-1) as Entry;
      const abortedBy = transaction.find((e) => e.failed);
      return end.text === 'ROLLBACK' && abortedBy ? abortedBy : end;
    }

    function expectAccountLocks(
      holder: Entry,
      count: number
    ): { released: Entry; theirs: Entry[] } {
      const held = transactionOf(holder);
      const end = held.at(-1) as Entry;
      expect(isEnd(end), 'the holder ended its transaction').toBe(true);
      const released = postgresReleasesLocksAt(held);
      const locks = log.filter((e) => e.text === LOCK_SQL);
      expect(locks, 'one lock in the holder, one in each waiter').toHaveLength(count);
      const mine = locks.filter((e) => held.includes(e));
      const theirs = locks.filter((e) => !held.includes(e));
      expect([mine.length, theirs.length]).toEqual([1, count - 1]);
      for (const lock of locks) {
        expect(lock.params).toEqual([key()]);
        const tx = transactionOf(lock);
        expect(isBegin(tx[0] as Entry), 'the lock sits in a transaction').toBe(true);
        expect(tx[1], 'the lock is the first statement after BEGIN').toBe(lock);
      }
      for (const waiter of theirs) {
        expect(
          waiter.settled ?? 0,
          'each waiter got the lock after the holder released it'
        ).toBeGreaterThan(released.handed);
      }
      return { released, theirs };
    }

    function expectLockStartedWhileHeld(waiter: Entry, holder: Entry, released: Entry): void {
      expect(waiter.connection, 'the waiter runs on another connection').not.toBe(
        holder.connection
      );
      expect(waiter.handed, 'the waiter asked for the lock before the release').toBeLessThan(
        released.handed
      );
    }

    function expectLockEntries(result: RaceResult<unknown, unknown>, lockGate: boolean): Entry {
      expect(result.gate, 'the gate opened on its own condition').toBe('gate');
      const { released, theirs } = expectAccountLocks(result.holder, 2);
      if (lockGate) {
        expect(theirs[0]).toBe(result.gateEntry as Entry);
        expectLockStartedWhileHeld(theirs[0] as Entry, result.holder, released);
      }
      return released;
    }

    async function openGate(
      holder: Entry,
      matches: (entry: Entry) => boolean,
      settled: () => boolean
    ) {
      const waiting = unsettledOffHolder(holder, matches);
      expect(await until(() => waiting() !== undefined, settled), 'the gate opened').toBe('gate');
      return waiting() as Entry;
    }

    const lockGate = isAccountLock;
    const isCarWrite = (entry: Entry) => CAR_WRITE.test(entry.text);
    const isSettingsRowLock = (entry: Entry) => SETTINGS_ROW_LOCK.test(entry.text);
    const isRestoreSettingsLock = (entry: Entry) => RESTORE_SETTINGS_LOCK.test(entry.text);

    test(
      'T1: a currency change during a merge waits for it, then rescales the merged rows too',
      async () => {
        const zip = await seededUsdAccount('USD', 1234);
        const result = await race({
          hold: pauseFirstCallAfter(restoreService, 'insertBackupData'),
          first: () => restoreService.restoreFromBackup(userId, zip, 'merge'),
          second: changeToYen,
          gate: lockGate,
        });
        expect(fulfilledValue(result.first).success).toBe(true);
        expect(await statusOf(result.second)).toBe(200);
        expectLockEntries(result, true);
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: { [SEED_CAR]: 50, [BACKUP_CAR]: null },
          expenses: { [SEED_EXPENSE]: 30, [BACKUP_EXPENSE]: 12 },
          loan: { originalAmount: 4000, paymentAmount: 20 },
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T2: a merge during a currency change waits for it, then refuses with the existing message',
      async () => {
        const zip = await seededUsdAccount('USD', 1234);
        const result = await race({
          hold: pauseFirstCallAfter(currencyRescale, 'rescaleOwnedMoney'),
          first: changeToYen,
          second: () => restoreService.restoreFromBackup(userId, zip, 'merge'),
          gate: lockGate,
        });
        expect(await statusOf(result.first)).toBe(200);
        expectConflict(rejectionOf(result.second), CURRENCY_CHANGED);
        expectLockEntries(result, true);
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: { [SEED_CAR]: 50 },
          expenses: { [SEED_EXPENSE]: 30 },
          loan: { originalAmount: 4000, paymentAmount: 20 },
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T3: a currency change during a replace rescales from the restored currency',
      async () => {
        const zip = await seededUsdAccount('KWD', 12000);
        const result = await race({
          hold: pauseFirstCallAfter(restoreService, 'insertBackupData'),
          first: () => restoreService.restoreFromBackup(userId, zip, 'replace'),
          second: changeToYen,
          gate: lockGate,
        });
        expect(fulfilledValue(result.first).success).toBe(true);
        expect(await statusOf(result.second)).toBe(200);
        expectLockEntries(result, true);
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: { [BACKUP_CAR]: null },
          expenses: { [BACKUP_EXPENSE]: 12 },
          loan: null,
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T4: a replace during a currency change waits for it without a deadlock and refuses',
      async () => {
        const zip = await seededUsdAccount('USD', 1234);
        const result = await race({
          hold: pauseFirstCallBefore(currencyRescale, 'rescaleOwnedMoney'),
          first: changeToYen,
          second: () => restoreService.restoreFromBackup(userId, zip, 'replace'),
          gate: lockGate,
        });
        expect(await statusOf(result.first)).toBe(200);
        expectConflict(rejectionOf(result.second), CURRENCY_CHANGED);
        expect(serverErrors).not.toContain(DEADLOCK);
        expectLockEntries(result, true);
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: { [SEED_CAR]: 50 },
          expenses: { [SEED_EXPENSE]: 30 },
          loan: { originalAmount: 4000, paymentAmount: 20 },
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T5: a merge into an account with no settings row refuses when the currency change commits a default row first',
      async () => {
        const zip = await noRowAccount(12000);
        const result = await race({
          hold: pauseFirstCallBefore(restoreService, 'insertBackupData'),
          first: () => restoreService.restoreFromBackup(userId, zip, 'merge'),
          second: changeToYen,
          gate: lockGate,
        });
        expectConflict(rejectionOf(result.first), CURRENCY_CHANGED);
        expect(await statusOf(result.second)).toBe(200);
        expectLockEntries(result, true);
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: {},
          expenses: {},
          loan: null,
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T6: a currency change in an account with no settings row waits on the replace and rescales from the restored currency',
      async () => {
        const zip = await noRowAccount(12000);
        startWindow();
        const held = pauseFirstCallAfter(restoreService, 'insertBackupData');
        try {
          const replace = watched(restoreService.restoreFromBackup(userId, zip, 'replace'));
          expect(await reachedWithin(held.reached), 'the replace paused').toBe(true);
          const holder = heldTransaction();
          const change = watched(changeToYen());
          const insert = await openGate(
            holder,
            (entry) => PREFERENCES_INSERT.test(entry.text),
            change.isSettled
          );
          const merge = watched(restoreService.restoreFromBackup(userId, zip, 'merge'));
          const waiterLock = await openGate(holder, isAccountLock, merge.isSettled);
          try {
            await observerSeesLockHeld();
          } finally {
            held.resume();
          }
          const [replaced, changed, merged] = await Promise.allSettled([
            replace.done,
            change.done,
            merge.done,
          ]);
          await activityChecksSettled();
          expect(fulfilledValue(replaced).success).toBe(true);
          expect(await statusOf(changed)).toBe(200);
          expectConflict(rejectionOf(merged), CURRENCY_CHANGED);
          const { released, theirs } = expectAccountLocks(holder, 3);
          expect(theirs[0]).toBe(waiterLock);
          expectLockStartedWhileHeld(waiterLock, holder, released);
          expect(insert.rows, 'the default-row insert found the restored row').toBe(0);
          expect(insert.settled ?? 0, 'the insert waited for the replace').toBeGreaterThan(
            released.handed
          );
        } finally {
          held.restore();
        }
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: { [BACKUP_CAR]: null },
          expenses: { [BACKUP_EXPENSE]: 12 },
          loan: null,
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T7: a car write during a merge takes no account lock and waits on the row locks of the merge',
      async () => {
        const zip = await seededUsdAccount('USD', 1234);
        startWindow();
        const locking = spyOn(rowLocks, 'lockAccountMoney');
        const held = pauseFirstCallAfter(restoreService, 'insertBackupData');
        let lateExpense = '';
        try {
          const merge = watched(restoreService.restoreFromBackup(userId, zip, 'merge'));
          expect(await reachedWithin(held.reached), 'the merge paused').toBe(true);
          const holder = heldTransaction();
          const expense = watched(
            send('POST', '/api/v1/expenses', {
              vehicleId: SEED_CAR,
              category: 'misc',
              expenseAmount: 10,
              date: '2024-03-01',
            })
          );
          const carWrite = await openGate(holder, isCarWrite, expense.isSettled);
          expect(merge.isSettled()).toBe(false);
          try {
            await observerSeesLockHeld();
          } finally {
            held.resume();
          }
          const [merged, answered] = await Promise.allSettled([merge.done, expense.done]);
          await activityChecksSettled();
          expect(fulfilledValue(merged).success).toBe(true);
          const posted = fulfilledValue(answered);
          const body = (await posted.json()) as { data: { id: string } };
          expect(posted.status, JSON.stringify(body)).toBe(201);
          lateExpense = body.data.id;
          const { released } = expectAccountLocks(holder, 1);
          expectLockStartedWhileHeld(carWrite, holder, released);
          expect(carWrite.settled ?? 0, 'the car write waited for the merge').toBeGreaterThan(
            released.handed
          );
          expect(locking).toHaveBeenCalledTimes(1);
        } finally {
          held.restore();
          locking.mockRestore();
        }
        expect(await moneyState(userId)).toEqual({
          currency: ['USD'],
          carPrice: { [SEED_CAR]: 5000, [BACKUP_CAR]: null },
          expenses: { [SEED_EXPENSE]: 3000, [BACKUP_EXPENSE]: 1234, [lateExpense]: 1000 },
          loan: { originalAmount: 400000, paymentAmount: 2000 },
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T8: a merge into an account with no settings row that already holds a car refuses, and the car follows the currency change',
      async () => {
        const zip = await noRowAccount(12000);
        await appContext().asyncDb.insert(vehicles).values({
          id: SEED_CAR,
          userId,
          make: 'Own',
          model: 'Car',
          year: 2020,
          purchasePrice: 5000,
        });
        const result = await race({
          hold: pauseCallAfter(restoreService, 'accountCurrency', 2),
          first: () => restoreService.restoreFromBackup(userId, zip, 'merge'),
          second: changeToYen,
          gate: lockGate,
        });
        expectConflict(rejectionOf(result.first), CURRENCY_CHANGED);
        expect(await statusOf(result.second)).toBe(200);
        expectLockEntries(result, true);
        expect(await moneyState(userId)).toEqual({
          currency: ['JPY'],
          carPrice: { [SEED_CAR]: 50 },
          expenses: {},
          loan: null,
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'T9: a mixed currency PUT waits for the account lock, then keeps a destination and a provider default changed while it waited and writes all its fields in its transaction',
      async () => {
        await freshUser();
        await setCurrency(userId, 'USD');
        await seedStorageDestinations(userId);
        await seedDefaultProviders(userId);
        startWindow();
        let locked: () => void = () => undefined;
        const lockHeld = new Promise<void>((resolve) => {
          locked = resolve;
        });
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        const holding = watched(
          appContext().asyncDb.transaction(async (tx) => {
            await rowLocks.lockAccountMoney(tx, userId);
            locked();
            await released;
          })
        );
        let change: ReturnType<typeof watched<Response>> | undefined;
        let waiterLock: Entry | undefined;
        let holder: Entry | undefined;
        try {
          expect(await reachedWithin(lockHeld), 'the holder took the account lock').toBe(true);
          holder = heldTransaction();
          change = watched(send('PUT', '/api/v1/settings', MIXED_CURRENCY_PUT));
          waiterLock = await openGate(holder, isAccountLock, change.isSettled);
          await observerSeesLockHeld();
          await disableReceiptDestination(userId);
          await changeLlmDefault(userId);
          expect(change.isSettled(), 'the PUT still waits for the lock').toBe(false);
        } finally {
          release();
        }
        const [held, changed] = await Promise.allSettled([holding.done, change.done]);
        await activityChecksSettled();
        expect(held.status).toBe('fulfilled');
        expect(await statusOf(changed)).toBe(200);
        const { released: lockReleased, theirs } = expectAccountLocks(holder, 2);
        expect(theirs[0]).toBe(waiterLock as Entry);
        expectLockStartedWhileHeld(waiterLock, holder, lockReleased);
        const putTransaction = transactionOf(waiterLock);
        const writesAfterRelease = log.filter(
          (e) => PREFERENCES_UPDATE.test(e.text) && e.handed > lockReleased.handed
        );
        expect(writesAfterRelease, 'the PUT writes its settings once').toHaveLength(1);
        expect(
          putTransaction.includes(writesAfterRelease[0] as Entry),
          'the write sits in the locked transaction'
        ).toBe(true);
        expect(await savedSettings(userId)).toEqual({
          currencyUnit: 'JPY',
          storageConfig: photosOffReceiptsOff(),
        });
        const saved = await savedProviderSettings(userId);
        expect(saved.providerDefaults).toEqual(GEO_AND_LLM_DEFAULTS);
        expect(saved.backupConfig).toMatchObject(PHOTO_BACKUP);
      },
      TEST_TIMEOUT_MS
    );

    type PutHold = ReturnType<typeof pauseFirstCallBefore>;

    async function providerDeleteWaitsForHeldPut(
      holdPut: () => PutHold,
      heldAt: string
    ): Promise<void> {
      await freshUser();
      await setCurrency(userId, 'USD');
      await seedStorageDestinations(userId);
      await seedMoney(userId);
      const putHeld = holdPut();
      let removal: ReturnType<typeof watched<Response>> | undefined;
      let change: ReturnType<typeof watched<Response>> | undefined;
      let removalWait: Entry | undefined;
      let putEnd: Entry | undefined;
      try {
        startWindow();
        change = watched(send('PUT', '/api/v1/settings', CURRENCY_AND_BACKUP_PUT));
        expect(await reachedWithin(putHeld.reached), `the PUT reached ${heldAt}`).toBe(true);
        const putTransaction = heldTransaction();
        expect(transactionOf(putTransaction).some(isAccountLock)).toBe(true);
        removal = watched(send('DELETE', `/api/v1/providers/${PHOTO_PROVIDER}`));
        removalWait = await openGate(putTransaction, isSettingsRowLock, removal.isSettled);
        expect(change.isSettled(), 'the PUT still holds its transaction').toBe(false);
        putHeld.resume();
        const [changed, removed] = await Promise.allSettled([change.done, removal.done]);
        await activityChecksSettled();
        expect(await statusOf(changed)).toBe(200);
        expect(await statusOf(removed)).toBe(204);
        putEnd = transactionOf(putTransaction).at(-1);
      } finally {
        putHeld.restore();
      }
      expect(putEnd?.text, 'the PUT committed').toBe('COMMIT');
      expect((removalWait as Entry).settled ?? 0, 'the delete waited for the PUT').toBeGreaterThan(
        (putEnd as Entry).handed
      );
      const left = await appContext()
        .asyncDb.select({ id: userProviders.id })
        .from(userProviders)
        .where(eq(userProviders.id, PHOTO_PROVIDER));
      expect(left).toEqual([]);
      const saved = await savedProviderSettings(userId);
      expect(
        (saved.backupConfig as { providers?: Record<string, unknown> } | null)?.providers?.[
          PHOTO_PROVIDER
        ]
      ).toBeUndefined();
      expect((await moneyState(userId)).currency).toEqual(['JPY']);
    }

    test(
      'T10: a storage provider delete that starts while a currency PUT enabling backups is at its live check waits for the PUT, then drops the entry',
      () =>
        providerDeleteWaitsForHeldPut(
          () => pauseFirstCallBefore(repos().preferences, 'liveBackupProviders'),
          'its live check'
        ),
      TEST_TIMEOUT_MS
    );

    test(
      'T10b: a storage provider delete that starts while a currency PUT enabling backups rescales waits for the PUT, then drops the entry',
      () =>
        providerDeleteWaitsForHeldPut(
          () => pauseFirstCallBefore(currencyRescale, 'rescaleOwnedMoney'),
          'its rescale'
        ),
      TEST_TIMEOUT_MS
    );

    test(
      'T11: a preview that waits on a replace takes no account lock, then locks the restored settings row and the restored cars in fresh statements',
      async () => {
        const zip = await seededUsdAccount('USD', 1234);
        startWindow();
        const held = pauseFirstCallAfter(restoreService, 'insertBackupData');
        try {
          const replace = watched(restoreService.restoreFromBackup(userId, zip, 'replace'));
          expect(await reachedWithin(held.reached), 'the replace paused').toBe(true);
          const holder = heldTransaction();
          const preview = watched(restoreService.restoreFromBackup(userId, zip, 'preview'));
          const waiting = await openGate(holder, isRestoreSettingsLock, preview.isSettled);
          held.resume();
          const [replaced, previewed] = await Promise.allSettled([replace.done, preview.done]);
          await activityChecksSettled();
          expect(fulfilledValue(replaced).success).toBe(true);
          expect(previewed.status, JSON.stringify(restoreOutcome(previewed))).toBe('fulfilled');
          const released = postgresReleasesLocksAt(transactionOf(holder));
          const previewTx = transactionOf(waiting);
          const settingsLocks = previewTx.filter(isRestoreSettingsLock);
          const carLock = previewTx.find((e) => RESTORE_CARS_LOCK.test(e.text));
          expect(previewTx.filter((e) => e.text === LOCK_SQL)).toHaveLength(0);
          expect(settingsLocks[0]).toBe(waiting);
          expect(waiting.settled ?? 0, 'the preview waited for the replace').toBeGreaterThan(
            released.handed
          );
          expect(
            settingsLocks.map((e) => e.rows),
            'the replaced row was skipped, and a fresh statement locked the restored one'
          ).toEqual([0, 1]);
          expect(carLock?.handed ?? 0, 'the cars are locked in a later statement').toBeGreaterThan(
            settingsLocks[1]?.settled ?? Number.POSITIVE_INFINITY
          );
        } finally {
          held.restore();
        }
      },
      TEST_TIMEOUT_MS
    );

    function errorChain(error: unknown): string[] {
      const chain: string[] = [];
      for (let e: unknown = error; e instanceof Error; e = e.cause) {
        chain.push(`${e.name} ${sqlState(e)}: ${e.message}`);
      }
      return chain.length > 0 ? chain : [String(error)];
    }

    function restoreOutcome(outcome: PromiseSettledResult<unknown>) {
      if (outcome.status === 'fulfilled') return { restored: outcome.value };
      const reason = outcome.reason as { statusCode?: unknown; message?: unknown };
      if (reason instanceof ConflictError) {
        return { refused: { statusCode: reason.statusCode, message: reason.message } };
      }
      return { failed: errorChain(outcome.reason) };
    }

    async function responseOutcome(outcome: PromiseSettledResult<Response>) {
      if (outcome.status === 'rejected') return { failed: errorChain(outcome.reason) };
      const res = outcome.value;
      return res.status < 300
        ? { status: res.status }
        : { status: res.status, body: await res.text() };
    }

    test(
      'T5b: a replace that meets a default row rolls back, and a car written after the wipe keeps its amount',
      async () => {
        const zip = await noRowAccount(12000);
        let lateCar = '';
        const written: Record<string, unknown> = {};
        const result = await race({
          hold: pauseFirstCallAfter(restoreService, 'deleteUserData'),
          first: () => restoreService.restoreFromBackup(userId, zip, 'replace'),
          between: async () => {
            try {
              const posted = await send('POST', '/api/v1/vehicles', {
                make: 'Late',
                model: 'Car',
                year: 2022,
                purchasePrice: 50,
              });
              const text = await posted.text();
              written.status = posted.status;
              if (posted.status !== 201) written.body = text;
              else lateCar = (JSON.parse(text) as { data: { id: string } }).data.id;
              await activityChecksSettled();
              const [stored] = (await observer.unsafe(
                'select purchase_price from vehicles where id = $1',
                [lateCar]
              )) as { purchase_price: number }[];
              written.stored = stored ? Number(stored.purchase_price) : null;
            } catch (error) {
              written.failed = errorChain(error);
            }
          },
          second: changeToYen,
          gate: lockGate,
        });
        const locks = log.filter((e) => e.text === LOCK_SQL);
        expect({
          written,
          replace: restoreOutcome(result.first),
          change: await responseOutcome(result.second),
          gate: result.gate,
          holderEnd: transactionOf(result.holder).at(-1)?.text,
          holderFailed: transactionOf(result.holder).some((e) => e.failed),
          locks: locks.length,
          money: await moneyState(userId),
        }).toEqual({
          written: { status: 201, stored: 5000 },
          replace: { refused: { statusCode: 409, message: RECORDS_CONFLICT } },
          change: { status: 200 },
          gate: 'gate',
          holderEnd: 'ROLLBACK',
          holderFailed: true,
          locks: 2,
          money: {
            currency: ['JPY'],
            carPrice: { [lateCar]: 50 },
            expenses: {},
            loan: null,
          },
        });
        expectLockEntries(result, true);
      },
      TEST_TIMEOUT_MS
    );
  }
);
