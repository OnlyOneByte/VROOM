import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { AuthenticationError } from '../../../errors';
import { assignServerRole, ROLE_MANAGE_PERMISSION } from '../../../permissions/grants';
import { FULL_ADMIN_PERMISSIONS } from '../../../permissions/server-admins';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  requestAs,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { cancelDeletion, scheduleDeletion } from '../deletion';
import { prepareDemoGarage } from '../demo';
import type { OAuthProviderConfig } from '../providers/types';
import { storedSessionId } from '../session-id';
import { SESSION_COOKIE_NAME } from '../session-store';

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const OWN_CAR = 'deletion-own-car';
const CONFIRM = { confirm: 'DELETE' };

interface Preview {
  graceDays: number;
  sharedVehicles: { id: string; name: string; people: number }[];
  sharedVehicleCount: number;
  dueAt: number | null;
  removes: Record<string, number>;
}

interface Scheduled {
  requestedAt: number;
  dueAt: number;
}

interface Deadline {
  requestedAt: number | null;
  dueAt: number | null;
}

interface ErrorBody {
  error: { code: string; details?: { vehicles: { id: string }[] } };
}

let ctx: TestApp;
let startMs: number;
let myCookie: string;

function asMe(method: string, path: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { 'Sec-Fetch-Site': 'same-origin', Cookie: myCookie };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return Promise.resolve(
    ctx.app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  );
}

function at(offsetMs: number): Date {
  const when = new Date(startMs + offsetMs);
  setSystemTime(when);
  return when;
}

beforeEach(async () => {
  ctx = await createTestApp();
  myCookie = ctx.cookie;
  startMs = Math.floor(Date.now() / 1000) * 1000 + 400;
  at(0);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setSystemTime();
  ctx.close();
});

const startSecond = () => startMs / 1000 - 0.4;
const NOTHING_PENDING: Deadline = { requestedAt: null, dueAt: null };

async function requestDeletion(body: unknown = CONFIRM) {
  return asMe('POST', '/api/v1/auth/deletion', body);
}

async function cancel(): Promise<{ status: number; cancelled?: boolean }> {
  const res = await asMe('POST', '/api/v1/auth/deletion/cancel');
  if (res.status !== 200) return { status: res.status };
  return {
    status: 200,
    cancelled: (await json<{ data: { cancelled: boolean } }>(res)).data.cancelled,
  };
}

async function preview(): Promise<Preview> {
  const res = await asMe('GET', '/api/v1/auth/deletion');
  expect(res.status).toBe(200);
  return (await json<{ data: Preview }>(res)).data;
}

async function sessionCount(id = ctx.user.id): Promise<number> {
  const row = await ctx.sql.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
    [id]
  );
  return Number(row?.n);
}

async function deadline(id = ctx.user.id): Promise<Deadline> {
  const row = await ctx.sql.get<{ requested: number | string | null; due: number | string | null }>(
    'SELECT deletion_requested_at AS requested, deletion_due_at AS due FROM users WHERE id = ?',
    [id]
  );
  const seconds = (value: number | string | null | undefined) =>
    value == null ? null : Number(value);
  return { requestedAt: seconds(row?.requested), dueAt: seconds(row?.due) };
}

async function markPending(id: string): Promise<void> {
  await ctx.sql.run(
    'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
    [startSecond(), startSecond() + WEEK_SECONDS, id]
  );
}

async function storedSessionsOf(id = ctx.user.id): Promise<string[]> {
  const rows = await ctx.sql.all<{ id: string }>('SELECT id FROM sessions WHERE user_id = ?', [id]);
  return rows.map((row) => row.id);
}

interface AuditRow {
  action: string;
  actor: string | null;
  kind: string;
}

async function audits(id = ctx.user.id): Promise<AuditRow[]> {
  return ctx.sql.all<AuditRow>(
    "SELECT action, actor_user_id AS actor, actor_kind AS kind FROM audit_events WHERE target_type = 'user' AND target_id = ? AND action LIKE 'account.delet%' ORDER BY occurred_at, id",
    [id]
  );
}

const scheduledBy = (actor: string | null): AuditRow => ({
  action: 'account.deletion_scheduled',
  actor,
  kind: 'user',
});

