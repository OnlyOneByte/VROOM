import { sql } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { hashStoredSessionIds } from '../api/auth/session-id';
import { awaitsListedAdmin, ensureServerAdmin } from '../api/signup/store';
import { CONFIG } from '../config';
import { syncBuiltInRoles } from '../permissions/grants';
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

export interface SetupOptions {
  chooseFirstAdmin?: boolean;
}

async function finishSetup(asyncDb: AppDb, setup: SetupOptions): Promise<void> {
  const rehashed = await hashStoredSessionIds(asyncDb);
  if (rehashed > 0) logger.info(`Secured ${rehashed} stored sign-in session(s)`);
  await syncBuiltInRoles(asyncDb);
  if (setup.chooseFirstAdmin === false) return;
  const admin = await asyncDb.transaction((tx) => ensureServerAdmin(tx));
  if (admin) logger.info('Made the oldest eligible account the server admin', { userId: admin });
  else if (await asyncDb.transaction((tx) => awaitsListedAdmin(tx))) {
    logger.warn(
      'This server has no admin yet: a listed ADMIN_EMAILS account becomes admin when it signs in, and private network targets stay off until then'
    );
  }
}

export async function startPostgres(
  start: PostgresStart,
  where: string,
  setup: SetupOptions = {}
): Promise<void> {
  let connection: PgConnection | PgConnection[];
  try {
    await start.migrate();
    connection = await start.connect();
  } catch (error) {
    throw new Error(
      `Could not connect to ${where}: ${driverReason(error)}. Check DATABASE_URL and that the database server is running and reachable.`
    );
  }
  const { createPostgresAppContext, useAppContext } = await import('../app-context');
  const context = createPostgresAppContext(openAsyncPostgres(connection).db);
  useAppContext(context);
  await refreshPlannerStats(context.asyncDb).catch((error: unknown) => {
    logger.warn('Could not refresh database statistics after the migrations', { error });
  });
  await finishSetup(context.asyncDb, setup);
}

interface DatabaseStartup<Target extends DatabaseTarget> {
  start(
    target: Target,
    postgres: (url: string) => PostgresStart,
    setup: SetupOptions
  ): Promise<void>;
  healthy(): Promise<boolean>;
}

const STARTUP: { [Name in DialectName]: DatabaseStartup<Extract<DatabaseTarget, { kind: Name }>> } =
  {
    sqlite: {
      async start(_target, _postgres, setup) {
        const db = getDb();
        migrate(db, { migrationsFolder: './drizzle' });
        foldUserEmailCase(db);
        await finishSetup(openAsyncDatabase(db.$client).db, setup);
      },
      async healthy() {
        const result = upkeep('health') as { health: number } | null;
        return result?.health === 1;
      },
    },
    pg: {
      start: (target, postgres, setup) =>
        startPostgres(postgres(target.url), describeDatabase(target), setup),
      async healthy() {
        const { appContext } = await import('../app-context');
        const rows = await rawAll<{ health: number }>(
          appContext().asyncDb,
          sql.raw(DATABASES.pg.upkeep.health)
        );
        return Number(rows[0]?.health) === 1;
      },
    },
  };

export async function runMigrations(
  postgres: (url: string) => PostgresStart = bunSqlStart,
  setup: SetupOptions = {}
): Promise<void> {
  try {
    logger.info('Running database migrations...');
    const target = databaseTarget(CONFIG.database.url);
    await (STARTUP[target.kind] as DatabaseStartup<DatabaseTarget>).start(target, postgres, setup);
    logger.info('Database migrations completed successfully');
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
