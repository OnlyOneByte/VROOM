import { setSystemTime } from 'bun:test';
import { asc, inArray } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { appContext } from '../../../app-context';
import { sessions, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../../permissions/roles';
import { DEMO_USER_ID } from '../demo-account';
import { DEMO_SESSION_PREFIX } from '../demo-session-id';
import { storedSessionId } from '../session-id';

export const SECOND = 1000;
export const MINUTE = 60 * SECOND;
export const DAY = 24 * 60 * MINUTE;
export const LIFETIME = 30 * DAY;
export const HALF_LIFE = 15 * DAY;
export const NOW = Date.UTC(2025, 2, 1, 12, 0, 0);
export const EXPIRES = NOW + 20 * DAY;
export const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
export const DEMO_LIFETIME = 60 * MINUTE;

export const seconds = (ms: number) => Math.floor(ms / SECOND);
export const tokenOf = (letter: string) => letter.repeat(40);
export const OWNER_TOKEN = tokenOf('k');
export const OTHER_TOKEN = tokenOf('m');
export const DEMO_TOKEN = `${DEMO_SESSION_PREFIX}${NOW}_${tokenOf('d')}`;

export const OWNER = { id: 'parity-owner', email: 'owner@example.com', displayName: 'Owner' };
export const PENDING = {
  id: 'parity-pending',
  email: 'pending@example.com',
  displayName: 'Pending',
};
export const DISABLED = {
  id: 'parity-disabled',
  email: 'disabled@example.com',
  displayName: 'Off',
};
export const DEMO = { id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo Garage' };
export const USER_CREATED = new Date(NOW - 10 * DAY);
export const USER_UPDATED = new Date(NOW - 2 * DAY);
export const PENDING_SINCE = new Date(NOW - 3 * DAY);

export const NULL_ENVELOPE = { session: null, user: null };

const SEEDED_USER_IDS = [OWNER.id, PENDING.id, DISABLED.id, DEMO.id];

export async function seedUsers(): Promise<void> {
  const db = appContext().asyncDb;
  await db.delete(sessions);
  await db.delete(users).where(inArray(users.id, SEEDED_USER_IDS));
  const dated = { createdAt: USER_CREATED, updatedAt: USER_UPDATED };
  await db.insert(users).values([
    { ...OWNER, ...dated },
    { ...PENDING, ...dated, pendingApprovalAt: PENDING_SINCE },
    { ...DISABLED, ...dated, disabledAt: new Date(NOW - DAY) },
    { ...DEMO, ...dated },
  ]);
  await assignServerRole(db, OWNER.id, 'member');
  await assignServerRole(db, DEMO.id, DEMO_ROLE_KEY);
}

export interface SeedSession {
  token: string;
  userId: string;
  expiresAt?: number;
  lastSeenAt?: number | null;
}

export async function seedSession({
  token,
  userId,
  expiresAt = EXPIRES,
  lastSeenAt,
}: SeedSession): Promise<void> {
  await appContext()
    .asyncDb.insert(sessions)
    .values({
      id: storedSessionId(token),
      userId,
      expiresAt: seconds(expiresAt),
      createdAt: seconds(NOW - DAY),
      lastSeenAt: lastSeenAt === undefined ? seconds(NOW) : lastSeenAt,
      device: 'Firefox on Linux',
      network: '203.0.113.0/24',
      signInMethod: 'google',
    });
}

export function row(
  token: string,
  userId: string,
  expiresAtSeconds: number,
  lastSeenAt: number | null
) {
  return {
    id: storedSessionId(token),
    userId,
    expiresAt: expiresAtSeconds,
    createdAt: seconds(NOW - DAY),
    lastSeenAt,
    device: 'Firefox on Linux',
    network: '203.0.113.0/24',
    signInMethod: 'google',
    installedApp: false,
  };
}

export async function sessionRows() {
  return appContext().asyncDb.select().from(sessions).orderBy(asc(sessions.id));
}

export function userShape(user: { id: string; email: string; displayName: string }, extra = {}) {
  return {
    ...user,
    pendingApprovalAt: null,
    createdAt: USER_CREATED,
    updatedAt: USER_UPDATED,
    disabled: false,
    demo: false,
    ...extra,
  };
}

export function at(ms: number): number {
  setSystemTime(new Date(ms));
  return ms;
}

export async function inRequest<T>(
  run: (c: Context) => Promise<T>
): Promise<{ result: T; cookies: string[] }> {
  const seen: { result?: T } = {};
  const probe = new Hono();
  probe.get('/', async (c) => {
    seen.result = await run(c);
    return c.body(null, 204);
  });
  const res = await probe.request('/');
  return { result: seen.result as T, cookies: res.headers.getSetCookie() };
}

export function reissuedCookie(token: string, expiresAt: number): string {
  return `auth_session=${token}; Max-Age=${COOKIE_MAX_AGE}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Lax`;
}

export function advancingClockAfterSelect<T extends object>(db: T, resolvedAt: number): T {
  const chain = (target: object): object =>
    new Proxy(target, {
      get(inner, key) {
        const value = Reflect.get(inner, key);
        if (typeof value !== 'function') return value;
        if (key === 'then') {
          return (ok: (rows: unknown) => unknown, fail: (error: unknown) => unknown) =>
            value
              .call(inner, (rows: unknown) => {
                at(resolvedAt);
                return rows;
              })
              .then(ok, fail);
        }
        return (...args: unknown[]) => {
          const out = value.apply(inner, args);
          return out && typeof out === 'object' ? chain(out) : out;
        };
      },
    });
  return new Proxy(db, {
    get(inner, key) {
      const value = Reflect.get(inner, key);
      if (typeof value !== 'function') return value;
      if (key === 'select') return (...args: unknown[]) => chain(value.apply(inner, args));
      return value.bind(inner);
    },
  });
}
