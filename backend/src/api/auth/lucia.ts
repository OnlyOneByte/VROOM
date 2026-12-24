import { AsyncLocalStorage } from 'node:async_hooks';
import { DrizzlePostgreSQLAdapter, DrizzleSQLiteAdapter } from '@lucia-auth/adapter-drizzle';
import { eq, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { bigint, boolean, pgTable, text } from 'drizzle-orm/pg-core';
import { type Adapter, type DatabaseSession, type DatabaseUser, Lucia, TimeSpan } from 'lucia';
import { CONFIG } from '../../config';
import type { AsyncPgDatabase } from '../../db/async-postgres';
import type { SqliteAppDatabase } from '../../db/async-sqlite';
import { aliasedColumns, decodeAliased, rawAll, sqlTrue } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import type { AppHandle } from '../../db/handle';
import * as pg from '../../db/pg/schema';
import type { Expense, User, UserPreferences } from '../../db/schema';
import * as sqlite from '../../db/sqlite/schema';
import {
  builtInRoleId,
  isExpenseCars,
  type SnapshotCars,
  type SnapshotRow,
  snapshotUnion,
} from '../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../permissions/roles';
import { storedSessionId } from './session-id';
import { demoSessionExpiresAt } from './utils';

function cappedExpiry(sessionId: string, expiresAt: Date): Date {
  const demoExpiresAt = demoSessionExpiresAt(sessionId);
  return demoExpiresAt && demoExpiresAt < expiresAt ? demoExpiresAt : expiresAt;
}

type SessionAndUser = [session: DatabaseSession | null, user: DatabaseUser | null];
type SessionLookup = (storedId: string) => Promise<SessionAndUser>;
type SessionRenewal = (storedId: string, expiresAt: Date) => Promise<void>;

const secondsNow = () => Math.floor(Date.now() / 1000);

const prefetchedSessions = new AsyncLocalStorage<Map<string, SessionAndUser>>();

export interface PrefetchedSession {
  storedId: string;
  lookup: SessionAndUser;
  grantRows: SnapshotRow[];
  preferences: UserPreferences | null;
  expense: Expense | null;
}

export function withPrefetchedSession<T>(prefetched: PrefetchedSession, run: () => T): T {
  return prefetchedSessions.run(new Map([[prefetched.storedId, prefetched.lookup]]), run);
}

class SessionAdapter implements Adapter {
  constructor(
    private readonly inner: Adapter,
    private readonly lookup: SessionLookup,
    private readonly renew: SessionRenewal
  ) {}

  async getSessionAndUser(
    sessionId: string
  ): Promise<[session: DatabaseSession | null, user: DatabaseUser | null]> {
    const stored = storedSessionId(sessionId);
    const demoExpiresAt = demoSessionExpiresAt(sessionId);
    if (demoExpiresAt && demoExpiresAt <= new Date()) {
      await this.inner.deleteSession(stored);
      return [null, null];
    }
    const prefetched = prefetchedSessions.getStore()?.get(stored);
    const [session, user] = prefetched ?? (await this.lookup(stored));
    return [session ? { ...session, id: sessionId } : null, user];
  }

  getUserSessions(userId: string): Promise<DatabaseSession[]> {
    return this.inner.getUserSessions(userId);
  }

  async setSession(session: DatabaseSession): Promise<void> {
    try {
      await this.inner.setSession({
        ...session,
        id: storedSessionId(session.id),
        expiresAt: cappedExpiry(session.id, session.expiresAt),
      });
    } catch {
      throw new Error('Could not save the sign-in session');
    }
  }

  async updateSessionExpiration(sessionId: string, expiresAt: Date): Promise<void> {
    if (demoSessionExpiresAt(sessionId)) return;
    await this.renew(storedSessionId(sessionId), expiresAt);
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.inner.deleteSession(storedSessionId(sessionId));
  }

  deleteUserSessions(userId: string): Promise<void> {
    return this.inner.deleteUserSessions(userId);
  }

  deleteExpiredSessions(): Promise<void> {
    return this.inner.deleteExpiredSessions();
  }
}

type SessionDatabase =
  | { dialect: 'sqlite'; db: SqliteAppDatabase }
  | { dialect: 'pg'; db: AsyncPgDatabase };

const pgSessions = pgTable('sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull(),
  expiresAt: pg.epochSeconds('expires_at').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }),
  lastSeenAt: bigint('last_seen_at', { mode: 'number' }),
  device: text('device'),
  network: text('network'),
  signInMethod: text('sign_in_method'),
  installedApp: boolean('installed_app').notNull().default(false),
});

