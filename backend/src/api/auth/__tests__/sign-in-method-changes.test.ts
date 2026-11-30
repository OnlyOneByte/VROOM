import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { sessions, userProviders, users } from '../../../db/schema';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import type { OAuthProviderConfig } from '../providers/types';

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

async function link(
  providerType: string,
  accountId: string,
  userId = ctx.user.id
): Promise<string> {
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

function unlink(id: string): Promise<Response> {
  return Promise.resolve(
    ctx.app.request(`/api/v1/auth/accounts/${id}`, {
      method: 'DELETE',
      headers: { Cookie: ctx.cookie, 'Sec-Fetch-Site': 'same-origin' },
    })
  );
}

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

async function githubSessions(): Promise<number> {
  const rows = await appContext()
    .asyncDb.select({ id: sessions.id })
    .from(sessions)
    .where(and(eq(sessions.userId, ctx.user.id), eq(sessions.signInMethod, 'github')));
  return rows.length;
}

function whenSessionIsCreated(run: 'before' | 'after', step: () => Promise<unknown>) {
  const lucia = appContext().lucia;
  const original = lucia.createSession.bind(lucia);
  const spy = spyOn(lucia, 'createSession').mockImplementation(async (...args) => {
    if (run === 'before') await step();
    const session = await original(...args);
    if (run === 'after') await step();
    return session;
  });
  spies.push(spy);
}

describe('sign-in method changes', () => {
  test('a sign-in still works while its method stays linked', async () => {
    await link('github', 'gh-1');
    const res = await signIn();
    expect(res.headers.get('location')).toContain('/dashboard');
    expect(sessionCookieOf(res)).not.toBe('');
    expect(await githubSessions()).toBe(1);
  });

  test('a sign-in that finishes after its method was removed gets no session', async () => {
    const github = await link('github', 'gh-1');
    await link('google', 'g-1');
    whenSessionIsCreated('before', async () => expect((await unlink(github)).status).toBe(204));

    const res = await signIn();

    expect(res.headers.get('location')).toContain('auth_error=invalid_state');
    expect(sessionCookieOf(res)).toBe('');
    expect(await githubSessions()).toBe(0);
  });

  test('a method removed just after a sign-in saves its session still ends that session', async () => {
    const github = await link('github', 'gh-1');
    await link('google', 'g-1');
    whenSessionIsCreated('after', async () => expect((await unlink(github)).status).toBe(204));

    await signIn();

    expect(await githubSessions()).toBe(0);
  });

  test.each([
    [
      'its identity now belongs to someone else',
      async () => {
        await appContext()
          .asyncDb.insert(users)
          .values({ id: 'someone-else', email: 'else@example.com', displayName: 'Else' });
        await link('github', 'gh-1', 'someone-else');
      },
    ],
    ['another account of the same method is still linked', () => link('github', 'gh-2')],
    ['the same account id is linked under another method', () => link('google', 'gh-1')],
  ])(
    'a sign-in whose own link was removed gets no session, even when %s',
    async (_label, replace) => {
      const github = await link('github', 'gh-1');
      await link('google', 'g-1');
      whenSessionIsCreated('before', async () => {
        expect((await unlink(github)).status).toBe(204);
        await replace();
      });

      const res = await signIn();

      expect(res.headers.get('location')).toContain('auth_error=invalid_state');
      expect(sessionCookieOf(res)).toBe('');
      expect(await githubSessions()).toBe(0);
    }
  );

  test('removing two methods at once always leaves one to sign in with', async () => {
    const github = await link('github', 'gh-1');
    const google = await link('google', 'g-1');

    const results = await Promise.all([unlink(github), unlink(google)]);

    expect(results.map((r) => r.status).sort()).toEqual([204, 400]);
    const left = await appContext()
      .asyncDb.select({ id: userProviders.id })
      .from(userProviders)
      .where(and(eq(userProviders.userId, ctx.user.id), eq(userProviders.domain, 'auth')));
    expect(left).toHaveLength(1);
  });

  test.if(ON_POSTGRES)(
    'on Postgres, removing a method and finishing a sign-in both hold the account first',
    async () => {
      const { PGlite } = await import('@electric-sql/pglite');
      const seen: string[] = [];
      const original = PGlite.prototype.query;
      spies.push(
        spyOn(PGlite.prototype, 'query').mockImplementation(function (
          this: InstanceType<typeof PGlite>,
          text: string,
          ...rest: unknown[]
        ) {
          seen.push(text);
          return (original as (...a: unknown[]) => unknown).call(this, text, ...rest);
        } as typeof original)
      );
      const hold = (from: number) =>
        seen.slice(from).findIndex((q) => /FOR NO KEY UPDATE/i.test(q) && /from users/i.test(q));
      const firstMethodRead = (from: number) =>
        seen.slice(from).findIndex((q) => /from "user_providers"/i.test(q));

      const github = await link('github', 'gh-1');
      await link('google', 'g-1');
      let start = seen.length;
      await signIn();
      const signInHold = hold(start);
      expect(signInHold).toBeGreaterThanOrEqual(0);

      start = seen.length;
      expect((await unlink(github)).status).toBe(204);
      const unlinkHold = hold(start);
      expect(unlinkHold).toBeGreaterThanOrEqual(0);
      expect(unlinkHold).toBeLessThan(firstMethodRead(start));
    }
  );
});
