import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext } from '../../../app-context';
import type { AsyncPgDatabase } from '../../../db/async-postgres';
import type { SqliteAppDatabase } from '../../../db/async-sqlite';
import { sessions, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { DEMO_ROLE_KEY } from '../../../permissions/roles';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { DEMO_USER_ID } from '../demo-account';
import { createLucia, sessionWithGrants, withPrefetchedSession } from '../lucia';
import { storedSessionId } from '../session-id';
import { DEMO_SESSION_PREFIX, validateAndRefreshSession } from '../utils';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
const LIFETIME = 30 * DAY;
const HALF_LIFE = 15 * DAY;
const NOW = Date.UTC(2025, 2, 1, 12, 0, 0);
const EXPIRES = NOW + 20 * DAY;
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60;
const DEMO_LIFETIME = 60 * MINUTE;

const seconds = (ms: number) => Math.floor(ms / SECOND);
const tokenOf = (letter: string) => letter.repeat(40);
const OWNER_TOKEN = tokenOf('k');
const OTHER_TOKEN = tokenOf('m');
const DEMO_TOKEN = `${DEMO_SESSION_PREFIX}${NOW}_${tokenOf('d')}`;

const OWNER = { id: 'parity-owner', email: 'owner@example.com', displayName: 'Owner' };
const PENDING = { id: 'parity-pending', email: 'pending@example.com', displayName: 'Pending' };
const DISABLED = { id: 'parity-disabled', email: 'disabled@example.com', displayName: 'Off' };
const USER_CREATED = new Date(NOW - 10 * DAY);
const USER_UPDATED = new Date(NOW - 2 * DAY);
const PENDING_SINCE = new Date(NOW - 3 * DAY);

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  const db = appContext().asyncDb;
  await db.delete(sessions);
  const dated = { createdAt: USER_CREATED, updatedAt: USER_UPDATED };
  await db.insert(users).values([
    { ...OWNER, ...dated },
    { ...PENDING, ...dated, pendingApprovalAt: PENDING_SINCE },
    { ...DISABLED, ...dated, disabledAt: new Date(NOW - DAY) },
    { id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo Garage', ...dated },
  ]);
  await assignServerRole(db, OWNER.id, 'member');
  await assignServerRole(db, DEMO_USER_ID, DEMO_ROLE_KEY);
  setSystemTime(new Date(NOW));
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

interface SeedSession {
  token: string;
  userId: string;
  expiresAt?: number;
  lastSeenAt?: number | null;
}

async function seedSession({ token, userId, expiresAt = EXPIRES, lastSeenAt }: SeedSession) {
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

function row(token: string, userId: string, expiresAtSeconds: number, lastSeenAt: number | null) {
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

async function sessionRows() {
  return appContext().asyncDb.select().from(sessions).orderBy(asc(sessions.id));
}

function userShape(user: { id: string; email: string; displayName: string }, extra = {}) {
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

const NULL_ENVELOPE = { session: null, user: null };

function at(ms: number): number {
  setSystemTime(new Date(ms));
  return ms;
}

async function throughHelper(token: string) {
  const seen: { result?: Awaited<ReturnType<typeof validateAndRefreshSession>> } = {};
  const probe = new Hono();
  probe.get('/', async (c) => {
    seen.result = await validateAndRefreshSession(token, appContext().lucia, c);
    return c.body(null, 204);
  });
  const res = await probe.request('/');
  return { result: seen.result, cookies: res.headers.getSetCookie() };
}

function reissuedCookie(token: string, expiresAt: number): string {
  return `auth_session=${token}; Max-Age=${COOKIE_MAX_AGE}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Lax`;
}

describe('raw session validation (lucia.validateSession) on this engine', () => {
  test('just before the refresh window the session is valid and nothing is written', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const now = at(EXPIRES - HALF_LIFE - 1);
    expect(await appContext().lucia.validateSession(OWNER_TOKEN)).toEqual({
      session: {
        id: OWNER_TOKEN,
        userId: OWNER.id,
        fresh: false,
        expiresAt: new Date(EXPIRES),
        lastSeenAt: seconds(NOW),
      },
      user: userShape(OWNER),
    });
    expect(now).toBeLessThan(EXPIRES);
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('at the start of the refresh window the session is renewed for the full lifetime', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const now = at(EXPIRES - HALF_LIFE);
    expect(await appContext().lucia.validateSession(OWNER_TOKEN)).toEqual({
      session: {
        id: OWNER_TOKEN,
        userId: OWNER.id,
        fresh: true,
        expiresAt: new Date(now + LIFETIME),
        lastSeenAt: seconds(NOW),
      },
      user: userShape(OWNER),
    });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(now + LIFETIME), seconds(now)),
    ]);
  });

  test('1 ms before expiry the session is still valid and renewed', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const now = at(EXPIRES - 1);
    const { session } = await appContext().lucia.validateSession(OWNER_TOKEN);
    expect(session).toMatchObject({ fresh: true, expiresAt: new Date(now + LIFETIME) });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(now + LIFETIME), seconds(now)),
    ]);
  });

  test('at expiry the result is the null envelope and only that row is deleted', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await seedSession({ token: OTHER_TOKEN, userId: OWNER.id, expiresAt: EXPIRES + DAY });
    at(EXPIRES);
    expect(await appContext().lucia.validateSession(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([
      row(OTHER_TOKEN, OWNER.id, seconds(EXPIRES + DAY), seconds(NOW)),
    ]);
  });

  test('an unknown token gives the null envelope and touches no row', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    expect(await appContext().lucia.validateSession(OTHER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('a session whose user is gone gives the null envelope', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await appContext().asyncDb.delete(users).where(eq(users.id, OWNER.id));
    expect(await appContext().lucia.validateSession(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
  });

  test('a pending user validates with the pending date in the user shape', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: PENDING.id });
    const { user } = await appContext().lucia.validateSession(OWNER_TOKEN);
    expect(user).toEqual(userShape(PENDING, { pendingApprovalAt: PENDING_SINCE }));
  });

  test('a disabled user still validates, flagged disabled, and the row is kept', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: DISABLED.id });
    const { session, user } = await appContext().lucia.validateSession(OWNER_TOKEN);
    expect(session?.id).toBe(OWNER_TOKEN);
    expect(user).toEqual(userShape(DISABLED, { disabled: true }));
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, DISABLED.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('a demo session in the refresh window reports a renewal but its row is never written', async () => {
    const demoExpiry = seconds(NOW + DEMO_LIFETIME);
    await seedSession({ token: DEMO_TOKEN, userId: DEMO_USER_ID, expiresAt: NOW + DEMO_LIFETIME });
    const now = at(NOW + 30 * MINUTE);
    expect(await appContext().lucia.validateSession(DEMO_TOKEN)).toEqual({
      session: {
        id: DEMO_TOKEN,
        userId: DEMO_USER_ID,
        fresh: true,
        expiresAt: new Date(now + LIFETIME),
        lastSeenAt: seconds(NOW),
      },
      user: {
        ...userShape({ id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo Garage' }),
        demo: true,
      },
    });
    expect(await sessionRows()).toEqual([row(DEMO_TOKEN, DEMO_USER_ID, demoExpiry, seconds(NOW))]);
  });

  test('an expired demo token is rejected and its row deleted before any lookup', async () => {
    await seedSession({ token: DEMO_TOKEN, userId: DEMO_USER_ID, expiresAt: EXPIRES });
    at(NOW + DEMO_LIFETIME);
    expect(await appContext().lucia.validateSession(DEMO_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([]);
  });

  test('the prefetched lookup gives exactly the direct lookup result', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(EXPIRES - HALF_LIFE - 1);
    const direct = await appContext().lucia.validateSession(OWNER_TOKEN);
    const prefetched = await sessionWithGrants(appContext().asyncDb, OWNER_TOKEN, 'mine');
    const viaPrefetch = await withPrefetchedSession(prefetched, () =>
      appContext().lucia.validateSession(OWNER_TOKEN)
    );
    expect(viaPrefetch).toEqual(direct);
    expect(direct.user).toEqual(userShape(OWNER));
  });
});

function advancingClockAfterSelect<T extends object>(db: T, resolvedAt: number): T {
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

function luciaResolvingLookupAt(resolvedAt: number) {
  const db = advancingClockAfterSelect(appContext().asyncDb, resolvedAt);
  return ON_POSTGRES
    ? createLucia(db as unknown as AsyncPgDatabase, 'pg')
    : createLucia(db as unknown as SqliteAppDatabase);
}

describe('the expiry clock is read after the lookup resolves, on this engine', () => {
  test('a lookup that starts before expiry and resolves after it rejects and deletes', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(EXPIRES - 1);
    const lucia = luciaResolvingLookupAt(EXPIRES + 1);
    expect(await lucia.validateSession(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([]);
  });

  test('a lookup that resolves at the refresh window renews from that moment', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const refreshAt = EXPIRES - HALF_LIFE;
    at(refreshAt - 1);
    const { session } = await luciaResolvingLookupAt(refreshAt).validateSession(OWNER_TOKEN);
    expect(session).toMatchObject({ fresh: true, expiresAt: new Date(refreshAt + LIFETIME) });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(refreshAt + LIFETIME), seconds(refreshAt)),
    ]);
  });

  test('a demo lookup that resolves after the demo expiry rejects and deletes', async () => {
    await seedSession({ token: DEMO_TOKEN, userId: DEMO_USER_ID, expiresAt: NOW + DEMO_LIFETIME });
    at(NOW + DEMO_LIFETIME - 1);
    const lucia = luciaResolvingLookupAt(NOW + DEMO_LIFETIME + 1);
    expect(await lucia.validateSession(DEMO_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([]);
  });
});

describe('the refresh helper (validateAndRefreshSession) on this engine', () => {
  test('outside the refresh window it returns the session unrefreshed and sets no cookie', async () => {
    const seenAt = seconds(EXPIRES - HALF_LIFE - 1);
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id, lastSeenAt: seenAt });
    at(EXPIRES - HALF_LIFE - 1);
    expect(await throughHelper(OWNER_TOKEN)).toEqual({
      result: {
        session: {
          id: OWNER_TOKEN,
          userId: OWNER.id,
          fresh: false,
          expiresAt: new Date(EXPIRES),
          lastSeenAt: seenAt,
        },
        user: userShape(OWNER),
        refreshed: false,
      },
      cookies: [],
    });
    expect(await sessionRows()).toEqual([row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seenAt)]);
  });

  test('in the refresh window it renews the row and re-issues exactly one cookie', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id, lastSeenAt: seconds(NOW) - 600 });
    const now = at(EXPIRES - HALF_LIFE);
    expect(await throughHelper(OWNER_TOKEN)).toEqual({
      result: {
        session: {
          id: OWNER_TOKEN,
          userId: OWNER.id,
          fresh: true,
          expiresAt: new Date(now + LIFETIME),
          lastSeenAt: seconds(NOW) - 600,
        },
        user: userShape(OWNER),
        refreshed: true,
      },
      cookies: [reissuedCookie(OWNER_TOKEN, now + LIFETIME)],
    });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(now + LIFETIME), seconds(now)),
    ]);
  });

  test('at expiry it returns null, sets no cookie and deletes the row', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(EXPIRES);
    expect(await throughHelper(OWNER_TOKEN)).toEqual({ result: null, cookies: [] });
    expect(await sessionRows()).toEqual([]);
  });

  test('an unknown token returns null and sets no cookie', async () => {
    expect(await throughHelper(OWNER_TOKEN)).toEqual({ result: null, cookies: [] });
  });

  test('a disabled user is signed out: null, and the row deleted', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: DISABLED.id });
    expect(await throughHelper(OWNER_TOKEN)).toEqual({ result: null, cookies: [] });
    expect(await sessionRows()).toEqual([]);
  });

  test('a session last seen more than five minutes ago is marked seen now', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id, lastSeenAt: seconds(NOW) - 301 });
    const { result } = await throughHelper(OWNER_TOKEN);
    expect(result?.session.lastSeenAt).toBe(seconds(NOW) - 301);
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('a session last seen exactly five minutes ago is left alone', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id, lastSeenAt: seconds(NOW) - 300 });
    await throughHelper(OWNER_TOKEN);
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW) - 300),
    ]);
  });

  test('a session never seen before is marked seen now', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id, lastSeenAt: null });
    await throughHelper(OWNER_TOKEN);
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('a demo session keeps its own expiry, is never refreshed and sets no cookie', async () => {
    const seenAt = seconds(NOW + 30 * MINUTE);
    await seedSession({
      token: DEMO_TOKEN,
      userId: DEMO_USER_ID,
      expiresAt: NOW + DEMO_LIFETIME,
      lastSeenAt: seenAt,
    });
    at(NOW + 30 * MINUTE);
    const { result, cookies } = await throughHelper(DEMO_TOKEN);
    expect(result).toEqual({
      session: {
        id: DEMO_TOKEN,
        userId: DEMO_USER_ID,
        fresh: false,
        expiresAt: new Date(NOW + DEMO_LIFETIME),
        lastSeenAt: seenAt,
      },
      user: {
        ...userShape({ id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo Garage' }),
        demo: true,
      },
      refreshed: false,
    });
    expect(cookies).toEqual([]);
    expect(await sessionRows()).toEqual([
      row(DEMO_TOKEN, DEMO_USER_ID, seconds(NOW + DEMO_LIFETIME), seenAt),
    ]);
  });

  test('a stale demo session is marked seen even though it is never renewed', async () => {
    await seedSession({
      token: DEMO_TOKEN,
      userId: DEMO_USER_ID,
      expiresAt: NOW + DEMO_LIFETIME,
      lastSeenAt: seconds(NOW) - 301,
    });
    const now = at(NOW + 30 * MINUTE);
    await throughHelper(DEMO_TOKEN);
    expect(await sessionRows()).toEqual([
      row(DEMO_TOKEN, DEMO_USER_ID, seconds(NOW + DEMO_LIFETIME), seconds(now)),
    ]);
  });
});

