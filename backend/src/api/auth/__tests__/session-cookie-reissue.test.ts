import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { storedSessionId } from '../session-id';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function sessionId(): string {
  const value = ctx.cookie.split('=')[1];
  expect(value, 'harness cookie should carry a session id').toBeTruthy();
  return value;
}

// The sessions table stores expiry in epoch seconds.
async function storedExpiry(id: string): Promise<number> {
  const row = (await ctx.sql.get('SELECT expires_at FROM sessions WHERE id = ?', [
    storedSessionId(id),
  ])) as {
    expires_at: number;
  } | null;
  expect(row, 'session row should exist').not.toBeNull();
  return Number(row?.expires_at) * 1000;
}

async function setStoredExpiry(id: string, atMs: number): Promise<void> {
  await ctx.sql.run('UPDATE sessions SET expires_at = ? WHERE id = ?', [
    Math.floor(atMs / 1000),
    storedSessionId(id),
  ]);
}

const HOUR = 60 * 60 * 1000;

describe('session cookie re-issue', () => {
  test('a request on a past-half-life session re-issues the cookie with the extended expiry', async () => {
    const id = sessionId();
    const nearExpiry = Date.now() + 20 * HOUR;
    await setStoredExpiry(id, nearExpiry);

    const res = await ctx.authed('GET', '/api/v1/vehicles');
    expect(res.status).toBe(200);

    const extended = await storedExpiry(id);
    expect(extended).toBeGreaterThan(nearExpiry + 20 * 24 * HOUR);

    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(
      setCookie,
      'an extended session must re-issue its cookie, or the browser drops a still-valid login'
    ).toContain(id);
    expect(setCookie).toContain(`Expires=${new Date(extended).toUTCString()}`);
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');

    expect((await ctx.authed('GET', '/api/v1/vehicles')).status).toBe(200);
  });

  test('POST /auth/refresh on a past-half-life session re-issues the cookie too', async () => {
    const id = sessionId();
    await setStoredExpiry(id, Date.now() + 20 * HOUR);

    const res = await ctx.authed('POST', '/api/v1/auth/refresh');
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie') ?? '';
    expect(setCookie, 'the refresh endpoint must be able to extend the browser cookie').toContain(
      id
    );
    expect(setCookie).toContain(`Expires=${new Date(await storedExpiry(id)).toUTCString()}`);
  });

  test('a freshly-minted session re-issues nothing', async () => {
    const res = await ctx.authed('GET', '/api/v1/vehicles');
    expect(res.status).toBe(200);
    expect(res.headers.get('set-cookie')).toBeNull();
  });
});
