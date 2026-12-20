import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { count, eq, sql } from 'drizzle-orm';
import { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { DEMO_USER_ID } from '../../api/auth/demo-account';
import { createLucia } from '../../api/auth/lucia';
import { storedSessionId } from '../../api/auth/session-id';
import { DEMO_SESSION_PREFIX } from '../../api/auth/utils';
import { CONFIG } from '../../config';
import { LATE_QUERY, takeTransactionViolations } from '../../test-helpers/transaction-guard';
import {
  type AsyncPgDatabase,
  bunSqlConnection,
  MultipleStatementsError,
  openAsyncPostgres,
  pgliteConnection,
} from '../async-postgres';
import {
  inAsyncTransaction,
  RawTransactionControlError,
  TransactionEndedError,
  TransactionRolledBackError,
} from '../async-sqlite';
import { UnsupportedTransactionOptionError } from '../handle';
import { roles, sessions, users } from '../pg/schema';
import { traceStatements } from '../statement-count';

const MIGRATIONS = join(import.meta.dir, '../../../drizzle-pg');

let client: PGlite;
let session: ReturnType<typeof openAsyncPostgres>;
let db: AsyncPgDatabase;

beforeEach(async () => {
  client = new PGlite();
  await migrate(pgliteDrizzle(client), { migrationsFolder: MIGRATIONS });
  session = openAsyncPostgres(pgliteConnection(client));
  db = session.db;
});

afterEach(async () => {
  await client.close();
});

const user = (id: string) => ({ id, email: `${id}@x.test`, displayName: id });
const ids = async () =>
  (await db.select({ id: users.id }).from(users).orderBy(users.id)).map((r) => String(r.id));
const causeOf = (error: unknown) => (error as { cause?: unknown }).cause ?? error;

describe('the async Postgres session', () => {
  test('reads and writes through drizzle, with returning', async () => {
    const [row] = await db.insert(users).values(user('a')).returning({ id: users.id });
    expect(row).toEqual({ id: 'a' });
    await db.update(users).set({ displayName: 'Ann' }).where(eq(users.id, 'a'));
    const [read] = await db.select().from(users).where(eq(users.id, 'a'));
    expect(read?.displayName).toBe('Ann');
    expect(read?.createdAt).toBeInstanceOf(Date);
  });

  test('a transaction commits, and an error inside it rolls everything back', async () => {
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
    });
    await expect(
      session.transaction(async (tx) => {
        await tx.insert(users).values(user('b'));
        throw new Error('stop');
      })
    ).rejects.toThrow('stop');
    expect(await ids()).toEqual(['a']);
  });

  test('a failed nested transaction rolls back only itself', async () => {
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      await expect(
        session.transaction(async (inner) => {
          await inner.insert(users).values(user('b'));
          throw new Error('inner');
        })
      ).rejects.toThrow('inner');
      await tx.insert(users).values(user('c'));
    });
    expect(await ids()).toEqual(['a', 'c']);
  });

  test('a failed statement caught in a nested transaction leaves the outer one usable', async () => {
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      const duplicate = await tx
        .transaction((inner) => inner.insert(users).values(user('a')))
        .catch((e: unknown) => e);
      expect(String(causeOf(duplicate))).toContain('duplicate key');
      await tx.insert(users).values(user('b'));
    });
    expect(await ids()).toEqual(['a', 'b']);
  });

  test('a failed statement caught outside a nested transaction rolls the transaction back', async () => {
    let next: unknown;
    const outcome = await session
      .transaction(async (tx) => {
        await tx.insert(users).values(user('a'));
        await tx
          .insert(users)
          .values(user('a'))
          .catch(() => undefined);
        next = await tx
          .insert(users)
          .values(user('b'))
          .catch((e: unknown) => e);
      })
      .catch((e: unknown) => e);
    expect(causeOf(next)).toBeInstanceOf(TransactionRolledBackError);
    expect(outcome).toBeInstanceOf(TransactionRolledBackError);
    expect(await ids()).toEqual([]);
  });

  test('a nested transaction that swallows its failed statement rolls back only itself and rejects', async () => {
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      const swallowed = await tx
        .transaction(async (inner) => {
          await inner.insert(users).values(user('b'));
          await inner
            .insert(users)
            .values(user('a'))
            .catch(() => undefined);
        })
        .catch((e: unknown) => e);
      expect(swallowed).toBeInstanceOf(TransactionRolledBackError);
      await tx.insert(users).values(user('c'));
    });
    expect(await ids()).toEqual(['a', 'c']);
  });

  test('transactions run one at a time, so a check-then-write cannot race', async () => {
    const claim = (id: string) =>
      session.transaction(async (tx) => {
        const [{ n } = { n: 0 }] = await tx.select({ n: count() }).from(users);
        await new Promise((resolve) => setTimeout(resolve, 5));
        if (n === 0) await tx.insert(users).values(user(id));
      });
    await Promise.all([claim('a'), claim('b'), claim('c')]);
    expect(await ids()).toHaveLength(1);
  });

  test('a query outside a transaction waits for it rather than running inside it', async () => {
    let outside: Promise<string[]> = Promise.resolve([]);
    await expect(
      session.transaction(async (tx) => {
        await tx.insert(users).values(user('a'));
        outside = session.outsideTransaction(ids);
        throw new Error('roll back');
      })
    ).rejects.toThrow('roll back');
    expect(await outside).toEqual([]);
  });

  test('outsideTransaction work started inside survives the rollback and is not in a transaction', async () => {
    let detached: Promise<boolean> = Promise.resolve(true);
    await expect(
      session.transaction(async () => {
        expect(inAsyncTransaction()).toBe(true);
        detached = session.outsideTransaction(async () => {
          await db.insert(users).values(user('kept'));
          return inAsyncTransaction();
        });
        throw new Error('roll back');
      })
    ).rejects.toThrow('roll back');
    expect(await detached).toBe(false);
    expect(await ids()).toEqual(['kept']);
  });

  test('a transaction started from outsideTransaction work runs its own queries, as on SQLite', async () => {
    let detached: Promise<string[]> = Promise.resolve([]);
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('first'));
      detached = session.outsideTransaction(() =>
        session.transaction(async (inner) => {
          await inner.insert(users).values(user('second'));
          return (await inner.select({ id: users.id }).from(users)).map((r) => String(r.id));
        })
      );
    });
    const settled = await Promise.race([detached, Bun.sleep(5_000).then(() => 'stuck' as const)]);
    expect(settled).toEqual(['first', 'second']);
    expect(await ids()).toEqual(['first', 'second']);
  });

  test('a query left running after its transaction ended is refused and reported', async () => {
    let late: Promise<unknown> = Promise.resolve();
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      late = Promise.resolve().then(() => tx.insert(users).values(user('late')));
    });
    expect(causeOf(await late.catch((e: unknown) => e))).toBeInstanceOf(TransactionEndedError);
    expect(await ids()).toEqual(['a']);
    expect(takeTransactionViolations()).toEqual([LATE_QUERY]);
  });

  test('raw transaction control is refused', async () => {
    for (const statement of ['BEGIN', 'COMMIT', 'START TRANSACTION', 'SAVEPOINT x', 'ROLLBACK']) {
      const error = await db.execute(sql.raw(statement)).catch((e: unknown) => e);
      expect(causeOf(error), statement).toBeInstanceOf(RawTransactionControlError);
    }
  });

  test('a read transaction reads one snapshot; a write transaction uses read committed', async () => {
    const level = async (mode?: 'read' | 'write') =>
      session.transaction(
        async (tx) =>
          (
            (await tx.execute(sql`SHOW transaction_isolation`)) as unknown as {
              transaction_isolation: string;
            }[]
          )[0] ?? { transaction_isolation: 'none' },
        mode ? { mode } : {}
      );
    expect((await level('read')).transaction_isolation).toBe('repeatable read');
    expect((await level('write')).transaction_isolation).toBe('read committed');
    expect((await level()).transaction_isolation).toBe('read committed');
  });

  test('a transaction option other than mode is refused before anything is sent', async () => {
    const { result, live } = await traceStatements(() =>
      session
        .transaction(async () => 'ran', { isolationLevel: 'serializable' } as never)
        .catch((e: unknown) => e)
    );
    expect(result).toBeInstanceOf(UnsupportedTransactionOptionError);
    expect(live.sent).toEqual([]);
  });

  test('a transaction mode other than read or write is refused before anything is sent', async () => {
    const { result, live } = await traceStatements(() =>
      session
        .transaction(async () => 'ran', { mode: 'serializable' } as never)
        .catch((e: unknown) => e)
    );
    expect(result).toBeInstanceOf(UnsupportedTransactionOptionError);
    expect(live.sent).toEqual([]);
  });

  test('a boolean column round-trips through the session', async () => {
    await db.insert(roles).values({ id: 'r1', scope: 'server', name: 'R', builtIn: false });
    const [row] = await db.select({ builtIn: roles.builtIn }).from(roles).where(eq(roles.id, 'r1'));
    expect(row?.builtIn).toBe(false);
  });

  test('a builder returned after an await inside a transaction runs in that transaction', async () => {
    const seen = await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      const read = async () => {
        await tx.select().from(users);
        return tx.select({ id: users.id }).from(users);
      };
      return read();
    });
    expect(seen).toEqual([{ id: 'a' }]);
  });

  test('a builder made in a transaction and awaited after it ended is refused and reported', async () => {
    let built: PromiseLike<unknown> = Promise.resolve();
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      built = tx.insert(users).values(user('late'));
    });
    expect(
      causeOf(
        await Promise.resolve(built).then(
          () => null,
          (e: unknown) => e
        )
      )
    ).toBeInstanceOf(TransactionEndedError);
    expect(await ids()).toEqual(['a']);
    expect(takeTransactionViolations()).toEqual([LATE_QUERY]);
  });

  test('a detached nested transaction cannot touch a later transaction', async () => {
    let detached: Promise<unknown> = Promise.resolve();
    await session.transaction(async () => {
      detached = session
        .transaction(async (inner) => {
          await new Promise((resolve) => setTimeout(resolve, 20));
          await inner.insert(users).values(user('detached'));
        })
        .then(
          () => null,
          (e: unknown) => e
        );
    });
    await session.transaction(async (tx) => {
      await tx.insert(users).values(user('b'));
      await tx.transaction((inner) => inner.insert(users).values(user('b'))).catch(() => undefined);
      await new Promise((resolve) => setTimeout(resolve, 40));
      await tx.insert(users).values(user('c'));
    });
    expect(causeOf(await detached)).toBeInstanceOf(TransactionEndedError);
    expect(await ids()).toEqual(['b', 'c']);
    expect(takeTransactionViolations()).toEqual([LATE_QUERY, LATE_QUERY]);
  });

  test('a query sent just before a transaction opens does not run inside it', async () => {
    const before = db
      .insert(users)
      .values(user('outside'))
      .then(() => undefined);
    const tx = session.transaction(async (inner) => {
      await inner.insert(users).values(user('inside'));
      throw new Error('roll back');
    });
    await before;
    await expect(tx).rejects.toThrow('roll back');
    expect(await ids()).toEqual(['outside']);
  });

  test('a query with a second statement is refused', async () => {
    const error = await db.execute(sql.raw('select 1; commit')).catch((e: unknown) => e);
    expect(causeOf(error)).toBeInstanceOf(MultipleStatementsError);
    const ok = await db.execute(sql.raw(`select ';' as semi -- trailing; comment`));
    expect(ok).toEqual([{ semi: ';' }]);
  });
});

