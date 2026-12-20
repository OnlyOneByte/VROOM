import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { type Column, getTableName, inArray, is, type SQL, sql } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import {
  RawTransactionControlError,
  TransactionEndedError,
  TransactionRolledBackError,
} from '../../db/async-sqlite';
import { classifyDbError } from '../../db/dialect';
import type { DatabaseDescriptor } from '../../db/dialect/registry';
import { type AppDb, UnsupportedTransactionOptionError } from '../../db/handle';
import * as sqliteSchema from '../../db/sqlite/schema';
import { LATE_QUERY, takeTransactionViolations } from '../transaction-guard';

export type ProbeTable = { id: Column; at: Column; tags: Column; prefs: Column };

export interface OpenedDatabase {
  db: AppDb;
  users: typeof sqliteSchema.users;
  probe: ProbeTable;
  raw<T>(handle: unknown, query: SQL): Promise<T[]>;
  listTables: string;
  close(): Promise<void>;
}

export interface DialectContractSubject {
  descriptor: DatabaseDescriptor;
  open(): Promise<OpenedDatabase>;
}

const FIXTURES: [string, number, unknown, unknown][] = [
  ['r1', 1704067199, ['fuel', ''], { a: 1, b: { c: { k: 1 } } }],
  ['r2', 1704067200, [], null],
  ['r3', 1719792000, null, { b: 3 }],
  ['r4', 1717245296, ['maintenance', 'fuel'], {}],
  ['r5', 1717245296, ['x'], [1, 2]],
  ['r6', 1717245296, ['x'], { b: { c: 5, z: null } }],
];

const REFERENCE_TABLES = Object.values(sqliteSchema)
  .filter((value) => is(value, SQLiteTable))
  .map((table) => getTableName(table as SQLiteTable));

const parsed = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);

const normalize = (rows: unknown[], json: string[] = []) =>
  rows.map((row) =>
    Object.fromEntries(
      Object.entries(row as Record<string, unknown>).map(([key, value]) => [
        key,
        json.includes(key) ? parsed(value) : value === null ? null : String(value),
      ])
    )
  );

const causeOf = (error: unknown) => (error as { cause?: unknown }).cause ?? error;

function ownErrorKind(descriptor: DatabaseDescriptor, error: unknown): string | null {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    const { code, errno } = e as Error & { code?: unknown; errno?: unknown };
    for (const value of [code, errno]) {
      if (typeof value === 'string' && value in descriptor.errorCodes) {
        return descriptor.errorCodes[value] ?? null;
      }
    }
  }
  return null;
}