async function seedExpense(id: string, vehicleId: string, ownerId: string, createdBy: string) {
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) VALUES (?, ?, ?, ?, 'fuel', 1767225600, 4200)",
    [id, vehicleId, ownerId, createdBy]
  );
}

async function scheduled(): Promise<Scheduled> {
  const res = await requestDeletion();
  expect(res.status, await res.clone().text()).toBe(200);
  return (await json<{ data: Scheduled }>(res)).data;
}

async function signedInAgain(): Promise<void> {
  const { cookie } = await requestAs(ctx, ctx.user.id);
  myCookie = cookie;
}

async function grantOnlyRoleManage(userId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO roles (id, scope, name, built_in) VALUES ('deletion-role-manager', 'server', 'Role manager', FALSE)"
  );
  await ctx.sql.run(
    "INSERT INTO role_permissions (role_id, permission) VALUES ('deletion-role-manager', 'server.roles.manage')"
  );
  await ctx.sql.run(
    "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('deletion-rm', ?, 'deletion-role-manager', NULL)",
    [userId]
  );
}

const NOT_ROLE_MANAGE = FULL_ADMIN_PERMISSIONS.find((p) => p !== ROLE_MANAGE_PERMISSION) as string;

async function overrideServer(userId: string, permission: string, effect: 'allow' | 'deny') {
  await ctx.sql.run(
    'INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, ?, NULL, ?, ?)',
    [`deletion-${effect}-${userId}-${permission}`, userId, 'server', permission, effect]
  );
}

const allowServer = (userId: string, permission: string) =>
  overrideServer(userId, permission, 'allow');
const denyServer = (userId: string, permission: string) =>
  overrideServer(userId, permission, 'deny');

describe('the deletion preview', () => {
  test('counts the five kinds of records without listing them', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    await seedCar(ctx, 'deletion-solo-car');
    await shareCar(ctx, OWN_CAR, member, 'editor');
    await seedExpense('deletion-exp-1', OWN_CAR, ctx.user.id, ctx.user.id);
    await seedExpense('deletion-exp-2', 'deletion-solo-car', ctx.user.id, ctx.user.id);
    await ctx.sql.run(
      "INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date) VALUES ('deletion-trip', ?, ?, 10, 20, 'business', 1767225600)",
      [OWN_CAR, ctx.user.id]
    );
    for (const photo of ['deletion-photo-1', 'deletion-photo-2', 'deletion-photo-3']) {
      await ctx.sql.run(
        "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 1)",
        [photo, ctx.user.id, OWN_CAR]
      );
    }
    for (const policy of ['deletion-policy-1', 'deletion-policy-2', 'deletion-policy-3']) {
      await ctx.sql.run(
        "INSERT INTO insurance_policies (id, user_id, company) VALUES (?, ?, 'Mutual')",
        [policy, ctx.user.id]
      );
    }
    await ctx.sql.run(
      "INSERT INTO insurance_policies (id, user_id, company) VALUES ('deletion-their-policy', ?, 'Mutual')",
      [member.id]
    );

    expect(await preview()).toEqual({
      graceDays: 7,
      sharedVehicles: [{ id: OWN_CAR, name: '2022 Toyota Camry', people: 1 }],
      sharedVehicleCount: 1,
      dueAt: null,
      removes: { vehicles: 2, expenses: 2, photos: 3, trips: 1, insurancePolicies: 3 },
    });
    const asMember = await member.request('GET', '/api/v1/auth/deletion');
    expect((await json<{ data: Preview }>(asMember)).data).toEqual({
      graceDays: 7,
      sharedVehicles: [],
      sharedVehicleCount: 0,
      dueAt: null,
      removes: { vehicles: 0, expenses: 0, photos: 0, trips: 0, insurancePolicies: 1 },
    });
  });

  test('lists at most fifty shared cars and still counts all of them', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    for (let i = 0; i < 52; i++) {
      const id = `deletion-car-${String(i).padStart(2, '0')}`;
      await seedCar(ctx, id);
      await shareCar(ctx, id, member, 'viewer');
    }
    const shown = await preview();
    expect(shown.sharedVehicles).toHaveLength(50);
    expect(shown.sharedVehicles[0]?.id).toBe('deletion-car-00');
    expect(shown.sharedVehicleCount).toBe(52);
    expect(shown.removes.vehicles).toBe(52);
  });
});

