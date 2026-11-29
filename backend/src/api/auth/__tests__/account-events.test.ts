import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { accountEvents, sessions, userProviders, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { ACCOUNT_EVENT_KEEP_DAYS, ACCOUNT_EVENT_LIST_LIMIT } from '../account-events';
import { DEMO_USER_ID } from '../demo';
import type { OAuthProviderConfig } from '../providers/types';
import { storedSessionId } from '../session-id';
import { purgeExpiredSessions } from '../session-purge';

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

const cookieFor = (sessionId: string) => `${appContext().lucia.sessionCookieName}=${sessionId}`;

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
    await appContext().lucia.createSession(ctx.user.id, {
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
      ['count', 'device', 'id', 'kind', 'network', 'occurredAt', 'signInMethod'].sort()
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
    const start = await send(ctx.cookie, 'GET', '/api/v1/auth/link/github');
    const authorize = new URL(start.headers.get('location') ?? '');
    const back = new URL(authorize.searchParams.get('redirect_uri') ?? '');
    back.searchParams.set('code', 'auth-code');
    back.searchParams.set('state', authorize.searchParams.get('state') ?? '');
    await ctx.app.request(`${back.pathname}${back.search}`, {
      headers: { Cookie: ctx.cookie, 'Sec-Fetch-Site': 'cross-site' },
    });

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
          occurredAt: now - (ACCOUNT_EVENT_KEEP_DAYS + 1) * day,
        },
        {
          userId: ctx.user.id,
          kind: 'method_unlinked',
          occurredAt: now - (ACCOUNT_EVENT_KEEP_DAYS - 1) * day,
        },
      ]);

    await purgeExpiredSessions();

    expect((await events()).map((e) => e.kind)).toEqual(['method_unlinked']);
  });

  test('if an event cannot be saved, the action still goes through', async () => {
    await otherSession();
    const restore = await failWrites(ctx.sql, {
      name: 'block_events',
      table: 'account_events',
      event: 'INSERT',
      message: 'blocked for the test',
    });
    try {
      const res = await send(
        ctx.cookie,
        'DELETE',
        `/api/v1/auth/sessions/${await handleOf('Safari on iOS')}`
      );
      expect(res.status).toBe(204);
    } finally {
      await restore();
    }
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
    const visitor = (await appContext().lucia.createSession(DEMO_USER_ID, {})).id;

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
