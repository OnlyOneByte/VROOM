import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { userProviders, users } from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { DEMO_USER_EMAIL, DEMO_USER_ID } from '../../auth/demo-account';
import type { OAuthProviderConfig } from '../../auth/providers/types';
import { hasServerAdmin } from '../store';

let ctx: TestApp;
let githubAuthProvider: OAuthProviderConfig;
let githubApp: { clientId: string; clientSecret: string };
let config: { disableRateLimit: boolean; adminEmails: string[] };
let saved: { disableRateLimit: boolean; clientId: string; clientSecret: string };
const spies: { mockRestore: () => void }[] = [];

beforeEach(async () => {
  ctx = await createTestApp();
  config = (await import('../../../config')).CONFIG as unknown as typeof config;
  ({ githubAuthProvider, githubApp } = await import('../../auth/providers/github'));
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
    })
  );
  await ctx.sql.run('DELETE FROM role_assignments WHERE scope_id IS NULL AND role_id = ?', [
    'builtin_admin',
  ]);
  await ctx.sql.run('UPDATE server_settings SET admin_assigned_at = NULL');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  config.disableRateLimit = saved.disableRateLimit;
  config.adminEmails = [];
  githubApp.clientId = saved.clientId;
  githubApp.clientSecret = saved.clientSecret;
  ctx.close();
});

async function addAccount(
  id: string,
  email: string,
  extra: Partial<typeof users.$inferInsert> = {}
) {
  await appContext()
    .asyncDb.insert(users)
    .values({ id, email, displayName: id, ...extra });
  await appContext()
    .asyncDb.insert(userProviders)
    .values({
      userId: id,
      domain: 'auth',
      providerType: 'github',
      providerAccountId: `gh-${id}`,
      displayName: 'GitHub',
      credentials: '',
    });
}

async function signInAs(id: string, verifiedEmail: string): Promise<Response> {
  spies.push(
    spyOn(githubAuthProvider, 'fetchUserInfo').mockResolvedValue({
      providerAccountId: `gh-${id}`,
      email: verifiedEmail,
      displayName: id,
    })
  );
  const start = await ctx.app.request('/api/v1/auth/login/github');
  const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
  const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
  return ctx.app.request(`/api/v1/auth/callback/github?code=auth-code&state=${state}`, {
    headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
  });
}

async function isAdmin(id: string): Promise<boolean> {
  const row = await ctx.sql.get(
    'SELECT 1 AS yes FROM role_assignments WHERE user_id = ? AND role_id = ? AND scope_id IS NULL',
    [id, 'builtin_admin']
  );
  return row !== null;
}

describe('a listed admin account on a server with no admin yet', () => {
  test('a reserved account holding the admin role does not count as an admin', async () => {
    await appContext()
      .asyncDb.insert(users)
      .values({ id: DEMO_USER_ID, email: DEMO_USER_EMAIL, displayName: 'Demo' });
    await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'admin');
    expect(await hasServerAdmin(appContext().asyncDb)).toBe(false);
    config.adminEmails = ['boss@example.com'];
    await addAccount('boss', 'boss@example.com');
    await signInAs('boss', 'boss@example.com');
    expect(await isAdmin('boss')).toBe(true);
    expect(await hasServerAdmin(appContext().asyncDb)).toBe(true);
  });

  test('becomes admin when it signs in with that verified email', async () => {
    config.adminEmails = ['boss@example.com'];
    await addAccount('boss', 'boss@example.com');
    expect((await signInAs('boss', 'Boss@Example.com')).headers.get('location')).toContain(
      '/dashboard'
    );
    expect(await isAdmin('boss')).toBe(true);
    expect(
      await ctx.sql.all(
        "SELECT action, actor_kind AS kind, target_id AS target, details FROM audit_events WHERE action = 'admin.first_assigned'"
      )
    ).toEqual([
      {
        action: 'admin.first_assigned',
        kind: 'system',
        target: 'boss',
        details: '{"via":"sign_in"}',
      },
    ]);
  });

  test('does not become admin when the provider vouches for a different email', async () => {
    config.adminEmails = ['boss@example.com'];
    await addAccount('boss', 'boss@example.com');
    await signInAs('boss', 'someone-else@example.com');
    expect(await isAdmin('boss')).toBe(false);
  });

  test('a verified listed email on an account known by another email is not enough', async () => {
    config.adminEmails = ['boss@example.com'];
    await addAccount('other', 'other@example.com');
    await signInAs('other', 'boss@example.com');
    expect(await isAdmin('other')).toBe(false);
  });

  test('an unlisted account never becomes admin by signing in', async () => {
    config.adminEmails = ['boss@example.com'];
    await addAccount('other', 'other@example.com');
    await signInAs('other', 'other@example.com');
    expect(await isAdmin('other')).toBe(false);
  });

  test('a disabled or waiting listed account does not become admin', async () => {
    config.adminEmails = ['off@example.com', 'wait@example.com'];
    await addAccount('off', 'off@example.com', { disabledAt: new Date() });
    await addAccount('wait', 'wait@example.com', { pendingApprovalAt: new Date() });
    await signInAs('off', 'off@example.com');
    await signInAs('wait', 'wait@example.com');
    expect(await isAdmin('off')).toBe(false);
    expect(await isAdmin('wait')).toBe(false);
  });

  test('once an admin exists, or was ever assigned, a listed sign-in changes nothing', async () => {
    config.adminEmails = ['first@example.com', 'second@example.com'];
    await addAccount('first', 'first@example.com');
    await addAccount('second', 'second@example.com');
    await signInAs('first', 'first@example.com');
    await signInAs('second', 'second@example.com');
    expect(await isAdmin('first')).toBe(true);
    expect(await isAdmin('second')).toBe(false);

    await ctx.sql.run('DELETE FROM role_assignments WHERE role_id = ?', ['builtin_admin']);
    await signInAs('second', 'second@example.com');
    expect(await isAdmin('second')).toBe(false);
  });

  test('an existing admin blocks it even when no assignment was recorded', async () => {
    config.adminEmails = ['boss@example.com'];
    await addAccount('boss', 'boss@example.com');
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('ra-admin', ?, 'builtin_admin', NULL)",
      [ctx.user.id]
    );
    await signInAs('boss', 'boss@example.com');
    expect(await isAdmin('boss')).toBe(false);
  });

  test('without ADMIN_EMAILS, signing in never assigns an admin', async () => {
    await addAccount('boss', 'boss@example.com');
    await signInAs('boss', 'boss@example.com');
    expect(await isAdmin('boss')).toBe(false);
  });
});
