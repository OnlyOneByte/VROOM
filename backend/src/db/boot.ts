import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { CONFIG } from '../config';
import { extractErrorMessage } from '../utils/error-handling';
import { logger } from '../utils/logger';
import { type AsyncPgDatabase, openAsyncPostgres, type PgConnection } from './async-postgres';
import { openAsyncDatabase } from './async-sqlite';
import {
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

export type OpenPostgres = (db: AsyncPgDatabase) => AppDb;

export async function startPostgres(
  start: PostgresStart,
  where: string,
  open: OpenPostgres
): Promise<AppDb> {
  let connection: PgConnection | PgConnection[];
  try {
    await start.migrate();
    connection = await start.connect();
  } catch (error) {
    throw new Error(
      `Could not connect to ${where}: ${driverReason(error)}. Check DATABASE_URL and that the database server is running and reachable.`
    );
  }
  const asyncDb = open(openAsyncPostgres(connection).db);
  await refreshPlannerStats(asyncDb).catch((error: unknown) => {
    logger.warn('Could not refresh database statistics after the migrations', { error });
  });
  return asyncDb;
}

interface DatabaseStartup<Target extends DatabaseTarget> {
  start(
    target: Target,
    postgres: (url: string) => PostgresStart,
    open: OpenPostgres
  ): Promise<AppDb>;
  healthy(appDb: () => AppDb): Promise<boolean>;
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
      start: (target, postgres, open) =>
        startPostgres(postgres(target.url), describeDatabase(target), open),
      async healthy(appDb) {
        const rows = await rawAll<{ health: number }>(appDb(), sql.raw(DATABASES.pg.upkeep.health));
        return Number(rows[0]?.health) === 1;
      },
    },
  };

export async function migrateDatabase(
  postgres: (url: string) => PostgresStart,
  open: OpenPostgres
): Promise<AppDb> {
  try {
    logger.info('Running database migrations...');
    const target = databaseTarget(CONFIG.database.url);
    const asyncDb = await (STARTUP[target.kind] as DatabaseStartup<DatabaseTarget>).start(
      target,
      postgres,
      open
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

export async function databaseHealthy(appDb: () => AppDb): Promise<boolean> {
  try {
    return await STARTUP[ACTIVE_DIALECT].healthy(appDb);
  } catch (error) {
    logger.error('Database health check failed', { error });
    return false;
  }
}
