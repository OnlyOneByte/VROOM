import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { isPublicRule, ROUTE_PERMISSIONS } from '../../../permissions/route-map';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { defaultPrivateProviderEndpoints } from '../../../test-helpers/outbound';
import { seedVehicle } from '../../../test-helpers/seed';
import { SIGNUP_MODES } from '../policy';

let ctx: TestApp;
let resolveNewUser: typeof import('../../auth/new-user').resolveNewUser;
let frontend: string;
let signupConfig: { mode?: string; allowedDomains?: string };
let adminConfig: { adminEmails: string[] };
let admin: RequestFn;

async function asyncDb() {
  return (await import('../../../app-context')).appContext().asyncDb;
}

let identity = 0;
function signUp(email: string) {
  identity++;
  return resolveNewUser('google', {
    providerAccountId: `g-${identity}`,
    email,
    displayName: `Person ${identity}`,
  });
}

async function setMode(mode: string, domains = ''): Promise<void> {
  await ctx.sql.run(
    'UPDATE server_settings SET signup_mode = ?, allowed_email_domains = ? WHERE id = 1',
    [mode, domains]
  );
}

async function userByEmail(email: string) {
  return (await ctx.sql.get(
    'SELECT id, pending_approval_at AS pending FROM users WHERE email = ?',
    [email]
  )) as { id: string; pending: number | null } | null;
}

const WAITING_MAY_USE = new Set([
  'GET /api/v1/auth/me',
  'POST /api/v1/auth/logout',
  'GET /api/v1/auth/capabilities',
  'POST /api/v1/auth/refresh',
  'GET /api/v1/auth/callback/link/:authProvider',
  'GET /api/v1/auth/callback/provider/google',
]);

async function shareHolder(shareId: string): Promise<string | null> {
  return (
    (await ctx.sql.get('SELECT shared_with_id AS id FROM vehicle_shares WHERE id = ?', [
      shareId,
    ])) as {
      id: string | null;
    }
  ).id;
}

async function serverRoles(userId: string): Promise<string[]> {
  return (
    (await ctx.sql.all(
      'SELECT role_id AS r FROM role_assignments WHERE user_id = ? AND scope_id IS NULL ORDER BY r',
      [userId]
    )) as { r: string }[]
  ).map((row) => row.r);
}

beforeEach(async () => {
  ctx = await createTestApp();
  ({ resolveNewUser } = await import('../../auth/new-user'));
  const { CONFIG } = await import('../../../config');
  frontend = CONFIG.frontend.url;
  signupConfig = CONFIG.signup as typeof signupConfig;
  adminConfig = CONFIG as typeof adminConfig;
  const { assignServerRole } = await import('../../../permissions/grants');
  await assignServerRole(await asyncDb(), ctx.user.id, 'admin');
  admin = ctx.authed;
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  signupConfig.mode = undefined;
  signupConfig.allowedDomains = undefined;
  adminConfig.adminEmails = [];
  ctx.close();
});

