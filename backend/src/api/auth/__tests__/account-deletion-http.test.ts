import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { purgeDueAccountDeletions } from '../deletion';
import { prepareDemoGarage } from '../demo';
import type { OAuthProviderConfig } from '../providers/types';
import { purgeExpiredSessions } from '../session-purge';

const WEEK_SECONDS = 7 * 24 * 60 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;
const OWN_CAR = 'deletion-own-car';
const OTHER_CAR = 'deletion-other-car';
const CONFIRM = { confirm: 'DELETE' };

interface Preview {
  graceDays: number;
  sharedVehicles: { id: string; name: string; people: number }[];
  sharedVehicleCount: number;
  purgeAt: number | null;
  removes: Record<string, number>;
}

interface Scheduled {
  requestedAt: number;
  purgeAt: number;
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

async function requestDeletion(body: unknown = CONFIRM) {
  return asMe('POST', '/api/v1/auth/deletion', body);
}

async function preview(): Promise<Preview> {
  const res = await asMe('GET', '/api/v1/auth/deletion');
  expect(res.status).toBe(200);
  return (await json<{ data: Preview }>(res)).data;
}

async function userExists(id = ctx.user.id): Promise<boolean> {
  return (await ctx.sql.get('SELECT id FROM users WHERE id = ?', [id])) != null;
}

async function sessionCount(id = ctx.user.id): Promise<number> {
  const row = await ctx.sql.get<{ n: number }>(
    'SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?',
    [id]
  );
  return Number(row?.n);
}

async function pendingSince(id = ctx.user.id): Promise<number | null> {
  const row = await ctx.sql.get<{ at: number | string | null }>(
    'SELECT deletion_requested_at AS at FROM users WHERE id = ?',
    [id]
  );
  return row?.at == null ? null : Number(row.at);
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
const DELETED: AuditRow = { action: 'account.deletion_completed', actor: null, kind: 'system' };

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
  const { requestAs } = await import('../../../test-helpers/http-client');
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
      purgeAt: null,
      removes: { vehicles: 2, expenses: 2, photos: 3, trips: 1, insurancePolicies: 3 },
    });
    const asMember = await member.request('GET', '/api/v1/auth/deletion');
    expect((await json<{ data: Preview }>(asMember)).data).toEqual({
      graceDays: 7,
      sharedVehicles: [],
      sharedVehicleCount: 0,
      purgeAt: null,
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
    expect(await pendingSince()).toBeNull();
    expect(await audits()).toEqual([]);
    expect(await sessionCount()).toBe(1);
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
    expect(await pendingSince()).toBeNull();
    expect(await sessionCount()).toBe(1);

    const accepted = await member.request('POST', `/api/v1/transfers/${offerId}/accept`);
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const { requestedAt } = await scheduled();

    expect(await purgeDueAccountDeletions(new Date((requestedAt + WEEK_SECONDS) * 1000))).toBe(1);
    expect(await userExists()).toBe(false);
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

  test('signs the account out everywhere and sets the purge exactly seven days out', async () => {
    const other = await createInvitee(ctx, 'deletion-bystander');
    await appContext().lucia.createSession(ctx.user.id, {});
    expect(await sessionCount()).toBe(2);

    const res = await requestDeletion();
    expect(res.status).toBe(200);
    expect((await json<{ data: Scheduled }>(res)).data).toEqual({
      requestedAt: startSecond(),
      purgeAt: startSecond() + 604_800,
    });
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/i);
    expect(await sessionCount()).toBe(0);
    expect(await sessionCount(other.id)).toBe(1);
    expect((await asMe('GET', '/api/v1/auth/me')).status).toBe(401);
    expect(await pendingSince()).toBe(startSecond());
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
    expect(await userExists()).toBe(true);
  });

  test('asking again keeps the first deadline', async () => {
    const first = await scheduled();
    at(60_000);
    await signedInAgain();
    expect(await scheduled()).toEqual(first);
    expect(await pendingSince()).toBe(first.requestedAt);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
  });

  test('a server deny on account.delete refuses it', async () => {
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('deletion-deny', ?, 'server', NULL, 'account.delete', 'deny')",
      [ctx.user.id]
    );
    expect((await requestDeletion()).status).toBe(403);
    expect((await asMe('GET', '/api/v1/auth/deletion')).status).toBe(403);
    expect(await pendingSince()).toBeNull();
  });

  test('the last full admin must make another admin first', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const other = await createInvitee(ctx, 'deletion-delegate');
    await grantOnlyRoleManage(other.id);
    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ADMIN');
    expect(await sessionCount()).toBe(1);
    expect(await pendingSince()).toBeNull();
    expect(await audits()).toEqual([]);

    await assignServerRole(appContext().asyncDb, other.id, 'admin');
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

describe('the purge after the grace period', () => {
  test('waits the full seven days, then removes the account', async () => {
    const owner = await createInvitee(ctx, 'deletion-owner');
    await seedCar(ctx, OWN_CAR);
    await seedCar(ctx, OTHER_CAR, owner.id);
    await seedExpense('deletion-own-exp', OWN_CAR, ctx.user.id, ctx.user.id);
    await seedExpense('deletion-member-exp', OTHER_CAR, owner.id, ctx.user.id);
    await scheduled();

    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000 - 1400))).toBe(0);
    expect(await userExists()).toBe(true);
    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000 - 400))).toBe(1);
    expect(await userExists()).toBe(false);
    expect(await ctx.sql.get("SELECT id FROM expenses WHERE id = 'deletion-own-exp'")).toBeNull();
    expect(
      await ctx.sql.get(
        "SELECT id, created_by, created_by_former_member AS former FROM expenses WHERE id = 'deletion-member-exp'"
      )
    ).toEqual({ id: 'deletion-member-exp', created_by: null, former: 1 });
    expect(await userExists(owner.id)).toBe(true);
    expect(await audits()).toEqual([scheduledBy(null), DELETED]);

    await seedExpense('deletion-owner-exp', OTHER_CAR, owner.id, owner.id);
    await ctx.sql.run("UPDATE expenses SET created_by = NULL WHERE id = 'deletion-owner-exp'");
    const listed = await owner.request('GET', `/api/v1/expenses?vehicleId=${OTHER_CAR}`);
    expect(listed.status).toBe(200);
    const rows = (
      await json<{
        data: { id: string; createdBy: string | null; createdByFormerMember: boolean }[];
      }>(listed)
    ).data;
    expect(
      rows
        .map(({ id, createdBy, createdByFormerMember }) => ({
          id,
          createdBy,
          createdByFormerMember,
        }))
        .sort((x, y) => x.id.localeCompare(y.id))
    ).toEqual([
      { id: 'deletion-member-exp', createdBy: null, createdByFormerMember: true },
      { id: 'deletion-owner-exp', createdBy: null, createdByFormerMember: false },
    ]);
  });

  test('keeps an account whose car became shared during the grace period', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    await scheduled();
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000 + DAY_MS))).toBe(0);
    expect(await userExists()).toBe(true);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
  });

  test('keeps the last full admin even when a request slipped through', async () => {
    const other = await createInvitee(ctx, 'deletion-admin');
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    await scheduled();
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ? AND scope_id IS NULL', [
      other.id,
    ]);
    await grantOnlyRoleManage(other.id);
    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000 + DAY_MS))).toBe(0);
    expect(await userExists()).toBe(true);
    expect(await audits()).toEqual([scheduledBy(ctx.user.id)]);
  });

  test('a request older than the activity history still runs with the daily cleanup', async () => {
    const longAgo = Math.floor((Date.now() - 120 * DAY_MS) / 1000);
    await ctx.sql.run('UPDATE users SET deletion_requested_at = ? WHERE id = ?', [
      longAgo,
      ctx.user.id,
    ]);
    await ctx.sql.run(
      "INSERT INTO account_events (id, user_id, kind, occurred_at) VALUES ('deletion-old-event', ?, 'signed_in', ?)",
      [ctx.user.id, longAgo]
    );
    const { purgeOldAccountEvents } = await import('../account-events');
    await purgeOldAccountEvents();
    expect(await pendingSince()).toBe(longAgo);
    await purgeExpiredSessions();
    expect(await userExists()).toBe(false);
  });

  test('works through due accounts oldest first, a bounded batch at a time', async () => {
    const { DUE_DELETION_BATCH } = await import('../deletion');
    expect(DUE_DELETION_BATCH).toBe(100);
    const late = await createInvitee(ctx, 'deletion-late');
    const early = await createInvitee(ctx, 'deletion-early');
    const due = Math.floor(startMs / 1000) - WEEK_SECONDS;
    await ctx.sql.run('UPDATE users SET deletion_requested_at = ? WHERE id = ?', [due, late.id]);
    await ctx.sql.run('UPDATE users SET deletion_requested_at = ? WHERE id = ?', [
      due - 60,
      early.id,
    ]);
    expect(await purgeDueAccountDeletions(at(0))).toBe(2);
    expect([await userExists(early.id), await userExists(late.id)]).toEqual([false, false]);
    expect(await userExists()).toBe(true);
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
    const name = appContext().lucia.sessionCookieName;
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
    expect(await pendingSince()).toBeNull();
    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000 + DAY_MS))).toBe(0);
    expect(await userExists()).toBe(true);
  });

  test('a new request in the same second as the cancelling sign-in still counts', async () => {
    await scheduled();
    expect((await signIn()).status).toBe(302);
    await signedInAgain();
    expect(await scheduled()).toEqual({
      requestedAt: startSecond(),
      purgeAt: startSecond() + WEEK_SECONDS,
    });
    expect(await pendingSince()).toBe(startSecond());
    expect(await audits()).toEqual([scheduledBy(ctx.user.id), scheduledBy(ctx.user.id)]);
    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000))).toBe(1);
    expect(await userExists()).toBe(false);
  });

  test('leaves an account with nothing pending as it was', async () => {
    expect((await signIn()).status).toBe(302);
    expect(await pendingSince()).toBeNull();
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

  test('can delete their account while the owner keeps the car', async () => {
    const res = await member.request('POST', '/api/v1/auth/deletion', CONFIRM);
    expect(res.status).toBe(200);
    expect(await purgeDueAccountDeletions(at(WEEK_SECONDS * 1000 + DAY_MS))).toBe(1);
    expect(await userExists(member.id)).toBe(false);
    expect(await ctx.sql.get('SELECT id FROM vehicles WHERE id = ?', [OWN_CAR])).not.toBeNull();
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

  test('a member request costs three round trips on Postgres, an admin request ten', async () => {
    const warm = await createInvitee(ctx, 'deletion-warm');
    await warm.request('POST', '/api/v1/auth/deletion', CONFIRM);
    const leaver = await createInvitee(ctx, 'deletion-traced');
    await leaver.request('GET', '/api/v1/auth/me');
    const member = await traced(leaver.cookie);
    expect(member.status).toBe(200);

    const admin = await createInvitee(ctx, 'deletion-traced-admin');
    const second = await createInvitee(ctx, 'deletion-second-admin');
    await assignServerRole(appContext().asyncDb, admin.id, 'admin');
    await assignServerRole(appContext().asyncDb, second.id, 'admin');
    await admin.request('GET', '/api/v1/auth/me');
    const byAdmin = await traced(admin.cookie);
    expect(byAdmin.status).toBe(200);

    expect({ member: member.roundTrips, admin: byAdmin.roundTrips }).toEqual(
      ON_POSTGRES ? { member: 3, admin: 10 } : { member: 7, admin: 10 }
    );
  });
});
