import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { accountEvents, sessions, userProviders, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { ROUTE_PERMISSIONS } from '../../../permissions/route-map';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { ACCOUNT_EVENT_LIST_LIMIT } from '../account-events';
import { DEMO_USER_ID } from '../demo';
import type { OAuthProviderConfig } from '../providers/types';
import { storedSessionId } from '../session-id';
import { purgeExpiredSessions } from '../session-purge';
import { SESSION_COOKIE_NAME } from '../session-store';

const FIREFOX_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:133.0) Gecko/20100101 Firefox/133.0';
const SAFARI_IOS =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const CLIENT_IP = '203.0.113.77';

interface EventView {
  id: string;
  kind: string;
  occurredAt: number;
  device: string | null;
  network: string | null;
  signInMethod: string | null;
  count: number | null;
}

let ctx: TestApp;
let githubAuthProvider: OAuthProviderConfig;
let githubApp: { clientId: string; clientSecret: string };
let config: { disableRateLimit: boolean };
let saved: { disableRateLimit: boolean; clientId: string; clientSecret: string };
const spies: { mockRestore: () => void }[] = [];

beforeEach(async () => {
  ctx = await createTestApp();
  config = (await import('../../../config')).CONFIG as unknown as { disableRateLimit: boolean };
  ({ githubAuthProvider, githubApp } = await import('../providers/github'));
  saved = {
    disableRateLimit: config.disableRateLimit,
    clientId: githubApp.clientId,
    clientSecret: githubApp.clientSecret,
  };
  config.disableRateLimit = true;
  githubApp.clientId = 'test-client-id';
  githubApp.clientSecret = 'test-client-secret';
  spies.push(
    spyOn(githubAuthProvider, 'validateAuthorizationCode').mockResolvedValue({
      accessToken: 'provider-access-token',
    }),
    spyOn(githubAuthProvider, 'fetchUserInfo').mockResolvedValue({
      providerAccountId: 'gh-1',
      email: ctx.user.email,
      displayName: 'Test User',
    })
  );
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  config.disableRateLimit = saved.disableRateLimit;
  githubApp.clientId = saved.clientId;
  githubApp.clientSecret = saved.clientSecret;
  ctx.close();
});

const cookieFor = (sessionId: string) => `${SESSION_COOKIE_NAME}=${sessionId}`;

function send(cookie: string, method: string, path: string, headers: Record<string, string> = {}) {
  return Promise.resolve(
    ctx.app.request(path, {
      method,
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin', ...headers },
    })
  );
}

async function events(cookie = ctx.cookie): Promise<EventView[]> {
  const res = await send(cookie, 'GET', '/api/v1/auth/events');
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: EventView[] }).data;
}

async function link(providerType: string, accountId: string, userId = ctx.user.id) {
  const [row] = await appContext()
    .asyncDb.insert(userProviders)
    .values({
      userId,
      domain: 'auth',
      providerType,
      providerAccountId: accountId,
      displayName: providerType,
      credentials: '',
    })
    .returning({ id: userProviders.id });
  return row?.id as string;
}

async function otherSession(device = 'Safari on iOS'): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return (
    await appContext().sessions.create(ctx.user.id, {
      createdAt: now,
      lastSeenAt: now,
      device,
      network: '198.51.100.0/24',
      signInMethod: 'github',
    })
  ).id;
}

