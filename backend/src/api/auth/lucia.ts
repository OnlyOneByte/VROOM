import { DrizzlePostgreSQLAdapter, DrizzleSQLiteAdapter } from '@lucia-auth/adapter-drizzle';
import { eq, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { bigint, boolean, pgTable, text } from 'drizzle-orm/pg-core';
import { type Adapter, type DatabaseSession, type DatabaseUser, Lucia, TimeSpan } from 'lucia';
import { CONFIG } from '../../config';
import type { AsyncPgDatabase } from '../../db/async-postgres';
import type { SqliteAppDatabase } from '../../db/async-sqlite';
import * as pg from '../../db/pg/schema';
import type { User } from '../../db/schema';
import * as sqlite from '../../db/sqlite/schema';
import { builtInRoleId } from '../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../permissions/roles';
import { storedSessionId } from './session-id';
import { demoSessionExpiresAt } from './utils';

function cappedExpiry(sessionId: string, expiresAt: Date): Date {
  const demoExpiresAt = demoSessionExpiresAt(sessionId);
  return demoExpiresAt && demoExpiresAt < expiresAt ? demoExpiresAt : expiresAt;
}

type SessionLookup = (
  storedId: string
) => Promise<[session: DatabaseSession | null, user: DatabaseUser | null]>;

class SessionAdapter implements Adapter {
  constructor(
    private readonly inner: Adapter,
    private readonly lookup: SessionLookup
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
    const [session, user] = await this.lookup(stored);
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
    await this.inner.updateSessionExpiration(storedSessionId(sessionId), expiresAt);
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
  return new Lucia(new SessionAdapter(driverAdapter(target), sessionLookup(target)), {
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

export type AuthUser = Omit<User, 'disabledAt' | 'timeZone'>;