describe('round trips in a transaction', () => {
  function recording() {
    const real = pgliteConnection(client);
    const sent: string[] = [];
    let failNext: string | null = null;
    const recorder = openAsyncPostgres({
      async query(text, params, rowMode) {
        sent.push(text);
        if (failNext === text) {
          failNext = null;
          throw new Error('connection hiccup');
        }
        return real.query(text, params, rowMode);
      },
    });
    return { recorder, sent, failOn: (text: string) => (failNext = text) };
  }

  test('three statements make five round trips: BEGIN, the statements, COMMIT', async () => {
    const { recorder, sent } = recording();
    await recorder.transaction(async (tx) => {
      await tx.insert(users).values(user('a'));
      await tx.update(users).set({ displayName: 'Ann' }).where(eq(users.id, 'a'));
      await tx.select().from(users);
    });
    expect(sent).toHaveLength(5);
    expect(sent[0]).toBe('BEGIN');
    expect(sent[4]).toBe('COMMIT');
    expect(sent.filter((s) => s.includes('SAVEPOINT'))).toEqual([]);
  });

  test('a failed nested SAVEPOINT rolls the transaction back and rejects', async () => {
    const { recorder, failOn } = recording();
    const outcome = await recorder
      .transaction(async (tx) => {
        await tx.insert(users).values(user('a'));
        failOn('SAVEPOINT vroom_tx_1');
        await tx
          .transaction((inner) => inner.insert(users).values(user('b')))
          .catch(() => undefined);
      })
      .then(
        () => 'committed',
        (e: unknown) => e
      );
    expect(outcome).toBeInstanceOf(TransactionRolledBackError);
    expect(await ids()).toEqual([]);
  });
});

