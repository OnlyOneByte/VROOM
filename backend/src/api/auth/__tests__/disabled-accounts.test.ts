import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { sessions, userProviders, users } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import type { OAuthProviderConfig } from '../providers/types';
import { storedSessionId } from '../session-id';
import { SESSION_COOKIE_NAME } from '../session-store';

let ctx: TestApp;
let githubAuthProvider: OAuthProviderConfig;
let githubApp: { clientId: string; clientSecret: string };
let config: { disableRateLimit: boolean };
let saved: { disableRateLimit: boolean; clientId: string; clientSecret: string };
const spies: { mockRestore: () => void }[] = [];

beforeEach(async () => {
  ctx = await createTestApp();
  config = (await import('../../../config')).CONFIG as unknown as typeof config;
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
  await appContext().asyncDb.insert(userProviders).values({
    userId: ctx.user.id,
    domain: 'auth',
    providerType: 'github',
    providerAccountId: 'gh-1',
    displayName: 'GitHub',
    credentials: '',
  });
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  config.disableRateLimit = saved.disableRateLimit;
  githubApp.clientId = saved.clientId;
  githubApp.clientSecret = saved.clientSecret;
  ctx.close();
});

const turnOff = (on = false) =>
  appContext()
    .asyncDb.update(users)
    .set({ disabledAt: on ? null : new Date() })
    .where(eq(users.id, ctx.user.id));

async function signIn(): Promise<Response> {
  const start = await ctx.app.request('/api/v1/auth/login/github');
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
  return ctx.app.request(`/api/v1/auth/callback/github?code=auth-code&state=${state}`, {
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
}

const sessionCookieOf = (res: Response) =>
  res.headers.get('set-cookie')?.match(/auth_session=([^;]+)/)?.[1] ?? '';

async function sessionCount(): Promise<number> {
  return (
    await appContext()
      .asyncDb.select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, ctx.user.id))
  ).length;
}

describe('a turned-off account', () => {
  test('is refused on its existing session, which is then ended', async () => {
    expect((await ctx.authed('GET', '/api/v1/auth/me')).status).toBe(200);
    await turnOff();

    expect((await ctx.authed('GET', '/api/v1/auth/me')).status).toBe(401);
    expect((await ctx.authed('GET', '/api/v1/vehicles')).status).toBe(401);
    expect((await ctx.authed('GET', '/api/v1/auth/sessions')).status).toBe(401);
    expect(await sessionCount()).toBe(0);
  });

  test('cannot sign in, and gets the turned-off message', async () => {
    await turnOff();
    const before = await sessionCount();
    const res = await signIn();
    expect(res.headers.get('location')).toContain('auth_error=account_disabled');
    expect(sessionCookieOf(res)).toBe('');
    expect(await sessionCount()).toBe(before);
  });

  test('a sign-in that is under way when the account is turned off gets no session', async () => {
    const store = appContext().sessions;
    const original = store.create.bind(store);
    spies.push(
      spyOn(store, 'create').mockImplementation(async (...args) => {
        const session = await original(...args);
        await turnOff();
        return session;
      })
    );
    const before = await sessionCount();
    const res = await signIn();
    expect(sessionCookieOf(res)).toBe('');
    expect(await sessionCount()).toBe(before);
  });

  test('its calendar feed link stops working', async () => {
    const created = await ctx.authed('POST', '/api/v1/calendar/feed', {});
    const path = ((await created.json()) as { data: { path: string } }).data.path;
    const url = path.startsWith('/api/') ? path : `/api/v1${path}`;
    expect((await ctx.app.request(url)).status).toBe(200);

    await turnOff();

    expect((await ctx.app.request(url)).status).toBe(404);
  });

  test('works again once it is turned back on', async () => {
    await turnOff();
    await turnOff(true);
    const res = await signIn();
    expect(res.headers.get('location')).toContain('/dashboard');
    const cookie = sessionCookieOf(res);
    const me = await ctx.app.request('/api/v1/auth/me', {
      headers: { Cookie: `${SESSION_COOKIE_NAME}=${cookie}` },
    });
    expect(me.status).toBe(200);
  });

  test('the session row of a turned-off account is gone after one refused request', async () => {
    const id = ctx.cookie.split('=')[1] as string;
    await turnOff();
    await ctx.authed('GET', '/api/v1/auth/me');
    const rows = await appContext()
      .asyncDb.select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.id, storedSessionId(id)));
    expect(rows).toEqual([]);
  });
});
