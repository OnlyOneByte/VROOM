import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  socketFrom,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedCar, shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { DELETION_GRACE_DAYS, purgeDueAccountDeletions } from '../deletion';
import { prepareDemoGarage } from '../demo';
import type { OAuthProviderConfig } from '../providers/types';
import { purgeExpiredSessions } from '../session-purge';

const DAY_MS = 24 * 60 * 60 * 1000;
const GRACE_MS = DELETION_GRACE_DAYS * DAY_MS;
const OWN_CAR = 'deletion-own-car';
const OTHER_CAR = 'deletion-other-car';

interface Preview {
  graceDays: number;
  sharedVehicles: { id: string; name: string; people: number }[];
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

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  ctx.close();
});

const confirm = (email = ctx.user.email) => ({ confirmEmail: email.toUpperCase() });

async function requestDeletion(body: unknown = confirm()) {
  return ctx.authed('POST', '/api/v1/auth/deletion', body);
}

async function preview(): Promise<Preview> {
  const res = await ctx.authed('GET', '/api/v1/auth/deletion');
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

async function eventKinds(): Promise<string[]> {
  const rows = await ctx.sql.all<{ kind: string }>(
    "SELECT kind FROM account_events WHERE user_id = ? AND kind LIKE 'deletion_%' ORDER BY occurred_at, kind DESC",
    [ctx.user.id]
  );
  return rows.map((row) => row.kind);
}

async function seedExpense(id: string, vehicleId: string, ownerId: string, createdBy: string) {
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, created_by, category, date, expense_amount) VALUES (?, ?, ?, ?, 'fuel', 1767225600, 4200)",
    [id, vehicleId, ownerId, createdBy]
  );
}

async function scheduled(): Promise<Scheduled> {
  const res = await requestDeletion();
  expect(res.status).toBe(200);
  return (await json<{ data: Scheduled }>(res)).data;
}

describe('the deletion preview', () => {
  test('lists the shared cars to hand over and counts what goes with the account', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    await seedCar(ctx, 'deletion-solo-car');
    await shareCar(ctx, OWN_CAR, member, 'editor');
    await seedExpense('deletion-exp-1', OWN_CAR, ctx.user.id, ctx.user.id);
    await seedExpense('deletion-exp-2', 'deletion-solo-car', ctx.user.id, ctx.user.id);

    expect(await preview()).toEqual({
      graceDays: 7,
      sharedVehicles: [{ id: OWN_CAR, name: '2022 Toyota Camry', people: 1 }],
      removes: {
        vehicles: 2,
        expenses: 2,
        odometerEntries: 0,
        trips: 0,
        photos: 0,
        reminders: 0,
        insurancePolicies: 0,
        connectedProviders: 0,
        carsSharedWithYou: 0,
      },
    });
    const asMember = await member.request('GET', '/api/v1/auth/deletion');
    const memberView = (await json<{ data: Preview }>(asMember)).data;
    expect(memberView.sharedVehicles).toEqual([]);
    expect(memberView.removes).toMatchObject({ vehicles: 0, expenses: 0, carsSharedWithYou: 1 });
  });
});

describe('requesting deletion', () => {
  test('needs the account email typed to confirm', async () => {
    expect((await requestDeletion({ confirmEmail: 'someone-else@example.com' })).status).toBe(400);
    expect((await requestDeletion({})).status).toBe(400);
    expect(await eventKinds()).toEqual([]);
    expect(await sessionCount()).toBe(1);
  });

  test('is refused while an owned car is shared, and allowed once it is handed over', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    await shareCar(ctx, OWN_CAR, member, 'viewer');

    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    const body = await json<ErrorBody>(refused);
    expect(body.error.code).toBe('SHARED_VEHICLES');
    expect(body.error.details?.vehicles.map((v) => v.id)).toEqual([OWN_CAR]);
    expect(await eventKinds()).toEqual([]);
    expect(await sessionCount()).toBe(1);

    await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [member.id, OWN_CAR]);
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

  test('signs the account out everywhere and schedules the purge seven days out', async () => {
    const other = await createInvitee(ctx, 'deletion-bystander');
    await appContext().lucia.createSession(ctx.user.id, {});
    expect(await sessionCount()).toBe(2);

    const before = Math.floor(Date.now() / 1000);
    const res = await requestDeletion();
    expect(res.status).toBe(200);
    const data = (await json<{ data: Scheduled }>(res)).data;
    expect(data.requestedAt).toBeGreaterThanOrEqual(before);
    expect(data.purgeAt - data.requestedAt).toBe(DELETION_GRACE_DAYS * 24 * 60 * 60);
    expect(res.headers.get('set-cookie')).toMatch(/Max-Age=0/i);

    expect(await sessionCount()).toBe(0);
    expect(await sessionCount(other.id)).toBe(1);
    expect((await ctx.authed('GET', '/api/v1/auth/me')).status).toBe(401);
    expect(await eventKinds()).toEqual(['deletion_requested']);
    expect(await userExists()).toBe(true);
  });

  test('a server deny on account.delete refuses it', async () => {
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('deletion-deny', ?, 'server', NULL, 'account.delete', 'deny')",
      [ctx.user.id]
    );
    expect((await requestDeletion()).status).toBe(403);
    expect((await ctx.authed('GET', '/api/v1/auth/deletion')).status).toBe(403);
    expect(await eventKinds()).toEqual([]);
  });

  test('the last person who can manage roles must hand that over first', async () => {
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    const refused = await requestDeletion();
    expect(refused.status).toBe(409);
    expect((await json<ErrorBody>(refused)).error.code).toBe('LAST_ROLE_MANAGER');
    expect(await sessionCount()).toBe(1);

    const other = await createInvitee(ctx, 'deletion-admin');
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
        body: JSON.stringify({ confirmEmail: 'demo@example.com' }),
      });
      expect(res.status).toBe(403);
    } finally {
      demo.enabled = false;
    }
  });
});

