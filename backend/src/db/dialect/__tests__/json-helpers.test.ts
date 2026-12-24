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

for (const dialect of ['sqlite', 'pg'] as const) {
  const d = DIALECT_SQL[dialect];
  const doc = sql.raw(`'${DOC}'`);
  const list = sql.raw(`'${LIST}'`);

  describe(`the ${dialect} JSON path helpers`, () => {
    test('jsonTypeAt names every JSON type the same way, and null for a missing key', async () => {
      const types: Record<string, unknown> = {};
      for (const key of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'missing']) {
        types[key] = await one(dialect, sql`select ${d.jsonTypeAt(doc, key)} as v`);
      }
      types.root = await one(dialect, sql`select ${d.jsonTypeAt(doc)} as v`);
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
      expect(await one(dialect, sql`select ${d.jsonTypeAt(sql.raw(`'"text"'`))} as v`)).toBe(
        'string'
      );
    });

    test('jsonStringAt and jsonNumberAt read only a value of their own type', async () => {
      expect(await one(dialect, sql`select ${d.jsonStringAt(doc, 'b')} as v`)).toBe('x');
      expect(await one(dialect, sql`select ${d.jsonStringAt(doc, 'a')} as v`)).toBeNull();
      expect(Number(await one(dialect, sql`select ${d.jsonNumberAt(doc, 'g')} as v`))).toBe(2.5);
      expect(await one(dialect, sql`select ${d.jsonNumberAt(doc, 'b')} as v`)).toBeNull();
      expect(await one(dialect, sql`select ${d.jsonNumberAt(doc, 'missing')} as v`)).toBeNull();
    });

    test('jsonArrayEntries lists elements with their index and type, and nothing for a non-array', async () => {
      const entries = d.jsonArrayEntries(list, 'list', 'item');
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
      const none = d.jsonArrayEntries(doc, 'f', 'item');
      expect(Number(await one(dialect, sql`select count(*) as v from ${none.source}`))).toBe(0);
    });

    test('the set helpers replace a value in place and add a missing one at the end', async () => {
      const entries = d.jsonArrayEntries(list, 'list', 'item');
      const amounts = sql`(select ${d.jsonAggregateInOrder(
        d.jsonWithNumberAt(entries.element, 'amount', sql`(${entries.index} * 10)`),
        sql`${entries.index} desc`
      )} from ${entries.source} where ${entries.type} = 'object')`;
      const rebuilt = await one(
        dialect,
        sql`select ${d.jsonWithJsonAt(list, 'list', amounts)} as v`
      );
      expect(asJson(rebuilt)).toEqual({
        keep: 'me',
        list: [
          { id: 'q', amount: 30 },
          { amount: 0, id: 'p' },
        ],
        tail: 0,
      });
      if (dialect === 'sqlite') {
        expect(rebuilt).toBe(
          '{"keep":"me","list":[{"id":"q","amount":30},{"amount":0,"id":"p"}],"tail":0}'
        );
      }
    });
  });
}