function driverAdapter(database: SessionDatabase): Adapter {
  if (database.dialect === 'pg') {
    return new DrizzlePostgreSQLAdapter(database.db, pgSessions, pg.users as never);
  }
  return new DrizzleSQLiteAdapter(database.db, sqlite.sessions, sqlite.users);
}

function demoRoleExists(
  assignments: typeof sqlite.roleAssignments | typeof pg.roleAssignments,
  userId: SQLWrapper
): SQL<unknown> {
  return sql`exists (select 1 from ${assignments} where ${assignments.userId} = ${userId} and ${assignments.scopeId} is null and ${assignments.roleId} = ${builtInRoleId(DEMO_ROLE_KEY)})`;
}

function asDatabaseUser(user: Record<string, unknown>, demo: unknown): DatabaseUser {
  const { id, ...attributes } = user;
  const withDemo = { ...attributes, demo: Boolean(demo) } as unknown as DatabaseUserAttributes;
  return { id: String(id), attributes: withDemo };
}

function sessionRenewal(database: SessionDatabase): SessionRenewal {
  if (database.dialect === 'pg') {
    return async (storedId, expiresAt) => {
      await database.db
        .update(pgSessions)
        .set({ expiresAt, lastSeenAt: secondsNow() })
        .where(eq(pgSessions.id, storedId));
    };
  }
  return async (storedId, expiresAt) => {
    await database.db
      .update(sqlite.sessions)
      .set({ expiresAt: Math.floor(expiresAt.getTime() / 1000), lastSeenAt: secondsNow() })
      .where(eq(sqlite.sessions.id, storedId));
  };
}

function sessionLookup(database: SessionDatabase): SessionLookup {
  if (database.dialect === 'pg') {
    return async (storedId) => {
      const rows = await database.db
        .select({
          session: pgSessions,
          user: pg.users,
          demo: demoRoleExists(pg.roleAssignments, pg.users.id),
        })
        .from(pgSessions)
        .innerJoin(pg.users, eq(pgSessions.userId, pg.users.id))
        .where(eq(pgSessions.id, storedId));
      const row = rows.length === 1 ? rows[0] : undefined;
      if (!row) return [null, null];
      const { id, userId, expiresAt, ...attributes } = row.session;
      return [{ id, userId, expiresAt, attributes }, asDatabaseUser(row.user, row.demo)];
    };
  }
  return async (storedId) => {
    const rows = await database.db
      .select({
        session: sqlite.sessions,
        user: sqlite.users,
        demo: demoRoleExists(sqlite.roleAssignments, sqlite.users.id),
      })
      .from(sqlite.sessions)
      .innerJoin(sqlite.users, eq(sqlite.sessions.userId, sqlite.users.id))
      .where(eq(sqlite.sessions.id, storedId));
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row) return [null, null];
    const { id, userId, expiresAt, ...attributes } = row.session;
    const session = { id, userId, expiresAt: new Date(expiresAt * 1000), attributes };
    return [session, asDatabaseUser(row.user, row.demo)];
  };
}

function sessionFromRow(dialect: 'sqlite' | 'pg', row: Record<string, unknown>): SessionAndUser {
  const pgMode = dialect === 'pg';
  const stored = decodeAliased<Record<string, unknown>>(
    pgMode ? pgSessions : sqlite.sessions,
    row,
    's'
  );
  const user = decodeAliased<Record<string, unknown>>(pgMode ? pg.users : sqlite.users, row, 'u');
  const { id, userId, expiresAt, ...attributes } = stored;
  const session = {
    id: String(id),
    userId: String(userId),
    expiresAt: pgMode ? (expiresAt as Date) : new Date(Number(expiresAt) * 1000),
    attributes,
  };
  return [session, asDatabaseUser(user, row.demo_role)];
}

