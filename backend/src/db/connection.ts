import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { eq } from 'drizzle-orm';
import { drizzle as bunSqlDrizzle } from 'drizzle-orm/bun-sql';
import { migrate as migratePostgres } from 'drizzle-orm/bun-sql/migrator';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { CONFIG } from '../config';
import { extractErrorMessage } from '../utils/error-handling';
import { logger } from '../utils/logger';
import { bunSqlConnection, type PgConnection } from './async-postgres';
import { openAsyncDatabase } from './async-sqlite';
import type { UPKEEP_QUERIES } from './dialect';
import { ACTIVE_DIALECT } from './dialect/active';
import { DATABASES, databaseTarget } from './dialect/registry';
import * as schema from './sqlite/schema';

export { type DatabaseTarget, databaseTarget, describeDatabase } from './dialect/registry';

const POSTGRES_CONNECT_TIMEOUT_SECONDS = 10;

const MAX_CAUSE_DEPTH = 10;

function openDatabase(url: string) {
  if (ACTIVE_DIALECT !== 'sqlite') {
    throw new Error(
      'This server runs on Postgres, so the SQLite handle is not available; use appContext().asyncDb.'
    );
  }
  const target = databaseTarget(url);
  if (target.kind !== 'sqlite') throw new Error('DATABASE_URL does not name a SQLite file');
  const dbDir = dirname(target.path);
  if (!existsSync(dbDir)) {
    mkdirSync(dbDir, { recursive: true });
  }

  const sqlite = new Database(target.path);

  sqlite.run('PRAGMA journal_mode = WAL');
  sqlite.run('PRAGMA synchronous = NORMAL');
  sqlite.run(`PRAGMA cache_size = ${CONFIG.database.cacheSize}`);
  sqlite.run('PRAGMA foreign_keys = ON');
  sqlite.run('PRAGMA temp_store = MEMORY');
  sqlite.run(`PRAGMA busy_timeout = ${CONFIG.database.queryTimeout}`);

  sqlite.run(`PRAGMA wal_autocheckpoint = ${CONFIG.database.walCheckpointPages}`);

  return drizzle(sqlite, { schema });
}

export type AppDatabase = ReturnType<typeof openDatabase>;

let opened: AppDatabase | null = null;

export function getDb(): AppDatabase {
  opened ??= openDatabase(CONFIG.database.url);
  return opened;
}

export function foldUserEmailCase(database: AppDatabase): void {
  const folded = database.transaction((tx) => {
    const rows = tx
      .select({ id: schema.users.id, email: schema.users.email })
      .from(schema.users)
      .orderBy(schema.users.id)
      .all();
    const idsByFoldedEmail = new Map<string, string[]>();
    for (const { id, email } of rows) {
      const key = email.toLowerCase();
      idsByFoldedEmail.set(key, [...(idsByFoldedEmail.get(key) ?? []), id]);
    }
    const clashes = [...idsByFoldedEmail.values()].filter((ids) => ids.length > 1);
    if (clashes.length > 0) {
      throw new Error(
        `Startup stopped: some accounts have emails that differ only by letter case. No email was changed; migrations that already ran stay applied. In each group of user ids below, change users.email for all but one id (or remove those accounts), then restart. See docs/conventions/DatabaseMigrations.md § Production for running SQL against the database: ${clashes.map((ids) => ids.join(', ')).join('; ')}`
      );
    }

    const unfolded = rows.filter(({ email }) => email !== email.toLowerCase());
    for (const { id, email } of unfolded) {
      tx.update(schema.users)
        .set({ email: email.toLowerCase() })
        .where(eq(schema.users.id, id))
        .run();
    }
    return unfolded.length;
  });
  if (folded > 0) logger.info(`Lowercased ${folded} user email(s)`);
}

export interface PostgresStart {
  migrate(): Promise<void>;
  connect(): Promise<PgConnection | PgConnection[]>;
}

export function bunSqlStart(url: string, poolSize = CONFIG.database.poolSize): PostgresStart {
  const client = new Bun.SQL(url, {
    max: poolSize,
    connectionTimeout: POSTGRES_CONNECT_TIMEOUT_SECONDS,
  });
  const reserveOne = async () => {
    const reserved = await client.reserve();
    await reserved.unsafe(`SET statement_timeout = ${CONFIG.database.queryTimeout}`);
    return bunSqlConnection(reserved);
  };
  return {
    migrate: () => migratePostgres(bunSqlDrizzle({ client }), { migrationsFolder: './drizzle-pg' }),
    connect: () => Promise.all(Array.from({ length: poolSize }, reserveOne)),
  };
}

export function driverReason(error: unknown): string {
  let root = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth++) {
    if (!(root instanceof Error && root.cause instanceof Error)) break;
    root = root.cause;
  }
  const code = (root as { code?: unknown }).code;
  const message = extractErrorMessage(root);
  return typeof code === 'string' && !message.includes(code) ? `${message} (${code})` : message;
}

export function upkeep(kind: keyof typeof UPKEEP_QUERIES): unknown {
  return openAsyncDatabase(getDb().$client).upkeep(kind);
}

export function walCheckpoints(): boolean {
  return DATABASES[ACTIVE_DIALECT].capabilities.walCheckpoint;
}

function checkpointPossible(): boolean {
  return walCheckpoints() && !getDb().$client.inTransaction;
}

export function checkpointWAL(): void {
  try {
    if (!checkpointPossible()) return;
    const result = upkeep('checkpoint') as {
      busy: number;
      log: number;
      checkpointed: number;
    } | null;

    if (result && result.checkpointed > 0) {
      logger.info(
        `WAL checkpoint completed: ${result.checkpointed} pages written, ${result.log} pages in WAL`
      );
    }
  } catch (error) {
    logger.error('WAL checkpoint failed', { error });
  }
}

export function forceCheckpointWAL(): void {
  try {
    if (!checkpointPossible()) return;
    const result = upkeep('forceCheckpoint') as {
      busy: number;
      log: number;
      checkpointed: number;
    } | null;

    if (result && result.checkpointed > 0) {
      logger.info(`Forced WAL checkpoint completed: ${result.checkpointed} pages written`);
    }
  } catch (error) {
    logger.error('Forced WAL checkpoint failed', { error });
  }
}

export function startWalCheckpoints(intervalMs: number): (() => void) | null {
  if (!CONFIG.database.appCheckpoints || !walCheckpoints()) return null;
  forceCheckpointWAL();
  const timer = setInterval(checkpointWAL, intervalMs);
  return () => {
    clearInterval(timer);
    forceCheckpointWAL();
  };
}
