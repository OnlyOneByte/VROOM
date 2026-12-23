import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { assignServerRole, builtInRoleId } from '../../../permissions/grants';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { traceRequest } from '../../../test-helpers/query-trace';

const MANAGE = 'server.roles.manage';
const ADMIN = builtInRoleId('admin');

let ctx: TestApp;
let manager: Invitee;
let member: Invitee;
let admin: RequestFn;

beforeEach(async () => {
  ctx = await createTestApp();
  manager = await createInvitee(ctx, 'manager');
  member = await createInvitee(ctx, 'member');
  await assignServerRole(appContext().asyncDb, manager.id, 'admin');
  admin = manager.request;
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function createServerRole(name: string, permissions: string[]): Promise<string> {
  const res = await admin('POST', '/api/v1/roles', { scope: 'server', name, permissions });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<{ id: string }>>(res)).data.id;
}

async function assign(userId: string, roleId: string): Promise<void> {
  expect((await admin('POST', '/api/v1/role-assignments', { userId, roleId })).status).toBe(201);
}

async function unassign(userId: string, roleId: string): Promise<Response> {
  return admin('DELETE', `/api/v1/role-assignments?userId=${userId}&roleId=${roleId}`);
}

const overrideQuery = (userId: string, permission: string) =>
  `/api/v1/overrides?userId=${userId}&scope=server&permission=${permission}`;

async function auditCount(): Promise<number> {
  const row = await ctx.sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM audit_events');
  return Number(row?.n);
}

async function rolePermissions(roleId: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ permission: string }>(
    'SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission',
    [roleId]
  );
  return rows.map((row) => row.permission);
}

async function roleExists(roleId: string): Promise<boolean> {
  return (await ctx.sql.get('SELECT id FROM roles WHERE id = ?', [roleId])) !== undefined;
}

async function serverAssignments(userId: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ role_id: string }>(
    'SELECT role_id FROM role_assignments WHERE user_id = ? AND scope_id IS NULL ORDER BY role_id',
    [userId]
  );
  return rows.map((row) => row.role_id);
}

async function serverOverrides(userId: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ permission: string; effect: string }>(
    "SELECT permission, effect FROM permission_overrides WHERE user_id = ? AND scope = 'server' ORDER BY permission",
    [userId]
  );
  return rows.map((row) => `${row.permission}:${row.effect}`);
}

async function soleManagerThroughRole(): Promise<string> {
  const keys = await createServerRole('Keys', [MANAGE]);
  await assign(manager.id, keys);
  expect((await unassign(manager.id, ADMIN)).status).toBe(200);
  return keys;
}

async function soleManagerThroughOverride(): Promise<void> {
  const allow = { userId: manager.id, scope: 'server', permission: MANAGE, effect: 'allow' };
  expect((await admin('PUT', '/api/v1/overrides', allow)).status).toBe(200);
  expect((await unassign(manager.id, ADMIN)).status).toBe(200);
}

describe('a server role write that would leave nobody managing roles', () => {
  test('deleting the only managing role is refused and changes nothing', async () => {
    const keys = await soleManagerThroughRole();
    const held = await serverAssignments(manager.id);
    const auditsBefore = await auditCount();
    expect(held).toContain(keys);
    expect((await admin('DELETE', `/api/v1/roles/${keys}`)).status).toBe(409);
    expect(await roleExists(keys)).toBe(true);
    expect(await rolePermissions(keys)).toEqual([MANAGE]);
    expect(await serverAssignments(manager.id)).toEqual(held);
    expect(await auditCount()).toBe(auditsBefore);
  });

  test("replacing the only managing role's permissions is refused and changes nothing", async () => {
    const keys = await soleManagerThroughRole();
    const auditsBefore = await auditCount();
    const res = await admin('PUT', `/api/v1/roles/${keys}/permissions`, { permissions: [] });
    expect(res.status).toBe(409);
    expect(await rolePermissions(keys)).toEqual([MANAGE]);
    expect(await auditCount()).toBe(auditsBefore);
  });

  test('clearing the only allow override for managing roles is refused and changes nothing', async () => {
    await soleManagerThroughOverride();
    const held = await serverAssignments(manager.id);
    const auditsBefore = await auditCount();
    expect(held).not.toContain(ADMIN);
    expect((await admin('DELETE', overrideQuery(manager.id, MANAGE))).status).toBe(409);
    expect(await serverOverrides(manager.id)).toEqual([`${MANAGE}:allow`]);
    expect(await serverAssignments(manager.id)).toEqual(held);
    expect(await auditCount()).toBe(auditsBefore);
  });
});

interface GuardedWrite {
  name: string;
  write: RegExp;
  action: string;
  arrange: () => Promise<() => Promise<Response>>;
  unchanged: () => Promise<unknown>;
}

