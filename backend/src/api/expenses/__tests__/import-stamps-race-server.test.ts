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
import { eq, sql } from 'drizzle-orm';
import { app } from '../../../app';
import {
  type AppContext,
  appContext,
  createPostgresAppContext,
  installAppContext,
  repos,
} from '../../../app-context';
import { bunSqlConnection, openAsyncPostgres, portableDatabase } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll, writerLock } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import { expenses, serverSettings, userPreferences, users, vehicles } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { assignServerRole, syncBuiltInRoles } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { seedVehicle } from '../../../test-helpers/seed';
import { buildImportPlan } from '../import-csv';
import type { ImportRow } from '../import-write';
import { ExpenseRepository } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const WAIT_LIMIT_MS = 10_000;
const CLOCK_ADVANCE_MS = 2100;
const USD = { seen: 'USD', fallback: 'USD' };
const STORED_LONG_AGO = new Date('2020-01-01T00:00:00Z');
const STORED_ID = 'stored-legacy';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (at: Date | null | undefined) => Math.floor((at?.getTime() ?? 0) / 1000);
const wallSecond = () => Math.floor(Date.now() / 1000);

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function importCsv(carId: string): string {
  return [
    'date,vehicle,category,amount',
    `2024-03-15,${carId},misc,12.50`,
    `2024-03-16,${carId},misc,13.50`,
    `2024-03-17,${carId},misc,14.50`,
  ].join('\n');
}

interface Account {
  db: AppDb;
  userId: string;
  carId: string;
  send: (csv: string) => Promise<Response>;
}

interface FileKeys {
  legacy: string;
  upgradedTo: string;
}

function keysOfFirstRow(account: Account): FileKeys {
  const car = { id: account.carId, make: 'Race', model: 'Car', year: 2020 };
  const [first] = buildImportPlan(importCsv(account.carId), [car]).rows;
  if (!first?.legacyClientId || !first.expense?.clientId) {
    throw new Error('the first row should carry a legacy key');
  }
  return { legacy: first.legacyClientId, upgradedTo: first.expense.clientId };
}

function legacyRow(account: Account, clientId: string, updatedAt = STORED_LONG_AGO) {
  return {
    id: STORED_ID,
    vehicleId: account.carId,
    userId: account.userId,
    category: 'misc' as const,
    date: new Date('2024-03-15T12:00:00Z'),
    expenseAmount: 1250,
    clientId,
    createdAt: STORED_LONG_AGO,
    updatedAt,
  };
}

function legacyUpgradeRow(account: Account, keys: FileKeys): ImportRow {
  return {
    vehicleId: account.carId,
    category: 'misc',
    date: new Date('2024-03-15T12:00:00Z'),
    expenseAmount: 1250,
    clientId: keys.upgradedTo,
    legacyClientId: keys.legacy,
  } as ImportRow;
}

async function storedRows(account: Account) {
  const rows = await account.db
    .select({
      id: expenses.id,
      clientId: expenses.clientId,
      createdAt: expenses.createdAt,
      updatedAt: expenses.updatedAt,
    })
    .from(expenses)
    .where(eq(expenses.userId, account.userId));
  return new Map(rows.map((stored) => [stored.id, stored]));
}

function holdBeforeTheWrite() {
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const original = ExpenseRepository.prototype.importExpenses;
  const spy = spyOn(ExpenseRepository.prototype, 'importExpenses').mockImplementation(
    async function (this: ExpenseRepository, ...args: Parameters<typeof original>) {
      reached.resolve();
      await resume.promise;
      return original.apply(this, args);
    }
  );
  return {
    reached: reached.promise,
    resume: () => resume.resolve(),
    restore: () => {
      resume.resolve();
      spy.mockRestore();
    },
  };
}

