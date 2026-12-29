import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { sessions, userProviders } from '../../../db/schema';
import {
  createTestApp,
  json,
  ON_POSTGRES,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { recordAccountEvent } from '../account-events';

type Budget = { sqlite: number; postgres: number; detached: number };

const budgets: { routes: Record<string, Budget> } = await Bun.file(
  `${import.meta.dir}/../../../../query-budgets.json`
).json();

const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const GOOGLE_AUTHORIZE_HOST = 'accounts.google.com';

type MutableAuthConfig = { auth: Record<string, string | undefined> };

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function measure(key: string, path: string) {
  const trace = await traceRequest(() => ctx.authed('GET', path));
  const budget = budgets.routes[key];
  expect(budget, `${key} needs a budget in query-budgets.json`).toBeDefined();
  expect(trace.roundTrips, `${key} round trips on ${DB}`).toBe(budget?.[DB] as number);
  expect(trace.detached, `${key} detached round trips on ${DB}`).toBe(budget?.detached as number);
  return trace;
}

async function ownProviderRows(): Promise<number> {
  const rows = await appContext()
    .asyncDb.select({ id: userProviders.id })
    .from(userProviders)
    .where(eq(userProviders.userId, ctx.user.id));
  return rows.length;
}

describe('auth GET round trips in their budget scenarios', () => {
  test('capabilities: signed-in user, default config', async () => {
    const res = await ctx.authed('GET', '/api/v1/auth/capabilities');
    expect(res.status).toBe(200);
    const trace = await measure('GET /api/v1/auth/capabilities', '/api/v1/auth/capabilities');
    expect(trace.status).toBe(200);
  });

  test('sessions: signed-in user with 2 sessions', async () => {
    await requestAs(ctx, ctx.user.id);
    const own = await appContext()
      .asyncDb.select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, ctx.user.id));
    expect(own).toHaveLength(2);
    const trace = await measure('GET /api/v1/auth/sessions', '/api/v1/auth/sessions');
    expect(trace.status).toBe(200);
    const body = await json<{ data: unknown[] }>(await ctx.authed('GET', '/api/v1/auth/sessions'));
    expect(body.data).toHaveLength(2);
  });

  test('events: signed-in user with 3 auth events', async () => {
    for (const kind of ['method_linked', 'session_ended', 'other_sessions_ended'] as const) {
      await recordAccountEvent(ctx.user.id, kind);
    }
    const trace = await measure('GET /api/v1/auth/events', '/api/v1/auth/events');
    expect(trace.status).toBe(200);
    const body = await json<{ data: unknown[] }>(await ctx.authed('GET', '/api/v1/auth/events'));
    expect(body.data).toHaveLength(3);
  });

  test('accounts: signed-in user with 1 linked Google account', async () => {
    await appContext()
      .asyncDb.insert(userProviders)
      .values({
        userId: ctx.user.id,
        domain: 'auth',
        providerType: 'google',
        providerAccountId: 'google-account-1',
        displayName: 'Google',
        credentials: '',
        config: { email: 'linked@example.com' },
      });
    const trace = await measure('GET /api/v1/auth/accounts', '/api/v1/auth/accounts');
    expect(trace.status).toBe(200);
    const body = await json<{ data: { providerType: string; email: string }[] }>(
      await ctx.authed('GET', '/api/v1/auth/accounts')
    );
    expect(body.data).toEqual([
      expect.objectContaining({ providerType: 'google', email: 'linked@example.com' }),
    ]);
  });

  describe('link start with Google sign-in configured', () => {
    const CREDENTIAL_KEYS = ['googleClientId', 'googleClientSecret'] as const;
    let config: MutableAuthConfig;
    let saved: Record<string, string | undefined>;

    beforeEach(async () => {
      config = (await import('../../../config')).CONFIG as unknown as MutableAuthConfig;
      saved = Object.fromEntries(CREDENTIAL_KEYS.map((key) => [key, config.auth[key]]));
      for (const key of CREDENTIAL_KEYS) config.auth[key] = `test-${key}`;
    });

    afterEach(() => {
      Object.assign(config.auth, saved);
    });

    test('link/:authProvider: provider google, signed in, no existing link', async () => {
      expect(await ownProviderRows()).toBe(0);
      const trace = await measure(
        'GET /api/v1/auth/link/:authProvider',
        '/api/v1/auth/link/google'
      );
      expect(trace.status).toBe(302);
      const res = await ctx.authed('GET', '/api/v1/auth/link/google');
      const location = new URL(res.headers.get('location') ?? '');
      expect(location.host).toBe(GOOGLE_AUTHORIZE_HOST);
      expect(location.searchParams.get('state')).toBeTruthy();
    });
  });

  test('providers/connect/google: signed in, no provider connected', async () => {
    expect(await ownProviderRows()).toBe(0);
    const path = '/api/v1/auth/providers/connect/google?returnTo=%2Fsettings&nonce=budget-nonce';
    const trace = await measure('GET /api/v1/auth/providers/connect/google', path);
    expect(trace.status).toBe(302);
    const res = await ctx.authed('GET', path);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.host).toBe(GOOGLE_AUTHORIZE_HOST);
    expect(location.searchParams.get('access_type')).toBe('offline');
  });
});