export function describeDialectContract(name: string, subject: DialectContractSubject): void {
  const d = subject.descriptor.sql;

  describe(`${name} database contract`, () => {
    let opened: OpenedDatabase;
    let next = 0;

    beforeAll(async () => {
      opened = await subject.open();
      const json = (value: unknown) => (value === null ? null : JSON.stringify(value));
      for (const [id, at, tags, prefs] of FIXTURES) {
        await opened.raw(
          opened.db,
          sql`INSERT INTO contract_probe VALUES (${id}, ${at}, ${json(tags)}, ${json(prefs)})`
        );
      }
    }, 60_000);
    afterAll(() => opened.close());

    const select = (expression: (t: ProbeTable) => SQL, where: SQL = sql`1 = 1`) =>
      opened.raw(
        opened.db,
        sql`SELECT ${opened.probe.id} AS id, ${expression(opened.probe)} AS v FROM contract_probe WHERE ${where} ORDER BY id`
      );

    const ids = (count: number) => Array.from({ length: count }, () => `dc-${++next}`);
    const user = (id: string) => ({ id, email: `${id}@contract.test`, displayName: id });
    const stored = async (wanted: string[]) =>
      (
        await opened.db
          .select({ id: opened.users.id })
          .from(opened.users)
          .where(inArray(opened.users.id, wanted))
      )
        .map((row) => String(row.id))
        .sort();

    test('the migrations build every table of the SQLite reference schema', async () => {
      const rows = await opened.raw<{ name: string }>(opened.db, sql.raw(opened.listTables));
      const migrated = rows.map((row) => row.name).filter((name) => !name.startsWith('contract_'));
      expect(migrated.sort()).toEqual([...REFERENCE_TABLES].sort());
    });

    test('month, year-month and date-time of epoch seconds are read in UTC', async () => {
      const rows = await opened.raw(
        opened.db,
        sql`SELECT ${opened.probe.id} AS id, ${d.extractMonth(opened.probe.at)} AS m, ${d.formatYearMonth(opened.probe.at)} AS ym, ${d.toDateTimeString(opened.probe.at)} AS dt FROM contract_probe ORDER BY id`
      );
      expect(normalize(rows)).toEqual([
        { id: 'r1', m: '12', ym: '2023-12', dt: '2023-12-31 23:59:59' },
        { id: 'r2', m: '1', ym: '2024-01', dt: '2024-01-01 00:00:00' },
        { id: 'r3', m: '7', ym: '2024-07', dt: '2024-07-01 00:00:00' },
        { id: 'r4', m: '6', ym: '2024-06', dt: '2024-06-01 12:34:56' },
        { id: 'r5', m: '6', ym: '2024-06', dt: '2024-06-01 12:34:56' },
        { id: 'r6', m: '6', ym: '2024-06', dt: '2024-06-01 12:34:56' },
      ]);
    });

    test('a JSON array has an element, is empty, and joins to its elements', async () => {
      const some = await opened.raw(
        opened.db,
        sql`SELECT ${opened.probe.id} AS id FROM contract_probe WHERE ${d.jsonArraySome(opened.probe.tags, (e) => sql`${e} = 'fuel'`)} ORDER BY id`
      );
      expect(some).toEqual([{ id: 'r1' }, { id: 'r4' }]);
      const empty = await opened.raw(
        opened.db,
        sql`SELECT ${opened.probe.id} AS id FROM contract_probe WHERE ${d.jsonArrayIsEmpty(opened.probe.tags)} ORDER BY id`
      );
      expect(empty).toEqual([{ id: 'r2' }, { id: 'r3' }]);
      const { join, element } = d.leftJoinJsonArrayElements(opened.probe.tags, 'tag');
      const joined = await opened.raw(
        opened.db,
        sql`SELECT ${opened.probe.id} AS id, ${element} AS tag FROM contract_probe ${join} ORDER BY id, tag`
      );
      expect(normalize(joined)).toEqual([
        { id: 'r1', tag: '' },
        { id: 'r1', tag: 'fuel' },
        { id: 'r2', tag: null },
        { id: 'r3', tag: null },
        { id: 'r4', tag: 'fuel' },
        { id: 'r4', tag: 'maintenance' },
        { id: 'r5', tag: 'x' },
        { id: 'r6', tag: 'x' },
      ]);
    });

    test('typed parameters keep their value, and a fraction is refused as a bigint', async () => {
      const rows = await opened.raw(
        opened.db,
        sql`SELECT ${d.typedParam(9007199254740991, 'bigint')} AS a, ${d.typedParam(1.5, 'real')} AS b, ${d.typedParam('x', 'text')} AS c`
      );
      expect(normalize(rows)).toEqual([{ a: '9007199254740991', b: '1.5', c: 'x' }]);
      expect(() => d.typedParam(1.5, 'bigint')).toThrow(TypeError);
    });

    test('a JSON merge patch: null removes, objects merge, a scalar becomes an object', async () => {
      const rows = await select((t) => d.jsonMergePatch(t.prefs, { a: null, b: { d: 4 }, e: 'x' }));
      expect(normalize(rows, ['v'])).toEqual(MERGED);
    });

    test('missing entries are added under a parent, and present ones are kept', async () => {
      const rows = await select((t) =>
        d.jsonAddMissingEntries(t.prefs, 'b', { c: { k: 9 }, z: { y: 2 } })
      );
      expect(normalize(rows, ['v'])).toEqual(ADDED);
      expect(() => d.jsonAddMissingEntries(sql`'{}'`, 'bad key', {})).toThrow(TypeError);
    });

    test('a merge of a merge, and of added entries, applies both in order', async () => {
      const twice = await select((t) =>
        d.jsonMergePatch(d.jsonMergePatch(t.prefs, { b: { d: 4 } }), { b: { e: 5 }, a: null })
      );
      expect(normalize(twice, ['v'])[0]).toEqual({
        id: 'r1',
        v: { b: { c: { k: 1 }, d: 4, e: 5 } },
      });
      const layered = await select(
        (t) =>
          d.jsonMergePatch(d.jsonAddMissingEntries(t.prefs, 'b', { c: { k: 9 }, z: { y: 2 } }), {
            b: { q: 1 },
          }),
        sql`${opened.probe.id} IN ('r5', 'r6')`
      );
      expect(normalize(layered, ['v'])).toEqual([
        { id: 'r5', v: { b: { c: { k: 9 }, z: { y: 2 }, q: 1 } } },
        { id: 'r6', v: { b: { c: {}, z: {}, q: 1 } } },
      ]);
    });

    test('a 20-provider backup update keeps every entry and merges the new fields in', async () => {
      const names = Array.from({ length: 20 }, (_, i) => `p${i}`);
      const entries = Object.fromEntries(names.map((id) => [id, { enabled: true, keep: 5 }]));
      const providers = Object.fromEntries(names.map((id) => [id, { lastBackupAt: '2024-06-01' }]));
      const rows = await select(
        (t) =>
          d.jsonMergePatch(d.jsonAddMissingEntries(t.prefs, 'providers', entries), { providers }),
        sql`${opened.probe.id} = 'r1'`
      );
      const [first] = normalize(rows, ['v']) as { v: { providers: Record<string, unknown> } }[];
      expect(Object.keys(first?.v.providers ?? {})).toHaveLength(20);
      expect(first?.v.providers.p0).toEqual({ enabled: true, keep: 5, lastBackupAt: '2024-06-01' });
    }, 30_000);

    test('rows aggregate into a JSON array of values, tuples or records, and none into []', async () => {
      const p = opened.probe;
      const from = (where: SQL) => sql`FROM contract_probe WHERE ${where}`;
      const [row] = await opened.raw<Record<string, unknown>>(
        opened.db,
        sql`SELECT (SELECT ${d.jsonAggregate(p.id)} ${from(sql`${p.at} = 1717245296`)}) AS ids,
          (SELECT ${d.jsonAggregate(d.jsonTuple([p.id, p.at]))} ${from(sql`${p.id} IN ('r1', 'r2')`)}) AS tuples,
          (SELECT ${d.jsonAggregate(d.jsonRecord({ id: p.id, at: p.at }))} ${from(sql`${p.id} = 'r3'`)}) AS records,
          (SELECT ${d.jsonAggregate(p.id)} ${from(sql`1 = 0`)}) AS none`
      );
      const list = (key: string) => (parsed(row?.[key]) as unknown[]).map((v) => JSON.stringify(v));
      expect(list('ids').sort()).toEqual(['"r4"', '"r5"', '"r6"']);
      expect(list('tuples').sort()).toEqual(['["r1",1704067199]', '["r2",1704067200]']);
      expect(parsed(row?.records)).toEqual([{ id: 'r3', at: 1719792000 }]);
      expect(parsed(row?.none)).toEqual([]);
      expect(() => d.jsonRecord({ "it's": sql`1` })).toThrow(TypeError);
    });

    test('JSON equality ignores spacing, and matches null to null', async () => {
      const equal = (json: string | null) =>
        opened.raw(
          opened.db,
          sql`SELECT ${opened.probe.id} AS id FROM contract_probe WHERE ${d.jsonEquals(opened.probe.prefs, json)} ORDER BY id`
        );
      expect(await equal('{ "b" : 3 }')).toEqual([{ id: 'r3' }]);
      expect(await equal('{"b": {"c": 5, "z": null}}')).toEqual([{ id: 'r6' }]);
      expect(await equal(null)).toEqual([{ id: 'r2' }]);
      expect(await equal('{"b":4}')).toEqual([]);
    });

    test('unique, foreign key and not-null violations are classified from its own error codes', async () => {
      await opened.raw(
        opened.db,
        sql.raw(
          'CREATE TABLE IF NOT EXISTS contract_u (id TEXT PRIMARY KEY, n TEXT NOT NULL, p TEXT REFERENCES contract_u(id))'
        )
      );
      await opened.raw(opened.db, sql.raw('DELETE FROM contract_u'));
      const outcomes: (string | null)[] = [];
      const ownKinds: (string | null)[] = [];
      for (const statement of [
        "INSERT INTO contract_u (id, n) VALUES ('a', 'x')",
        "INSERT INTO contract_u (id, n) VALUES ('a', 'y')",
        "INSERT INTO contract_u (id, n, p) VALUES ('b', 'x', 'missing')",
        "INSERT INTO contract_u (id) VALUES ('c')",
      ]) {
        const error = await opened.raw(opened.db, sql.raw(statement)).then(
          () => null,
          (e: unknown) => e
        );
        outcomes.push(error === null ? 'ok' : classifyDbError(error));
        ownKinds.push(error === null ? 'ok' : ownErrorKind(subject.descriptor, error));
      }
      expect(outcomes).toEqual(['ok', 'unique', 'foreign_key', 'not_null']);
      expect(ownKinds).toEqual(outcomes);
    });

    test('a transaction commits, and an error inside it rolls it back', async () => {
      const [a, b] = ids(2) as [string, string];
      await opened.db.transaction(async (tx) => {
        await tx.insert(opened.users).values(user(a));
      });
      await expect(
        opened.db.transaction(async (tx) => {
          await tx.insert(opened.users).values(user(b));
          throw new Error('stop');
        })
      ).rejects.toThrow('stop');
      expect(await stored([a, b])).toEqual([a]);
    });

    test('a failed statement caught outside a nested transaction rolls the whole one back', async () => {
      const [a, b] = ids(2) as [string, string];
      let after: unknown;
      const outcome = await opened.db
        .transaction(async (tx) => {
          await tx.insert(opened.users).values(user(a));
          await tx
            .insert(opened.users)
            .values(user(a))
            .catch(() => undefined);
          after = await tx
            .insert(opened.users)
            .values(user(b))
            .catch((error: unknown) => error);
        })
        .catch((error: unknown) => error);
      expect(causeOf(after)).toBeInstanceOf(TransactionRolledBackError);
      expect(outcome).toBeInstanceOf(TransactionRolledBackError);
      expect(await stored([a, b])).toEqual([]);
    });

    test('a failed nested transaction, from db or tx, undoes only its own work', async () => {
      const [a, b, c, e] = ids(4) as [string, string, string, string];
      await opened.db.transaction(async (tx) => {
        await tx.insert(opened.users).values(user(a));
        const fromDb = await opened.db
          .transaction(async (inner) => {
            await inner.insert(opened.users).values(user(b));
            await inner.insert(opened.users).values(user(a));
          })
          .catch((error: unknown) => error);
        expect(fromDb).toBeInstanceOf(Error);
        expect(fromDb).not.toBeInstanceOf(TransactionRolledBackError);
        await tx.transaction(async (inner) => {
          await inner.insert(opened.users).values(user(c));
        });
        const fromTx = await tx
          .transaction(async (inner) => {
            await inner.insert(opened.users).values(user(e));
            await inner.insert(opened.users).values(user(a));
          })
          .catch((error: unknown) => error);
        expect(fromTx).toBeInstanceOf(Error);
        expect(fromTx).not.toBeInstanceOf(TransactionRolledBackError);
      });
      expect(await stored([a, b, c, e])).toEqual([a, c].sort());
    });

    test('a nested transaction that swallows its failed statement rejects, and the outer goes on', async () => {
      const [a, b, c] = ids(3) as [string, string, string];
      await opened.db.transaction(async (tx) => {
        await tx.insert(opened.users).values(user(a));
        const swallowed = await tx
          .transaction(async (inner) => {
            await inner.insert(opened.users).values(user(b));
            await inner
              .insert(opened.users)
              .values(user(a))
              .catch(() => undefined);
          })
          .catch((error: unknown) => error);
        expect(swallowed).toBeInstanceOf(TransactionRolledBackError);
        await tx.insert(opened.users).values(user(c));
      });
      expect(await stored([a, b, c])).toEqual([a, c].sort());
    });

    test('raw transaction control is refused', async () => {
      for (const statement of ['BEGIN', 'COMMIT', 'SAVEPOINT x', 'ROLLBACK']) {
        const error = await opened.raw(opened.db, sql.raw(statement)).catch((e: unknown) => e);
        expect(causeOf(error), statement).toBeInstanceOf(RawTransactionControlError);
      }
    });

    test('a query left running after its transaction ended is refused and reported', async () => {
      const [a, late] = ids(2) as [string, string];
      let pending: Promise<unknown> = Promise.resolve();
      await opened.db.transaction(async (tx) => {
        await tx.insert(opened.users).values(user(a));
        pending = Bun.sleep(5).then(() => tx.insert(opened.users).values(user(late)));
      });
      expect(causeOf(await pending.catch((e: unknown) => e))).toBeInstanceOf(TransactionEndedError);
      expect(takeTransactionViolations()).toEqual([LATE_QUERY]);
      expect(await stored([a, late])).toEqual([a]);
    });

    test('read and write modes both run, and any other option is refused', async () => {
      const [a, b] = ids(2) as [string, string];
      await opened.db.transaction((tx) => tx.insert(opened.users).values(user(a)), {
        mode: 'write',
      });
      expect(await opened.db.transaction(async () => stored([a]), { mode: 'read' })).toEqual([a]);
      for (const config of [{ mode: 'serializable' }, { isolationLevel: 'serializable' }]) {
        const refused = await opened.db
          .transaction((tx) => tx.insert(opened.users).values(user(b)), config as never)
          .catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(UnsupportedTransactionOptionError);
      }
      expect(await stored([b])).toEqual([]);
    });

    test('the writer lock, where the database has one, runs in a write transaction', async () => {
      const lock = d.writerLock('contract');
      if (lock) await opened.db.transaction((tx) => opened.raw(tx, lock), { mode: 'write' });
    });

    const runs = (query: SQL) =>
      opened.raw(opened.db, query).then(
        () => true,
        () => false
      );
    const cteTable = () =>
      opened.raw(opened.db, sql`CREATE TABLE IF NOT EXISTS contract_cte (id text primary key)`);

    test('the one-statement flag says whether a write inside a WITH clause runs', async () => {
      await cteTable();
      const [id] = ids(1) as [string];
      const write = sql`WITH ins AS (INSERT INTO contract_cte (id) VALUES (${id}) RETURNING id) SELECT count(*) AS n FROM ins`;
      const ran = await runs(write);
      expect(ran).toBe(subject.descriptor.capabilities.oneStatement);
      const rows = await opened.raw(opened.db, sql`SELECT id FROM contract_cte WHERE id = ${id}`);
      expect(rows.length).toBe(ran ? 1 : 0);
    });

    test('the row-lock flag says whether SELECT … FOR UPDATE runs', async () => {
      await cteTable();
      const ran = await runs(sql`SELECT id FROM contract_cte FOR UPDATE`);
      expect(ran).toBe(subject.descriptor.capabilities.rowLocks);
    });

    test('the WAL checkpoint flag matches the upkeep queries', () => {
      const { checkpoint, forceCheckpoint } = subject.descriptor.upkeep;
      const { walCheckpoint } = subject.descriptor.capabilities;
      expect(checkpoint !== undefined).toBe(walCheckpoint);
      expect(forceCheckpoint !== undefined).toBe(walCheckpoint);
    });

    test('every upkeep query runs, and the health check answers 1', async () => {
      const { health, ...rest } = subject.descriptor.upkeep;
      const [row] = await opened.raw<{ health: unknown }>(opened.db, sql.raw(health));
      expect(Number(row?.health)).toBe(1);
      for (const query of Object.values(rest)) {
        if (query) await opened.raw(opened.db, sql.raw(query));
      }
    });

    test('the insertion-order flag sorts by rowid in insertion order, or by id in id order', async () => {
      const made = ids(3);
      const order = [made[2], made[0], made[1]] as string[];
      for (const id of order) await opened.db.insert(opened.users).values(user(id));
      const by =
        subject.descriptor.capabilities.insertionOrder === 'rowid'
          ? sql`${sql.identifier(getTableName(opened.users))}.rowid`
          : sql`${opened.users.id}`;
      const read = async () =>
        (
          await opened.db
            .select({ id: opened.users.id })
            .from(opened.users)
            .where(inArray(opened.users.id, made))
            .orderBy(by)
        ).map((row) => String(row.id));
      const expected =
        subject.descriptor.capabilities.insertionOrder === 'rowid' ? order : [...made].sort();
      expect(await read()).toEqual(expected);
      expect(await read()).toEqual(expected);
    });
  });
}

const MERGED = [
  { id: 'r1', v: { b: { c: { k: 1 }, d: 4 }, e: 'x' } },
  { id: 'r2', v: { b: { d: 4 }, e: 'x' } },
  { id: 'r3', v: { b: { d: 4 }, e: 'x' } },
  { id: 'r4', v: { b: { d: 4 }, e: 'x' } },
  { id: 'r5', v: { b: { d: 4 }, e: 'x' } },
  { id: 'r6', v: { b: { c: 5, d: 4, z: null }, e: 'x' } },
];

const ADDED_ENTRIES = { b: { c: { k: 9 }, z: { y: 2 } } };

const ADDED = [
  { id: 'r1', v: { a: 1, b: { c: { k: 1 }, z: { y: 2 } } } },
  { id: 'r2', v: ADDED_ENTRIES },
  { id: 'r3', v: ADDED_ENTRIES },
  { id: 'r4', v: ADDED_ENTRIES },
  { id: 'r5', v: ADDED_ENTRIES },
  { id: 'r6', v: { b: { c: {}, z: {} } } },
];
