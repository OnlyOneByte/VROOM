import { type DialectSql, pgSql, sqliteSql } from './sql';

export type DbErrorKind = 'unique' | 'foreign_key' | 'not_null';

export type DatabaseTarget = { kind: 'sqlite'; path: string } | { kind: 'pg'; url: string };

export interface UpkeepQueries {
  health: string;
  checkpoint?: string;
  forceCheckpoint?: string;
}

export interface DatabaseCapabilities {
  insertionOrder: 'rowid' | 'id';
  walCheckpoint: boolean;
  oneStatement: boolean;
  rowLocks: boolean;
  opensAtStartup: boolean;
}

export interface DatabaseDescriptor<Target extends DatabaseTarget = DatabaseTarget> {
  label: string;
  description: string;
  urlHint: string;
  schemes: readonly string[];
  target(url: string, scheme: string | undefined): Target | null;
  describe(target: Target): string;
  sql: DialectSql;
  upkeep: UpkeepQueries;
  errorCodes: Record<string, DbErrorKind>;
  capabilities: DatabaseCapabilities;
}

export const POSTGRES_URL = /^postgres(ql)?:\/\//i;

const sqlite = {
  label: 'SQLite',
  description: 'A single database file on the server. The default.',
  urlHint: 'a SQLite file path (or sqlite:<path>)',
  schemes: ['sqlite'],
  target: (url, scheme) => {
    if (scheme === undefined) return { kind: 'sqlite', path: url };
    if (scheme === 'sqlite') return { kind: 'sqlite', path: url.replace(/^sqlite:(\/\/)?/i, '') };
    return null;
  },
  describe: (target) => `SQLite at ${target.path}`,
  sql: sqliteSql,
  upkeep: {
    health: 'SELECT 1 as health',
    checkpoint: 'PRAGMA wal_checkpoint(TRUNCATE)',
    forceCheckpoint: 'PRAGMA wal_checkpoint(RESTART)',
  },
  errorCodes: {
    SQLITE_CONSTRAINT_UNIQUE: 'unique',
    SQLITE_CONSTRAINT_PRIMARYKEY: 'unique',
    SQLITE_CONSTRAINT_FOREIGNKEY: 'foreign_key',
    SQLITE_CONSTRAINT_NOTNULL: 'not_null',
  },
  capabilities: {
    insertionOrder: 'rowid',
    walCheckpoint: true,
    oneStatement: false,
    rowLocks: false,
    opensAtStartup: false,
  },
} as const satisfies DatabaseDescriptor<Extract<DatabaseTarget, { kind: 'sqlite' }>>;

const pg = {
  label: 'Postgres',
  description: 'A Postgres server named by a postgres:// URL.',
  urlHint: 'postgres://user:password@host:5432/database',
  schemes: ['postgres', 'postgresql'],
  target: (url) => (POSTGRES_URL.test(url) ? { kind: 'pg', url } : null),
  describe: (target) => {
    try {
      const { hostname, port, pathname } = new URL(target.url);
      return `Postgres at ${hostname}:${port || '5432'}${pathname}`;
    } catch {
      return 'Postgres';
    }
  },
  sql: pgSql,
  upkeep: { health: 'SELECT 1 as health' },
  errorCodes: { '23505': 'unique', '23503': 'foreign_key', '23502': 'not_null' },
  capabilities: {
    insertionOrder: 'id',
    walCheckpoint: false,
    oneStatement: true,
    rowLocks: true,
    opensAtStartup: true,
  },
} as const satisfies DatabaseDescriptor<Extract<DatabaseTarget, { kind: 'pg' }>>;

export const DATABASES = { sqlite, pg };

export type DialectName = keyof typeof DATABASES;

export const DEFAULT_DIALECT: DialectName = 'sqlite';

const DESCRIPTORS: DatabaseDescriptor[] = Object.values(DATABASES);

const SCHEME = /^([a-z][a-z0-9+.-]+):/i;

function schemeOf(url: string): string | undefined {
  return SCHEME.exec(url)?.[1]?.toLowerCase();
}

function targetOf(url: string): DatabaseTarget | null {
  const scheme = schemeOf(url);
  for (const descriptor of DESCRIPTORS) {
    const target = descriptor.target(url, scheme);
    if (target) return target;
  }
  return null;
}

export function dialectFromUrl(url: string | undefined): DialectName {
  return targetOf((url ?? '').trim())?.kind ?? DEFAULT_DIALECT;
}

export function databaseTarget(raw: string): DatabaseTarget {
  const url = raw.trim();
  const target = targetOf(url);
  if (target) return target;
  const scheme = schemeOf(url) ?? '';
  const known = DESCRIPTORS.some((descriptor) => descriptor.schemes.includes(scheme));
  const unsupported = known
    ? `DATABASE_URL starts with "${scheme}:" but not "${scheme}://".`
    : `DATABASE_URL uses the unsupported scheme "${scheme}:".`;
  const hints = DESCRIPTORS.map((descriptor) => descriptor.urlHint).join(', or ');
  throw new Error(`${unsupported} Use ${hints}.`);
}

export function describeDatabase(target: DatabaseTarget): string {
  return (DATABASES[target.kind] as DatabaseDescriptor).describe(target);
}
