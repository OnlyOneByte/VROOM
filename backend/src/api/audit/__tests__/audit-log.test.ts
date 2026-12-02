import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { auditEvents, users } from '../../../db/schema';
import { assignServerRole, builtInRoleId } from '../../../permissions/grants';
import {
  createTestApp,
  ON_POSTGRES,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';
import { AUDIT_PAGE_SIZE, recordAudit } from '../audit-log';

interface AuditView {
  id: string;
  occurredAt: number;
  actorUserId: string | null;
  actorKind: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  details: Record<string, unknown> | null;
}

let ctx: TestApp;
let admin: RequestFn;

beforeEach(async () => {
  ctx = await createTestApp();
  await assignServerRole(appContext().asyncDb, ctx.user.id, 'admin');
  admin = ctx.authed;
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function rows(): Promise<AuditView[]> {
  const res = await admin('GET', '/api/v1/admin/audit');
  expect(res.status).toBe(200);
  return ((await res.json()) as { data: { events: AuditView[] } }).data.events;
}

async function only(action: string): Promise<AuditView> {
  const matching = (await rows()).filter((row) => row.action === action);
  expect(matching).toHaveLength(1);
  return matching[0] as AuditView;
}

async function pendingAccount(id: string): Promise<void> {
  await ctx.sql.run(
    'INSERT INTO users (id, email, display_name, pending_approval_at) VALUES (?, ?, ?, 1)',
    [id, `${id}@example.com`, id]
  );
}

describe('every admin action writes one audit row', () => {
  test('changing sign-up settings', async () => {
    expect((await admin('PUT', '/api/v1/admin/signup', { mode: 'approval' })).status).toBe(200);
    expect(await only('signup.settings_changed')).toMatchObject({
      actorUserId: ctx.user.id,
      actorKind: 'user',
      targetType: 'server',
      details: { mode: 'approval' },
    });
  });

  test('creating and revoking an invite, without storing the email', async () => {
    const res = await admin('POST', '/api/v1/admin/invites', { email: 'friend@example.com' });
    const invite = ((await res.json()) as { data: { id: string } }).data;
    await admin('DELETE', `/api/v1/admin/invites/${invite.id}`);

    expect(await only('invite.created')).toMatchObject({
      targetType: 'invite',
      targetId: invite.id,
    });
    expect(await only('invite.revoked')).toMatchObject({
      targetType: 'invite',
      targetId: invite.id,
    });
    expect(JSON.stringify(await rows())).not.toContain('friend@example.com');
  });

  test('approving and rejecting a waiting account', async () => {
    await pendingAccount('waiting-a');
    await pendingAccount('waiting-b');
    await admin('POST', '/api/v1/admin/pending-accounts/waiting-a/approve');
    await admin('DELETE', '/api/v1/admin/pending-accounts/waiting-b');

    expect(await only('account.approved')).toMatchObject({
      targetType: 'user',
      targetId: 'waiting-a',
    });
    expect(await only('account.rejected')).toMatchObject({
      targetType: 'user',
      targetId: 'waiting-b',
    });
  });

  test('assigning and removing a server role', async () => {
    const member = await createInvitee(ctx, 'audit-member');
    const roleId = builtInRoleId('admin');
    expect(
      (await admin('POST', '/api/v1/role-assignments', { userId: member.id, roleId })).status
    ).toBe(201);
    expect(
      (await admin('DELETE', `/api/v1/role-assignments?userId=${member.id}&roleId=${roleId}`))
        .status
    ).toBe(200);

    expect(await only('role.assigned')).toMatchObject({
      targetId: member.id,
      details: { roleId, roleName: 'Admin' },
    });
    expect(await only('role.removed')).toMatchObject({
      targetId: member.id,
      details: { roleId, roleName: 'Admin' },
    });
  });

  test('setting and clearing a server permission override', async () => {
    const member = await createInvitee(ctx, 'audit-member');
    const body = { userId: member.id, scope: 'server', permission: 'server.users.read' };
    expect((await admin('PUT', '/api/v1/overrides', { ...body, effect: 'allow' })).status).toBe(
      200
    );
    const query = `userId=${member.id}&scope=server&permission=server.users.read`;
    expect((await admin('DELETE', `/api/v1/overrides?${query}`)).status).toBe(200);

    expect(await only('override.set')).toMatchObject({
      targetId: member.id,
      details: { permission: 'server.users.read', effect: 'allow' },
    });
    expect(await only('override.cleared')).toMatchObject({
      targetId: member.id,
      details: { permission: 'server.users.read' },
    });
  });

  test('creating, changing and deleting a server role', async () => {
    const created = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support',
      permissions: ['server.users.read', 'server.audit.read'],
    });
    expect(created.status).toBe(201);
    const role = ((await created.json()) as { data: { id: string } }).data;
    const save = (permissions: string[]) =>
      admin('PUT', `/api/v1/roles/${role.id}/permissions`, { permissions });
    expect(
      (await save(['server.audit.read', 'server.signup.manage', 'server.roles.manage'])).status
    ).toBe(200);
    expect(
      (await save(['server.roles.manage', 'server.audit.read', 'server.signup.manage'])).status
    ).toBe(200);
    expect((await admin('DELETE', `/api/v1/roles/${role.id}`)).status).toBe(200);

    expect(await only('role.created')).toMatchObject({
      targetType: 'role',
      targetId: role.id,
      details: { permissionCount: 2, roleName: 'Support' },
    });
    const changed = await only('role.permissions_changed');
    expect(changed.targetId).toBe(role.id);
    expect(changed.details).toEqual({
      added: 'server.signup.manage,server.roles.manage',
      removed: 'server.users.read',
      roleName: 'Support',
    });
    expect(await only('role.deleted')).toMatchObject({
      targetType: 'role',
      targetId: role.id,
      details: { roleName: 'Support' },
    });
  });

  test('sharing a vehicle is not a server action and writes nothing', async () => {
    const vehicleId = await seedVehicle(ctx);
    const member = await createInvitee(ctx, 'audit-member');
    await member.acceptShare(vehicleId, 'viewer');
    await admin('POST', '/api/v1/role-assignments', {
      userId: member.id,
      roleId: builtInRoleId('editor'),
      scopeId: vehicleId,
    });
    expect(await rows()).toEqual([]);
  });

  test('a refused action writes nothing', async () => {
    const query = `userId=${ctx.user.id}&roleId=${builtInRoleId('admin')}`;
    expect((await admin('DELETE', `/api/v1/role-assignments?${query}`)).status).toBe(409);
    expect(await rows()).toEqual([]);
  });
});

describe('the audit log', () => {
  test('lists newest first and pages', async () => {
    const db = appContext().asyncDb;
    for (let i = 0; i < AUDIT_PAGE_SIZE + 3; i++) {
      await db.insert(auditEvents).values({
        occurredAt: 1_000 + i,
        actorUserId: null,
        actorKind: 'system',
        action: 'invite.revoked',
      });
    }
    const first = await admin('GET', '/api/v1/admin/audit');
    const page = ((await first.json()) as { data: { events: AuditView[]; next: string | null } })
      .data;
    expect(page.events).toHaveLength(AUDIT_PAGE_SIZE);
    expect(page.events[0]?.occurredAt).toBe(1_000 + AUDIT_PAGE_SIZE + 2);
    expect(page.next).not.toBeNull();

    const second = await admin('GET', `/api/v1/admin/audit?before=${page.next}`);
    const rest = ((await second.json()) as { data: { events: AuditView[]; next: string | null } })
      .data;
    expect(rest.events.map((e) => e.occurredAt)).toEqual([1_002, 1_001, 1_000]);
    expect(rest.next).toBeNull();
  });

  test('rows that share a time are ordered by id and split across pages without loss', async () => {
    const db = appContext().asyncDb;
    for (let i = 0; i < AUDIT_PAGE_SIZE + 1; i++) {
      await db.insert(auditEvents).values({
        id: `same-${String(i).padStart(3, '0')}`,
        occurredAt: 5_000,
        actorUserId: null,
        actorKind: 'system',
        action: 'invite.revoked',
      });
    }
    const first = (
      (await (await admin('GET', '/api/v1/admin/audit')).json()) as {
        data: { events: AuditView[]; next: string | null };
      }
    ).data;
    const second = (
      (await (await admin('GET', `/api/v1/admin/audit?before=${first.next}`)).json()) as {
        data: { events: AuditView[]; next: string | null };
      }
    ).data;
    const ids = [...first.events, ...second.events].map((e) => e.id);
    expect(ids).toHaveLength(AUDIT_PAGE_SIZE + 1);
    expect(new Set(ids).size).toBe(AUDIT_PAGE_SIZE + 1);
    expect(ids[0]).toBe(`same-${String(AUDIT_PAGE_SIZE).padStart(3, '0')}`);
    expect(second.next).toBeNull();
  });

  test('a page that holds exactly the last rows says there is no next page', async () => {
    const db = appContext().asyncDb;
    for (let i = 0; i < AUDIT_PAGE_SIZE; i++) {
      await db.insert(auditEvents).values({
        occurredAt: 9_000 + i,
        actorUserId: null,
        actorKind: 'system',
        action: 'invite.revoked',
      });
    }
    const page = (
      (await (await admin('GET', '/api/v1/admin/audit')).json()) as {
        data: { events: AuditView[]; next: string | null };
      }
    ).data;
    expect(page.events).toHaveLength(AUDIT_PAGE_SIZE);
    expect(page.next).toBeNull();
  });

  test('filters by action, by who acted and by an end time, and pages within the filter', async () => {
    const db = appContext().asyncDb;
    const other = await createInvitee(ctx, 'audit-actor');
    const rowsOf = (
      actorUserId: string,
      action: 'invite.revoked' | 'account.approved',
      at: number
    ) => db.insert(auditEvents).values({ occurredAt: at, actorUserId, actorKind: 'user', action });
    for (let i = 0; i < AUDIT_PAGE_SIZE + 2; i++)
      await rowsOf(other.id, 'account.approved', 20_000 + i);
    await rowsOf(ctx.user.id, 'account.approved', 30_000);
    await rowsOf(other.id, 'invite.revoked', 30_001);

    const view = async (query: string) =>
      (
        (await (await admin('GET', `/api/v1/admin/audit?${query}`)).json()) as {
          data: { events: AuditView[]; next: string | null };
        }
      ).data;

    const byAction = await view('action=invite.revoked');
    expect(byAction.events.map((e) => [e.action, e.actorUserId])).toEqual([
      ['invite.revoked', other.id],
    ]);

    const byActor = await view(`actor=${ctx.user.id}&action=account.approved`);
    expect(byActor.events.map((e) => e.occurredAt)).toEqual([30_000]);

    const first = await view(`actor=${other.id}&action=account.approved`);
    expect(first.events).toHaveLength(AUDIT_PAGE_SIZE);
    const second = await view(`actor=${other.id}&action=account.approved&before=${first.next}`);
    expect(second.events.map((e) => e.occurredAt)).toEqual([20_001, 20_000]);
    expect(second.next).toBeNull();

    const until = await view('until=20001');
    expect(until.events.map((e) => e.occurredAt)).toEqual([20_001, 20_000]);
  });

  test('names who acted and the account or role acted on, never their email', async () => {
    const db = appContext().asyncDb;
    const target = await createInvitee(ctx, 'audit-target');
    await db.insert(auditEvents).values([
      {
        occurredAt: 40_000,
        actorUserId: ctx.user.id,
        actorKind: 'user',
        action: 'account.disabled',
        targetType: 'user',
        targetId: target.id,
      },
      {
        occurredAt: 40_001,
        actorUserId: ctx.user.id,
        actorKind: 'user',
        action: 'role.deleted',
        targetType: 'role',
        targetId: builtInRoleId('member'),
      },
      {
        occurredAt: 40_002,
        actorUserId: null,
        actorKind: 'system',
        action: 'invite.revoked',
        targetType: 'invite',
        targetId: 'inv-1',
      },
    ]);
    const res = await admin('GET', '/api/v1/admin/audit');
    const body = await res.text();
    const events = (JSON.parse(body) as { data: { events: Record<string, unknown>[] } }).data
      .events;
    const [invite, role, account] = events;
    expect(account).toMatchObject({
      actorName: expect.any(String),
      targetName: expect.any(String),
    });
    expect(account?.targetName).not.toBe('');
    expect(role).toMatchObject({ targetName: 'Member' });
    expect(invite).toMatchObject({ actorName: null, targetName: null });
    expect(body).not.toContain(target.email);
    expect(body).not.toContain(ctx.user.email);
  });

  test('an unknown action or an unusable person or time is refused', async () => {
    for (const query of [
      'action=account.deleted',
      'actor=a%27b',
      'until=-1',
      'until=soon',
      'until=',
      'until=1e3',
      'until=0x10',
    ]) {
      expect((await admin('GET', `/api/v1/admin/audit?${query}`)).status).toBe(400);
    }
  });

  test('someone who may read the log but not see accounts gets role names, not account names', async () => {
    const created = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Auditor',
      permissions: ['server.audit.read'],
    });
    const role = ((await created.json()) as { data: { id: string } }).data;
    const auditor = await createInvitee(ctx, 'auditor-only');
    expect(
      (await admin('POST', '/api/v1/role-assignments', { userId: auditor.id, roleId: role.id }))
        .status
    ).toBe(201);
    const named = await createInvitee(ctx, 'named-by-email');
    await appContext()
      .asyncDb.update(users)
      .set({ displayName: named.email })
      .where(eq(users.id, named.id));
    await appContext()
      .asyncDb.insert(auditEvents)
      .values([
        {
          occurredAt: 50_000,
          actorUserId: named.id,
          actorKind: 'user',
          action: 'account.disabled',
          targetType: 'user',
          targetId: named.id,
        },
        {
          occurredAt: 50_001,
          actorUserId: named.id,
          actorKind: 'user',
          action: 'role.deleted',
          targetType: 'role',
          targetId: builtInRoleId('member'),
        },
      ]);

    const res = await auditor.request('GET', '/api/v1/admin/audit?until=50001');
    expect(res.status).toBe(200);
    const body = await res.text();
    const [roleRow, accountRow] = (JSON.parse(body) as { data: { events: AuditView[] } }).data
      .events as (AuditView & { actorName: string | null; targetName: string | null })[];
    expect(roleRow).toMatchObject({ actorName: null, targetName: 'Member' });
    expect(accountRow).toMatchObject({ actorName: null, targetName: null });
    expect(body).not.toContain(named.email);

    const asAdmin = await admin('GET', '/api/v1/admin/audit?until=50001');
    expect(await asAdmin.text()).toContain(named.email);
  });

  test('an unusable cursor is refused', async () => {
    for (const before of ['99999999999999999999:x', '1:', "1:a' OR 1=1", '-1:a']) {
      const res = await admin('GET', `/api/v1/admin/audit?before=${encodeURIComponent(before)}`);
      expect(res.status).toBe(400);
    }
  });

  test('is only for those who may read it', async () => {
    const member = await createInvitee(ctx, 'audit-member');
    expect((await member.request('GET', '/api/v1/admin/audit')).status).toBe(403);
    expect((await ctx.anon('GET', '/api/v1/admin/audit')).status).toBe(401);
  });

  test('keeps only the details listed for each action', async () => {
    await appContext().asyncDb.transaction((tx) =>
      recordAudit(tx, {
        action: 'invite.created',
        actorUserId: ctx.user.id,
        details: { expiresInDays: 7, email: 'leak@example.com' } as never,
      })
    );
    const [row] = await rows();
    expect(row?.details).toEqual({ expiresInDays: 7 });
  });

  test('rows cannot be changed or removed, and outlive the admin who made them', async () => {
    await admin('PUT', '/api/v1/admin/signup', { mode: 'approval' });
    await expect(ctx.sql.run("UPDATE audit_events SET action = 'x'")).rejects.toThrow();
    await expect(ctx.sql.run('DELETE FROM audit_events')).rejects.toThrow();

    const other = await createInvitee(ctx, 'audit-admin');
    await assignServerRole(appContext().asyncDb, other.id, 'admin');
    const { request } = await requestAs(ctx, other.id);
    await request('PUT', '/api/v1/admin/signup', { mode: 'invite' });
    await ctx.sql.run('DELETE FROM users WHERE id = ?', [other.id]);

    const listed = await rows();
    expect(listed).toHaveLength(2);
    expect(listed.filter((r) => r.actorUserId === null)).toHaveLength(1);
  });

  test('a row recorded with no actor cannot be given one', async () => {
    await recordAudit(appContext().asyncDb, { action: 'invite.revoked', actorUserId: null });
    await expect(
      ctx.sql.run('UPDATE audit_events SET actor_user_id = ?', [ctx.user.id])
    ).rejects.toThrow();
    const [row] = await rows();
    expect(row).toMatchObject({ actorUserId: null, actorKind: 'system' });
  });

  test('a row cannot be moved to another actor, emptied of its actor, or replaced', async () => {
    await admin('PUT', '/api/v1/admin/signup', { mode: 'approval' });
    const other = await createInvitee(ctx, 'audit-other');
    await expect(
      ctx.sql.run('UPDATE audit_events SET actor_user_id = ?', [other.id])
    ).rejects.toThrow();
    await expect(ctx.sql.run('UPDATE audit_events SET actor_user_id = NULL')).rejects.toThrow();
    const [row] = await rows();
    await expect(
      ctx.sql.run(
        "INSERT OR REPLACE INTO audit_events (id, occurred_at, actor_kind, action) VALUES (?, 1, 'system', 'invite.revoked')",
        [row?.id ?? '']
      )
    ).rejects.toThrow();
    expect(await rows()).toHaveLength(1);
  });

  test.if(ON_POSTGRES)('on Postgres the table cannot be emptied in one go either', async () => {
    await admin('PUT', '/api/v1/admin/signup', { mode: 'approval' });
    await expect(ctx.sql.run('TRUNCATE audit_events')).rejects.toThrow();
    expect(await rows()).toHaveLength(1);
  });
});