describe('creating, invalidating and purging sessions on this engine', () => {
  test('a generated token is 40 base32 characters, stored only as its h1 hash', async () => {
    const session = await appContext().lucia.createSession(OWNER.id, {});
    expect(session.id).toMatch(/^[a-z2-7]{40}$/);
    expect((await sessionRows()).map((stored) => stored.id)).toEqual([
      `h1:${new Bun.CryptoHasher('sha256').update(session.id).digest('hex')}`,
    ]);
  });

  test('creating with no details stores nulls and returns the uncapped expiry', async () => {
    const session = await appContext().lucia.createSession(
      OWNER.id,
      {},
      { sessionId: OWNER_TOKEN }
    );
    expect(session).toEqual({
      id: OWNER_TOKEN,
      userId: OWNER.id,
      fresh: true,
      expiresAt: new Date(NOW + LIFETIME),
      lastSeenAt: null,
    });
    expect(await sessionRows()).toEqual([
      {
        id: storedSessionId(OWNER_TOKEN),
        userId: OWNER.id,
        expiresAt: seconds(NOW + LIFETIME),
        createdAt: null,
        lastSeenAt: null,
        device: null,
        network: null,
        signInMethod: null,
        installedApp: false,
      },
    ]);
  });

  test('creating with full details stores every detail', async () => {
    const now = at(NOW + 1234);
    const details = {
      createdAt: seconds(now),
      lastSeenAt: seconds(now),
      device: 'Safari on iPhone',
      network: '198.51.100.0/24',
      signInMethod: 'github',
    };
    const session = await appContext().lucia.createSession(OWNER.id, details, {
      sessionId: OWNER_TOKEN,
    });
    expect(session).toEqual({
      id: OWNER_TOKEN,
      userId: OWNER.id,
      fresh: true,
      expiresAt: new Date(now + LIFETIME),
      lastSeenAt: seconds(now),
    });
    expect(await sessionRows()).toEqual([
      {
        id: storedSessionId(OWNER_TOKEN),
        userId: OWNER.id,
        expiresAt: seconds(now + LIFETIME),
        ...details,
        installedApp: false,
      },
    ]);
  });

  test('a demo session id is kept as given and its stored expiry is capped', async () => {
    const session = await appContext().lucia.createSession(
      DEMO_USER_ID,
      { signInMethod: 'demo' },
      { sessionId: DEMO_TOKEN }
    );
    expect(session).toEqual({
      id: DEMO_TOKEN,
      userId: DEMO_USER_ID,
      fresh: true,
      expiresAt: new Date(NOW + LIFETIME),
      lastSeenAt: null,
    });
    expect(await sessionRows()).toEqual([
      expect.objectContaining({
        id: storedSessionId(DEMO_TOKEN),
        expiresAt: seconds(NOW + DEMO_LIFETIME),
        signInMethod: 'demo',
      }),
    ]);
  });

  test('a failed write raises the sign-in session error', async () => {
    await appContext().lucia.createSession(OWNER.id, {}, { sessionId: OWNER_TOKEN });
    await expect(
      appContext().lucia.createSession(OWNER.id, {}, { sessionId: OWNER_TOKEN })
    ).rejects.toThrow('Could not save the sign-in session');
  });

  test('invalidating deletes exactly that session', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await seedSession({ token: OTHER_TOKEN, userId: OWNER.id });
    await appContext().lucia.invalidateSession(OWNER_TOKEN);
    expect(await appContext().lucia.validateSession(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([
      row(OTHER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('purging deletes every session expiring at or before now, the boundary included', async () => {
    await seedSession({ token: tokenOf('a'), userId: OWNER.id, expiresAt: NOW - SECOND });
    await seedSession({ token: tokenOf('b'), userId: OWNER.id, expiresAt: NOW });
    await seedSession({ token: tokenOf('c'), userId: OWNER.id, expiresAt: NOW + SECOND });
    at(NOW + 999);
    await appContext().lucia.deleteExpiredSessions();
    expect(await sessionRows()).toEqual([
      row(tokenOf('c'), OWNER.id, seconds(NOW + SECOND), seconds(NOW)),
    ]);
  });
});
