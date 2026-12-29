import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { users } from '../../../db/schema';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { DEMO_USER_ID, prepareDemoGarage } from '../demo';
import { DEMO_SESSION_PREFIX } from '../demo-session-id';
import { storedSessionId } from '../session-id';
import { sessionWithGrants } from '../session-prefetch';
import { SessionStore, withPrefetchedSession } from '../session-store';
import type { SessionValidator } from '../session-types';
import { validateAndRefreshSession } from '../utils';
import {
  advancingClockAfterSelect,
  at,
  DAY,
  DEMO_LIFETIME,
  DEMO_TOKEN,
  DISABLED,
  EXPIRES,
  HALF_LIFE,
  inRequest,
  LIFETIME,
  MINUTE,
  NOW,
  NULL_ENVELOPE,
  OTHER_TOKEN,
  OWNER,
  OWNER_TOKEN,
  PENDING,
  PENDING_SINCE,
  reissuedCookie,
  row,
  SECOND,
  seconds,
  seedSession,
  seedUsers,
  sessionRows,
  tokenOf,
  userShape,
} from './session-fixtures';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedUsers();
  setSystemTime(new Date(NOW));
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

function throughHelper(token: string, sessions: SessionValidator = appContext().sessions) {
  return inRequest((c) => validateAndRefreshSession(token, sessions, c));
}

