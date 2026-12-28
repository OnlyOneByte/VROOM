import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { sessions } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { DEMO_SESSION_PREFIX } from '../demo-session-id';
import { hashStoredSessionIds, STORED_SESSION_PREFIX, storedSessionId } from '../session-id';
import { purgeExpiredSessions } from '../session-purge';
import { SESSION_COOKIE_NAME } from '../session-store';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const DAY_SECONDS = 24 * 60 * 60;
const cookieName = () => SESSION_COOKIE_NAME;
const cookieValue = () => ctx.cookie.split('=')[1] as string;

async function storedIds(): Promise<string[]> {
  const rows = await appContext()
    .asyncDb.select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, ctx.user.id));
  return rows.map((row) => row.id);
}

function withCookie(value: string): Promise<Response> {
  return Promise.resolve(
    ctx.app.request('/api/v1/vehicles', { headers: { Cookie: `${cookieName()}=${value}` } })
  );
}

async function insertPlainSession(id: string, expiresAtSeconds: number): Promise<void> {
  await appContext()
    .asyncDb.insert(sessions)
    .values({ id, userId: ctx.user.id, expiresAt: expiresAtSeconds });
}

describe('sign-in sessions at rest', () => {
  test('the database keeps only a one-way form of each session, never the cookie value', async () => {
    const ids = await storedIds();
    expect(ids).toEqual([storedSessionId(cookieValue())]);
    expect(ids[0]).not.toContain(cookieValue());
    expect(ids[0]?.startsWith(STORED_SESSION_PREFIX)).toBe(true);
  });

  test('a value read from the database cannot be used as a cookie', async () => {
    const [stored] = await storedIds();
    expect((await withCookie(stored as string)).status).toBe(401);
    expect((await withCookie(cookieValue())).status).toBe(200);
  });

  test('a session created before the upgrade still works after it, and the upgrade runs once', async () => {
    const before = 'pre-upgrade-session-id-0000000000000001';
    await insertPlainSession(before, Math.floor(Date.now() / 1000) + 30 * DAY_SECONDS);

    expect(await hashStoredSessionIds(appContext().asyncDb)).toBe(1);
    expect(await storedIds()).toContain(storedSessionId(before));
    expect(await storedIds()).not.toContain(before);
    expect((await withCookie(before)).status).toBe(200);
    expect((await withCookie(cookieValue())).status).toBe(200);

    expect(await hashStoredSessionIds(appContext().asyncDb)).toBe(0);
    expect((await withCookie(before)).status).toBe(200);
  });

  test('a demo session from before the upgrade keeps its own expiry', async () => {
    const live = `${DEMO_SESSION_PREFIX}${Date.now()}_pre`;
    const store = appContext().sessions;
    await appContext()
      .asyncDb.insert(sessions)
      .values({ id: live, userId: ctx.user.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    await hashStoredSessionIds(appContext().asyncDb);
    expect((await store.validate(live)).session?.id).toBe(live);

    const old = `${DEMO_SESSION_PREFIX}${Date.now() - 30 * DAY_SECONDS * 1000}_pre`;
    await appContext()
      .asyncDb.insert(sessions)
      .values({ id: old, userId: ctx.user.id, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    await hashStoredSessionIds(appContext().asyncDb);
    expect((await store.validate(old)).session).toBeNull();
    expect(await storedIds()).not.toContain(storedSessionId(old));
  });

  test('signing out removes the stored session', async () => {
    const res = await ctx.authed('POST', '/api/v1/auth/logout');
    expect(res.status).toBe(200);
    expect(await storedIds()).toEqual([]);
    expect((await withCookie(cookieValue())).status).toBe(401);
  });

  test('the daily cleanup removes expired sessions and keeps live ones', async () => {
    await insertPlainSession(storedSessionId('expired-one'), Math.floor(Date.now() / 1000) - 60);
    await purgeExpiredSessions();
    expect(await storedIds()).toEqual([storedSessionId(cookieValue())]);
  });
});