describe('the purge after the grace period', () => {
  test('waits the full seven days, then removes the account and what it owns', async () => {
    const owner = await createInvitee(ctx, 'deletion-owner');
    await seedCar(ctx, OWN_CAR);
    await seedCar(ctx, OTHER_CAR, owner.id);
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('deletion-membership', ?, ?, ?, 'editor', 'accepted')",
      [OTHER_CAR, owner.id, ctx.user.id]
    );
    await seedExpense('deletion-own-exp', OWN_CAR, ctx.user.id, ctx.user.id);
    await seedExpense('deletion-member-exp', OTHER_CAR, owner.id, ctx.user.id);
    const { requestedAt } = await scheduled();

    expect(await purgeDueAccountDeletions(new Date(requestedAt * 1000 + GRACE_MS - 1000))).toBe(0);
    expect(await userExists()).toBe(true);

    expect(await purgeDueAccountDeletions(new Date(requestedAt * 1000 + GRACE_MS))).toBe(1);
    expect(await userExists()).toBe(false);
    expect(await ctx.sql.get('SELECT id FROM vehicles WHERE id = ?', [OWN_CAR])).toBeNull();
    expect(await ctx.sql.get("SELECT id FROM expenses WHERE id = 'deletion-own-exp'")).toBeNull();
    expect(
      await ctx.sql.get("SELECT created_by FROM expenses WHERE id = 'deletion-member-exp'")
    ).toEqual({ created_by: null });
    expect(
      await ctx.sql.get("SELECT id FROM vehicle_shares WHERE id = 'deletion-membership'")
    ).toBeNull();
    expect(await userExists(owner.id)).toBe(true);
    expect(await ctx.sql.get('SELECT id FROM vehicles WHERE id = ?', [OTHER_CAR])).not.toBeNull();
  });

  test('keeps an account whose car became shared during the grace period', async () => {
    const member = await createInvitee(ctx, 'deletion-member');
    await seedCar(ctx, OWN_CAR);
    const { requestedAt } = await scheduled();
    await shareCar(ctx, OWN_CAR, member, 'viewer');
    expect(await purgeDueAccountDeletions(new Date(requestedAt * 1000 + GRACE_MS + DAY_MS))).toBe(
      0
    );
    expect(await userExists()).toBe(true);
  });

  test('keeps the last role manager even if a request slipped through', async () => {
    const other = await createInvitee(ctx, 'deletion-admin');
    await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    const { requestedAt } = await scheduled();
    await ctx.sql.run('DELETE FROM role_assignments WHERE user_id = ? AND scope_id IS NULL', [
      other.id,
    ]);
    expect(await purgeDueAccountDeletions(new Date(requestedAt * 1000 + GRACE_MS + DAY_MS))).toBe(
      0
    );
    expect(await userExists()).toBe(true);
  });

  test('runs with the daily cleanup job', async () => {
    await ctx.sql.run(
      "INSERT INTO account_events (id, user_id, kind, occurred_at) VALUES ('deletion-old-request', ?, 'deletion_requested', ?)",
      [ctx.user.id, Math.floor((Date.now() - GRACE_MS - DAY_MS) / 1000)]
    );
    await purgeExpiredSessions();
    expect(await userExists()).toBe(false);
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
    return ctx.app.request(
      `/api/v1/auth/callback/github?code=deletion-code&state=${state}`,
      { headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } },
      ip
    );
  }

  test('cancels the pending deletion', async () => {
    const { requestedAt } = await scheduled();
    const res = await signIn();
    expect(res.status).toBe(302);
    expect(await sessionCount()).toBe(1);
    expect(await eventKinds()).toEqual(['deletion_requested', 'deletion_cancelled']);
    expect(await purgeDueAccountDeletions(new Date(requestedAt * 1000 + GRACE_MS + DAY_MS))).toBe(
      0
    );
    expect(await userExists()).toBe(true);
  });

  test('records nothing when no deletion is pending', async () => {
    expect((await signIn()).status).toBe(302);
    expect(await eventKinds()).toEqual([]);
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
    const res = await member.request('POST', '/api/v1/auth/deletion', {
      confirmEmail: member.email,
    });
    expect(res.status).toBe(200);
    expect(await purgeDueAccountDeletions(new Date(Date.now() + GRACE_MS + DAY_MS))).toBe(1);
    expect(await userExists(member.id)).toBe(false);
    expect(await ctx.sql.get('SELECT id FROM vehicles WHERE id = ?', [OWN_CAR])).not.toBeNull();
  });
});

describe('round trips', () => {
  test('the request costs three round trips on Postgres', async () => {
    const warm = await createInvitee(ctx, 'deletion-warm');
    await warm.request('POST', '/api/v1/auth/deletion', { confirmEmail: warm.email });
    const leaver = await createInvitee(ctx, 'deletion-traced');
    await leaver.request('GET', '/api/v1/auth/me');
    const trace = await traceRequest(
      () =>
        Promise.resolve(
          ctx.app.request('/api/v1/auth/deletion', {
            method: 'POST',
            headers: {
              Cookie: leaver.cookie,
              'Content-Type': 'application/json',
              'Sec-Fetch-Site': 'same-origin',
            },
            body: JSON.stringify({ confirmEmail: leaver.email }),
          })
        ),
      false
    );
    expect(trace.status).toBe(200);
    expect(trace.roundTrips).toBe(ON_POSTGRES ? 3 : 6);
    expect(trace.detached).toBe(3);
  });
});
