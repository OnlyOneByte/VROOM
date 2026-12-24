import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { bunSqlConnection, openAsyncPostgres, portableDatabase } from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll, writerLock } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import { expenses, users, vehicles } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import type { ImportRow } from '../import-write';
import { ExpenseRepository } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const TEST_TIMEOUT_MS = 30_000;
const CLOCK_ADVANCE_MS = 2100;
const USD = { seen: 'USD', fallback: 'USD' };
const STORED_LONG_AGO = new Date('2020-01-01T00:00:00Z');

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

function row(vehicleId: string, i: number, clientId: string, legacyClientId?: string): ImportRow {
  return {
    vehicleId,
    category: 'misc',
    date: new Date(Date.UTC(2024, 0, 1, 12) + i * 60_000),
    expenseAmount: 1000 + i,
    description: `row ${i}`,
    clientId,
    ...(legacyClientId && { legacyClientId }),
  } as ImportRow;
}

interface Account {
  db: AppDb;
  repo: ExpenseRepository;
  userId: string;
  vehicleId: string;
}

async function storeLegacyRow(account: Account): Promise<void> {
  await account.db.insert(expenses).values({
    ...row(account.vehicleId, 0, 'legacy-0'),
    userId: account.userId,
    createdAt: STORED_LONG_AGO,
    updatedAt: STORED_LONG_AGO,
  });
}

const fileOf = (vehicleId: string) => [
  row(vehicleId, 0, 'current-0', 'legacy-0'),
  row(vehicleId, 1, 'new-1'),
  row(vehicleId, 2, 'new-2'),
];

async function storedRows(account: Account) {
  const rows = await account.db
    .select({
      clientId: expenses.clientId,
      createdAt: expenses.createdAt,
      updatedAt: expenses.updatedAt,
    })
    .from(expenses)
    .where(eq(expenses.userId, account.userId));
  return new Map(rows.map((stored) => [stored.clientId, stored]));
}

const seconds = (at: Date | null | undefined) => Math.floor((at?.getTime() ?? 0) / 1000);

async function importQueuedBehindTheOnlyConnection(account: Account) {
  await storeLegacyRow(account);
  const gate = Promise.withResolvers<void>();
  const held = account.db.transaction(() => gate.promise);
  await sleep(20);
  const traced = traceStatements(() =>
    account.repo.importExpenses(fileOf(account.vehicleId), account.userId, USD)
  );
  await sleep(CLOCK_ADVANCE_MS);
  const releasedAt = Date.now();
  gate.resolve();
  await held;
  const { result, live } = await traced;
  return { result, live, releaseSecond: Math.floor(releasedAt / 1000) };
}

async function expectStampedAfterRelease(account: Account): Promise<void> {
  const { result, live, releaseSecond } = await importQueuedBehindTheOnlyConnection(account);

  expect(result).toEqual({ imported: 2, duplicates: 1 });
  expect(live.sent.some((text) => /^with import_now/.test(text))).toBe(true);
  const stored = await storedRows(account);
  expect([...stored.keys()].sort()).toEqual(['current-0', 'new-1', 'new-2']);
  for (const key of ['new-1', 'new-2']) {
    expect(seconds(stored.get(key)?.createdAt)).toBeGreaterThanOrEqual(releaseSecond);
    expect(seconds(stored.get(key)?.updatedAt)).toBeGreaterThanOrEqual(releaseSecond);
  }
  const upgraded = stored.get('current-0');
  expect(seconds(upgraded?.createdAt)).toBe(seconds(STORED_LONG_AGO));
  expect(seconds(upgraded?.updatedAt)).toBeGreaterThanOrEqual(releaseSecond);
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
      const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
      await expectStampedAfterRelease({
        db: appContext().asyncDb,
        repo: repos().expenses,
        userId: ctx.user.id,
        vehicleId,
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
    let single: AppDb;
    let pooled: AppDb;

    async function openPool(size: number): Promise<AppDb> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: size });
      clients.push(client);
      const connections = [];
      for (let i = 0; i < size; i++) {
        const reserved = await client.reserve();
        reservations.push(reserved);
        connections.push(bunSqlConnection(reserved));
      }
      return portableDatabase(openAsyncPostgres(connections).db);
    }

    async function seedAccount(db: AppDb, userId: string): Promise<Account> {
      const vehicleId = `${userId}-car`;
      await db
        .insert(users)
        .values({ id: userId, email: `${userId}@vroom.test`, displayName: userId });
      await db
        .insert(vehicles)
        .values({ id: vehicleId, userId, make: 'Race', model: 'Car', year: 2020 });
      return { db, repo: new ExpenseRepository(db), userId, vehicleId };
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      single = await openPool(1);
      pooled = await openPool(2);
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    test(
      'on a pool of max 1, an import stamps its rows after the held connection is released',
      async () => {
        await expectStampedAfterRelease(await seedAccount(single, 'race-stamps'));
      },
      TEST_TIMEOUT_MS
    );

    test(
      'the import reads the stored keys only once it holds the import lock',
      async () => {
        const account = await seedAccount(pooled, 'race-read');
        const locked = Promise.withResolvers<void>();
        const gate = Promise.withResolvers<void>();
        const lock = writerLock(`expense-import:${account.userId}`);
        const writer = pooled.transaction(async (tx) => {
          if (lock) await rawAll(tx, lock);
          await tx.insert(expenses).values({
            ...row(account.vehicleId, 0, 'legacy-0'),
            userId: account.userId,
          });
          locked.resolve();
          await gate.promise;
        });
        await locked.promise;
        const importing = account.repo.importExpenses(
          fileOf(account.vehicleId),
          account.userId,
          USD
        );
        await sleep(300);
        gate.resolve();
        await writer;

        expect(await importing).toEqual({ imported: 2, duplicates: 1 });
        const stored = await storedRows(account);
        expect([...stored.keys()].sort()).toEqual(['current-0', 'new-1', 'new-2']);
      },
      TEST_TIMEOUT_MS
    );
  }
);