export async function sessionWithGrants(
  db: AppHandle,
  sessionId: string,
  vehicleIds: SnapshotCars
): Promise<PrefetchedSession> {
  const storedId = storedSessionId(sessionId);
  const pgMode = ACTIVE_DIALECT === 'pg';
  const sessions = pgMode ? pgSessions : sqlite.sessions;
  const users = pgMode ? pg.users : sqlite.users;
  const assignments = pgMode ? pg.roleAssignments : sqlite.roleAssignments;
  const prefs = pgMode ? pg.userPreferences : sqlite.userPreferences;
  const expenseTable = pgMode ? pg.expenses : sqlite.expenses;
  const expenseId = isExpenseCars(vehicleIds) ? vehicleIds.expenseId : null;
  const expenseCells = expenseId ? sql`, ${aliasedColumns(expenseTable, 'x')}` : sql``;
  const expenseJoin = expenseId
    ? sql` left join ${expenseTable} on ${eq(expenseTable.id, expenseId)}`
    : sql``;
  const userRef = sql`(select ${sessions.userId} from ${sessions} where ${eq(sessions.id, storedId)})`;
  const rows = await rawAll<Record<string, unknown>>(
    db,
    sql`select ${aliasedColumns(sessions, 's')}, ${aliasedColumns(users, 'u')}, ${aliasedColumns(prefs, 'p')}${expenseCells}, ${demoRoleExists(assignments, users.id)} as demo_role, snap.* from ${sessions} inner join ${users} on ${eq(sessions.userId, users.id)} left join ${prefs} on ${eq(prefs.userId, users.id)}${expenseJoin} left join (${snapshotUnion(userRef, vehicleIds)}) snap on ${sqlTrue()} where ${eq(sessions.id, storedId)} order by snap.k, snap.a, snap.b, snap.c`
  );
  const first = rows[0];
  return {
    storedId,
    lookup: first ? sessionFromRow(ACTIVE_DIALECT, first) : [null, null],
    grantRows: rows.filter((row) => row.k != null) as unknown as SnapshotRow[],
    preferences: first?.p0 == null ? null : decodeAliased<UserPreferences>(prefs, first, 'p'),
    expense: first?.x0 == null ? null : decodeAliased<Expense>(expenseTable, first, 'x'),
  };
}

export function createLucia(db: SqliteAppDatabase): ReturnType<typeof luciaFor>;
export function createLucia(db: AsyncPgDatabase, dialect: 'pg'): ReturnType<typeof luciaFor>;
export function createLucia(
  db: SqliteAppDatabase | AsyncPgDatabase,
  dialect: 'sqlite' | 'pg' = 'sqlite'
) {
  const target = { dialect, db } as SessionDatabase;
  return luciaFor(target);
}

function luciaFor(target: SessionDatabase) {
  const renew = sessionRenewal(target);
  return new Lucia(new SessionAdapter(driverAdapter(target), sessionLookup(target), renew), {
    sessionCookie: {
      attributes: {
        secure: CONFIG.env === 'production',
        sameSite: 'lax',
      },
    },
    sessionExpiresIn: new TimeSpan(30, 'd'),
    getSessionAttributes: (attributes) => ({ lastSeenAt: attributes.lastSeenAt ?? null }),
    getUserAttributes: (attributes) => {
      return {
        id: attributes.id,
        email: attributes.email,
        displayName: attributes.displayName,
        pendingApprovalAt: attributes.pendingApprovalAt,
        createdAt: attributes.createdAt,
        updatedAt: attributes.updatedAt,
        disabled: attributes.disabledAt != null,
        demo: attributes.demo === true,
      };
    },
  });
}

declare module 'lucia' {
  interface Register {
    Lucia: ReturnType<typeof luciaFor>;
    DatabaseUserAttributes: DatabaseUserAttributes;
    DatabaseSessionAttributes: DatabaseSessionAttributes;
  }

  interface Session {
    lastSeenAt: number | null;
  }

  interface User {
    id: string;
    email: string;
    displayName: string;
    pendingApprovalAt: Date | null;
    createdAt: Date | null;
    updatedAt: Date | null;
    disabled: boolean;
    demo: boolean;
  }
}

interface DatabaseSessionAttributes {
  createdAt?: number | null;
  lastSeenAt?: number | null;
  device?: string | null;
  network?: string | null;
  signInMethod?: string | null;
}

interface DatabaseUserAttributes {
  id: string;
  email: string;
  displayName: string;
  pendingApprovalAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  disabledAt?: Date | number | null;
  demo?: boolean;
}

export type AuthUser = Omit<
  User,
  'disabledAt' | 'timeZone' | 'deletionRequestedAt' | 'deletionDueAt'
>;
