import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { type SQL, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { integer as pgInteger, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { drizzle as pgDrizzle } from 'drizzle-orm/pg-proxy';
import { integer, SQLiteSyncDialect, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { ACTIVE_DIALECT } from '../active';
import { insertSelectFields } from '../index';

let tick = 0;
const table = sqliteTable('defaults_probe', {
  id: text('id').primaryKey(),
  staticDefault: text('static_default').default('fixed'),
  fromFn: text('from_fn').$defaultFn(() => `fn-${++tick}`),
  fromUpdate: integer('from_update').$onUpdateFn(() => 7),
  staticAndUpdate: integer('static_and_update')
    .default(3)
    .$onUpdateFn(() => 9),
  sqlDefault: integer('sql_default').default(sql`(1 + 1)`),
  both: text('both')
    .default('static')
    .$defaultFn(() => 'fn'),
  falsyAndUpdate: integer('falsy_and_update')
    .default(0)
    .$onUpdateFn(() => 5),
  noDefault: text('no_default'),
  flag: integer('flag', { mode: 'boolean' }),
  at: integer('at', { mode: 'timestamp' }),
});

const dialect = new SQLiteSyncDialect();

function renderedValues(fields: Record<string, SQL>) {
  const query = dialect.sqlToQuery(sql.join(Object.values(fields), sql`, `));
  return { sql: query.sql.replace(/cast\((\?|null) as [a-z ]+\)/g, '$1'), params: query.params };
}

const probeDb = drizzle(new Database(':memory:'));

function drizzleInsertValues(data: Record<string, unknown>) {
  const query = probeDb
    .insert(table)
    .values(data as typeof table.$inferInsert)
    .toSQL();
  const values = query.sql.slice(query.sql.indexOf('values (') + 8, -1);
  return { sql: values, params: query.params };
}

const pgTable_ = pgTable('defaults_probe', {
  both: pgText('both')
    .default('static')
    .$defaultFn(() => 'fn'),
  falsyAndUpdate: pgInteger('falsy_and_update')
    .default(0)
    .$onUpdateFn(() => 5),
});

describe('insert-select values', () => {
  test('columns with competing defaults take what the active database insert would', () => {
    const pgInsert = pgDrizzle(async () => ({ rows: [] }))
      .insert(pgTable_)
      .values({})
      .toSQL();
    expect(pgInsert.params).toEqual(['fn', 5]);
    const fields = insertSelectFields(table, { id: 'row' });
    const params = (name: 'both' | 'falsyAndUpdate') =>
      dialect.sqlToQuery(fields[name] as SQL).params;
    const onPg = ACTIVE_DIALECT === 'pg';
    expect(params('both')).toEqual([onPg ? 'fn' : 'static']);
    expect(params('falsyAndUpdate')).toEqual([onPg ? 5 : 0]);
  });

  test.skipIf(ACTIVE_DIALECT === 'pg')(
    'use the same defaults and encoded values as a drizzle insert',
    () => {
      const data = { id: 'row', flag: true, at: new Date('2026-01-15T10:00:00Z') };
      tick = 0;
      const ours = renderedValues(insertSelectFields(table, data));
      tick = 0;
      expect(ours).toEqual(drizzleInsertValues(data));
    }
  );

  test.skipIf(ACTIVE_DIALECT === 'pg')(
    'keep an explicit value, including null, over every default',
    () => {
      const data = {
        id: 'row',
        staticDefault: null,
        fromFn: 'given',
        fromUpdate: 1,
        staticAndUpdate: 2,
        sqlDefault: 4,
        noDefault: 'x',
      };
      tick = 0;
      const ours = renderedValues(insertSelectFields(table, data));
      tick = 0;
      expect(ours).toEqual(drizzleInsertValues(data));
    }
  );
});
