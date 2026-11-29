import { getTableName, is, type Table } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import * as sqliteSchema from '../db/sqlite/schema';

const byName = new Map<string, SQLiteTable>(
  (Object.values(sqliteSchema) as unknown[])
    .filter((value): value is SQLiteTable => is(value, SQLiteTable))
    .map((table) => [getTableName(table), table])
);

export function sqliteSource(table: Table): SQLiteTable {
  const source = byName.get(getTableName(table));
  if (!source) throw new Error(`No SQLite table named ${getTableName(table)}`);
  return source;
}
