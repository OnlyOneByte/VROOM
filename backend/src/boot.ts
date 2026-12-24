import { hashStoredSessionIds } from './api/auth/session-id';
import { awaitsListedAdmin, ensureServerAdmin } from './api/signup/store';
import { appContext, createPostgresAppContext, useAppContext } from './app-context';
import type { AsyncPgDatabase } from './db/async-postgres';
import { databaseHealthy, migrateDatabase } from './db/boot';
import { bunSqlStart, type PostgresStart } from './db/connection';
import type { AppDb } from './db/handle';
import { syncBuiltInRoles } from './permissions/grants';
import { logger } from './utils/logger';

export interface SetupOptions {
  chooseFirstAdmin?: boolean;
}

export function openPostgresAppContext(db: AsyncPgDatabase): AppDb {
  const context = createPostgresAppContext(db);
  useAppContext(context);
  return context.asyncDb;
}

export function runMigrations(
  postgres: (url: string) => PostgresStart = bunSqlStart
): Promise<AppDb> {
  return migrateDatabase(postgres, openPostgresAppContext);
}

export function checkDatabaseHealth(): Promise<boolean> {
  return databaseHealthy(() => appContext().asyncDb);
}

export async function finishSetup(asyncDb: AppDb, setup: SetupOptions = {}): Promise<void> {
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

export async function bootDatabase(
  postgres: (url: string) => PostgresStart = bunSqlStart,
  setup: SetupOptions = {}
): Promise<void> {
  await finishSetup(await runMigrations(postgres), setup);
}