describe('requesting deletion', () => {
  test('needs DELETE typed to confirm', async () => {
    for (const body of [{}, { confirm: 'delete' }, { confirmEmail: ctx.user.email }]) {
      expect((await requestDeletion(body)).status).toBe(400);
    }
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await audits()).toEqual([]);
    expect(await sessionCount()).toBe(1);
  });

  test('only ever schedules the signed-in account', async () => {
    const other = await createInvitee(ctx, 'deletion-other');
    expect((await requestDeletion({ ...CONFIRM, userId: other.id })).status).toBe(400);
    expect((await requestDeletion({ ...CONFIRM, id: other.id })).status).toBe(400);
    expect(await deadline(other.id)).toEqual(NOTHING_PENDING);
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount(other.id)).toBe(1);
  });

  test('waits for a shared car until the sharee accepts it through a transfer', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');

    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    const body = await json<ErrorBody>(refused);
    expect(body.error.code).toBe('SHARED_VEHICLES');
    expect(body.error.details?.vehicles.map((v) => v.id)).toEqual([OWN_CAR]);

    const offer = await asMe('POST', '/api/v1/transfers', {
      vehicleId: OWN_CAR,
      toUserId: member.id,
    });
    expect(offer.status, await offer.clone().text()).toBe(201);
    const offerId = (await json<DataEnvelope<{ id: string }>>(offer)).data.id;
    expect((await requestDeletion()).status).toBe(409);
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);

    const accepted = await member.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    await scheduled();
    expect(await ctx.sql.get('SELECT user_id FROM vehicles WHERE id = ?', [OWN_CAR])).toEqual({
      user_id: member.id,
    });
  });

  test('goes ahead once the shared car is deleted instead', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    expect((await requestDeletion()).status).toBe(409);

    const removed = await asMe('DELETE', `/api/v1/vehicles/${OWN_CAR}`);
    expect(removed.status, await removed.clone().text()).toBe(200);
    expect((await requestDeletion()).status).toBe(200);
  });

  test('an open invite blocks it, an expired one does not', async () => {
    await seedCar(ctx, OWN_CAR);
    const invite = (expiresAt: number) =>
      ctx.sql.run(
        "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email, expires_at) VALUES ('deletion-invite', ?, ?, 'viewer', 'pending', 'friend@example.com', ?)",
        [OWN_CAR, ctx.user.id, expiresAt]
      );
    await invite(Math.floor((Date.now() + DAY_MS) / 1000));
    expect((await requestDeletion()).status).toBe(409);
    await ctx.sql.run("DELETE FROM vehicle_shares WHERE id = 'deletion-invite'");
    await invite(Math.floor((Date.now() - DAY_MS) / 1000));
    expect((await requestDeletion()).status).toBe(200);
  });

  test('signs the account out everywhere and stores a deadline exactly seven days out', async () => {
    const other = await createInvitee(ctx, 'deletion-bystander');
    await appContext().sessions.create(ctx.user.id, {});
    expect(await sessionCount()).toBe(2);

    const res = await requestDeletion();
    expect(res.status).toBe(200);
    expect((await json<{ data: Scheduled }>(res)).data).toEqual({
      requestedAt: startSecond(),
      dueAt: startSecond() + 604_800,
    });
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    expect(await sessionCount()).toBe(0);
    expect(await sessionCount(other.id)).toBe(1);
    expect((await asMe('GET', '/api/v1/auth/me')).status).toBe(401);
    const stored = await deadline();
    expect(stored).toEqual({ requestedAt: startSecond(), dueAt: startSecond() + 7 * 24 * 3600 });
    expect((stored.dueAt ?? 0) - (stored.requestedAt ?? 0)).toBe(604_800);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
    expect(await ctx.sql.get('SELECT id FROM users WHERE id = ?', [ctx.user.id])).not.toBeNull();
  });

  test('a refused audit row leaves the deadline unset and the sessions live', async () => {
    const restore = await failWrites(ctx.sql, {
      name: 'deletion_refuse_audit',
      table: 'audit_events',
      event: 'INSERT',
      message: 'audit refused',
      when: "NEW.action = 'account.deletion_scheduled'",
    });
    try {
      expect((await requestDeletion()).status).toBe(500);
    } finally {
      await restore();
    }
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);
    expect(await audits()).toEqual([]);
  });

  test('a refused sign-out leaves the deadline unset and writes no audit row', async () => {
    const restore = await failWrites(ctx.sql, {
      name: 'deletion_refuse_signout',
      table: 'sessions',
      event: 'DELETE',
      message: 'sign-out refused',
    });
    try {
      expect((await requestDeletion()).status).toBe(500);
    } finally {
      await restore();
    }
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);
    expect(await audits()).toEqual([]);
  });

  test('a delayed request whose session was ended ends no newer session while deletion is pending', async () => {
    const [delayedSession] = await storedSessionsOf();
    const first = await scheduled();
    const fresh = await appContext().sessions.create(ctx.user.id, {});

    at(5_000);
    const delayed = scheduleDeletion({
      id: ctx.user.id,
      sessionId: delayedSession as string,
    });
    await expect(delayed).rejects.toBeInstanceOf(AuthenticationError);
    expect(await storedSessionsOf()).toEqual([storedSessionId(fresh.id)]);
    expect(await deadline()).toEqual(first);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
  });
  test('asking again keeps the first deadline', async () => {
    const first = await scheduled();
    at(60_000);
    await signedInAgain();
    expect(await scheduled()).toEqual(first);
    expect(await deadline()).toEqual(first);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
  });

  test('a server deny on account.delete refuses it', async () => {
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('deletion-deny', ?, 'server', NULL, 'account.delete', 'deny')",
      [ctx.user.id]
    );
    expect((await requestDeletion()).status).toBe(403);
    expect((await asMe('GET', '/api/v1/auth/deletion')).status).toBe(403);
    expect((await cancel()).status).toBe(403);
    expect(await deadline()).toEqual(NOTHING_PENDING);
  });

  test('the last full admin must make another admin first', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const other = await createInvitee(ctx, 'deletion-delegate');
    await grantOnlyRoleManage(other.id);
    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ADMIN');
    expect(await sessionCount()).toBe(1);
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await audits()).toEqual([]);

    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    expect((await requestDeletion()).status).toBe(200);
  });

  test('a turned-off admin does not count as another full admin', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const other = await createInvitee(ctx, 'deletion-disabled-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    await ctx.sql.run('UPDATE users SET disabled_at = ? WHERE id = ?', [startSecond(), other.id]);
    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ADMIN');
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);
    expect(await audits()).toEqual([]);

    await ctx.sql.run('UPDATE users SET disabled_at = NULL WHERE id = ?', [other.id]);
    expect((await requestDeletion()).status).toBe(200);
  });

  test('an admin who is already leaving does not count as the remaining full admin', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const other = await createInvitee(ctx, 'deletion-leaving-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    const first = await other.request('POST', '/api/v1/auth/deletion', CONFIRM);
    expect(first.status, await first.clone().text()).toBe(200);

    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ADMIN');
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);
    expect(await audits()).toEqual([]);

    await ctx.sql.run(
      'UPDATE users SET deletion_requested_at = NULL, deletion_due_at = NULL WHERE id = ?',
      [other.id]
    );
    expect((await requestDeletion()).status).toBe(200);
  });

  test('an admin missing one full-admin permission does not count as a full admin', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const other = await createInvitee(ctx, 'deletion-partial-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    await denyServer(other.id, NOT_ROLE_MANAGE);
    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ADMIN');
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);
    expect(await audits()).toEqual([]);

    await ctx.sql.run('DELETE FROM permission_overrides WHERE user_id = ?', [other.id]);
    expect((await requestDeletion()).status).toBe(200);
  });

  test('a role manager who is not a full admin needs another role manager to stay', async () => {
    const other = await createInvitee(ctx, 'deletion-other-manager');
    await grantOnlyRoleManage(ctx.user.id);
    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ADMIN');

    await allowServer(other.id, ROLE_MANAGE_PERMISSION);
    expect((await requestDeletion()).status).toBe(200);
  });

  test('the demo garage cannot be deleted', async () => {
    const demo = CONFIG.demo as { enabled: boolean };
    demo.enabled = true;
    try {
      await prepareDemoGarage();
      const start = await ctx.app.request(
        '/api/v1/auth/demo',
        { method: 'POST', headers: { 'Sec-Fetch-Site': 'same-origin' } },
        socketFrom('198.51.100.40')
      );
      const cookie = (start.headers.get('set-cookie') ?? '').split(';')[0] as string;
      const res = await ctx.app.request('/api/v1/auth/deletion', {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(CONFIRM),
      });
      expect(res.status).toBe(403);
    } finally {
      demo.enabled = false;
    }
  });
});

