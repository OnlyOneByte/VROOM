// Dev's session path: lucia.ts and validateAndRefreshSession from git at d8bc05521bf4f07bd47b14659084128a2522de07, with lucia@3.2.2 dist/core.js, date.js, crypto.js and @lucia-auth/adapter-drizzle@1.1.0 dist/drivers/{sqlite,postgresql}.js; see LICENSE-lucia.md.
import { AsyncLocalStorage } from 'node:async_hooks';
import { eq, lte, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { bigint, boolean, pgTable, text } from 'drizzle-orm/pg-core';
import type { Context } from 'hono';
import { setCookie } from 'hono/cookie';
import type { CookieOptions } from 'hono/utils/cookie';
import { CONFIG } from '../../../../config';
import type { AsyncPgDatabase } from '../../../../db/async-postgres';
import type { SqliteAppDatabase } from '../../../../db/async-sqlite';
import { aliasedColumns, decodeAliased, rawAll, sqlTrue } from '../../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../../db/dialect/active';
import type { AppHandle } from '../../../../db/handle';
import * as pg from '../../../../db/pg/schema';
import type { Expense, UserPreferences } from '../../../../db/schema';
import * as sqlite from '../../../../db/sqlite/schema';
import {
  builtInRoleId,
  isExpenseCars,
  type SnapshotCars,
  type SnapshotRow,
  snapshotUnion,
} from '../../../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../../../permissions/roles';
import { logger } from '../../../../utils/logger';
import { LAST_SEEN_STEP_SECONDS, markSessionSeen } from '../../session-details';
import { storedSessionId } from '../../session-id';

export interface DevSessionAttributes {
  createdAt?: number | null;
  lastSeenAt?: number | null;
  device?: string | null;
  network?: string | null;
  signInMethod?: string | null;
}

interface DatabaseSession {
  id: string;
  userId: string;
  expiresAt: Date;
  attributes: DevSessionAttributes;
}

interface DatabaseUser {
  id: string;
  attributes: Record<string, unknown>;
}

export interface DevSession {
  id: string;
  userId: string;
  fresh: boolean;
  expiresAt: Date;
  lastSeenAt: number | null;
}

export interface DevUser {
  id: string;
  email: string;
  displayName: string;
  pendingApprovalAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  disabled: boolean;
  demo: boolean;
}

export type DevValidation = { session: DevSession; user: DevUser } | { session: null; user: null };

type SessionAndUser = [session: DatabaseSession | null, user: DatabaseUser | null];
type SessionLookup = (storedId: string) => Promise<SessionAndUser>;
type SessionRenewal = (storedId: string, expiresAt: Date) => Promise<void>;

interface DevStorage {
  setSession(session: DatabaseSession): Promise<void>;
  deleteSession(sessionId: string): Promise<void>;
  deleteExpiredSessions(): Promise<void>;
}

type SessionDatabase =
  | { dialect: 'sqlite'; db: SqliteAppDatabase }
  | { dialect: 'pg'; db: AsyncPgDatabase };

const SESSION_EXPIRES_IN_MS = 30 * 24 * 60 * 60 * 1000;
const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

function isWithinExpirationDate(date: Date): boolean {
  return Date.now() < date.getTime();
}

function createDate(milliseconds: number): Date {
  return new Date(Date.now() + milliseconds);
}

function encodeBase32LowerCaseNoPadding(bytes: Uint8Array): string {
  let result = '';
  let buffer = 0;
  let bits = 0;
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += BASE32_ALPHABET[(buffer >> bits) & 31];
    }
  }
  if (bits > 0) result += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  return result;
}

export function devGenerateIdFromEntropySize(size: number): string {
  return encodeBase32LowerCaseNoPadding(crypto.getRandomValues(new Uint8Array(size)));
}

export const DEV_DEMO_SESSION_PREFIX = 'demo_';

export function devDemoSessionExpiresAt(sessionId: string): Date | null {
  if (!sessionId.startsWith(DEV_DEMO_SESSION_PREFIX)) return null;
  const issuedAt = Number(sessionId.slice(DEV_DEMO_SESSION_PREFIX.length).split('_')[0]);
  return new Date((Number.isFinite(issuedAt) ? issuedAt : 0) + CONFIG.demo.sessionDuration);
}

function cappedExpiry(sessionId: string, expiresAt: Date): Date {
  const demoExpiresAt = devDemoSessionExpiresAt(sessionId);
  return demoExpiresAt && demoExpiresAt < expiresAt ? demoExpiresAt : expiresAt;
}

const secondsNow = () => Math.floor(Date.now() / 1000);

const prefetchedSessions = new AsyncLocalStorage<Map<string, SessionAndUser>>();

