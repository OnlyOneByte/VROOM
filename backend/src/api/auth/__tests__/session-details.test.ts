import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { sessions } from '../../../db/schema';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { coarseNetworkOf } from '../../../utils/client-ip';
import { deviceLabelOf } from '../../../utils/device-label';
import type { OAuthProviderConfig } from '../providers/types';
import { LAST_SEEN_STEP_SECONDS, sessionDetailsOf } from '../session-details';
import { storedSessionId } from '../session-id';

const FIREFOX_MAC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 14.6; rv:133.0) Gecko/20100101 Firefox/133.0';
const CLIENT_IP = '203.0.113.77';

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
      providerAccountId: 'gh-details',
      email: 'details@example.com',
      displayName: 'Detail Person',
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

async function signInWithBrowser(): Promise<string> {
  const start = await ctx.app.request('/api/v1/auth/login/github', {}, socketFrom(CLIENT_IP));
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
  const res = await ctx.app.request(
    `/api/v1/auth/callback/github?code=auth-code&state=${state}`,
    { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin', 'User-Agent': FIREFOX_MAC } },
    socketFrom(CLIENT_IP)
  );
  expect(res.status).toBe(302);
  const sessionId = res.headers.get('set-cookie')?.match(/auth_session=([^;]+)/)?.[1];
  expect(sessionId, 'sign-in should set a session cookie').toBeTruthy();
  return sessionId as string;
}

async function rowOf(sessionId: string) {
  const [row] = await appContext()
    .asyncDb.select()
    .from(sessions)
    .where(eq(sessions.id, storedSessionId(sessionId)));
  return row;
}

describe('session details', () => {
  test('a sign-in records only the browser family, a truncated address, the method and the times', async () => {
    const before = Math.floor(Date.now() / 1000);
    const row = await rowOf(await signInWithBrowser());

    expect(row?.device).toBe('Firefox on macOS');
    expect(row?.network).toBe('203.0.113.0/24');
    expect(row?.signInMethod).toBe('github');
    expect(row?.createdAt).toBeGreaterThanOrEqual(before);
    expect(row?.lastSeenAt).toBe(row?.createdAt);
    expect(JSON.stringify(row)).not.toContain(CLIENT_IP);
    expect(JSON.stringify(row)).not.toContain('Gecko');
  });

  test('no log line carries the address, the network or the browser string', async () => {
    const { logger } = await import('../../../utils/logger');
    const seen: unknown[] = [];
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      spies.push(
        spyOn(logger, level).mockImplementation((...args: unknown[]) => {
          seen.push(args);
        })
      );
    }
    const sessionId = await signInWithBrowser();
    await ctx.app.request('/api/v1/vehicles', {
      headers: { Cookie: `${appContext().lucia.sessionCookieName}=${sessionId}` },
    });

    const logged = JSON.stringify(seen);
    for (const secret of [CLIENT_IP, '203.0.113.0/24', 'Firefox on macOS', FIREFOX_MAC]) {
      expect(logged).not.toContain(secret);
    }
  });

  test('last seen moves forward only after the step, so requests do not write on every call', async () => {
    const sessionId = await signInWithBrowser();
    const cookie = `${appContext().lucia.sessionCookieName}=${sessionId}`;
    const stale = Math.floor(Date.now() / 1000) - LAST_SEEN_STEP_SECONDS - 60;
    const recent = Math.floor(Date.now() / 1000) - 60;

    await appContext()
      .asyncDb.update(sessions)
      .set({ lastSeenAt: recent })
      .where(eq(sessions.id, storedSessionId(sessionId)));
    await ctx.app.request('/api/v1/vehicles', { headers: { Cookie: cookie } });
    expect((await rowOf(sessionId))?.lastSeenAt).toBe(recent);

    await appContext()
      .asyncDb.update(sessions)
      .set({ lastSeenAt: stale })
      .where(eq(sessions.id, storedSessionId(sessionId)));
    await ctx.app.request('/api/v1/vehicles', { headers: { Cookie: cookie } });
    expect((await rowOf(sessionId))?.lastSeenAt).toBeGreaterThan(recent);
  });

  test('the details go with the session: signing out deletes them', async () => {
    const sessionId = await signInWithBrowser();
    await ctx.app.request('/api/v1/auth/logout', {
      method: 'POST',
      headers: {
        Cookie: `${appContext().lucia.sessionCookieName}=${sessionId}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    expect(await rowOf(sessionId)).toBeUndefined();
  });

  test('a demo session records no device or address', () => {
    const details = sessionDetailsOf(null, 'demo');
    expect(details.device).toBeNull();
    expect(details.network).toBeNull();
    expect(details.signInMethod).toBe('demo');
  });
});

describe('coarseNetworkOf', () => {
  test.each([
    ['203.0.113.77', '203.0.113.0/24'],
    ['10.1.2.3', '10.1.2.0/24'],
    ['2001:db8:abcd:12:3456:789a:bcde:f012', '2001:db8:abcd::/48'],
    ['2001:db8::1', '2001:db8:0::/48'],
    ['::ffff:198.51.100.9', '198.51.100.0/24'],
    ['fe80::1%eth0', 'fe80:0:0::/48'],
  ])('%s keeps only %s', (ip, expected) => {
    expect(coarseNetworkOf(ip)).toBe(expected);
  });

  test.each(['unknown', '', 'not-an-ip'])('%p stores nothing', (ip) => {
    expect(coarseNetworkOf(ip)).toBeNull();
  });
});

describe('deviceLabelOf', () => {
  test.each([
    [FIREFOX_MAC, 'Firefox on macOS'],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Chrome on Windows',
    ],
    [
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0',
      'Edge on Windows',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'Safari on iOS',
    ],
    [
      'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
      'Chrome on Android',
    ],
    ['curl/8.5.0', null],
  ])('%s reads as %p', (userAgent, expected) => {
    expect(deviceLabelOf(userAgent)).toBe(expected);
  });

  test('a missing user agent stores nothing', () => {
    expect(deviceLabelOf(undefined)).toBeNull();
  });
});