describe('raw session validation (sessions.validate) on this engine', () => {
  test('just before the refresh window the session is valid and nothing is written', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const now = at(EXPIRES - HALF_LIFE - 1);
    expect(await appContext().sessions.validate(OWNER_TOKEN)).toEqual({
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
    expect(await appContext().sessions.validate(OWNER_TOKEN)).toEqual({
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
    const { session } = await appContext().sessions.validate(OWNER_TOKEN);
    expect(session).toMatchObject({ fresh: true, expiresAt: new Date(now + LIFETIME) });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(now + LIFETIME), seconds(now)),
    ]);
  });

  test('at expiry the result is the null envelope and only that row is deleted', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await seedSession({ token: OTHER_TOKEN, userId: OWNER.id, expiresAt: EXPIRES + DAY });
    at(EXPIRES);
    expect(await appContext().sessions.validate(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([
      row(OTHER_TOKEN, OWNER.id, seconds(EXPIRES + DAY), seconds(NOW)),
    ]);
  });

  test('an unknown token gives the null envelope and touches no row', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    expect(await appContext().sessions.validate(OTHER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('a session whose user is gone gives the null envelope', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await appContext().asyncDb.delete(users).where(eq(users.id, OWNER.id));
    expect(await appContext().sessions.validate(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
  });

  test('a pending user validates with the pending date in the user shape', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: PENDING.id });
    const { user } = await appContext().sessions.validate(OWNER_TOKEN);
    expect(user).toEqual(userShape(PENDING, { pendingApprovalAt: PENDING_SINCE }));
  });

  test('a disabled user still validates, flagged disabled, and the row is kept', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: DISABLED.id });
    const { session, user } = await appContext().sessions.validate(OWNER_TOKEN);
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
    expect(await appContext().sessions.validate(DEMO_TOKEN)).toEqual({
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
    expect(await appContext().sessions.validate(DEMO_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([]);
  });

  test('the prefetched lookup gives exactly the direct lookup result', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(EXPIRES - HALF_LIFE - 1);
    const direct = await appContext().sessions.validate(OWNER_TOKEN);
    const prefetched = await sessionWithGrants(appContext().asyncDb, OWNER_TOKEN, 'mine');
    const viaPrefetch = await withPrefetchedSession(prefetched, () =>
      appContext().sessions.validate(OWNER_TOKEN)
    );
    expect(viaPrefetch).toEqual(direct);
    expect(direct.user).toEqual(userShape(OWNER));
  });
});

function storeResolvingLookupAt(resolvedAt: number) {
  return new SessionStore(advancingClockAfterSelect(appContext().asyncDb, resolvedAt));
}

describe('the expiry clock is read after the lookup resolves, on this engine', () => {
  test('a lookup that starts before expiry and resolves after it rejects and deletes', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(EXPIRES - 1);
    const sessions = storeResolvingLookupAt(EXPIRES + 1);
    expect(await sessions.validate(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([]);
  });

  test('a lookup that resolves at the refresh window renews from that moment', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const refreshAt = EXPIRES - HALF_LIFE;
    at(refreshAt - 1);
    const { session } = await storeResolvingLookupAt(refreshAt).validate(OWNER_TOKEN);
    expect(session).toMatchObject({ fresh: true, expiresAt: new Date(refreshAt + LIFETIME) });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(refreshAt + LIFETIME), seconds(refreshAt)),
    ]);
  });

  test('a demo lookup that resolves after the demo expiry rejects and deletes', async () => {
    await seedSession({ token: DEMO_TOKEN, userId: DEMO_USER_ID, expiresAt: NOW + DEMO_LIFETIME });
    at(NOW + DEMO_LIFETIME - 1);
    const sessions = storeResolvingLookupAt(NOW + DEMO_LIFETIME + 1);
    expect(await sessions.validate(DEMO_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([]);
  });
});

describe('the refresh helper reads the expiry clock after the lookup resolves, on this engine', () => {
  test('a lookup that starts before expiry and resolves after it gives null and deletes', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(EXPIRES - 1);
    expect(await throughHelper(OWNER_TOKEN, storeResolvingLookupAt(EXPIRES + 1))).toEqual({
      result: null,
      cookies: [],
    });
    expect(await sessionRows()).toEqual([]);
  });

  test('a lookup that resolves at the refresh window renews and re-issues from that moment', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const refreshAt = EXPIRES - HALF_LIFE;
    at(refreshAt - 1);
    expect(await throughHelper(OWNER_TOKEN, storeResolvingLookupAt(refreshAt))).toEqual({
      result: {
        session: {
          id: OWNER_TOKEN,
          userId: OWNER.id,
          fresh: true,
          expiresAt: new Date(refreshAt + LIFETIME),
          lastSeenAt: seconds(NOW),
        },
        user: userShape(OWNER),
        refreshed: true,
      },
      cookies: [reissuedCookie(OWNER_TOKEN, refreshAt + LIFETIME)],
    });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, OWNER.id, seconds(refreshAt + LIFETIME), seconds(refreshAt)),
    ]);
  });

  test('a demo lookup that resolves after the demo expiry gives null and deletes', async () => {
    await seedSession({ token: DEMO_TOKEN, userId: DEMO_USER_ID, expiresAt: NOW + DEMO_LIFETIME });
    at(NOW + DEMO_LIFETIME - 1);
    expect(
      await throughHelper(DEMO_TOKEN, storeResolvingLookupAt(NOW + DEMO_LIFETIME + 1))
    ).toEqual({ result: null, cookies: [] });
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

  test('1 ms before expiry it renews the row and re-issues the cookie', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const now = at(EXPIRES - 1);
    expect(await throughHelper(OWNER_TOKEN)).toEqual({
      result: {
        session: {
          id: OWNER_TOKEN,
          userId: OWNER.id,
          fresh: true,
          expiresAt: new Date(now + LIFETIME),
          lastSeenAt: seconds(NOW),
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

  test('a pending user keeps the pending date, unrefreshed, with no cookie', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: PENDING.id });
    expect(await throughHelper(OWNER_TOKEN)).toEqual({
      result: {
        session: {
          id: OWNER_TOKEN,
          userId: PENDING.id,
          fresh: false,
          expiresAt: new Date(EXPIRES),
          lastSeenAt: seconds(NOW),
        },
        user: userShape(PENDING, { pendingApprovalAt: PENDING_SINCE }),
        refreshed: false,
      },
      cookies: [],
    });
    expect(await sessionRows()).toEqual([
      row(OWNER_TOKEN, PENDING.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('a session whose user is gone returns null and sets no cookie', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await appContext().asyncDb.delete(users).where(eq(users.id, OWNER.id));
    expect(await throughHelper(OWNER_TOKEN)).toEqual({ result: null, cookies: [] });
    expect(await sessionRows()).toEqual([]);
  });

  test('an expired demo token returns null, sets no cookie and deletes the row', async () => {
    await seedSession({ token: DEMO_TOKEN, userId: DEMO_USER_ID, expiresAt: EXPIRES });
    at(NOW + DEMO_LIFETIME);
    expect(await throughHelper(DEMO_TOKEN)).toEqual({ result: null, cookies: [] });
    expect(await sessionRows()).toEqual([]);
  });

  test('the prefetched lookup gives exactly the direct result, cookie and row', async () => {
    const refreshAt = EXPIRES - HALF_LIFE;
    const expected = {
      result: {
        session: {
          id: OWNER_TOKEN,
          userId: OWNER.id,
          fresh: true,
          expiresAt: new Date(refreshAt + LIFETIME),
          lastSeenAt: seconds(NOW),
        },
        user: userShape(OWNER),
        refreshed: true,
      },
      cookies: [reissuedCookie(OWNER_TOKEN, refreshAt + LIFETIME)],
    };
    const renewedRow = row(
      OWNER_TOKEN,
      OWNER.id,
      seconds(refreshAt + LIFETIME),
      seconds(refreshAt)
    );
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    at(refreshAt);
    expect(await throughHelper(OWNER_TOKEN)).toEqual(expected);
    expect(await sessionRows()).toEqual([renewedRow]);

    await seedUsers();
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    const prefetched = await sessionWithGrants(appContext().asyncDb, OWNER_TOKEN, 'mine');
    const viaPrefetch = await inRequest((c) =>
      withPrefetchedSession(prefetched, () =>
        validateAndRefreshSession(OWNER_TOKEN, appContext().sessions, c)
      )
    );
    expect(viaPrefetch).toEqual(expected);
    expect(await sessionRows()).toEqual([renewedRow]);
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
    const session = await appContext().sessions.create(OWNER.id, {});
    expect(session.id).toMatch(/^[a-z2-7]{40}$/);
    expect((await sessionRows()).map((stored) => stored.id)).toEqual([
      `h1:${new Bun.CryptoHasher('sha256').update(session.id).digest('hex')}`,
    ]);
  });

  test('creating with no details stores nulls and returns the uncapped expiry', async () => {
    const session = await appContext().sessions.create(OWNER.id, {}, { sessionId: OWNER_TOKEN });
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
    const session = await appContext().sessions.create(OWNER.id, details, {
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
    const session = await appContext().sessions.create(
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
    await appContext().sessions.create(OWNER.id, {}, { sessionId: OWNER_TOKEN });
    await expect(
      appContext().sessions.create(OWNER.id, {}, { sessionId: OWNER_TOKEN })
    ).rejects.toThrow('Could not save the sign-in session');
  });

  test('invalidating deletes exactly that session', async () => {
    await seedSession({ token: OWNER_TOKEN, userId: OWNER.id });
    await seedSession({ token: OTHER_TOKEN, userId: OWNER.id });
    await appContext().sessions.invalidate(OWNER_TOKEN);
    expect(await appContext().sessions.validate(OWNER_TOKEN)).toEqual(NULL_ENVELOPE);
    expect(await sessionRows()).toEqual([
      row(OTHER_TOKEN, OWNER.id, seconds(EXPIRES), seconds(NOW)),
    ]);
  });

  test('purging deletes every session expiring at or before now, the boundary included', async () => {
    await seedSession({ token: tokenOf('a'), userId: OWNER.id, expiresAt: NOW - SECOND });
    await seedSession({ token: tokenOf('b'), userId: OWNER.id, expiresAt: NOW });
    await seedSession({ token: tokenOf('c'), userId: OWNER.id, expiresAt: NOW + SECOND });
    at(NOW + 999);
    await appContext().sessions.deleteExpired();
    expect(await sessionRows()).toEqual([
      row(tokenOf('c'), OWNER.id, seconds(NOW + SECOND), seconds(NOW)),
    ]);
  });
});

describe('a created session round trip on this engine', () => {
  test('a created session validates as its owner, then fails once invalidated and survives no purge', async () => {
    const created = await appContext().sessions.create(OWNER.id, {});
    const { session, user } = await appContext().sessions.validate(created.id);
    expect(session).toEqual({
      id: created.id,
      userId: OWNER.id,
      fresh: false,
      expiresAt: new Date(NOW + LIFETIME),
      lastSeenAt: null,
    });
    expect(user).toEqual(userShape(OWNER));
    await appContext().sessions.invalidate(created.id);
    expect(await appContext().sessions.validate(created.id)).toEqual(NULL_ENVELOPE);
    await appContext().sessions.deleteExpired();
    expect(await sessionRows()).toEqual([]);
  });

  test('a created demo session is capped, and a created stale demo session is rejected and deleted', async () => {
    const demo = await appContext().sessions.create(DEMO_USER_ID, {}, { sessionId: DEMO_TOKEN });
    const stale = `${DEMO_SESSION_PREFIX}${NOW - DEMO_LIFETIME - SECOND}_${tokenOf('s')}`;
    await appContext().sessions.create(DEMO_USER_ID, {}, { sessionId: stale });
    expect(await sessionRows()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: storedSessionId(demo.id),
          expiresAt: seconds(NOW + DEMO_LIFETIME),
        }),
        expect.objectContaining({ id: storedSessionId(stale), expiresAt: seconds(NOW - SECOND) }),
      ])
    );
    expect(await appContext().sessions.validate(stale)).toEqual(NULL_ENVELOPE);
    expect((await sessionRows()).map((stored) => stored.id)).toEqual([storedSessionId(demo.id)]);
    expect((await appContext().sessions.validate(demo.id)).user?.id).toBe(DEMO_USER_ID);
  });
});

describe('the live demo cookie round trip on this engine', () => {
  const demoConfig = CONFIG.demo as { enabled: boolean };

  beforeEach(async () => {
    demoConfig.enabled = true;
    await prepareDemoGarage();
  });

  afterEach(() => {
    demoConfig.enabled = false;
  });

  test('POST /demo issues a demo-format token, stores its hash and signs the next request in', async () => {
    const started = await ctx.app.request(
      '/api/v1/auth/demo',
      { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' } },
      socketFrom('198.51.100.7')
    );
    expect(started.status).toBe(200);
    expect(await started.json()).toEqual({
      success: true,
      data: { session: { expiresAt: new Date(NOW + DEMO_LIFETIME).toISOString() } },
    });
    const cookies = started.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    const token = /^auth_session=([^;]+);/.exec(cookies[0])?.[1] ?? '';
    expect(token).toMatch(/^demo_\d+_[a-z2-7]{40}$/);
    expect(token.startsWith(`demo_${NOW}_`)).toBe(true);
    expect(cookies[0]).toBe(
      `auth_session=${token}; Max-Age=${seconds(DEMO_LIFETIME)}; Path=/; Expires=${new Date(NOW + DEMO_LIFETIME).toUTCString()}; HttpOnly; SameSite=Lax`
    );
    expect(await sessionRows()).toEqual([
      {
        id: storedSessionId(token),
        userId: DEMO_USER_ID,
        expiresAt: seconds(NOW + DEMO_LIFETIME),
        createdAt: seconds(NOW),
        lastSeenAt: seconds(NOW),
        device: null,
        network: null,
        signInMethod: 'demo',
        installedApp: false,
      },
    ]);

    at(NOW + MINUTE);
    const me = await ctx.app.request('/api/v1/auth/me', {
      headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: `auth_session=${token}` },
    });
    expect(me.status).toBe(200);
    expect(me.headers.getSetCookie()).toEqual([]);
    const body = (await me.json()) as {
      data: { user: { id: string }; demo: boolean; session: { expiresAt: string } };
    };
    expect(body.data.user.id).toBe(DEMO_USER_ID);
    expect(body.data.demo).toBe(true);
    expect(body.data.session.expiresAt).toBe(new Date(NOW + DEMO_LIFETIME).toISOString());
  });
});