describe('sign-up modes', () => {
  test('open admits a new member', async () => {
    await setMode('open');
    expect(await signUp('open@example.com')).toHaveProperty('userId');
    const user = await userByEmail('open@example.com');
    expect(user?.pending).toBeNull();
    expect(await serverRoles(user?.id ?? '')).toEqual(['builtin_member']);
  });

  test.each([
    ['invite', 'signup_invite_required'],
    ['closed', 'signup_closed'],
  ])('%s refuses a stranger with a clear reason and no user row', async (mode, code) => {
    await setMode(mode);
    expect(await signUp('stranger@example.com')).toEqual({
      redirect: `${frontend}/auth?auth_error=${code}`,
    });
    expect(await userByEmail('stranger@example.com')).toBeNull();
  });

  test('allowed domains admit listed domains only', async () => {
    await setMode('open', 'example.com');
    expect(await signUp('ok@example.com')).toHaveProperty('userId');
    expect(await signUp('no@elsewhere.invalid')).toEqual({
      redirect: `${frontend}/auth?auth_error=signup_domain_not_allowed`,
    });
    expect(await userByEmail('no@elsewhere.invalid')).toBeNull();
  });

  test('a pending vehicle-share invite from an active owner admits its email in invite only', async () => {
    await setMode('invite');
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2018 });
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email) VALUES ('s1', ?, ?, 'viewer', 'pending', 'friend@example.com')",
      [vehicleId, ctx.user.id]
    );
    expect(await signUp('friend@example.com')).toHaveProperty('userId');
    await ctx.sql.run('UPDATE users SET disabled_at = 1 WHERE id = ?', [ctx.user.id]);
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email) VALUES ('s2', ?, ?, 'viewer', 'pending', 'late@example.com')",
      [vehicleId, ctx.user.id]
    );
    expect(await signUp('late@example.com')).toHaveProperty('redirect');
  });

  test('a signed-out visitor can read the mode and whether domains are limited, not the domains', async () => {
    await setMode('approval', 'example.com,corp.example');
    const res = await ctx.anon('GET', '/api/v1/auth/signup');
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body).data).toEqual({ mode: 'approval', domainRestricted: true });
    expect(body).not.toContain('example.com');

    await setMode('invite');
    signupConfig.mode = 'closed';
    const locked = await json<DataEnvelope<unknown>>(await ctx.anon('GET', '/api/v1/auth/signup'));
    expect(locked.data).toEqual({ mode: 'closed', domainRestricted: false });
  });

  test('SIGNUP_MODE wins over the stored mode and locks it', async () => {
    await setMode('open');
    signupConfig.mode = 'closed';
    expect(await signUp('blocked@example.com')).toHaveProperty('redirect');
    const settings = await json<DataEnvelope<{ mode: string; modeLocked: boolean }>>(
      await admin('GET', '/api/v1/admin/signup')
    );
    expect(settings.data).toMatchObject({ mode: 'closed', modeLocked: true });
    expect((await admin('PUT', '/api/v1/admin/signup', { mode: 'open' })).status).toBe(409);
  });

  test('the first account on an empty server is admin, bypasses the mode, and starts invite only', async () => {
    await ctx.sql.run('DELETE FROM users');
    await ctx.sql.run('DELETE FROM server_settings');
    signupConfig.mode = 'closed';
    const first = await signUp('owner@example.com');
    expect(first).toHaveProperty('userId');
    expect(await serverRoles((first as { userId: string }).userId)).toEqual([
      'builtin_admin',
      'builtin_member',
    ]);
    signupConfig.mode = undefined;
    expect(
      ((await ctx.sql.get('SELECT signup_mode AS m FROM server_settings')) as { m: string }).m
    ).toBe('invite');
    expect(await signUp('second@example.com')).toEqual({
      redirect: `${frontend}/auth?auth_error=signup_invite_required`,
    });
  });

  test('with ADMIN_EMAILS set, only a listed email becomes the first admin', async () => {
    await ctx.sql.run('DELETE FROM users');
    await ctx.sql.run('DELETE FROM server_settings');
    adminConfig.adminEmails = ['boss@example.com'];
    expect(await signUp('stranger@example.com')).toEqual({
      redirect: `${frontend}/auth?auth_error=signup_invite_required`,
    });
    expect(await userByEmail('stranger@example.com')).toBeNull();
    const boss = (await signUp('Boss@Example.com')) as { userId: string };
    expect(await serverRoles(boss.userId)).toEqual(['builtin_admin', 'builtin_member']);
    expect(
      await ctx.sql.all(
        "SELECT target_id AS target, details FROM audit_events WHERE action = 'admin.first_assigned'"
      )
    ).toEqual([{ target: boss.userId, details: '{"via":"sign_up"}' }]);
  });

  test('with ADMIN_EMAILS set, a listed sign-up after the admin was removed does not become admin', async () => {
    await ctx.sql.run('DELETE FROM users');
    await ctx.sql.run('DELETE FROM server_settings');
    adminConfig.adminEmails = ['boss@example.com', 'deputy@example.com'];
    const boss = (await signUp('boss@example.com')) as { userId: string };
    expect(await serverRoles(boss.userId)).toContain('builtin_admin');
    await ctx.sql.run("DELETE FROM role_assignments WHERE role_id = 'builtin_admin'");
    await setMode('open');
    const deputy = (await signUp('deputy@example.com')) as { userId: string };
    expect(await serverRoles(deputy.userId)).toEqual(['builtin_member']);
  });
});

