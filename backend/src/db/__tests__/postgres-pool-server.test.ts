import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { eq, sql } from 'drizzle-orm';
import { buildImportPlan } from '../../api/expenses/import-csv';
import { ExpenseRepository } from '../../api/expenses/repository';
import {
  type AsyncPgDatabase,
  bunSqlConnection,
  openAsyncPostgres,
  portableDatabase,
} from '../async-postgres';
import { bunSqlStart } from '../connection';
import { writerLock } from '../dialect';
import { ACTIVE_DIALECT } from '../dialect/active';
import { expenses, users, vehicles } from '../pg/schema';
import { traceStatements } from '../statement-count';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const HOLD_MS = 300;
const TEST_TIMEOUT_MS = 30_000;
const USD = { seen: 'USD', fallback: 'USD' };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

type ImportRows = Parameters<ExpenseRepository['importExpenses']>[0];

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'a pool of backend connections on a real Postgres server',
  () => {
    const name = `vroom_pool_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    let pooled: ReturnType<typeof openAsyncPostgres>;
    let single: ReturnType<typeof openAsyncPostgres>;
    let db: AsyncPgDatabase;

    async function openPool(size: number) {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: size });
      clients.push(client);
      const connections = [];
      for (let i = 0; i < size; i++) {
        const reserved = await client.reserve();
        reservations.push(reserved);
        connections.push(bunSqlConnection(reserved));
      }
      return openAsyncPostgres(connections);
    }

    async function seedAccount(userId: string): Promise<string> {
      const vehicleId = `${userId}-car`;
      await db
        .insert(users)
        .values({ id: userId, email: `${userId}@vroom.test`, displayName: userId });
      await db.insert(vehicles).values({
        id: vehicleId,
        userId,
        make: 'Pool',
        model: 'Car',
        year: 2020,
        nickname: 'Daily',
      });
      return vehicleId;
    }

    function rowsFor(vehicleId: string, count: number): ImportRows {
      const car = { id: vehicleId, make: 'Pool', model: 'Car', year: 2020, nickname: 'Daily' };
      const lines = Array.from(
        { length: count },
        (_, i) => `2024-03-${10 + (i % 15)},Daily,misc,${i + 1}`
      );
      const csv = ['date,vehicle,category,amount', ...lines].join('\n');
      const plan = buildImportPlan(csv, [car], new Map(), 'America/New_York');
      return plan.rows.map((row) => ({
        ...row.expense,
        legacyClientId: row.legacyClientId,
        aliasClientId: row.aliasClientId,
      })) as ImportRows;
    }

    async function expenseCount(userId: string): Promise<number> {
      const rows = await db
        .select({ id: expenses.id })
        .from(expenses)
        .where(eq(expenses.userId, userId));
      return rows.length;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 1).migrate();
      pooled = openAsyncPostgres(
        await bunSqlStart(databaseUrl(SERVER_URL ?? '', name), 4).connect()
      );
      single = await openPool(1);
      db = pooled.db;
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    const backendPid = async (handle: Pick<AsyncPgDatabase, 'execute'>) => {
      const rows = (await handle.execute(sql`select pg_backend_pid() as pid`)) as unknown as {
        pid: number;
      }[];
      return rows[0]?.pid;
    };

    test(
      'the startup path reserves one connection per pool slot, each with the query timeout',
      async () => {
        const slots = await Promise.all(
          [0, 1, 2, 3].map(() =>
            db.transaction(
              async (tx) => {
                await tx.execute(sql`select pg_sleep(0.1)`);
                const rows = (await tx.execute(
                  sql`select pg_backend_pid() as pid, current_setting('statement_timeout') as timeout`
                )) as unknown as { pid: number; timeout: string }[];
                return rows[0];
              },
              { mode: 'read' }
            )
          )
        );
        expect(new Set(slots.map((slot) => slot?.pid)).size).toBe(4);
        expect(new Set(slots.map((slot) => slot?.timeout)).size).toBe(1);
        expect(slots[0]?.timeout).not.toBe('0');
      },
      TEST_TIMEOUT_MS
    );

    test(
      'read transactions on different connections run at the same time',
      async () => {
        const started = performance.now();
        const pids = await Promise.all(
          [0, 1, 2].map(() =>
            db.transaction(
              async (tx) => {
                await tx.execute(sql`select pg_sleep(${HOLD_MS / 1000})`);
                return backendPid(tx);
              },
              { mode: 'read' }
            )
          )
        );
        expect(new Set(pids).size).toBe(3);
        expect(performance.now() - started).toBeLessThan(HOLD_MS * 2.5);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'write transactions that read a row and then write it by id lose no update',
      async () => {
        await db.execute(sql`create table pool_counter (id text primary key, n integer not null)`);
        await db.execute(sql`insert into pool_counter (id, n) values ('c', 0)`);
        const bump = () =>
          db.transaction(async (tx) => {
            const rows = (await tx.execute(
              sql`select n from pool_counter where id = 'c'`
            )) as unknown as { n: number }[];
            await sleep(10);
            await tx.execute(
              sql`update pool_counter set n = ${(rows[0]?.n ?? 0) + 1} where id = 'c'`
            );
          });
        await Promise.all(Array.from({ length: 10 }, bump));
        const rows = (await db.execute(
          sql`select n from pool_counter where id = 'c'`
        )) as unknown as { n: number }[];
        expect(rows[0]?.n).toBe(10);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a read transaction runs while a write transaction is open',
      async () => {
        const gate = Promise.withResolvers<void>();
        const open = db.transaction(async (tx) => {
          await tx.insert(users).values({ id: 'writing', email: 'w@vroom.test', displayName: 'W' });
          await gate.promise;
        });
        await sleep(50);
        const seen = await db.transaction(
          (tx) => tx.select({ id: users.id }).from(users).where(eq(users.id, 'writing')),
          { mode: 'read' }
        );
        expect(seen).toEqual([]);
        gate.resolve();
        await open;
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an outside query neither waits for an open transaction nor sees its rows',
      async () => {
        const gate = Promise.withResolvers<void>();
        const open = db.transaction(async (tx) => {
          await tx
            .insert(users)
            .values({ id: 'uncommitted', email: 'u@vroom.test', displayName: 'U' });
          await gate.promise;
        });
        await sleep(50);
        const seen = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, 'uncommitted'));
        expect(seen).toEqual([]);
        gate.resolve();
        await open;
        const after = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, 'uncommitted'));
        expect(after).toEqual([{ id: 'uncommitted' }]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'inside a transaction the plain handle shares its connection, and outsideTransaction does not',
      async () => {
        await db.transaction(async (tx) => {
          await tx.insert(users).values({ id: 'inside', email: 'i@vroom.test', displayName: 'I' });
          expect(await backendPid(db)).toBe(await backendPid(tx));
          const plain = await db.select({ id: users.id }).from(users).where(eq(users.id, 'inside'));
          expect(plain).toEqual([{ id: 'inside' }]);
          const outside = await pooled.outsideTransaction(() =>
            db.select({ id: users.id }).from(users).where(eq(users.id, 'inside'))
          );
          expect(outside).toEqual([]);
        });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a failed savepoint rolls back only its own rows on a pooled connection',
      async () => {
        await db.transaction(async (tx) => {
          await tx.insert(users).values({ id: 'kept', email: 'k@vroom.test', displayName: 'K' });
          await tx
            .transaction(async (inner) => {
              await inner
                .insert(users)
                .values({ id: 'undone', email: 'd@vroom.test', displayName: 'D' });
              await inner
                .insert(users)
                .values({ id: 'kept', email: 'k@vroom.test', displayName: 'K' });
            })
            .catch(() => undefined);
        });
        const ids = await db
          .select({ id: users.id })
          .from(users)
          .where(sql`${users.id} in ('kept', 'undone')`);
        expect(ids).toEqual([{ id: 'kept' }]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'the writer lock makes a second transaction wait for the first across connections',
      async () => {
        const lock = writerLock('pool-test') ?? sql`select 1`;
        const order: string[] = [];
        const first = db.transaction(async (tx) => {
          await tx.execute(lock);
          order.push('first locked');
          await sleep(HOLD_MS);
          order.push('first done');
        });
        await sleep(50);
        const second = db.transaction(async (tx) => {
          await tx.execute(lock);
          order.push('second locked');
        });
        await Promise.all([first, second]);
        expect(order).toEqual(['first locked', 'first done', 'second locked']);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'two overlapping imports of one file store each row once',
      async () => {
        const vehicleId = await seedAccount('pool-import');
        const rows = rowsFor(vehicleId, 30);
        const repo = new ExpenseRepository(portableDatabase(db));
        const results = await Promise.allSettled([
          repo.importExpenses(rows, 'pool-import', USD),
          repo.importExpenses(rows, 'pool-import', USD),
        ]);
        const imported = results.map((r) => (r.status === 'fulfilled' ? r.value.imported : -1));
        expect(imported.sort()).toEqual([0, 30]);
        expect(await expenseCount('pool-import')).toBe(30);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an import sends the same round trips on a pool of four as on one connection',
      async () => {
        const traceOn = async (handle: AsyncPgDatabase, userId: string) => {
          const vehicleId = await seedAccount(userId);
          const repo = new ExpenseRepository(portableDatabase(handle));
          const { live } = await traceStatements(async () => {
            await repo.importExpenses(rowsFor(vehicleId, 40), userId, USD);
            await repo.importExpenses(rowsFor(vehicleId, 40), userId, USD);
          });
          return {
            roundTrips: live.sent.length - live.riders.length,
            statements: live.sent.map((text) => text.replaceAll(userId, 'USER')),
          };
        };
        const onPool = await traceOn(pooled.db, 'trace-pool');
        const onOne = await traceOn(single.db, 'trace-one');
        expect(onPool.roundTrips).toBeGreaterThan(0);
        expect(onPool).toEqual(onOne);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a full pool queues the next transaction until a connection frees up',
      async () => {
        const gates = [0, 1, 2, 3].map(() => Promise.withResolvers<void>());
        const held = gates.map((gate) => db.transaction(() => gate.promise, { mode: 'read' }));
        await sleep(50);
        let fifthRan = false;
        const fifth = db.transaction(
          async (tx) => {
            fifthRan = true;
            return backendPid(tx);
          },
          { mode: 'read' }
        );
        await sleep(100);
        expect(fifthRan).toBe(false);
        gates[0]?.resolve();
        await held[0];
        await fifth;
        expect(fifthRan).toBe(true);
        for (const gate of gates) gate.resolve();
        await Promise.all(held);
      },
      TEST_TIMEOUT_MS
    );
  }
);