export interface DevPrefetchedSession {
  storedId: string;
  lookup: SessionAndUser;
  grantRows: SnapshotRow[];
  preferences: UserPreferences | null;
  expense: Expense | null;
}

export function devWithPrefetchedSession<T>(prefetched: DevPrefetchedSession, run: () => T): T {
  return prefetchedSessions.run(new Map([[prefetched.storedId, prefetched.lookup]]), run);
}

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

function sqliteStorage(db: SqliteAppDatabase): DevStorage {
  return {
    async deleteSession(sessionId) {
      await db.delete(sqlite.sessions).where(eq(sqlite.sessions.id, sessionId));
    },
    async setSession(session) {
      await db
        .insert(sqlite.sessions)
        .values({
          id: session.id,
          userId: session.userId,
          expiresAt: Math.floor(session.expiresAt.getTime() / 1000),
          ...session.attributes,
        })
        .run();
    },
    async deleteExpiredSessions() {
      await db
        .delete(sqlite.sessions)
        .where(lte(sqlite.sessions.expiresAt, Math.floor(Date.now() / 1000)));
    },
  };
}

function postgresStorage(db: AsyncPgDatabase): DevStorage {
  return {
    async deleteSession(sessionId) {
      await db.delete(pgSessions).where(eq(pgSessions.id, sessionId));
    },
    async setSession(session) {
      await db.insert(pgSessions).values({
        id: session.id,
        userId: session.userId,
        expiresAt: session.expiresAt,
        ...session.attributes,
      });
    },
    async deleteExpiredSessions() {
      await db.delete(pgSessions).where(lte(pgSessions.expiresAt, new Date()));
    },
  };
}

function driverStorage(database: SessionDatabase): DevStorage {
  return database.dialect === 'pg' ? postgresStorage(database.db) : sqliteStorage(database.db);
}

class DevSessionAdapter {
  constructor(
    private readonly inner: DevStorage,
    private readonly lookup: SessionLookup,
    private readonly renew: SessionRenewal
  ) {}

  async getSessionAndUser(sessionId: string): Promise<SessionAndUser> {
    const stored = storedSessionId(sessionId);
    const demoExpiresAt = devDemoSessionExpiresAt(sessionId);
    if (demoExpiresAt && demoExpiresAt <= new Date()) {
      await this.inner.deleteSession(stored);
      return [null, null];
    }
    const prefetched = prefetchedSessions.getStore()?.get(stored);
    const [session, user] = prefetched ?? (await this.lookup(stored));
    return [session ? { ...session, id: sessionId } : null, user];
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
    if (devDemoSessionExpiresAt(sessionId)) return;
    await this.renew(storedSessionId(sessionId), expiresAt);
  }

  deleteSession(sessionId: string): Promise<void> {
    return this.inner.deleteSession(storedSessionId(sessionId));
  }

  deleteExpiredSessions(): Promise<void> {
    return this.inner.deleteExpiredSessions();
  }
}

function demoRoleExists(
  assignments: typeof sqlite.roleAssignments | typeof pg.roleAssignments,
  userId: SQLWrapper
): SQL<unknown> {
  return sql`exists (select 1 from ${assignments} where ${assignments.userId} = ${userId} and ${assignments.scopeId} is null and ${assignments.roleId} = ${builtInRoleId(DEMO_ROLE_KEY)})`;
}