describe('a server with no admin', () => {
  let ensureServerAdmin: typeof import('../store').ensureServerAdmin;

  beforeEach(async () => {
    ({ ensureServerAdmin } = await import('../store'));
    await ctx.sql.run('DELETE FROM users');
    for (const [id, created, disabled, pending] of [
      ['disabled', 1, 1, null],
      ['undated', null, null, null],
      ['waiting', 2, null, 2],
      ['oldest', 3, null, null],
      ['newer', 4, null, null],
    ] as const) {
      await ctx.sql.run(
        'INSERT INTO users (id, email, display_name, created_at, disabled_at, pending_approval_at) VALUES (?, ?, ?, ?, ?, ?)',
        [id, `${id}@example.com`, id, created, disabled, pending]
      );
    }
  });

  test('gets its oldest active, dated account as admin at startup, once', async () => {
    expect(await (await asyncDb()).transaction((tx) => ensureServerAdmin(tx))).toBe('oldest');
    expect(
      await ctx.sql.all(
        "SELECT target_id AS target, details FROM audit_events WHERE action = 'admin.first_assigned'"
      )
    ).toEqual([{ target: 'oldest', details: '{"via":"startup"}' }]);
    expect(await (await asyncDb()).transaction((tx) => ensureServerAdmin(tx))).toBeNull();
    expect(await serverRoles('oldest')).toEqual(['builtin_admin']);
  });

  test('does not pick a new admin after the admin is later removed', async () => {
    expect(await (await asyncDb()).transaction((tx) => ensureServerAdmin(tx))).toBe('oldest');
    await ctx.sql.run('DELETE FROM role_assignments');
    expect(await (await asyncDb()).transaction((tx) => ensureServerAdmin(tx))).toBeNull();
    expect(await serverRoles('newer')).toEqual([]);
  });

  test('without ADMIN_EMAILS, startup never waits for a listed admin', async () => {
    const { awaitsListedAdmin } = await import('../store');
    expect(await (await asyncDb()).transaction((tx) => awaitsListedAdmin(tx))).toBe(false);
    adminConfig.adminEmails = ['newer@example.com'];
    expect(await (await asyncDb()).transaction((tx) => awaitsListedAdmin(tx))).toBe(true);
  });

  test('with ADMIN_EMAILS set, startup assigns no admin and leaves it to a sign-in', async () => {
    adminConfig.adminEmails = ['newer@example.com'];
    expect(await (await asyncDb()).transaction((tx) => ensureServerAdmin(tx))).toBeNull();
    expect(await serverRoles('newer')).toEqual([]);
    expect(
      (
        (await ctx.sql.get('SELECT admin_assigned_at AS at FROM server_settings')) as {
          at: number | null;
        } | null
      )?.at ?? null
    ).toBeNull();
  });
});

describe('approval', () => {
  test('a waiting account reaches no data route until an admin approves it', async () => {
    await setMode('approval');
    const { userId } = (await signUp('waiting@example.com')) as { userId: string };
    expect(await serverRoles(userId)).toEqual([]);
    const waiting = (await requestAs(ctx, userId)).request;

    const reachable: string[] = [];
    for (const [route, rule] of Object.entries(ROUTE_PERMISSIONS)) {
      if (isPublicRule(rule) || WAITING_MAY_USE.has(route)) continue;
      const [method = '', pattern = ''] = route.split(' ');
      const res = await waiting(
        method as 'GET',
        pattern.replace(/:\w+/g, 'x'),
        method === 'GET' ? undefined : {}
      );
      const refused =
        res.status === 403 &&
        (await json<{ error?: { code?: string } }>(res)).error?.code === 'ACCOUNT_PENDING';
      if (!refused) reachable.push(`${route} -> ${res.status}`);
    }
    expect(reachable).toEqual([]);
    const me = await json<DataEnvelope<{ pendingApproval: boolean }>>(
      await waiting('GET', '/api/v1/auth/me')
    );
    expect(me.data.pendingApproval).toBe(true);
    expect((await waiting('GET', '/api/v1/auth/capabilities')).status).toBe(200);

    const pending = await json<DataEnvelope<{ id: string }[]>>(
      await admin('GET', '/api/v1/admin/pending-accounts')
    );
    expect(pending.data.map((p) => p.id)).toEqual([userId]);
    expect((await admin('POST', `/api/v1/admin/pending-accounts/${userId}/approve`)).status).toBe(
      200
    );
    expect(await serverRoles(userId)).toEqual(['builtin_member']);
    expect((await waiting('GET', '/api/v1/vehicles')).status).toBe(200);
  });

  test('a vehicle-share invite reaches a waiting account only once it is approved', async () => {
    await setMode('approval');
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2018 });
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email) VALUES ('s1', ?, ?, 'viewer', 'pending', 'later@example.com')",
      [vehicleId, ctx.user.id]
    );
    const { userId } = (await signUp('later@example.com')) as { userId: string };
    expect(await shareHolder('s1')).toBeNull();
    const { attachPendingInvitesOnSignIn } = await import('../../auth/new-user');
    await attachPendingInvitesOnSignIn(userId);
    expect(await shareHolder('s1')).toBeNull();
    await admin('POST', `/api/v1/admin/pending-accounts/${userId}/approve`);
    expect(await shareHolder('s1')).toBe(userId);
  });

  test('rejecting a waiting account deletes it and keeps the invites sent to its email', async () => {
    await setMode('approval');
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2018 });
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email) VALUES ('s1', ?, ?, 'viewer', 'pending', 'nope@example.com')",
      [vehicleId, ctx.user.id]
    );
    const { userId } = (await signUp('nope@example.com')) as { userId: string };
    expect((await admin('DELETE', `/api/v1/admin/pending-accounts/${ctx.user.id}`)).status).toBe(
      404
    );
    expect((await admin('DELETE', `/api/v1/admin/pending-accounts/${userId}`)).status).toBe(200);
    expect(await userByEmail('nope@example.com')).toBeNull();
    expect(await ctx.sql.get("SELECT status FROM vehicle_shares WHERE id = 's1'")).toEqual({
      status: 'pending',
    });
  });
});

