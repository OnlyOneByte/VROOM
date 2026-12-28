import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { logger } from '../../utils/logger';
import { DEFAULT_DATABASE_POOL_SIZE, parseDatabasePoolSize } from '../../whole-number-setting';
import {
  type AsyncPgDatabase,
  openAsyncPostgres,
  type PgConnection,
  type PoolWaitLimits,
  pgliteConnection,
} from '../async-postgres';
import { PoolBusyError, poolBusyCause } from '../pool-busy';
import { freshPglite } from './start-pglite';

interface Sent {
  lane: number;
  text: string;
}

let clients: PGlite[] = [];
let sent: Sent[] = [];

afterEach(async () => {
  await Promise.all(clients.map((client) => client.close()));
  clients = [];
  sent = [];
});

async function openPool(size: number, limits?: PoolWaitLimits) {
  const connections: PgConnection[] = [];
  for (let lane = 0; lane < size; lane++) {
    const client = await freshPglite();
    clients.push(client);
    await client.exec('create table items (id text primary key)');
    const inner = pgliteConnection(client);
    connections.push({
      query(text, params, rowMode) {
        sent.push({ lane, text });
        return inner.query(text, params, rowMode);
      },
    });
  }
  return openAsyncPostgres(connections, limits);
}

type Handle = Pick<AsyncPgDatabase, 'execute'>;

const insert = (db: Handle, id: string) => db.execute(sql`insert into items (id) values (${id})`);

async function itemCount(db: Handle): Promise<number> {
  const rows = (await db.execute(sql`select count(*)::int as n from items`)) as unknown as {
    n: number;
  }[];
  return rows[0]?.n ?? -1;
}

const lanesOf = (pattern: RegExp) =>
  sent.filter((entry) => pattern.test(entry.text)).map((entry) => entry.lane);

const settled = () => new Promise((resolve) => setTimeout(resolve, 20));

function holdOpen(db: AsyncPgDatabase, id: string) {
  const gate = Promise.withResolvers<void>();
  const done = db.transaction(async (tx) => {
    await insert(tx, id);
    await gate.promise;
  });
  return { release: () => gate.resolve(), done };
}