async function signIn(userAgent = FIREFOX_MAC): Promise<Response> {
  const start = await ctx.app.request('/api/v1/auth/login/github', {}, socketFrom(CLIENT_IP));
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
  return ctx.app.request(
    `/api/v1/auth/callback/github?code=auth-code&state=${state}`,
    { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin', 'User-Agent': userAgent } },
    socketFrom(CLIENT_IP)
  );
}

async function linkWithGithub(): Promise<Response> {
  const start = await send(ctx.cookie, 'GET', '/api/v1/auth/link/github');
  const authorize = new URL(start.headers.get('location') ?? '');
  const back = new URL(authorize.searchParams.get('redirect_uri') ?? '');
  back.searchParams.set('code', 'auth-code');
  back.searchParams.set('state', authorize.searchParams.get('state') ?? '');
  return ctx.app.request(`${back.pathname}${back.search}`, {
    headers: { Cookie: ctx.cookie, 'Sec-Fetch-Site': 'cross-site' },
  });
}

const sessionCookieOf = (res: Response) =>
  res.headers.get('set-cookie')?.match(/auth_session=([^;]+)/)?.[1] ?? '';

async function handleOf(device: string): Promise<string> {
  const res = await send(ctx.cookie, 'GET', '/api/v1/auth/sessions');
  const list = ((await res.json()) as { data: { id: string; device: string | null }[] }).data;
  return list.find((s) => s.device === device)?.id as string;
}

async function addUser(id: string) {
  await appContext()
    .asyncDb.insert(users)
    .values({ id, email: `${id}@example.com`, displayName: id });
  await assignServerRole(appContext().asyncDb, id, 'member');
}

describe('account security events', () => {
  test('ending a session is recorded with only that session’s coarse details', async () => {
    await otherSession();
    const res = await send(
      ctx.cookie,
      'DELETE',
      `/api/v1/auth/sessions/${await handleOf('Safari on iOS')}`
    );
    expect(res.status).toBe(204);

    const [event] = await events();
    expect(event).toMatchObject({
      kind: 'session_ended',
      device: 'Safari on iOS',
      network: '198.51.100.0/24',
      signInMethod: 'github',
      count: null,
    });
    expect(Object.keys(event ?? {}).sort()).toEqual(
      ['count', 'device', 'id', 'kind', 'network', 'occurredAt', 'session', 'signInMethod'].sort()
    );
  });

  test('signing out everywhere else is recorded with how many ended, and nothing when none did', async () => {
    expect((await send(ctx.cookie, 'DELETE', '/api/v1/auth/sessions')).status).toBe(200);
    expect(await events()).toEqual([]);

    await otherSession();
    await otherSession('Chrome on Windows');
    await send(ctx.cookie, 'DELETE', '/api/v1/auth/sessions');

    expect(await events()).toEqual([
      expect.objectContaining({ kind: 'other_sessions_ended', count: 2 }),
    ]);
  });

  test('unlinking is recorded, and a refused unlink is not', async () => {
    const github = await link('github', 'gh-1');
    const google = await link('google', 'g-1');
    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${github}`)).status).toBe(204);
    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${google}`)).status).toBe(400);

    expect(await events()).toEqual([
      expect.objectContaining({ kind: 'method_unlinked', signInMethod: 'github' }),
    ]);
  });

  test('linking a method is recorded', async () => {
    await linkWithGithub();

    expect(await events()).toEqual([
      expect.objectContaining({ kind: 'method_linked', signInMethod: 'github' }),
    ]);
  });

  test('a sign-in is recorded once per new browser, with only its family and a coarse network', async () => {
    await link('github', 'gh-1');
    expect((await signIn()).headers.get('location')).toContain('/dashboard');
    await signIn();
    await signIn(SAFARI_IOS);

    const list = (await events()).sort((x, y) => String(x.device).localeCompare(String(y.device)));
    expect(list.map((e) => [e.kind, e.device])).toEqual([
      ['signed_in_new_browser', 'Firefox on macOS'],
      ['signed_in_new_browser', 'Safari on iOS'],
    ]);
    expect(list[0]).toMatchObject({ network: '203.0.113.0/24', signInMethod: 'github' });
    const stored = JSON.stringify(await appContext().asyncDb.select().from(accountEvents));
    expect(stored).not.toContain(CLIENT_IP);
    expect(stored).not.toContain('Gecko');
  });

  test('the list holds only the caller’s own events, newest first, at most the limit', async () => {
    await addUser('someone-else');
    const old = Math.floor(Date.now() / 1000) - 1000;
    await appContext()
      .asyncDb.insert(accountEvents)
      .values([
        ...Array.from({ length: ACCOUNT_EVENT_LIST_LIMIT + 5 }, (_, i) => ({
          userId: ctx.user.id,
          kind: 'session_ended',
          occurredAt: old + i,
        })),
        { userId: 'someone-else', kind: 'method_linked', occurredAt: old + 999 },
      ]);

    const list = await events();
    expect(list).toHaveLength(ACCOUNT_EVENT_LIST_LIMIT);
    expect(list.every((e) => e.kind === 'session_ended')).toBe(true);
    expect(list[0]?.occurredAt).toBe(old + ACCOUNT_EVENT_LIST_LIMIT + 4);
  });

  test('the daily cleanup drops events past the keep window and keeps the rest', async () => {
    const now = Math.floor(Date.now() / 1000);
    const day = 24 * 60 * 60;
    await appContext()
      .asyncDb.insert(accountEvents)
      .values([
        {
          userId: ctx.user.id,
          kind: 'method_linked',
          occurredAt: now - 91 * day,
        },
        {
          userId: ctx.user.id,
          kind: 'method_unlinked',
          occurredAt: now - 89 * day,
        },
      ]);

    await purgeExpiredSessions();

    expect((await events()).map((e) => e.kind)).toEqual(['method_unlinked']);
  });

  test.each([
    [
      'ending a session',
      async () => {
        await otherSession();
        return send(
          ctx.cookie,
          'DELETE',
          `/api/v1/auth/sessions/${await handleOf('Safari on iOS')}`
        );
      },
      204,
    ],
    [
      'signing out everywhere else',
      async () => {
        await otherSession();
        return send(ctx.cookie, 'DELETE', '/api/v1/auth/sessions');
      },
      200,
    ],
    [
      'unlinking',
      async () => {
        const github = await link('github', 'gh-1');
        await link('google', 'g-1');
        return send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${github}`);
      },
      204,
    ],
    [
      'signing in',
      async () => {
        await link('github', 'gh-1');
        return signIn();
      },
      302,
    ],
  ])('if an event cannot be saved, %s still goes through', async (_label, act, status) => {
    const restore = await failWrites(ctx.sql, {
      name: 'block_events',
      table: 'account_events',
      event: 'INSERT',
      message: 'blocked for the test',
    });
    try {
      expect((await act()).status).toBe(status);
    } finally {
      await restore();
    }
  });

  test('if checking for a new browser fails, the sign-in still goes through', async () => {
    await link('github', 'gh-1');
    const db = appContext().asyncDb;
    const select = db.select.bind(db);
    spies.push(
      spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
        const query = (select as (...a: unknown[]) => { from: (t: unknown) => unknown })(...args);
        const from = query.from.bind(query);
        query.from = (table: unknown) => {
          if (table === accountEvents) throw new Error('lookup failed');
          return from(table);
        };
        return query;
      }) as typeof db.select)
    );

    const res = await signIn();

    expect(res.headers.get('location')).toContain('/dashboard');
    expect(sessionCookieOf(res)).not.toBe('');
  });

  test('a browser this account is already signed in with is not new, whatever else was recorded', async () => {
    await link('github', 'gh-1');
    await otherSession('Firefox on macOS');
    await appContext().asyncDb.insert(accountEvents).values({
      userId: ctx.user.id,
      kind: 'session_ended',
      occurredAt: 1,
      device: 'Safari on iOS',
    });

    await signIn();
    await signIn(SAFARI_IOS);

    expect((await events()).filter((e) => e.kind === 'signed_in_new_browser')).toEqual([
      expect.objectContaining({ device: 'Safari on iOS' }),
    ]);
  });

  test('another person signed in with the same browser does not hide a new browser here', async () => {
    await link('github', 'gh-1');
    await addUser('someone-else');
    const now = Math.floor(Date.now() / 1000);
    await appContext().sessions.create('someone-else', {
      createdAt: now,
      lastSeenAt: now,
      device: 'Firefox on macOS',
      network: null,
      signInMethod: 'google',
    });

    await signIn();

    expect(await events()).toEqual([
      expect.objectContaining({ kind: 'signed_in_new_browser', device: 'Firefox on macOS' }),
    ]);
  });

  test('a sign-in from a browser that cannot be named is not reported as new', async () => {
    await link('github', 'gh-1');
    await signIn('curl/8.0');
    expect(await events()).toEqual([]);
  });

  test('a link that fails to save records nothing', async () => {
    const restore = await failWrites(ctx.sql, {
      name: 'block_links',
      table: 'user_providers',
      event: 'INSERT',
      message: 'blocked for the test',
    });
    try {
      await linkWithGithub();
    } finally {
      await restore();
    }
    expect(await events()).toEqual([]);
  });

  test('a session another request ended first is not recorded twice', async () => {
    await otherSession();
    const handle = await handleOf('Safari on iOS');
    const db = appContext().asyncDb;
    const remove = db.delete.bind(db);
    spies.push(
      spyOn(db, 'delete').mockImplementation(((table: unknown) => {
        const query = (remove as (t: unknown) => { where: (c: unknown) => unknown })(table);
        if (table !== sessions) return query;
        const where = query.where.bind(query);
        query.where = (condition: unknown) =>
          where(and(condition as never, eq(sessions.id, 'already-gone')));
        return query;
      }) as typeof db.delete)
    );

    const res = await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${handle}`);

    expect(res.status).toBe(204);
    expect(await events()).toEqual([]);
  });

  test('the events list needs the same permission as managing sessions', () => {
    expect(ROUTE_PERMISSIONS['GET /api/v1/auth/events']).toBe('account.session.manage');
  });

  test('a signed-out request is refused', async () => {
    expect((await ctx.anon('GET', '/api/v1/auth/events')).status).toBe(401);
  });

  test('the demo garage cannot read events and records none', async () => {
    await appContext()
      .asyncDb.insert(users)
      .values({ id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo' })
      .onConflictDoNothing();
    await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'demo');
    const visitor = (await appContext().sessions.create(DEMO_USER_ID, {})).id;

    expect((await send(cookieFor(visitor), 'GET', '/api/v1/auth/events')).status).toBe(403);
    const { recordAccountEvent } = await import('../account-events');
    await recordAccountEvent(DEMO_USER_ID, 'session_ended');
    expect(
      await appContext()
        .asyncDb.select()
        .from(accountEvents)
        .where(eq(accountEvents.userId, DEMO_USER_ID))
    ).toEqual([]);
  });
});

