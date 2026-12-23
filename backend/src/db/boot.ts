import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { appContext, createPostgresAppContext, useAppContext } from '../app-context';
import { CONFIG } from '../config';
import { extractErrorMessage } from '../utils/error-handling';
import { logger } from '../utils/logger';
import { openAsyncPostgres, type PgConnection } from './async-postgres';
import { openAsyncDatabase } from './async-sqlite';
import {
  bunSqlStart,
  type DatabaseTarget,
  databaseTarget,
  describeDatabase,
  driverReason,
  foldUserEmailCase,
  getDb,
  type PostgresStart,
  upkeep,
} from './connection';
import { rawAll, refreshPlannerStats } from './dialect';
import { ACTIVE_DIALECT } from './dialect/active';
import { DATABASES, type DialectName } from './dialect/registry';
import type { AppDb } from './handle';

export async function startPostgres(start: PostgresStart, where: string): Promise<AppDb> {
  let connection: PgConnection | PgConnection[];
  try {
    await start.migrate();
    connection = await start.connect();
  } catch (error) {
    throw new Error(
      `Could not connect to ${where}: ${driverReason(error)}. Check DATABASE_URL and that the database server is running and reachable.`
    );
  }
  const context = createPostgresAppContext(openAsyncPostgres(connection).db);
  useAppContext(context);
  await refreshPlannerStats(context.asyncDb).catch((error: unknown) => {
    logger.warn('Could not refresh database statistics after the migrations', { error });
  });
  return context.asyncDb;
}

interface DatabaseStartup<Target extends DatabaseTarget> {
  start(target: Target, postgres: (url: string) => PostgresStart): Promise<AppDb>;
  healthy(): Promise<boolean>;
}

const STARTUP: { [Name in DialectName]: DatabaseStartup<Extract<DatabaseTarget, { kind: Name }>> } =
  {
    sqlite: {
      async start() {
        const db = getDb();
        migrate(db, { migrationsFolder: './drizzle' });
        foldUserEmailCase(db);
        return openAsyncDatabase(db.$client).db;
      },
      async healthy() {
        const result = upkeep('health') as { health: number } | null;
        return result?.health === 1;
      },
    },
    pg: {
      start: (target, postgres) => startPostgres(postgres(target.url), describeDatabase(target)),
      async healthy() {
        const rows = await rawAll<{ health: number }>(
          appContext().asyncDb,
          sql.raw(DATABASES.pg.upkeep.health)
        );
        return Number(rows[0]?.health) === 1;
      },
    },
  };

export async function runMigrations(
  postgres: (url: string) => PostgresStart = bunSqlStart
): Promise<AppDb> {
  try {
    logger.info('Running database migrations...');
    const target = databaseTarget(CONFIG.database.url);
    const asyncDb = await (STARTUP[target.kind] as DatabaseStartup<DatabaseTarget>).start(
      target,
      postgres
    );
    logger.info('Database migrations completed successfully');
    return asyncDb;
  } catch (error) {
    const message = extractErrorMessage(error);
    const cause = error instanceof Error && 'cause' in error ? error.cause : undefined;
    logger.error('Migration failed', { error: message, cause });
    throw error;
  }
}

export async function checkDatabaseHealth(): Promise<boolean> {
  try {
    return await STARTUP[ACTIVE_DIALECT].healthy();
  } catch (error) {
    logger.error('Database health check failed', { error });
    return false;
  }
}
