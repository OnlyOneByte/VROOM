import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { logger } from '../../utils/logger';
import { DEFAULT_DATABASE_POOL_SIZE, parseDatabasePoolSize } from '../../whole-number-setting';
import {
  type AsyncPgDatabase,
  openAsyncPostgres,
  type PgConnection,
  pgliteConnection,
  SLOW_CONNECTION_WAIT_MS,
} from '../async-postgres';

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

async function openPool(size: number) {
  const connections: PgConnection[] = [];
  for (let lane = 0; lane < size; lane++) {
    const client = new PGlite();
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
  return openAsyncPostgres(connections);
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

function holdRead(db: AsyncPgDatabase) {
  const gate = Promise.withResolvers<void>();
  const done = db.transaction(
    async (tx) => {
      await itemCount(tx);
      await gate.promise;
    },
    { mode: 'read' }
  );
  return { release: () => gate.resolve(), done };
}

const heads = () => sent.map((entry) => entry.text.split(' ')[0]);
const indexOf = (pattern: RegExp) => sent.findIndex((entry) => pattern.test(entry.text));
const inserts = () => sent.filter((entry) => /^insert/.test(entry.text));

describe('the Postgres connection pool', () => {
  test('refuses to open without a connection', () => {
    expect(() => openAsyncPostgres([])).toThrow('at least one connection');
  });

  test('two read transactions run at once on different connections', async () => {
    const { db } = await openPool(2);
    const first = holdRead(db);
    await settled();
    await db.transaction((tx) => itemCount(tx), { mode: 'read' });
    expect(lanesOf(/^COMMIT$/)).toHaveLength(1);
    first.release();
    await first.done;
    const begins = lanesOf(/^BEGIN/);
    expect(new Set(begins).size).toBe(2);
    expect(lanesOf(/^select count/)).toEqual(begins);
  });

  test('a full pool queues the next transaction until one ends', async () => {
    const { db } = await openPool(2);
    const first = holdRead(db);
    const second = holdRead(db);
    await settled();
    let thirdRan = false;
    const third = db.transaction(
      async (tx) => {
        thirdRan = true;
        await itemCount(tx);
      },
      { mode: 'read' }
    );
    await settled();
    expect(thirdRan).toBe(false);
    expect(lanesOf(/^BEGIN/)).toHaveLength(2);
    second.release();
    await second.done;
    await third;
    expect(thirdRan).toBe(true);
    const [firstLane, secondLane, thirdLane] = lanesOf(/^BEGIN/);
    expect(thirdLane).toBe(secondLane as number);
    expect(thirdLane).not.toBe(firstLane as number);
    first.release();
    await first.done;
  });

  test('write transactions take turns even with a free connection', async () => {
    const { db } = await openPool(2);
    const first = holdOpen(db, 'a');
    await settled();
    let secondRan = false;
    const second = db.transaction(async (tx) => {
      secondRan = true;
      await insert(tx, 'b');
    });
    await settled();
    expect(secondRan).toBe(false);
    expect(lanesOf(/^BEGIN$/)).toHaveLength(1);
    first.release();
    await first.done;
    await second;
    expect(secondRan).toBe(true);
    expect(heads()).toEqual(['BEGIN', 'insert', 'COMMIT', 'BEGIN', 'insert', 'COMMIT']);
  });

  test('a transaction that reads a row and then writes it never interleaves with another', async () => {
    const { db } = await openPool(4);
    const readThenWrite = (id: string) =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select id from items where id = ${id}`);
        await settled();
        await tx.execute(sql`update items set id = id where id = ${id}`);
      });
    await Promise.all([readThenWrite('a'), readThenWrite('b'), readThenWrite('c')]);
    const turn = ['BEGIN', 'select', 'update', 'COMMIT'];
    expect(heads()).toEqual([...turn, ...turn, ...turn]);
  });

  test('reads run while a write transaction is open', async () => {
    const { db } = await openPool(2);
    const open = holdOpen(db, 'a');
    await settled();
    expect(await db.transaction((tx) => itemCount(tx), { mode: 'read' })).toBe(0);
    expect(await itemCount(db)).toBe(0);
    const [held] = lanesOf(/^insert/);
    expect(new Set(lanesOf(/^select count/))).toEqual(new Set([held === 0 ? 1 : 0]));
    open.release();
    await open.done;
  });

  test('outside writes and pipelines wait for the open write transaction', async () => {
    const { db } = await openPool(3);
    const open = holdOpen(db, 'a');
    await settled();
    const outsideWrite = insert(db, 'b');
    const piped = db.pipeline(sql`select 1`, sql`insert into items (id) values ('p') returning id`);
    const outsideWith = db.execute(
      sql`with gone as (delete from items where id = 'none' returning id) select count(*) from gone`
    );
    await settled();
    expect(inserts()).toHaveLength(1);
    expect(indexOf(/^with gone/)).toBe(-1);
    open.release();
    await Promise.all([open.done, outsideWrite, piped, outsideWith]);
    const committed = indexOf(/^COMMIT$/);
    expect(indexOf(/values \('p'\)/)).toBeGreaterThan(committed);
    expect(indexOf(/^with gone/)).toBeGreaterThan(committed);
    expect(inserts()).toHaveLength(3);
  });

  test('a write waits for a connection while read transactions hold them all', async () => {
    const { db } = await openPool(2);
    const first = holdRead(db);
    const second = holdRead(db);
    await settled();
    let wrote = false;
    const write = db.transaction(async (tx) => {
      await insert(tx, 'w');
      wrote = true;
    });
    await settled();
    expect(wrote).toBe(false);
    first.release();
    await first.done;
    await write;
    expect(wrote).toBe(true);
    const [firstLane] = lanesOf(/^BEGIN ISOLATION/);
    expect(lanesOf(/^insert/)).toEqual([firstLane as number]);
    second.release();
    await second.done;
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
    const other = holdRead(db);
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
    const open = holdRead(db);
    await settled();
    await db.pipeline(sql`select 1`, sql`insert into items (id) values ('p') returning id`);
    const [held] = lanesOf(/^select count/);
    expect(lanesOf(/returning id$/)).toEqual([held === 0 ? 1 : 0]);
    open.release();
    await open.done;
  });

  test('logs a transaction that waited long for a free connection', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const { db } = await openPool(1);
      await db.transaction(async (tx) => {
        await insert(tx, 'quick');
      });
      expect(warn).not.toHaveBeenCalled();
      const open = holdOpen(db, 'slow');
      await settled();
      const waiting = db.transaction(async (tx) => {
        await insert(tx, 'next');
      });
      await new Promise((resolve) => setTimeout(resolve, SLOW_CONNECTION_WAIT_MS + 50));
      open.release();
      await open.done;
      await waiting;
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, context] = warn.mock.calls[0] ?? [];
      expect(message).toContain('waited for a free Postgres connection');
      expect(context).toMatchObject({ poolSize: 1 });
      expect((context as { waitMs: number }).waitMs).toBeGreaterThanOrEqual(
        SLOW_CONNECTION_WAIT_MS
      );
    } finally {
      warn.mockRestore();
    }
  });

  test('logs a write transaction that waited long for its turn', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    try {
      const { db } = await openPool(2);
      const open = holdOpen(db, 'slow');
      await settled();
      const waiting = db.transaction(async (tx) => {
        await insert(tx, 'next');
      });
      await new Promise((resolve) => setTimeout(resolve, SLOW_CONNECTION_WAIT_MS + 50));
      open.release();
      await open.done;
      await waiting;
      expect(warn).toHaveBeenCalledTimes(1);
      const [message, context] = warn.mock.calls[0] ?? [];
      expect(message).toContain('waited for a free Postgres connection');
      expect(context).toMatchObject({ poolSize: 2 });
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