describe('which session made each change', () => {
  interface WithSession extends EventView {
    session: { id: string; current: boolean } | null;
  }

  test('a new-browser sign-in points at that session until it ends, by handle only', async () => {
    await link('github', 'gh-1');
    const res = await signIn(SAFARI_IOS);
    const signedIn = sessionCookieOf(res);

    const [event] = (await events()) as WithSession[];
    const handle = await handleOf('Safari on iOS');
    expect(event?.session).toEqual({ id: handle, current: false });
    const stored = storedSessionId(signedIn);
    expect(JSON.stringify(event)).not.toContain(stored);
    expect(JSON.stringify(event)).not.toContain(signedIn);

    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${handle}`)).status).toBe(204);
    const after = (await events()) as WithSession[];
    expect(after.find((e) => e.kind === 'signed_in_new_browser')?.session).toBeNull();
  });

  test('ending this very session is still recorded, with no live session to point at', async () => {
    const res = await send(ctx.cookie, 'GET', '/api/v1/auth/sessions');
    const [mine] = ((await res.json()) as { data: { id: string }[] }).data;
    expect((await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${mine?.id}`)).status).toBe(
      204
    );
    const rows = await appContext()
      .asyncDb.select({ kind: accountEvents.kind })
      .from(accountEvents)
      .where(eq(accountEvents.userId, ctx.user.id));
    expect(rows).toEqual([{ kind: 'session_ended' }]);
  });

  test('ending another session from here is marked as this browser', async () => {
    await otherSession();
    await send(ctx.cookie, 'DELETE', `/api/v1/auth/sessions/${await handleOf('Safari on iOS')}`);
    const [event] = (await events()) as WithSession[];
    expect(event).toMatchObject({ kind: 'session_ended', session: { current: true } });
  });

  test('an event never points at another person’s session', async () => {
    await addUser('someone-else');
    const now = Math.floor(Date.now() / 1000);
    const theirs = await appContext().sessions.create('someone-else', {
      createdAt: now,
      lastSeenAt: now,
      device: 'Firefox on macOS',
      network: null,
      signInMethod: 'google',
    });
    await appContext()
      .asyncDb.insert(accountEvents)
      .values({
        userId: ctx.user.id,
        kind: 'method_linked',
        occurredAt: now,
        sessionId: storedSessionId(theirs.id),
      });

    const [event] = (await events()) as WithSession[];
    expect(event?.session).toBeNull();
  });

  test('changes made from this browser are marked as this browser', async () => {
    await otherSession();
    await send(ctx.cookie, 'DELETE', '/api/v1/auth/sessions');
    const [event] = (await events()) as WithSession[];
    expect(event?.session?.current).toBe(true);
  });

  test('linking and unlinking point at the session that did them', async () => {
    await linkWithGithub();
    const google = await link('google', 'g-1');
    await send(ctx.cookie, 'DELETE', `/api/v1/auth/accounts/${google}`);
    const list = (await events()) as WithSession[];
    expect(list.map((e) => [e.kind, e.session?.current])).toEqual(
      expect.arrayContaining([
        ['method_linked', true],
        ['method_unlinked', true],
      ])
    );
  });
});

