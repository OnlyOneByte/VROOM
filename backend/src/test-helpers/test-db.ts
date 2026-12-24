import { openMigratedDatabase } from '../db/__tests__/migration-helpers';
import { openAsyncDatabase } from '../db/async-sqlite';
import type { AppDb } from '../db/handle';
import { ON_POSTGRES, openPostgresTestDatabase } from './http-client';
import { pgliteTestSql, sqliteTestSql, type TestSql } from './test-sql';

export interface TestDatabase {
  sql: TestSql;
  asyncDb: AppDb;
  close: () => void;
}

export async function openTestDatabase(): Promise<TestDatabase> {
  if (ON_POSTGRES) {
    const client = await openPostgresTestDatabase();
    const { appContext } = await import('../app-context');
    return { sql: pgliteTestSql(client), asyncDb: appContext().asyncDb, close: () => {} };
  }
  const sqlite = openMigratedDatabase();
  return {
    sql: sqliteTestSql(sqlite),
    asyncDb: openAsyncDatabase(sqlite).db,
    close: () => sqlite.close(),
  };
}
