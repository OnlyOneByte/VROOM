import { describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { CONFIG } from '../../../config';
import { logger } from '../../../utils/logger';
import type { SessionValidator } from '../session-types';
import { validateAndRefreshSession } from '../utils';

const USER = { id: 'u-1' } as { id: string };

function makeSessions(opts: { validate: { session: unknown; user: unknown } }): {
  sessions: SessionValidator;
  calls: string[];
} {
  const calls: string[] = [];
  const sessions = {
    validate: (_id: string) => {
      calls.push('validate');
      return Promise.resolve(opts.validate);
    },
    invalidate: (_id: string) => {
      calls.push('invalidate');
      return Promise.resolve();
    },
  } as unknown as SessionValidator;
  return { sessions, calls };
}

function session(opts: { fresh: boolean; expiresInMs: number }) {
  return {
    id: 'session-1',
    userId: USER.id,
    fresh: opts.fresh,
    expiresAt: new Date(Date.now() + opts.expiresInMs),
  };
}

async function runWithContext(
  sessions: SessionValidator
): Promise<{ refreshed: boolean; setCookie: string }> {
  const app = new Hono();
  let refreshed = false;
  app.get('/', async (c) => {
    const result = await validateAndRefreshSession('sid', sessions, c);
    refreshed = result?.refreshed ?? false;
    return c.body(null, 204);
  });
  const res = await app.request('/');
  return { refreshed, setCookie: res.headers.get('set-cookie') ?? '' };
}

describe('validateAndRefreshSession', () => {
  test('an invalid session → null (no refresh attempted)', async () => {
    const { sessions, calls } = makeSessions({ validate: { session: null, user: null } });
    const result = await validateAndRefreshSession('bad', sessions);
    expect(result).toBeNull();
    expect(calls).toEqual(['validate']);
  });

  test('an untouched session is returned as-is (refreshed:false, no churn)', async () => {
    const untouched = session({ fresh: false, expiresInMs: CONFIG.auth.sessionDuration });
    const { sessions, calls } = makeSessions({ validate: { session: untouched, user: USER } });
    const result = await validateAndRefreshSession('ok', sessions);
    expect(result?.refreshed).toBe(false);
    expect(result?.session).toBe(untouched as never);
    expect(calls).toEqual(['validate']);
  });

  test('an untouched session emits no Set-Cookie', async () => {
    const untouched = session({ fresh: false, expiresInMs: CONFIG.auth.sessionDuration });
    const { sessions } = makeSessions({ validate: { session: untouched, user: USER } });
    const { refreshed, setCookie } = await runWithContext(sessions);
    expect(refreshed).toBe(false);
    expect(setCookie).toBe('');
  });

  test('a session the store JUST EXTENDED re-issues the cookie with the same id and the NEW expiry', async () => {
    const extended = session({ fresh: true, expiresInMs: CONFIG.auth.sessionDuration });
    const { sessions, calls } = makeSessions({ validate: { session: extended, user: USER } });
    const { refreshed, setCookie } = await runWithContext(sessions);

    expect(refreshed).toBe(true);
    expect(calls).toEqual(['validate']);
    expect(setCookie).toContain(`auth_session=${extended.id}`);
    expect(setCookie).toContain(`Max-Age=${CONFIG.auth.cookieMaxAge}`);
    expect(setCookie).toContain(`Expires=${extended.expiresAt.toUTCString()}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
  });

  test('the extended session is returned with the same id', async () => {
    const extended = session({ fresh: true, expiresInMs: CONFIG.auth.sessionDuration });
    const { sessions } = makeSessions({ validate: { session: extended, user: USER } });
    const result = await validateAndRefreshSession('sid', sessions);
    expect(result?.refreshed).toBe(true);
    expect(result?.session.id).toBe(extended.id);
    expect(result?.session.expiresAt).toEqual(extended.expiresAt);
  });

  test('the log line for an extended session names the user but not the session', async () => {
    const { sessions } = makeSessions({
      validate: { session: session({ fresh: true, expiresInMs: 1000 }), user: USER },
    });
    const infoSpy = spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await runWithContext(sessions);
      const logged = JSON.stringify(infoSpy.mock.calls);
      expect(logged).toContain(USER.id);
      expect(logged).not.toContain('session-1');
    } finally {
      infoSpy.mockRestore();
    }
  });
});
