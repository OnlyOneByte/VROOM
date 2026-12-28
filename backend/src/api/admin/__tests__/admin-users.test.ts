import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import {
  accountEvents,
  auditEvents,
  expenses,
  pushSubscriptions,
  sessions,
  userProviders,
  users,
  vehicleShares,
} from '../../../db/schema';
import { assignServerRole } from '../../../permissions/grants';
import { keepingARoleManager } from '../../../permissions/role-managers';
import {
  createTestApp,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { DEMO_USER_ID } from '../../auth/demo-account';

let ctx: TestApp;
let admin: RequestFn;

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  admin = ctx.authed;
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

const db = () => appContext().asyncDb;

async function secondAdmin(): Promise<Invitee> {
  const other = await createInvitee(ctx, 'admin-two');
  await assignServerRole(db(), other.id, 'admin');
  return other;
}

async function disabledAtOf(id: string) {
  const [row] = await db()
    .select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, id));
  return row?.disabledAt ?? null;
}

async function auditActions(targetId: string): Promise<string[]> {
  const rows = await db()
    .select({ action: auditEvents.action })
    .from(auditEvents)
    .where(eq(auditEvents.targetId, targetId));
  return rows.map((row) => row.action).sort();
}

async function eventKinds(userId: string): Promise<string[]> {
  const rows = await db()
    .select({ kind: accountEvents.kind })
    .from(accountEvents)
    .where(eq(accountEvents.userId, userId));
  return rows.map((row) => row.kind);
}

