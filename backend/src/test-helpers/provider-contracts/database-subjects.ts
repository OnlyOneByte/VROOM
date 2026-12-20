import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { SQL } from 'drizzle-orm';
import { drizzle as sqliteDrizzle } from 'drizzle-orm/bun-sqlite';
import { migrate as migrateSqlite } from 'drizzle-orm/bun-sqlite/migrator';
import { bigint, jsonb, pgTable, text as pgText } from 'drizzle-orm/pg-core';
import { drizzle as pgliteDrizzle } from 'drizzle-orm/pglite';
import { migrate as migratePglite } from 'drizzle-orm/pglite/migrator';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { startPglite } from '../../db/__tests__/start-pglite';
import {
  type AsyncPgDatabase,
  openAsyncPostgres,
  pgliteConnection,
  portableDatabase,
} from '../../db/async-postgres';
import { openAsyncDatabase, type SqliteAppDatabase } from '../../db/async-sqlite';
import { DATABASES, type DialectName } from '../../db/dialect/registry';
import * as pgSchema from '../../db/pg/schema';
import * as sqliteSchema from '../../db/sqlite/schema';
import type { DialectContractSubject, ProbeTable } from './database';

const BACKEND_ROOT = join(import.meta.dir, '..', '..', '..');

const sqliteProbe = sqliteTable('contract_probe', {
  id: text('id'),
  at: integer('at'),
  tags: text('tags'),
  prefs: text('prefs'),
});

const pgProbe = pgTable('contract_probe', {
  id: pgText('id'),
  at: bigint('at', { mode: 'number' }),
  tags: jsonb('tags'),
  prefs: jsonb('prefs'),
});

export const DATABASE_SUBJECTS: Record<DialectName, DialectContractSubject> = {
  sqlite: {
    descriptor: DATABASES.sqlite,
    async open() {
      const sqlite = new Database(':memory:');
      sqlite.run('PRAGMA foreign_keys = ON');
      migrateSqlite(sqliteDrizzle(sqlite), {
        migrationsFolder: join(BACKEND_ROOT, 'drizzle'),
      });
      sqlite.run(
        'CREATE TABLE IF NOT EXISTS contract_probe (id TEXT, at INTEGER, tags TEXT, prefs TEXT)'
      );
      return {
        db: openAsyncDatabase(sqlite).db,
        users: sqliteSchema.users,
        probe: sqliteProbe as unknown as ProbeTable,
        raw: async <T>(handle: unknown, query: SQL) => (handle as SqliteAppDatabase).all<T>(query),
        listTables:
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_\\_drizzle%' ESCAPE '\\'",
        close: async () => sqlite.close(),
      };
    },
  },
  pg: {
    descriptor: DATABASES.pg,
    async open() {
      const client = await startPglite();
      await migratePglite(pgliteDrizzle(client), {
        migrationsFolder: join(BACKEND_ROOT, 'drizzle-pg'),
      });
      await client.exec("SET TIME ZONE 'Pacific/Auckland'");
      await client.exec(
        'CREATE TABLE IF NOT EXISTS contract_probe (id text, at bigint, tags jsonb, prefs jsonb)'
      );
      return {
        db: portableDatabase(openAsyncPostgres(pgliteConnection(client)).db),
        users: pgSchema.users as unknown as typeof sqliteSchema.users,
        probe: pgProbe as unknown as ProbeTable,
        raw: async <T>(handle: unknown, query: SQL) =>
          (await (handle as AsyncPgDatabase).execute(query)) as unknown as T[],
        listTables:
          "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
        close: () => client.close(),
      };
    },
  },
};
