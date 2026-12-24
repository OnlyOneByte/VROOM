import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { userProviders } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { purgeAccount } from '../deletion-purge';
import type { OAuthProviderConfig } from '../providers/types';

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const placeholder = (part: string) => ['fake', part].join('-');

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
  githubApp.clientId = placeholder('id');
  githubApp.clientSecret = placeholder('app');
  spies.push(
    spyOn(githubAuthProvider, 'validateAuthorizationCode').mockResolvedValue({
      accessToken: placeholder('access'),
    }),
    spyOn(githubAuthProvider, 'fetchUserInfo').mockResolvedValue({
      providerAccountId: 'gh-leaving',
      email: ctx.user.email,
      displayName: 'Test User',
    })
  );
  await appContext().asyncDb.insert(userProviders).values({
    userId: ctx.user.id,
    domain: 'auth',
    providerType: 'github',
    providerAccountId: 'gh-leaving',
    displayName: 'github',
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

async function signIn(): Promise<Response> {
  const start = await ctx.app.request('/api/v1/auth/login/github');
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
  return ctx.app.request(`/api/v1/auth/callback/github?code=auth-code&state=${state}`, {
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
}

async function dueNow(): Promise<Date> {
  const due = Math.floor(Date.now() / 1000) - 60;
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
    [due - WEEK_SECONDS, due, ctx.user.id]
  );
  return new Date(due * 1000);
}

describe('signing in while the account is purged', () => {
  test('a purge that lands before the sign-in session is saved gets the sign-in refusal', async () => {
    const due = await dueNow();
    const lucia = appContext().lucia;
    const original = lucia.createSession.bind(lucia);
    const outcomes: string[] = [];
    spies.push(
      spyOn(lucia, 'createSession').mockImplementation(async (...args) => {
        outcomes.push(await purgeAccount(ctx.user.id, due));
        return original(...args);
      })
    );

    const res = await signIn();

    expect(outcomes).toEqual(['purged']);
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('auth_error=invalid_state');
    expect(res.headers.get('set-cookie') ?? '').not.toContain('auth_session=');
    expect(await ctx.sql.all('SELECT id FROM users WHERE id = ?', [ctx.user.id])).toEqual([]);
    expect(await ctx.sql.all('SELECT id FROM sessions WHERE user_id = ?', [ctx.user.id])).toEqual(
      []
    );
  });

  test('a sign-in before the purge cancels the request and keeps the account', async () => {
    const due = await dueNow();
    const res = await signIn();
    expect(res.headers.get('location')).toContain('/dashboard');
    expect(await purgeAccount(ctx.user.id, due)).toBe('not_due');
    expect(
      await ctx.sql.all('SELECT deletion_due_at AS due FROM users WHERE id = ?', [ctx.user.id])
    ).toEqual([{ due: null }]);
  });
});