describe('cancelling deletion', () => {
  test('clears the signed-in account’s deadline and nobody else’s', async () => {
    const other = await createInvitee(ctx, 'deletion-other-pending');
    await markPending(other.id);
    await scheduled();
    await signedInAgain();

    expect(await cancel()).toEqual({ status: 200, cancelled: true });
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await deadline(other.id)).toEqual({
      requestedAt: startSecond(),
      dueAt: startSecond() + WEEK_SECONDS,
    });
  });

  test('says so when nothing was pending', async () => {
    expect(await cancel()).toEqual({ status: 200, cancelled: false });
    expect(await deadline()).toEqual(NOTHING_PENDING);
  });

  test('a cancel whose session a schedule ended in the meantime clears nothing', async () => {
    const [cancelSession] = await storedSessionsOf();
    const first = await scheduled();
    const late = cancelDeletion({ id: ctx.user.id, sessionId: cancelSession as string });
    await expect(late).rejects.toBeInstanceOf(AuthenticationError);
    expect(await deadline()).toEqual(first);
  });
  test('needs a signed-in session', async () => {
    myCookie = '';
    expect((await cancel()).status).toBe(401);
  });
});

describe('signing in during the grace period', () => {
  let github: OAuthProviderConfig;
  let app: { clientId: string; clientSecret: string };
  let saved: { clientId: string; clientSecret: string; disableRateLimit: boolean };
  const spies: { mockRestore: () => void }[] = [];
  const config = CONFIG as unknown as { disableRateLimit: boolean };

  beforeEach(async () => {
    ({ githubAuthProvider: github, githubApp: app } = await import('../providers/github'));
    saved = {
      clientId: app.clientId,
      clientSecret: app.clientSecret,
      disableRateLimit: config.disableRateLimit,
    };
    config.disableRateLimit = true;
    app.clientId = randomUUID();
    app.clientSecret = randomUUID();
    spies.push(
      spyOn(github, 'validateAuthorizationCode').mockResolvedValue({ accessToken: randomUUID() }),
      spyOn(github, 'fetchUserInfo').mockResolvedValue({
        providerAccountId: 'deletion-gh',
        email: ctx.user.email,
        displayName: 'Test User',
      })
    );
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, provider_account_id, display_name, credentials) VALUES ('deletion-link', ?, 'auth', 'github', 'deletion-gh', 'github', '')",
      [ctx.user.id]
    );
  });

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    app.clientId = saved.clientId;
    app.clientSecret = saved.clientSecret;
    config.disableRateLimit = saved.disableRateLimit;
  });

  async function signIn(): Promise<Response> {
    const ip = socketFrom('203.0.113.90');
    const start = await ctx.app.request('/api/v1/auth/login/github', {}, ip);
    const state = new URL(start.headers.get('location') ?? '').searchParams.get('state');
    const cookie = start.headers.get('set-cookie')?.match(/oauth_login_state=[^;]*/)?.[0] ?? '';
    const res = await ctx.app.request(
      `/api/v1/auth/callback/github?code=deletion-code&state=${state}`,
      { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } },
      ip
    );
    const name = SESSION_COOKIE_NAME;
    const session = res.headers
      .get('set-cookie')
      ?.split(/,(?=\s*\w+=)/)
      .map((part) => part.trim().split(';')[0] ?? '')
      .find((part) => part.startsWith(`${name}=`) && part.length > name.length + 1);
    if (session) myCookie = session;
    return res;
  }

  test('cancels the pending deletion', async () => {
    await scheduled();
    const res = await signIn();
    expect(res.status).toBe(302);
    expect(await sessionCount()).toBe(1);
    expect(await deadline()).toEqual(NOTHING_PENDING);
  });

  test('a schedule request delayed past the cancelling sign-in does not re-arm it', async () => {
    const [delayedSession] = await storedSessionsOf();
    expect(delayedSession).toBeDefined();
    await scheduled();
    expect((await signIn()).status).toBe(302);
    expect(await deadline()).toEqual(NOTHING_PENDING);

    at(5_000);
    const delayed = scheduleDeletion({
      id: ctx.user.id,
      sessionId: delayedSession as string,
    });
    await expect(delayed).rejects.toBeInstanceOf(AuthenticationError);
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await sessionCount()).toBe(1);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
  });

  test('a new request in the same second as the cancelling sign-in still counts', async () => {
    await scheduled();
    expect((await signIn()).status).toBe(302);
    expect(await scheduled()).toEqual({
      requestedAt: startSecond(),
      dueAt: startSecond() + WEEK_SECONDS,
    });
    expect(await deadline()).toEqual({
      requestedAt: startSecond(),
      dueAt: startSecond() + WEEK_SECONDS,
    });
    expect(await audits()).toEqual([scheduledBy(ctx.user.id), scheduledBy(ctx.user.id)]);
  });

  test('leaves an account with nothing pending as it was', async () => {
    expect((await signIn()).status).toBe(302);
    expect(await deadline()).toEqual(NOTHING_PENDING);
    expect(await audits()).toEqual([]);
  });
});