describe('listing accounts', () => {
  test('returns each account with its role, status and counts only', async () => {
    const vehicleId = await seedVehicle(ctx);
    await db().insert(expenses).values({
      vehicleId,
      userId: ctx.user.id,
      category: 'maintenance',
      date: new Date(),
      expenseAmount: 4000,
    });
    const member = await createInvitee(ctx, 'listed');
    await db().update(users).set({ disabledAt: new Date() }).where(eq(users.id, member.id));
    const seen = await createInvitee(ctx, 'seen');
    await db()
      .update(sessions)
      .set({ lastSeenAt: 1_700_000_000 })
      .where(eq(sessions.userId, seen.id));
    await ctx.sql.run(
      'INSERT INTO users (id, email, display_name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      [DEMO_USER_ID, 'demo@example.com', 'Demo']
    );

    const res = await admin('GET', '/api/v1/admin/users');
    expect(res.status).toBe(200);
    const listed = ((await res.json()) as { data: Record<string, unknown>[] }).data;
    expect(listed.map((row) => row.id)).not.toContain(DEMO_USER_ID);
    for (const row of listed) {
      expect(Object.keys(row).sort()).toEqual(
        [
          'admin',
          'createdAt',
          'displayName',
          'email',
          'expenseCount',
          'id',
          'lastSeenAt',
          'roles',
          'sessionCount',
          'sharedVehicleCount',
          'signInMethods',
          'status',
          'vehicleCount',
        ].sort()
      );
    }
    expect(listed.find((row) => row.id === ctx.user.id)).toMatchObject({
      roles: expect.arrayContaining(['Admin']),
      admin: true,
      status: 'active',
      vehicleCount: 1,
      expenseCount: 1,
    });
    expect(listed.find((row) => row.id === member.id)).toMatchObject({
      roles: ['Member'],
      admin: false,
      status: 'disabled',
      vehicleCount: 0,
      expenseCount: 0,
      lastSeenAt: null,
    });
    expect(listed.find((row) => row.id === seen.id)).toMatchObject({
      lastSeenAt: '2023-11-14T22:13:20.000Z',
    });
  });

  test('counts vehicles shared with each account, its live sessions and its sign-in methods', async () => {
    const vehicleId = await seedVehicle(ctx);
    const sharee = await createInvitee(ctx, 'shared-with');
    await sharee.acceptShare(vehicleId, 'viewer');
    await db()
      .insert(userProviders)
      .values([
        {
          userId: sharee.id,
          domain: 'auth',
          providerType: 'github',
          providerAccountId: 'gh-1',
          displayName: 'GitHub',
          credentials: '',
        },
        {
          userId: sharee.id,
          domain: 'auth',
          providerType: 'google',
          providerAccountId: 'g-1',
          displayName: 'Google',
          credentials: '',
        },
        {
          userId: sharee.id,
          domain: 'storage',
          providerType: 'webdav',
          displayName: 'Backups',
          credentials: '',
        },
      ]);
    const expired = await createInvitee(ctx, 'expired');
    await db().update(sessions).set({ expiresAt: 1 }).where(eq(sessions.userId, expired.id));
    const otherCar = await seedVehicle(ctx);
    const thirdCar = await seedVehicle(ctx);
    await db()
      .insert(vehicleShares)
      .values([
        {
          vehicleId: otherCar,
          ownerId: ctx.user.id,
          sharedWithId: sharee.id,
          level: 'viewer',
          status: 'pending',
        },
        {
          vehicleId: thirdCar,
          ownerId: ctx.user.id,
          sharedWithId: sharee.id,
          level: 'viewer',
          status: 'declined',
        },
      ]);
    await assignServerRole(db(), sharee.id, 'admin');

    const res = await admin('GET', '/api/v1/admin/users');
    const listed = ((await res.json()) as { data: Record<string, unknown>[] }).data;
    expect(listed.filter((row) => row.id === sharee.id)).toHaveLength(1);
    expect(listed.find((row) => row.id === sharee.id)).toMatchObject({
      roles: ['Admin', 'Member'],
      vehicleCount: 0,
      sharedVehicleCount: 1,
      sessionCount: 1,
      signInMethods: ['github', 'google'],
    });
    expect(listed.find((row) => row.id === ctx.user.id)).toMatchObject({
      vehicleCount: 3,
      sharedVehicleCount: 0,
    });
    expect(listed.find((row) => row.id === expired.id)).toMatchObject({ sessionCount: 0 });
  });

  test('is only for those who may see accounts', async () => {
    const member = await createInvitee(ctx, 'plain');
    expect((await member.request('GET', '/api/v1/admin/users')).status).toBe(403);
    expect(
      (await member.request('POST', `/api/v1/admin/users/${ctx.user.id}/disable`)).status
    ).toBe(403);
    expect((await ctx.anon('GET', '/api/v1/admin/users')).status).toBe(401);
  });
});

