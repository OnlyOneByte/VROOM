import { Database } from 'bun:sqlite';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { type SQL, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import { DIALECT_SQL } from '..';
import type { DialectName } from '../registry';

const SETUP_TIMEOUT_MS = 30_000;

const DOC = '{"a":1,"b":"x","c":null,"d":true,"e":[1],"f":{},"g":2.5}';
const LIST = '{"keep":"me","list":[{"amount":1,"id":"p"},"s",3,{"id":"q"}],"tail":0}';

let sqlite: Database;
let pg: PGlite;

beforeAll(async () => {
  sqlite = new Database(':memory:');
  pg = new PGlite();
  await pg.waitReady;
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  sqlite.close();
  await pg.close();
});

async function all(dialect: DialectName, query: SQL): Promise<Record<string, unknown>[]> {
  if (dialect === 'sqlite') {
    const { sql: text, params } = new SQLiteSyncDialect().sqlToQuery(query);
    return sqlite.query(text).all(...(params as never[])) as Record<string, unknown>[];
  }
  const { sql: text, params } = new PgDialect().sqlToQuery(query);
  return (await pg.query<Record<string, unknown>>(text, params)).rows;
}

async function one(dialect: DialectName, query: SQL): Promise<unknown> {
  return (await all(dialect, query))[0]?.v ?? null;
}

const asJson = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);

const FLAVOURS = ['plain', 'ordered'] as const;
const CASES = (['sqlite', 'pg'] as const).flatMap((dialect) =>
  FLAVOURS.map((flavour) => [dialect, flavour] as const)
);

for (const [dialect, flavour] of CASES) {
  const d = DIALECT_SQL[dialect];
  const edits = flavour === 'plain' ? d : d.orderedJson;
  const doc = sql.raw(`'${DOC}'`);
  const list = sql.raw(`'${LIST}'`);

  describe(`the ${dialect} ${flavour} JSON path helpers`, () => {
    test('jsonTypeAt names every JSON type the same way, and null for a missing key', async () => {
      const types: Record<string, unknown> = {};
      for (const key of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'missing']) {
        types[key] = await one(dialect, sql`select ${edits.jsonTypeAt(doc, key)} as v`);
      }
      types.root = await one(dialect, sql`select ${edits.jsonTypeAt(doc)} as v`);
      expect(types).toEqual({
        a: 'number',
        b: 'string',
        c: 'null',
        d: 'boolean',
        e: 'array',
        f: 'object',
        g: 'number',
        missing: null,
        root: 'object',
      });
      expect(await one(dialect, sql`select ${edits.jsonTypeAt(sql.raw(`'"text"'`))} as v`)).toBe(
        'string'
      );
    });

    test('jsonStringAt and jsonNumberAt read only a value of their own type', async () => {
      expect(await one(dialect, sql`select ${edits.jsonStringAt(doc, 'b')} as v`)).toBe('x');
      expect(await one(dialect, sql`select ${edits.jsonStringAt(doc, 'a')} as v`)).toBeNull();
      expect(Number(await one(dialect, sql`select ${edits.jsonNumberAt(doc, 'g')} as v`))).toBe(
        2.5
      );
      expect(await one(dialect, sql`select ${edits.jsonNumberAt(doc, 'b')} as v`)).toBeNull();
      expect(await one(dialect, sql`select ${edits.jsonNumberAt(doc, 'missing')} as v`)).toBeNull();
    });

    test('jsonArrayEntries lists elements with their index and type, and nothing for a non-array', async () => {
      const entries = edits.jsonArrayEntries(list, 'list', 'item');
      const listed = await all(
        dialect,
        sql`select ${entries.index} as i, ${entries.type} as t from ${entries.source} order by i`
      );
      expect(listed.map((row) => `${Number(row.i)}:${row.t}`)).toEqual([
        '0:object',
        '1:string',
        '2:number',
        '3:object',
      ]);
      const none = edits.jsonArrayEntries(doc, 'f', 'item');
      expect(Number(await one(dialect, sql`select count(*) as v from ${none.source}`))).toBe(0);
    });

    test('the set helpers replace a value in place and add a missing one at the end', async () => {
      const entries = edits.jsonArrayEntries(list, 'list', 'item');
      const amounts = sql`(select ${edits.jsonAggregateInOrder(
        edits.jsonWithNumberAt(entries.element, 'amount', sql`(${entries.index} * 10)`),
        sql`${entries.index} desc`
      )} from ${entries.source} where ${entries.type} = 'object')`;
      const rebuilt = await one(
        dialect,
        sql`select cast(${edits.jsonWithJsonAt(list, 'list', amounts)} as text) as v`
      );
      expect(asJson(rebuilt)).toEqual({
        keep: 'me',
        list: [
          { id: 'q', amount: 30 },
          { amount: 0, id: 'p' },
        ],
        tail: 0,
      });
      if (dialect === 'sqlite' || flavour === 'ordered') {
        expect(rebuilt).toBe(
          '{"keep":"me","list":[{"id":"q","amount":30},{"amount":0,"id":"p"}],"tail":0}'
        );
      }
    });
  });
}

for (const dialect of ['sqlite', 'pg'] as const) {
  const d = DIALECT_SQL[dialect];
  const literal = (json: string) => sql.raw(`'${json.replaceAll("'", "''")}'`);
  const wrapped = (text: string) => literal(JSON.stringify(text));

  describe(`the ${dialect} JSON string helpers`, () => {
    test('jsonObjectInString gives the object text a JSON string holds, and null for anything else', async () => {
      const inner = async (json: SQL) =>
        one(dialect, sql`select cast(${d.jsonObjectInString(json)} as text) as v`);
      expect(await inner(wrapped(LIST))).toBe(LIST);
      expect(await inner(wrapped(' {"a":1} '))).toBe(' {"a":1} ');
      for (const other of [
        literal(LIST),
        wrapped('hello'),
        wrapped('[{"a":1}]'),
        wrapped('{oops'),
        wrapped(JSON.stringify(LIST)),
        literal('5'),
        literal('null'),
      ]) {
        expect(await inner(other)).toBeNull();
      }
    });

    test('jsonStringOf wraps an edited object as a JSON string with its keys in their stored order', async () => {
      const edited = d.orderedJson.jsonWithNumberAt(
        d.jsonObjectInString(wrapped(LIST)),
        'tail',
        sql`7`
      );
      const stored = await one(dialect, sql`select cast(${d.jsonStringOf(edited)} as text) as v`);
      expect(stored).toBe(JSON.stringify(LIST.replace('"tail":0', '"tail":7')));
    });
  });
}