describe('installed app sessions', () => {
  async function installedApp(sessionId: string) {
    const [row] = await appContext()
      .asyncDb.select({ installedApp: sessions.installedApp })
      .from(sessions)
      .where(eq(sessions.id, storedSessionId(sessionId)));
    return row?.installedApp;
  }

  test('a session opened from the installed app is marked so, and others are not', async () => {
    const browser = await otherSession('Chrome on Windows');
    const app = await otherSession();
    await send(cookieFor(browser), 'GET', '/api/v1/auth/me');
    await send(cookieFor(app), 'GET', '/api/v1/auth/me', { 'X-Vroom-App': 'installed' });

    expect(await installedApp(browser)).toBe(false);
    expect(await installedApp(app)).toBe(true);
    const res = await send(ctx.cookie, 'GET', '/api/v1/auth/sessions');
    const list = ((await res.json()) as { data: { device: string; installedApp: boolean }[] }).data;
    expect(list.find((s) => s.device === 'Safari on iOS')?.installedApp).toBe(true);
  });

  test('the demo garage is never marked', async () => {
    await appContext()
      .asyncDb.insert(users)
      .values({ id: DEMO_USER_ID, email: 'demo@example.com', displayName: 'Demo' })
      .onConflictDoNothing();
    await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'demo');
    const visitor = (await appContext().sessions.create(DEMO_USER_ID, {})).id;
    await send(cookieFor(visitor), 'GET', '/api/v1/auth/me', { 'X-Vroom-App': 'installed' });
    expect(await installedApp(visitor)).toBe(false);
  });

  test('an expired session is not marked', async () => {
    const app = await otherSession();
    await appContext()
      .asyncDb.update(sessions)
      .set({ expiresAt: Math.floor(Date.now() / 1000) - 60 } as never)
      .where(eq(sessions.id, storedSessionId(app)));
    const res = await send(cookieFor(app), 'GET', '/api/v1/auth/me', {
      'X-Vroom-App': 'installed',
    });
    expect(res.status).toBe(401);
    expect(await installedApp(app)).not.toBe(true);
  });

  test('any other value of the header is ignored', async () => {
    const app = await otherSession();
    await send(cookieFor(app), 'GET', '/api/v1/auth/me', { 'X-Vroom-App': 'yes' });
    expect(await installedApp(app)).toBe(false);
  });

  test('the browser may send the header across origins', async () => {
    const res = await ctx.app.request('/api/v1/auth/me', {
      method: 'OPTIONS',
      headers: {
        Origin: 'http://localhost:5173',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'x-vroom-app',
      },
    });
    expect((res.headers.get('access-control-allow-headers') ?? '').toLowerCase()).toContain(
      'x-vroom-app'
    );
  });
});