async function expectStampedAtOrAfter(
  account: Account,
  response: Promise<{ result: Response; live: { sent: string[] } }>,
  releaseSecond: number,
  keys: FileKeys
): Promise<void> {
  const { result: res, live } = await response;
  const body = (await res.json()) as { data: { imported: number; duplicates: number } };

  expect(res.status, JSON.stringify(body)).toBe(200);
  expect(body.data).toMatchObject({ imported: 2, duplicates: 1 });
  expect(live.sent.some((text) => /import_now/.test(text))).toBe(true);
  const stored = await storedRows(account);
  expect(stored.size).toBe(3);
  const upgraded = stored.get(STORED_ID);
  expect(upgraded?.clientId).toBe(keys.upgradedTo);
  expect(seconds(upgraded?.createdAt)).toBe(seconds(STORED_LONG_AGO));
  expect(seconds(upgraded?.updatedAt)).toBeGreaterThanOrEqual(releaseSecond);
  const added = [...stored.values()].filter((row) => row.id !== STORED_ID);
  for (const row of added) {
    expect(seconds(row.createdAt)).toBeGreaterThanOrEqual(releaseSecond);
    expect(seconds(row.updatedAt)).toBeGreaterThanOrEqual(releaseSecond);
  }
}

async function importQueuedBehindTheOnlyConnection(account: Account): Promise<void> {
  const keys = keysOfFirstRow(account);
  await account.db.insert(expenses).values(legacyRow(account, keys.legacy));
  const write = holdBeforeTheWrite();
  try {
    const response = traceStatements(() => account.send(importCsv(account.carId)));
    await write.reached;
    const gate = Promise.withResolvers<void>();
    const held = account.db.transaction(() => gate.promise);
    await sleep(20);
    write.resume();
    await sleep(CLOCK_ADVANCE_MS);
    const releaseSecond = wallSecond();
    gate.resolve();
    await held;
    await expectStampedAtOrAfter(account, response, releaseSecond, keys);
  } finally {
    write.restore();
  }
}

