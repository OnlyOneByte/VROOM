import { Database } from 'bun:sqlite';
import { applyMigrationsUpTo, loadMigrations } from '../db/__tests__/migration-helpers';
import { type AsyncAppDatabase, openAsyncDatabase } from '../db/async-sqlite';
import { ON_POSTGRES, openPostgresTestDatabase } from './http-client';
import { pgliteTestSql, sqliteTestSql, type TestSql } from './test-sql';

export interface TestDatabase {
  sql: TestSql;
  asyncDb: AsyncAppDatabase;
  close: () => void;
}

export async function openTestDatabase(): Promise<TestDatabase> {
  if (ON_POSTGRES) {
    const client = await openPostgresTestDatabase();
    const { appContext } = await import('../app-context');
    return { sql: pgliteTestSql(client), asyncDb: appContext().asyncDb, close: () => {} };
  }
  const migrations = loadMigrations();
  const sqlite = new Database(':memory:');
  sqlite.run('PRAGMA foreign_keys = ON');
  applyMigrationsUpTo(sqlite, migrations, migrations.length - 1);
  return {
    sql: sqliteTestSql(sqlite),
    asyncDb: openAsyncDatabase(sqlite).db,
    close: () => sqlite.close(),
  };
}