function asDatabaseUser(user: Record<string, unknown>, demo: unknown): DatabaseUser {
  const { id, ...attributes } = user;
  return { id: String(id), attributes: { ...attributes, demo: Boolean(demo) } };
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

export async function devSessionWithGrants(
  db: AppHandle,
  sessionId: string,
  vehicleIds: SnapshotCars
): Promise<DevPrefetchedSession> {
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

function sessionAttributesOf(attributes: DevSessionAttributes): { lastSeenAt: number | null } {
  return { lastSeenAt: attributes.lastSeenAt ?? null };
}

function userAttributesOf(attributes: Record<string, unknown>): Omit<DevUser, 'id'> & {
  id: unknown;
} {
  return {
    id: attributes.id,
    email: attributes.email as string,
    displayName: attributes.displayName as string,
    pendingApprovalAt: attributes.pendingApprovalAt as Date | null,
    createdAt: attributes.createdAt as Date | null,
    updatedAt: attributes.updatedAt as Date | null,
    disabled: attributes.disabledAt != null,
    demo: attributes.demo === true,
  };
}

export class DevLucia {
  readonly sessionCookieName = 'auth_session';

  constructor(private readonly adapter: DevSessionAdapter) {}

  async validateSession(sessionId: string): Promise<DevValidation> {
    const [databaseSession, databaseUser] = await this.adapter.getSessionAndUser(sessionId);
    if (!databaseSession) {
      return { session: null, user: null };
    }
    if (!databaseUser) {
      await this.adapter.deleteSession(databaseSession.id);
      return { session: null, user: null };
    }
    if (!isWithinExpirationDate(databaseSession.expiresAt)) {
      await this.adapter.deleteSession(databaseSession.id);
      return { session: null, user: null };
    }
    const activePeriodExpirationDate = new Date(
      databaseSession.expiresAt.getTime() - SESSION_EXPIRES_IN_MS / 2
    );
    const session: DevSession = {
      ...sessionAttributesOf(databaseSession.attributes),
      id: databaseSession.id,
      userId: databaseSession.userId,
      fresh: false,
      expiresAt: databaseSession.expiresAt,
    };
    if (!isWithinExpirationDate(activePeriodExpirationDate)) {
      session.fresh = true;
      session.expiresAt = createDate(SESSION_EXPIRES_IN_MS);
      await this.adapter.updateSessionExpiration(databaseSession.id, session.expiresAt);
    }
    const user = {
      ...userAttributesOf(databaseUser.attributes),
      id: databaseUser.id,
    };
    return { user, session };
  }

  async createSession(
    userId: string,
    attributes: DevSessionAttributes,
    options?: { sessionId?: string }
  ): Promise<DevSession> {
    const sessionId = options?.sessionId ?? devGenerateIdFromEntropySize(25);
    const sessionExpiresAt = createDate(SESSION_EXPIRES_IN_MS);
    await this.adapter.setSession({
      id: sessionId,
      userId,
      expiresAt: sessionExpiresAt,
      attributes,
    });
    return {
      id: sessionId,
      userId,
      fresh: true,
      expiresAt: sessionExpiresAt,
      ...sessionAttributesOf(attributes),
    };
  }

  async invalidateSession(sessionId: string): Promise<void> {
    await this.adapter.deleteSession(sessionId);
  }

  async deleteExpiredSessions(): Promise<void> {
    await this.adapter.deleteExpiredSessions();
  }
}

export function devLuciaFor(db: SqliteAppDatabase | AsyncPgDatabase, dialect: 'sqlite' | 'pg') {
  const target = { dialect, db } as SessionDatabase;
  return new DevLucia(
    new DevSessionAdapter(driverStorage(target), sessionLookup(target), sessionRenewal(target))
  );
}

function sessionCookieOptions(): CookieOptions {
  return {
    path: '/',
    secure: CONFIG.env === 'production',
    httpOnly: true,
    maxAge: CONFIG.auth.cookieMaxAge,
    sameSite: 'Lax',
  };
}

export function devSetSessionCookie(
  c: Context,
  cookieName: string,
  session: Pick<DevSession, 'id' | 'expiresAt'>
): void {
  const demoExpiresAt = devDemoSessionExpiresAt(session.id);
  const expires =
    demoExpiresAt && demoExpiresAt < session.expiresAt ? demoExpiresAt : session.expiresAt;
  const options = { ...sessionCookieOptions(), expires };
  if (demoExpiresAt) {
    options.maxAge = Math.max(0, Math.floor((expires.getTime() - Date.now()) / 1000));
  }
  setCookie(c, cookieName, session.id, options);
}

export interface DevSessionRefreshResult {
  session: DevSession;
  user: DevUser;
  refreshed: boolean;
}

export async function devValidateAndRefreshSession(
  sessionId: string,
  lucia: DevLucia,
  c?: Context
): Promise<DevSessionRefreshResult | null> {
  const demoExpiresAt = devDemoSessionExpiresAt(sessionId);
  const { session, user } = await lucia.validateSession(sessionId);

  if (!session || !user) {
    return null;
  }

  if (user.disabled) {
    await lucia.invalidateSession(sessionId);
    return null;
  }

  const renewalMarkedSeen = session.fresh && !demoExpiresAt;
  const seenLongAgo =
    (session.lastSeenAt ?? 0) < Math.floor(Date.now() / 1000) - LAST_SEEN_STEP_SECONDS;
  if (seenLongAgo && !renewalMarkedSeen) {
    await markSessionSeen(sessionId);
  }

  if (demoExpiresAt) {
    return {
      session: { ...session, expiresAt: demoExpiresAt, fresh: false },
      user,
      refreshed: false,
    };
  }

  if (!session.fresh) {
    return {
      session,
      user,
      refreshed: false,
    };
  }

  if (c) devSetSessionCookie(c, lucia.sessionCookieName, session);

  logger.info('Session cookie re-issued for an extended session', {
    userId: user.id,
    expiresAt: session.expiresAt.toISOString(),
  });

  return {
    session,
    user,
    refreshed: true,
  };
}