describe('turning an account off', () => {
  test('ends its sessions and notifications, records it, and refuses its requests', async () => {
    const member = await createInvitee(ctx, 'off');
    await db().insert(pushSubscriptions).values({
      userId: member.id,
      endpoint: 'https://push.example.com/1',
      p256dh: 'key',
      auth: 'auth',
    });
    expect((await member.request('GET', '/api/v1/vehicles')).status).toBe(200);

    const res = await admin('POST', `/api/v1/admin/users/${member.id}/disable`);
    expect(res.status).toBe(200);

    expect(await disabledAtOf(member.id)).not.toBeNull();
    expect(await db().select().from(sessions).where(eq(sessions.userId, member.id))).toHaveLength(
      0
    );
    expect(
      await db().select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, member.id))
    ).toHaveLength(0);
    expect(await auditActions(member.id)).toEqual(['account.disabled']);
    expect(await eventKinds(member.id)).toEqual(['account_disabled']);
    expect((await member.request('GET', '/api/v1/vehicles')).status).toBe(401);
    expect(
      (await member.request('POST', '/api/v1/vehicles', { make: 'A', model: 'B', year: 2020 }))
        .status
    ).toBe(401);
    const fresh = await requestAs(ctx, member.id);
    expect(
      (await fresh.request('POST', '/api/v1/vehicles', { make: 'A', model: 'B', year: 2020 }))
        .status
    ).toBe(401);
  });

  test('turning it off twice records it once', async () => {
    const member = await createInvitee(ctx, 'twice');
    await admin('POST', `/api/v1/admin/users/${member.id}/disable`);
    expect((await admin('POST', `/api/v1/admin/users/${member.id}/disable`)).status).toBe(200);
    expect(await auditActions(member.id)).toEqual(['account.disabled']);
  });

  test('you cannot turn off your own account', async () => {
    const res = await admin('POST', `/api/v1/admin/users/${ctx.user.id}/disable`);
    expect(res.status).toBe(409);
    expect(await disabledAtOf(ctx.user.id)).toBeNull();
  });

  test('an account that can manage roles needs someone who can too', async () => {
    const support = await createInvitee(ctx, 'support');
    const role = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support',
      permissions: ['server.users.manage'],
    });
    const roleId = ((await role.json()) as { data: { id: string } }).data.id;
    await admin('POST', '/api/v1/role-assignments', { userId: support.id, roleId });
    const member = await createInvitee(ctx, 'helped');

    expect((await support.request('POST', `/api/v1/admin/users/${member.id}/disable`)).status).toBe(
      200
    );
    expect(
      (await support.request('POST', `/api/v1/admin/users/${ctx.user.id}/disable`)).status
    ).toBe(403);
    expect(await disabledAtOf(ctx.user.id)).toBeNull();

    const other = await secondAdmin();
    expect((await other.request('POST', `/api/v1/admin/users/${ctx.user.id}/disable`)).status).toBe(
      200
    );
  });

  test('the demo account and unknown accounts are refused', async () => {
    await ctx.sql.run(
      'INSERT INTO users (id, email, display_name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      [DEMO_USER_ID, 'demo@example.com', 'Demo']
    );
    expect((await admin('POST', `/api/v1/admin/users/${DEMO_USER_ID}/disable`)).status).toBe(404);
    expect((await admin('POST', '/api/v1/admin/users/nobody/disable')).status).toBe(404);
    expect(await disabledAtOf(DEMO_USER_ID)).toBeNull();
  });

  test("people a vehicle is shared with keep reading it while its owner's account is off", async () => {
    const vehicleId = await seedVehicle(ctx);
    const sharee = await createInvitee(ctx, 'sharee');
    await sharee.acceptShare(vehicleId, 'viewer');
    const other = await secondAdmin();

    expect((await other.request('POST', `/api/v1/admin/users/${ctx.user.id}/disable`)).status).toBe(
      200
    );
    expect((await sharee.request('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(200);
  });
});

describe('two admins at once', () => {
  test('turning each other off leaves one of them on', async () => {
    const other = await secondAdmin();
    const statuses = await Promise.all([
      admin('POST', `/api/v1/admin/users/${other.id}/disable`),
      other.request('POST', `/api/v1/admin/users/${ctx.user.id}/disable`),
    ]);
    expect(statuses.map((res) => res.status).sort()).toEqual([200, 403]);
    const off = [await disabledAtOf(ctx.user.id), await disabledAtOf(other.id)];
    expect(off.filter((at) => at === null)).toHaveLength(1);
  });

  test('a change made by an account turned off at the same moment does not land', async () => {
    const other = await secondAdmin();
    const member = await createInvitee(ctx, 'bystander');
    const [first, second] = await Promise.all([
      admin('POST', `/api/v1/admin/users/${other.id}/disable`),
      other.request('POST', `/api/v1/admin/users/${member.id}/disable`),
    ]);
    expect(first.status).toBe(200);
    expect(second.status).toBe(403);
    expect(await disabledAtOf(member.id)).toBeNull();
  });

  test('the server never ends up with nobody who can manage roles', async () => {
    await expect(
      keepingARoleManager(
        db(),
        (tx) => tx.update(users).set({ disabledAt: new Date() }).where(eq(users.id, ctx.user.id)),
        'kept'
      )
    ).rejects.toThrow('kept');
    expect(await disabledAtOf(ctx.user.id)).toBeNull();
  });
});

describe('turning an account back on', () => {
  test('lets it sign in again and records it', async () => {
    const member = await createInvitee(ctx, 'back');
    await admin('POST', `/api/v1/admin/users/${member.id}/disable`);
    const res = await admin('POST', `/api/v1/admin/users/${member.id}/enable`);
    expect(res.status).toBe(200);

    expect(await disabledAtOf(member.id)).toBeNull();
    const fresh = await requestAs(ctx, member.id);
    expect((await fresh.request('GET', '/api/v1/vehicles')).status).toBe(200);
    expect((await member.request('GET', '/api/v1/vehicles')).status).toBe(401);
    expect(await auditActions(member.id)).toEqual(['account.disabled', 'account.enabled']);
    expect((await eventKinds(member.id)).sort()).toEqual(['account_disabled', 'account_enabled']);
  });

  test('an account that can manage roles needs someone who can too', async () => {
    const other = await secondAdmin();
    await admin('POST', `/api/v1/admin/users/${other.id}/disable`);
    const support = await createInvitee(ctx, 'support-on');
    const role = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support',
      permissions: ['server.users.manage'],
    });
    const roleId = ((await role.json()) as { data: { id: string } }).data.id;
    await admin('POST', '/api/v1/role-assignments', { userId: support.id, roleId });

    expect((await support.request('POST', `/api/v1/admin/users/${other.id}/enable`)).status).toBe(
      403
    );
    expect(await disabledAtOf(other.id)).not.toBeNull();
    expect(await auditActions(other.id)).toEqual(['account.disabled']);
    expect((await admin('POST', `/api/v1/admin/users/${other.id}/enable`)).status).toBe(200);
  });

  test('an account that is already on records nothing', async () => {
    const member = await createInvitee(ctx, 'on');
    expect((await admin('POST', `/api/v1/admin/users/${member.id}/enable`)).status).toBe(200);
    expect(await auditActions(member.id)).toEqual([]);
  });
});