describe('the Postgres connection pool', () => {
  test('refuses to open without a connection', () => {
    expect(() => openAsyncPostgres([])).toThrow('at least one connection');
  });

  test('two transactions run at once on different connections', async () => {
    const { db } = await openPool(2);
    const first = holdOpen(db, 'a');
    await settled();
    await db.transaction(async (tx) => {
      await insert(tx, 'b');
    });
    expect(lanesOf(/^COMMIT$/)).toHaveLength(1);
    first.release();
    await first.done;
    const begins = lanesOf(/^BEGIN$/);
    expect(new Set(begins).size).toBe(2);
    expect(lanesOf(/^insert/)).toEqual(begins);
  });

  test('a full pool queues the next transaction until one ends', async () => {
    const { db } = await openPool(2);
    const first = holdOpen(db, 'a');
    const second = holdOpen(db, 'b');
    await settled();
    let thirdRan = false;
    const third = db.transaction(async (tx) => {
      thirdRan = true;
      await insert(tx, 'c');
    });
    await settled();
    expect(thirdRan).toBe(false);
    expect(lanesOf(/^BEGIN$/)).toHaveLength(2);
    second.release();
    await second.done;
    await third;
    expect(thirdRan).toBe(true);
    const [firstLane, secondLane, thirdLane] = lanesOf(/^BEGIN$/);
    expect(thirdLane).toBe(secondLane as number);
    expect(thirdLane).not.toBe(firstLane as number);
    first.release();
    await first.done;
  });

  test('a statement outside a transaction runs on an idle connection', async () => {
    const { db } = await openPool(2);
    const open = holdOpen(db, 'a');
    await settled();
    expect(await itemCount(db)).toBe(0);
    const [held] = lanesOf(/^insert/);
    expect(lanesOf(/^select count/)).toEqual([held === 0 ? 1 : 0]);
    open.release();
    await open.done;
  });

  test('a pool of one keeps outside statements waiting for the open transaction', async () => {
    const { db } = await openPool(1);
    const open = holdOpen(db, 'a');
    await settled();
    let counted: number | undefined;
    const counting = itemCount(db).then((n) => {
      counted = n;
    });
    await settled();
    expect(counted).toBeUndefined();
    open.release();
    await open.done;
    await counting;
    expect(counted).toBe(1);
  });

  test('statements, savepoints and the plain handle stay on the transaction connection', async () => {
    const { db } = await openPool(3);
    const other = holdOpen(db, 'other');
    await settled();
    const before = sent.length;
    await db.transaction(async (tx) => {
      await insert(tx, 'outer');
      await insert(db, 'plain');
      await tx
        .transaction(async (inner) => {
          await insert(inner, 'inner');
          throw new Error('undo the savepoint');
        })
        .catch(() => undefined);
      await tx.transaction(async (inner) => {
        await insert(inner, 'kept');
      });
      expect(await itemCount(db)).toBe(3);
    });
    const ours = sent.slice(before);
    expect(new Set(ours.map((entry) => entry.lane)).size).toBe(1);
    expect(ours.map((entry) => entry.text.split(' ')[0])).toContain('ROLLBACK');
    other.release();
    await other.done;
  });

  test('a pipeline claims a connection of its own', async () => {
    const { db } = await openPool(2);
    const open = holdOpen(db, 'a');
    await settled();
    await db.pipeline(sql`select 1`, sql`insert into items (id) values ('p') returning id`);
    const [held] = lanesOf(/^insert into items \(id\) values \(\$1\)/);
    expect(lanesOf(/returning id$/)).toEqual([held === 0 ? 1 : 0]);
    open.release();
    await open.done;
  });

  test('warns while a transaction is still waiting for a free connection', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const { db } = await openPool(1, { slowMs: 50, limitMs: 5000 });
      await db.transaction(async (tx) => {
        await insert(tx, 'quick');
      });
      expect(warn).not.toHaveBeenCalled();
      const open = holdOpen(db, 'slow');
      await settled();
      const waiting = db.transaction(async (tx) => {
        await insert(tx, 'next');
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, context] = warn.mock.calls[0] ?? [];
      expect(message).toContain('is still waiting');
      expect(context).toMatchObject({ poolSize: 1, waitMs: 50 });
      open.release();
      await open.done;
      await waiting;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(await itemCount(db)).toBe(3);
    } finally {
      warn.mockRestore();
    }
  });

  test('a wait that runs past the limit fails as busy and leaves the pool working', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    const error = spyOn(logger, 'error').mockImplementation(() => undefined);
    try {
      const { db } = await openPool(1, { slowMs: 20, limitMs: 80 });
      const open = holdOpen(db, 'held');
      await settled();
      const late = db.transaction(async (tx) => {
        await insert(tx, 'late');
      });
      const plain = insert(db, 'plain');
      const [lateResult, plainResult] = await Promise.allSettled([late, plain]);
      for (const result of [lateResult, plainResult]) {
        expect(result.status).toBe('rejected');
        const busy = poolBusyCause((result as PromiseRejectedResult).reason);
        expect(busy).toBeInstanceOf(PoolBusyError);
        expect(busy?.wait).toEqual({ waitMs: 80, poolSize: 1 });
      }
      expect(error).toHaveBeenCalledTimes(2);
      open.release();
      await open.done;
      await db.transaction(async (tx) => {
        await insert(tx, 'after');
      });
      expect(await itemCount(db)).toBe(2);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  test('a wait that ends in time sends no warning', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const { db } = await openPool(1, { slowMs: 500, limitMs: 5000 });
      const open = holdOpen(db, 'brief');
      await settled();
      const waiting = insert(db, 'soon');
      open.release();
      await open.done;
      await waiting;
      await new Promise((resolve) => setTimeout(resolve, 520));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('DATABASE_POOL_SIZE', () => {
  test('defaults to one connection when unset or blank', () => {
    expect(DEFAULT_DATABASE_POOL_SIZE).toBe(1);
    expect(parseDatabasePoolSize(undefined)).toBe(1);
    expect(parseDatabasePoolSize('  ')).toBe(1);
  });

  test('takes four as an explicit opt-in', () => {
    expect(parseDatabasePoolSize('4')).toBe(4);
  });

  test('accepts a whole number from 1 to 64', () => {
    expect(parseDatabasePoolSize('1')).toBe(1);
    expect(parseDatabasePoolSize('64')).toBe(64);
  });

  test.each(['0', '65', '2.5', 'four', '-1'])('refuses %p', (raw) => {
    expect(() => parseDatabasePoolSize(raw)).toThrow(
      'DATABASE_POOL_SIZE must be a whole number from 1 to 64'
    );
  });
});