describe('a pipeline', () => {
  function watching() {
    const real = pgliteConnection(client);
    const sent: { text: string; answeredBefore: number }[] = [];
    let answered = 0;
    const watched = openAsyncPostgres({
      async query(text, params, rowMode) {
        sent.push({ text, answeredBefore: answered });
        try {
          return await real.query(text, params, rowMode);
        } finally {
          answered++;
        }
      },
    });
    return { watched, sent };
  }

  test('sends BEGIN, the lock, the write and COMMIT before any reply, as one round trip', async () => {
    const { watched, sent } = watching();
    const { result, live } = await traceStatements(() =>
      watched.pipeline(
        sql`select count(*)::int as n from users`,
        sql`insert into users (id, email, display_name) values ('a', 'a@x.test', 'a') returning id`
      )
    );
    expect(result).toEqual([{ id: 'a' }]);
    expect(sent.map((s) => s.text.split(' ')[0])).toEqual(['BEGIN', 'select', 'insert', 'COMMIT']);
    expect(sent.every((s) => s.answeredBefore === 0)).toBe(true);
    expect(live.sent).toHaveLength(4);
    expect(live.riders).toEqual([1, 2, 3]);
    expect(await ids()).toEqual(['a']);
  });

  test('a failed lock statement stops the write, and the pipeline rejects', async () => {
    const { watched } = watching();
    const error = await watched
      .pipeline(
        sql`select 1 / 0`,
        sql`insert into users (id, email, display_name) values ('a', 'a@x.test', 'a')`
      )
      .catch((e: unknown) => e);
    expect(String(error)).toContain('division by zero');
    expect(await ids()).toEqual([]);
  });

  test('a failed write rolls back and rejects, and the session stays usable', async () => {
    await db.insert(users).values(user('b'));
    const { watched } = watching();
    const error = await watched
      .pipeline(
        sql`select 1`,
        sql`insert into users (id, email, display_name) values ('b', 'b@x.test', 'b')`
      )
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(await watched.pipeline(sql`select 1`, sql`select 2 as two`)).toEqual([{ two: 2 }]);
    expect(await ids()).toEqual(['b']);
  });

  test('is refused inside a transaction', async () => {
    const error = await session
      .transaction(() => session.pipeline(sql`select 1`, sql`select 2`))
      .catch((e: unknown) => e);
    expect(String(error)).toContain('outside');
  });

  test('a query sent during a pipeline runs after its COMMIT, not inside it', async () => {
    const { watched, sent } = watching();
    const running = watched.pipeline(sql`select 1`, sql`select 3`);
    const outside = watched.db.execute(sql`select 2 as two`);
    await Promise.all([running, outside]);
    expect(sent.map((s) => s.text)).toEqual([
      'BEGIN',
      'select 1',
      'select 3',
      'COMMIT',
      'select 2 as two',
    ]);
  });

  test('raw transaction control and second statements are refused', async () => {
    const control = await session.pipeline(sql`commit`, sql`select 1`).catch((e: unknown) => e);
    expect(control).toBeInstanceOf(RawTransactionControlError);
    const two = await session
      .pipeline(sql`select 1`, sql`select 1; select 2`)
      .catch((e: unknown) => e);
    expect(two).toBeInstanceOf(MultipleStatementsError);
  });
});