let support = '';

const GUARDED_WRITES: GuardedWrite[] = [
  {
    name: 'deleting a server role',
    write: /^delete from "roles"/,
    action: 'role.deleted',
    arrange: async () => {
      support = await createServerRole('Support', ['server.users.read']);
      return () => admin('DELETE', `/api/v1/roles/${support}`);
    },
    unchanged: async () => [await roleExists(support), await rolePermissions(support)],
  },
  {
    name: "replacing a server role's permissions",
    write: /^insert into "role_permissions"/,
    action: 'role.permissions_changed',
    arrange: async () => {
      support = await createServerRole('Support', ['server.users.read']);
      return () =>
        admin('PUT', `/api/v1/roles/${support}/permissions`, {
          permissions: ['server.audit.read'],
        });
    },
    unchanged: () => rolePermissions(support),
  },
  {
    name: 'removing a server role assignment',
    write: /^delete from "role_assignments"/,
    action: 'role.removed',
    arrange: async () => {
      support = await createServerRole('Support', ['server.users.read']);
      await assign(member.id, support);
      return () => unassign(member.id, support);
    },
    unchanged: () => serverAssignments(member.id),
  },
  {
    name: 'setting a server override',
    write: /^insert into "permission_overrides"/,
    action: 'override.set',
    arrange: async () => () =>
      admin('PUT', '/api/v1/overrides', {
        userId: member.id,
        scope: 'server',
        permission: 'server.users.read',
        effect: 'allow',
      }),
    unchanged: () => serverOverrides(member.id),
  },
  {
    name: 'clearing a server override',
    write: /^delete from "permission_overrides"/,
    action: 'override.cleared',
    arrange: async () => {
      const body = { userId: member.id, scope: 'server', permission: 'server.users.read' };
      expect((await admin('PUT', '/api/v1/overrides', { ...body, effect: 'allow' })).status).toBe(
        200
      );
      return () => admin('DELETE', overrideQuery(member.id, 'server.users.read'));
    },
    unchanged: () => serverOverrides(member.id),
  },
];

const lower = (text: string) => text.toLowerCase();
const isOpening = (text: string) => /^(begin|savepoint)\b/i.test(text);
const isRelease = (text: string) => /^release\b/i.test(text);
const countsManagers = (text: string) =>
  /^select distinct "role_assignments"\."user_id" from "role_assignments" inner join "role_permissions"/.test(
    lower(text)
  );

describe.each(GUARDED_WRITES)('$name', ({ write, action, arrange, unchanged }) => {
  test('runs inside the last-manager guard, then audits in the same transaction', async () => {
    const send = await arrange();
    const trace = await traceRequest(send, false);
    expect(trace.status).toBe(200);
    const sql = trace.sql;
    const at = (from: number, match: (text: string) => boolean) =>
      sql.findIndex((text, i) => i >= from && match(text));
    const begin = at(0, (text) => /^begin\b/i.test(text));
    const writeAt = at(begin, (text) => write.test(lower(text)));
    const guardOpen = sql.slice(0, writeAt).map(isOpening).lastIndexOf(true);
    const countBefore = at(guardOpen, countsManagers);
    const countAfter = at(writeAt, countsManagers);
    const guardClose = at(countAfter, isRelease);
    const audit = at(guardClose, (text) => /^insert into "audit_events"/.test(lower(text)));
    const commit = at(audit, (text) => /^commit\b/i.test(text));
    expect(begin).toBeGreaterThanOrEqual(0);
    expect(guardOpen).toBeGreaterThan(begin);
    expect(/^savepoint\b/i.test(sql[guardOpen] ?? '')).toBe(true);
    expect(countBefore).toBeGreaterThan(guardOpen);
    expect(countBefore).toBeLessThan(writeAt);
    expect(countAfter).toBeGreaterThan(writeAt);
    expect(guardClose).toBeGreaterThan(countAfter);
    expect(audit).toBeGreaterThan(guardClose);
    expect(commit).toBeGreaterThan(audit);
    expect(sql.slice(begin + 1, commit).filter((text) => /^begin\b/i.test(text))).toEqual([]);
    const row = await ctx.sql.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM audit_events WHERE action = ?',
      [action]
    );
    expect(Number(row?.n)).toBe(1);
  });

  test('a failed audit insert rolls the write back', async () => {
    const send = await arrange();
    const before = await unchanged();
    const auditsBefore = await auditCount();
    const restore = await failWrites(ctx.sql, {
      name: 'test_block_audit_insert',
      table: 'audit_events',
      event: 'INSERT',
      message: 'audit insert blocked by test',
    });
    try {
      expect((await send()).status).toBe(500);
    } finally {
      await restore();
    }
    expect(await unchanged()).toEqual(before);
    expect(await auditCount()).toBe(auditsBefore);
  });
});