describe('server invites', () => {
  async function invite(email: string, expiresInDays?: number) {
    return admin('POST', '/api/v1/admin/invites', { email, expiresInDays });
  }

  test('an invite admits its email once, in invite only, past the domain list', async () => {
    await setMode('invite', 'example.com');
    expect((await invite('Guest@Other.invalid')).status).toBe(201);
    expect((await invite('guest@other.invalid')).status).toBe(409);
    expect(await signUp('guest@other.invalid')).toHaveProperty('userId');

    const list = await json<DataEnvelope<{ email: string; status: string }[]>>(
      await admin('GET', '/api/v1/admin/invites')
    );
    expect(list.data).toEqual([
      expect.objectContaining({ email: 'guest@other.invalid', status: 'used' }),
    ]);

    await ctx.sql.run("DELETE FROM users WHERE email = 'guest@other.invalid'");
    expect(await signUp('guest@other.invalid')).toHaveProperty('redirect');
  });

  test('a revoked or expired invite admits nobody', async () => {
    await setMode('invite');
    const created = await json<DataEnvelope<{ id: string }>>(await invite('revoked@example.com'));
    expect((await admin('DELETE', `/api/v1/admin/invites/${created.data.id}`)).status).toBe(200);
    expect((await admin('DELETE', `/api/v1/admin/invites/${created.data.id}`)).status).toBe(409);
    expect(await signUp('revoked@example.com')).toHaveProperty('redirect');

    await invite('expired@example.com', 1);
    await ctx.sql.run(
      "UPDATE server_invites SET expires_at = 1 WHERE email = 'expired@example.com'"
    );
    expect(await signUp('expired@example.com')).toHaveProperty('redirect');
    expect(await userByEmail('expired@example.com')).toBeNull();
  });

  test('invite input is validated', async () => {
    expect((await invite('not-an-email')).status).toBe(400);
    expect((await invite('a@example.com', 0)).status).toBe(400);
    expect((await invite('a@example.com', 365)).status).toBe(400);
  });
});

describe('admin routes', () => {
  test('a member without server.signup.manage is refused every one', async () => {
    const { assignServerRole } = await import('../../../permissions/grants');
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('m1', 'm1@example.com', 'M')"
    );
    await assignServerRole(await asyncDb(), 'm1', 'member');
    const member = (await requestAs(ctx, 'm1')).request;
    for (const [method, path, body] of [
      ['GET', '/api/v1/admin/signup'],
      ['PUT', '/api/v1/admin/signup', { mode: 'open' }],
      ['GET', '/api/v1/admin/invites'],
      ['POST', '/api/v1/admin/invites', { email: 'x@example.com' }],
      ['DELETE', '/api/v1/admin/invites/abc'],
      ['GET', '/api/v1/admin/pending-accounts'],
      ['POST', '/api/v1/admin/pending-accounts/abc/approve'],
      ['DELETE', '/api/v1/admin/pending-accounts/abc'],
    ] as const) {
      expect((await member(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await ctx.anon('GET', '/api/v1/admin/signup')).status).toBe(401);
  });

  test('an admin changes the mode and the domain list', async () => {
    const res = await admin('PUT', '/api/v1/admin/signup', {
      mode: 'approval',
      allowedDomains: ['@Example.com', 'other.invalid'],
    });
    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<unknown>>(res)).data).toEqual({
      mode: 'approval',
      modeLocked: false,
      allowedDomains: ['example.com', 'other.invalid'],
      domainsLocked: false,
    });
    expect((await admin('PUT', '/api/v1/admin/signup', { mode: 'everyone' })).status).toBe(400);
    expect(
      (await admin('PUT', '/api/v1/admin/signup', { allowedDomains: ['not a domain'] })).status
    ).toBe(400);
  });
});

describe('private provider targets', () => {
  defaultPrivateProviderEndpoints();

  test('no sign-up mode allows them once a second account exists', async () => {
    const { privateEndpointPolicy } = await import('../../../utils/outbound-url');
    for (const mode of SIGNUP_MODES) {
      await setMode(mode);
      expect((await privateEndpointPolicy()).allowAll, mode).toBe(true);
    }
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('u2', 'u2@example.com', 'U2')"
    );
    for (const mode of SIGNUP_MODES) {
      await setMode(mode);
      expect((await privateEndpointPolicy()).allowAll, mode).toBe(false);
    }
  });
});