describe('a failed savepoint control', () => {
  test('rolls the transaction back and rejects, instead of committing', async () => {
    const real = pgliteConnection(client);
    let failNextRelease = false;
    const flaky = openAsyncPostgres({
      async query(text, params, rowMode) {
        if (failNextRelease && text === 'RELEASE SAVEPOINT vroom_tx_1') {
          failNextRelease = false;
          throw new Error('connection hiccup');
        }
        return real.query(text, params, rowMode);
      },
    });
    const outcome = await flaky
      .transaction(async (tx) => {
        await tx.insert(users).values(user('a'));
        failNextRelease = true;
        await tx
          .transaction((inner) => inner.insert(users).values(user('b')))
          .catch(() => undefined);
        await tx
          .insert(users)
          .values(user('c'))
          .catch(() => undefined);
      })
      .then(
        () => 'committed',
        (e: unknown) => e
      );
    expect(outcome).toBeInstanceOf(TransactionRolledBackError);
    expect(await ids()).toEqual([]);
  });

  test('a failed rollback of a nested transaction fails the whole transaction', async () => {
    const real = pgliteConnection(client);
    let failRollback = false;
    const flaky = openAsyncPostgres({
      async query(text, params, rowMode) {
        if (failRollback && text === 'ROLLBACK TO SAVEPOINT vroom_tx_1') {
          throw new Error('connection hiccup');
        }
        return real.query(text, params, rowMode);
      },
    });
    const outcome = await flaky
      .transaction(async (tx) => {
        await tx.insert(users).values(user('a'));
        failRollback = true;
        await tx
          .transaction(async (inner) => {
            await inner.insert(users).values(user('b'));
            throw new Error('stop');
          })
          .catch(() => undefined);
        failRollback = false;
        await tx
          .insert(users)
          .values(user('c'))
          .catch(() => undefined);
      })
      .then(
        () => 'committed',
        (e: unknown) => e
      );
    expect(outcome).toBeInstanceOf(TransactionRolledBackError);
    expect(await ids()).toEqual([]);
  });
});