describe.skipIf(ACTIVE_DIALECT !== 'pg')('an import queued behind a pool of one connection', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp();
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  test(
    'stamps new rows and upgraded keys with a time after the connection frees up',
    async () => {
      const carId = await seedVehicle(ctx, { make: 'Race', model: 'Car', year: 2020 });
      await importQueuedBehindTheOnlyConnection({
        db: appContext().asyncDb,
        userId: ctx.user.id,
        carId,
        send: (csv) => ctx.authed('POST', '/api/v1/expenses/import', { csv }),
      });
    },
    TEST_TIMEOUT_MS
  );
});

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'imports racing on a real Postgres server',
  () => {
    const name = `vroom_import_race_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let previous: AppContext | undefined;
    let watcher: ReservedSQL;
    let other: AppDb;

    async function reserve(): Promise<ReservedSQL> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return reserved;
    }

    async function signUp(userId: string): Promise<Account> {
      const db = appContext().asyncDb;
      const carId = `${userId}-car`;
      await db
        .insert(users)
        .values({ id: userId, email: `${userId}@vroom.test`, displayName: userId });
      await assignServerRole(db, userId, 'member');
      await db
        .insert(vehicles)
        .values({ id: carId, userId, make: 'Race', model: 'Car', year: 2020 });
      await repos().preferences.getOrCreate(userId);
      const session = await appContext().lucia.createSession(userId, {});
      const sessionCookie = appContext().lucia.createSessionCookie(session.id);
      const cookie = `${sessionCookie.name}=${sessionCookie.value}`;
      return {
        db,
        userId,
        carId,
        send: (csv) =>
          sendSweepCall(app, cookie, 'POST', '/api/v1/expenses/import', { body: { csv } }),
      };
    }

    async function waitingOn(event: string, settled: () => boolean): Promise<boolean> {
      const deadline = performance.now() + WAIT_LIMIT_MS;
      while (performance.now() < deadline) {
        const rows = (await watcher.unsafe(
          "select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = $1",
          [event]
        )) as { n: number }[];
        if ((rows[0]?.n ?? 0) > 0) return true;
        if (settled()) return false;
        await sleep(20);
      }
      return false;
    }

    function tracked<T>(promise: Promise<T>) {
      let done = false;
      const settledPromise = promise.finally(() => {
        done = true;
      });
      return { promise: settledPromise, settled: () => done };
    }

    beforeAll(async () => {
      try {
        previous = appContext();
      } catch {
        previous = undefined;
      }
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      const connected = await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).connect();
      installAppContext(createPostgresAppContext(openAsyncPostgres(connected).db));
      const db = appContext().asyncDb;
      await syncBuiltInRoles(db);
      await db
        .insert(serverSettings)
        .values({ id: 1, signupMode: 'open', setupCompletedAt: new Date() })
        .onConflictDoNothing();
      other = portableDatabase(openAsyncPostgres([bunSqlConnection(await reserve())]).db);
      watcher = await reserve();
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      if (previous) installAppContext(previous);
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    test(
      'on a pool of max 1, an import over HTTP stamps its rows after the held connection is released',
      async () => {
        await importQueuedBehindTheOnlyConnection(await signUp('race-pool'));
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an import waiting on the import lock reads the keys and stamps its rows only once it holds it',
      async () => {
        const account = await signUp('race-lock');
        const keys = keysOfFirstRow(account);
        const locked = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const lock = writerLock(`expense-import:${account.userId}`);
        const holder = other.transaction(async (tx) => {
          if (lock) await rawAll(tx, lock);
          await tx.insert(expenses).values(legacyRow(account, keys.legacy));
          locked.resolve();
          await gate.promise;
        });
        await locked.promise;
        const response = tracked(traceStatements(() => account.send(importCsv(account.carId))));

        expect(await waitingOn('advisory', response.settled)).toBe(true);
        await sleep(CLOCK_ADVANCE_MS);
        const releaseSecond = wallSecond();
        gate.resolve();
        await holder;

        await expectStampedAtOrAfter(account, response.promise, releaseSecond, keys);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a file with only a legacy key to upgrade does not wait for a currency change',
      async () => {
        const account = await signUp('race-currency');
        const keys = keysOfFirstRow(account);
        await account.db.insert(expenses).values(legacyRow(account, keys.legacy));
        const locked = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const holder = other.transaction(async (tx) => {
          await rawAll(
            tx,
            sql`select 1 from ${userPreferences} where ${userPreferences.userId} = ${account.userId} for update`
          );
          locked.resolve();
          await gate.promise;
        });
        await locked.promise;
        const upgradeOnly = [legacyUpgradeRow(account, keys)];

        const outcome = await Promise.race([
          repos().expenses.importExpenses(upgradeOnly, account.userId, USD),
          sleep(WAIT_LIMIT_MS).then(() => 'still waiting'),
        ]);
        gate.resolve();
        await holder;

        expect(outcome).toEqual({ imported: 0, duplicates: 1 });
        expect((await storedRows(account)).get(STORED_ID)?.clientId).toBe(keys.upgradedTo);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an upgrade that waits out another edit of the row steps past that edit',
      async () => {
        const account = await signUp('race-revision');
        const keys = keysOfFirstRow(account);
        const ahead = (wallSecond() + 60) * 1000;
        await account.db.insert(expenses).values(legacyRow(account, keys.legacy, new Date(ahead)));
        const edited = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const holder = other.transaction(async (tx) => {
          await tx
            .update(expenses)
            .set({ updatedAt: new Date(ahead + 1000) })
            .where(eq(expenses.id, STORED_ID));
          edited.resolve();
          await gate.promise;
        });
        await edited.promise;
        const importing = tracked(
          repos().expenses.importExpenses([legacyUpgradeRow(account, keys)], account.userId, USD)
        );

        expect(await waitingOn('transactionid', importing.settled)).toBe(true);
        gate.resolve();
        await holder;

        expect(await importing.promise).toEqual({ imported: 0, duplicates: 1 });
        const upgraded = (await storedRows(account)).get(STORED_ID);
        expect(upgraded?.clientId).toBe(keys.upgradedTo);
        expect(seconds(upgraded?.updatedAt)).toBe(ahead / 1000 + 2);
      },
      TEST_TIMEOUT_MS
    );
  }
);
