import { AsyncLocalStorage } from 'node:async_hooks';
import { encodeBase32LowerCaseNoPadding } from '@oslojs/encoding';
import { eq, lte, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { CONFIG } from '../../config';
import { decodeAliased } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import { roleAssignments, sessions, users } from '../../db/schema';
import { builtInRoleId, DEMO_ROLE_KEY } from '../../permissions/roles';
import { demoSessionExpiresAt } from './demo-session-id';
import { storedSessionId } from './session-id';
import type {
  AuthSession,
  SessionUser,
  SessionValidationResult,
  SessionValidator,
  StoredSessionDetails,
} from './session-types';

export const SESSION_COOKIE_NAME = 'auth_session';

const SESSION_TOKEN_BYTES = 25;
const SESSION_LIFETIME_MS = CONFIG.auth.sessionDuration;
const noSession = (): SessionValidationResult => ({ session: null, user: null });

export function generateSessionToken(): string {
  return encodeBase32LowerCaseNoPadding(
    crypto.getRandomValues(new Uint8Array(SESSION_TOKEN_BYTES))
  );
}

interface StoredSession {
  id: string;
  userId: string;
  expiresAt: Date;
  attributes: Record<string, unknown>;
}

interface StoredUser {
  id: string;
  attributes: Record<string, unknown>;
}

export type SessionLookup = [session: StoredSession | null, user: StoredUser | null];

const prefetchedSessions = new AsyncLocalStorage<Map<string, SessionLookup>>();

export function withPrefetchedSession<T>(
  prefetched: { storedId: string; lookup: SessionLookup },
  run: () => T
): T {
  return prefetchedSessions.run(new Map([[prefetched.storedId, prefetched.lookup]]), run);
}

export function demoRoleExists(userId: SQLWrapper): SQL<unknown> {
  return sql`exists (select 1 from ${roleAssignments} where ${roleAssignments.userId} = ${userId} and ${roleAssignments.scopeId} is null and ${roleAssignments.roleId} = ${builtInRoleId(DEMO_ROLE_KEY)})`;
}

const secondsOf = (ms: number) => Math.floor(ms / 1000);
const isStillBefore = (deadline: number) => Date.now() < deadline;

function storedSessionOf(row: Record<string, unknown>): StoredSession {
  const { id, userId, expiresAt, ...attributes } = row;
  return {
    id: String(id),
    userId: String(userId),
    expiresAt: new Date(Number(expiresAt) * 1000),
    attributes,
  };
}

function storedUserOf(user: Record<string, unknown>, demo: unknown): StoredUser {
  const { id, ...attributes } = user;
  return { id: String(id), attributes: { ...attributes, demo: Boolean(demo) } };
}

function sessionUserOf(user: StoredUser): SessionUser {
  const { attributes } = user;
  return {
    id: user.id,
    email: attributes.email as string,
    displayName: attributes.displayName as string,
    pendingApprovalAt: attributes.pendingApprovalAt as Date | null,
    createdAt: attributes.createdAt as Date | null,
    updatedAt: attributes.updatedAt as Date | null,
    disabled: attributes.disabledAt != null,
    demo: attributes.demo === true,
  };
}

export function lookupFromRow(row: Record<string, unknown>): SessionLookup {
  const stored = decodeAliased<Record<string, unknown>>(sessions, row, 's');
  const user = decodeAliased<Record<string, unknown>>(users, row, 'u');
  return [storedSessionOf(stored), storedUserOf(user, row.demo_role)];
}

function cappedExpiry(token: string, expiresAt: Date): Date {
  const demoExpiresAt = demoSessionExpiresAt(token);
  return demoExpiresAt && demoExpiresAt < expiresAt ? demoExpiresAt : expiresAt;
}

export class SessionStore implements SessionValidator {
  constructor(private readonly db: AppDb) {}

  async create(
    userId: string,
    details: StoredSessionDetails,
    options?: { sessionId?: string }
  ): Promise<AuthSession> {
    const token = options?.sessionId ?? generateSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);
    try {
      await this.db.insert(sessions).values({
        id: storedSessionId(token),
        userId,
        expiresAt: secondsOf(cappedExpiry(token, expiresAt).getTime()),
        ...details,
      });
    } catch {
      throw new Error('Could not save the sign-in session');
    }
    return { id: token, userId, fresh: true, expiresAt, lastSeenAt: details.lastSeenAt ?? null };
  }

  async validate(token: string): Promise<SessionValidationResult> {
    const storedId = storedSessionId(token);
    const demoExpiresAt = demoSessionExpiresAt(token);
    const [stored, user] = await this.liveLookup(storedId, demoExpiresAt);
    if (!stored) return noSession();
    if (!user || !isStillBefore(stored.expiresAt.getTime())) {
      await this.deleteStored(storedId);
      return noSession();
    }
    const session: AuthSession = {
      lastSeenAt: (stored.attributes.lastSeenAt as number | null | undefined) ?? null,
      id: token,
      userId: stored.userId,
      fresh: false,
      expiresAt: stored.expiresAt,
    };
    if (!isStillBefore(stored.expiresAt.getTime() - SESSION_LIFETIME_MS / 2)) {
      session.fresh = true;
      session.expiresAt = new Date(Date.now() + SESSION_LIFETIME_MS);
      if (!demoExpiresAt) await this.renew(storedId, session.expiresAt);
    }
    return { user: sessionUserOf(user), session };
  }

  invalidate(token: string): Promise<void> {
    return this.deleteStored(storedSessionId(token));
  }

  async deleteExpired(): Promise<void> {
    await this.db.delete(sessions).where(lte(sessions.expiresAt, secondsOf(Date.now())));
  }

  private async liveLookup(storedId: string, demoExpiresAt: Date | null): Promise<SessionLookup> {
    if (demoExpiresAt && demoExpiresAt <= new Date()) {
      await this.deleteStored(storedId);
      return [null, null];
    }
    return prefetchedSessions.getStore()?.get(storedId) ?? (await this.lookup(storedId));
  }

  private async lookup(storedId: string): Promise<SessionLookup> {
    const rows = await this.db
      .select({ session: sessions, user: users, demo: demoRoleExists(users.id) })
      .from(sessions)
      .innerJoin(users, eq(sessions.userId, users.id))
      .where(eq(sessions.id, storedId));
    const row = rows.length === 1 ? rows[0] : undefined;
    if (!row) return [null, null];
    return [storedSessionOf(row.session), storedUserOf(row.user, row.demo)];
  }

  private async renew(storedId: string, expiresAt: Date): Promise<void> {
    await this.db
      .update(sessions)
      .set({ expiresAt: secondsOf(expiresAt.getTime()), lastSeenAt: secondsOf(Date.now()) })
      .where(eq(sessions.id, storedId));
  }

  private async deleteStored(storedId: string): Promise<void> {
    await this.db.delete(sessions).where(eq(sessions.id, storedId));
  }
}