describe('a member leaving', () => {
  let member: Invitee;

  beforeEach(async () => {
    member = await createInvitee(ctx, 'deletion-leaver');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'editor');
  });

  test('can schedule their deletion while the owner keeps the car', async () => {
    const res = await member.request('POST', '/api/v1/auth/deletion', CONFIRM);
    expect(res.status).toBe(200);
    expect((await deadline(member.id)).dueAt).toBe(startSecond() + WEEK_SECONDS);
    expect(await ctx.sql.get('SELECT user_id FROM vehicles WHERE id = ?', [OWN_CAR])).toEqual({
      user_id: ctx.user.id,
    });
  });
});

describe('round trips', () => {
  async function traced(cookie: string) {
    return traceRequest(
      () =>
        Promise.resolve(
          ctx.app.request('/api/v1/auth/deletion', {
            method: 'POST',
            headers: {
              Cookie: cookie,
              'Content-Type': 'application/json',
              'Sec-Fetch-Site': 'same-origin',
            },
            body: JSON.stringify(CONFIRM),
          })
        ),
      false
    );
  }

  test('a member request costs three round trips on Postgres, an admin request eight with any number of role managers', async () => {
    const warm = await createInvitee(ctx, 'deletion-warm');
    await warm.request('POST', '/api/v1/auth/deletion', CONFIRM);
    const leaver = await createInvitee(ctx, 'deletion-traced');
    await leaver.request('GET', '/api/v1/auth/me');
    const member = await traced(leaver.cookie);
    expect(member.status).toBe(200);

    const admin = await createInvitee(ctx, 'deletion-traced-admin');
    const delegates = [
      await createInvitee(ctx, 'deletion-a-delegate'),
      await createInvitee(ctx, 'deletion-b-delegate'),
    ];
    const second = await createInvitee(ctx, 'deletion-second-admin');
    await assignServerRole(appContext().asyncDb, admin.id, 'admin');
    await assignServerRole(appContext().asyncDb, second.id, 'admin');
    for (const delegate of delegates) await allowServer(delegate.id, ROLE_MANAGE_PERMISSION);
    await admin.request('GET', '/api/v1/auth/me');
    const byAdmin = await traced(admin.cookie);
    expect(byAdmin.status).toBe(200);

    expect({ member: member.roundTrips, admin: byAdmin.roundTrips }).toEqual(
      ON_POSTGRES ? { member: 3, admin: 8 } : { member: 10, admin: 10 }
    );
  });
});