async function sessionCountOf(id: string) {
  return (await db().select().from(sessions).where(eq(sessions.userId, id))).length;
}

describe('signing an account out everywhere', () => {
  test('ends every session, records it and tells the account', async () => {
    const member = await createInvitee(ctx, 'everywhere');
    await requestAs(ctx, member.id);
    expect(await sessionCountOf(member.id)).toBe(2);

    const res = await admin('POST', `/api/v1/admin/users/${member.id}/sessions/end`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown }).data).toEqual({ id: member.id, ended: 2 });
    expect(await sessionCountOf(member.id)).toBe(0);
    expect((await member.request('GET', '/api/v1/vehicles')).status).toBe(401);
    expect(await disabledAtOf(member.id)).toBeNull();
    expect(await auditActions(member.id)).toEqual(['account.sessions_ended']);
    const [row] = await db()
      .select({ details: auditEvents.details, actor: auditEvents.actorUserId })
      .from(auditEvents)
      .where(eq(auditEvents.targetId, member.id));
    expect(row?.actor).toBe(ctx.user.id);
    const details = typeof row?.details === 'string' ? JSON.parse(row.details) : row?.details;
    expect(details).toEqual({ count: 2 });
    expect(await eventKinds(member.id)).toEqual(['signed_out_by_admin']);
    const fresh = await requestAs(ctx, member.id);
    expect((await fresh.request('GET', '/api/v1/vehicles')).status).toBe(200);
  });

  test('counts only sessions that had not expired as ended', async () => {
    const member = await createInvitee(ctx, 'half-expired');
    await requestAs(ctx, member.id);
    const [stale] = await db()
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, member.id));
    await db()
      .update(sessions)
      .set({ expiresAt: 1 })
      .where(eq(sessions.id, stale?.id ?? ''));

    const res = await admin('POST', `/api/v1/admin/users/${member.id}/sessions/end`);
    expect(((await res.json()) as { data: unknown }).data).toEqual({ id: member.id, ended: 1 });
    expect(await sessionCountOf(member.id)).toBe(0);
    const [row] = await db()
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(eq(auditEvents.targetId, member.id));
    const details = typeof row?.details === 'string' ? JSON.parse(row.details) : row?.details;
    expect(details).toEqual({ count: 1 });
  });

  test('an account whose sessions had all expired records nothing', async () => {
    const member = await createInvitee(ctx, 'all-expired');
    await db().update(sessions).set({ expiresAt: 1 }).where(eq(sessions.userId, member.id));
    const res = await admin('POST', `/api/v1/admin/users/${member.id}/sessions/end`);
    expect(((await res.json()) as { data: unknown }).data).toEqual({ id: member.id, ended: 0 });
    expect(await sessionCountOf(member.id)).toBe(0);
    expect(await auditActions(member.id)).toEqual([]);
    expect(await eventKinds(member.id)).toEqual([]);
  });

  test('an account with no sessions records nothing', async () => {
    const member = await createInvitee(ctx, 'idle');
    await db().delete(sessions).where(eq(sessions.userId, member.id));
    const res = await admin('POST', `/api/v1/admin/users/${member.id}/sessions/end`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: unknown }).data).toEqual({ id: member.id, ended: 0 });
    expect(await auditActions(member.id)).toEqual([]);
    expect(await eventKinds(member.id)).toEqual([]);
  });

  test('you cannot sign yourself out from here', async () => {
    const res = await admin('POST', `/api/v1/admin/users/${ctx.user.id}/sessions/end`);
    expect(res.status).toBe(409);
    expect(await sessionCountOf(ctx.user.id)).toBeGreaterThan(0);
    expect(await auditActions(ctx.user.id)).toEqual([]);
  });

  test('an account that can manage roles needs someone who can too', async () => {
    const support = await createInvitee(ctx, 'support-out');
    const role = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support',
      permissions: ['server.users.manage'],
    });
    const roleId = ((await role.json()) as { data: { id: string } }).data.id;
    await admin('POST', '/api/v1/role-assignments', { userId: support.id, roleId });
    const member = await createInvitee(ctx, 'helped-out');
    const other = await secondAdmin();

    expect(
      (await support.request('POST', `/api/v1/admin/users/${other.id}/sessions/end`)).status
    ).toBe(403);
    expect(await sessionCountOf(other.id)).toBeGreaterThan(0);
    expect(await auditActions(other.id)).toEqual([]);
    expect(
      (await support.request('POST', `/api/v1/admin/users/${member.id}/sessions/end`)).status
    ).toBe(200);
    expect(await sessionCountOf(member.id)).toBe(0);
  });

  test('members, signed-out callers, the demo account and unknown accounts are refused', async () => {
    const member = await createInvitee(ctx, 'plain-out');
    const target = await createInvitee(ctx, 'target-out');
    expect(
      (await member.request('POST', `/api/v1/admin/users/${target.id}/sessions/end`)).status
    ).toBe(403);
    expect((await ctx.anon('POST', `/api/v1/admin/users/${target.id}/sessions/end`)).status).toBe(
      401
    );
    expect(await sessionCountOf(target.id)).toBeGreaterThan(0);
    await ctx.sql.run(
      'INSERT INTO users (id, email, display_name) VALUES (?, ?, ?) ON CONFLICT DO NOTHING',
      [DEMO_USER_ID, 'demo@example.com', 'Demo']
    );
    expect((await admin('POST', `/api/v1/admin/users/${DEMO_USER_ID}/sessions/end`)).status).toBe(
      404
    );
    expect((await admin('POST', '/api/v1/admin/users/nobody/sessions/end')).status).toBe(404);
  });
});