describe('the Bun.sql connection', () => {
  test('sends array-mode queries through values() and the rest as row objects', async () => {
    const calls: string[] = [];
    const reserved = {
      unsafe(text: string, params: unknown[]) {
        calls.push(`${text} ${JSON.stringify(params)}`);
        const rows = Promise.resolve([{ id: 'a' }]);
        return Object.assign(rows, { values: () => Promise.resolve([['a']]) });
      },
    };
    const connection = bunSqlConnection(reserved as never);
    expect(await connection.query('select $1', [1], 'array')).toEqual([['a']]);
    expect(await connection.query('select $1', [2], 'object')).toEqual([{ id: 'a' }]);
    expect(calls).toEqual(['select $1 [1]', 'select $1 [2]']);
  });

  test('sends BEGIN and COMMIT as tagged queries, which Bun prepares and so can pipeline', async () => {
    const calls: string[] = [];
    const tagged = (strings: TemplateStringsArray) => {
      calls.push(`tagged ${strings.join('')}`);
      return Promise.resolve([]);
    };
    const reserved = Object.assign(tagged, {
      unsafe(text: string) {
        calls.push(`unsafe ${text}`);
        return Object.assign(Promise.resolve([]), { values: () => Promise.resolve([]) });
      },
    });
    const connection = bunSqlConnection(reserved as never);
    for (const text of ['BEGIN', 'select 1', 'COMMIT', 'ROLLBACK']) {
      await connection.query(text, [], 'object');
    }
    expect(calls).toEqual(['tagged BEGIN', 'unsafe select 1', 'tagged COMMIT', 'unsafe ROLLBACK']);
  });
});

describe('Lucia sessions on Postgres', () => {
  test('a session is created, validated and invalidated; a demo session is capped and expires', async () => {
    await db.insert(users).values([user('u'), { ...user(DEMO_USER_ID), id: DEMO_USER_ID }]);
    const lucia = createLucia(db, 'pg');
    const created = await lucia.createSession('u', {});
    const { session: valid, user: owner } = await lucia.validateSession(created.id);
    expect(valid?.userId).toBe('u');
    expect(owner?.email).toBe('u@x.test');
    expect(valid?.expiresAt.getTime()).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000);
    await lucia.invalidateSession(created.id);
    expect((await lucia.validateSession(created.id)).session).toBeNull();
    await lucia.deleteExpiredSessions();

    const issued = Date.now();
    const demo = await lucia.createSession(
      DEMO_USER_ID,
      {},
      { sessionId: `${DEMO_SESSION_PREFIX}${issued}_a` }
    );
    const [stored] = await db
      .select()
      .from(sessions)
      .where(eq(sessions.id, storedSessionId(demo.id)));
    expect(Number(stored?.expiresAt)).toBe(
      Math.floor((issued + CONFIG.demo.sessionDuration) / 1000)
    );
    const stale = `${DEMO_SESSION_PREFIX}${issued - CONFIG.demo.sessionDuration - 1000}_b`;
    await lucia.createSession(DEMO_USER_ID, {}, { sessionId: stale });
    expect((await lucia.validateSession(stale)).session).toBeNull();
    expect(
      await db
        .select()
        .from(sessions)
        .where(eq(sessions.id, storedSessionId(stale)))
    ).toEqual([]);
  });
});
