import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { traceStatements } from '../../../db/statement-count';
import { assignServerRole } from '../../../permissions/grants';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

const ROLE_TABLES = 'roles|role_permissions|role_assignments|permission_overrides|audit_events';
const WRITE = new RegExp(`^(insert into|delete from|update) "(${ROLE_TABLES})"`, 'i');
const GUARD_READ =
  /^\(?select "role_assignments"\."user_id" from "role_assignments" inner join "role_permissions"/i;
const CONTROL: [RegExp, string][] = [
  [/^begin\b/i, 'begin'],
  [/^savepoint\b/i, 'guard begins'],
  [/^release savepoint\b/i, 'guard ends'],
  [/^commit\b/i, 'commit'],
];

function label(text: string): string | undefined {
  const sql = text.trim();
  const write = WRITE.exec(sql);
  if (write) return `${write[1]?.split(' ')[0]?.toLowerCase()} ${write[2]}`;
  if (GUARD_READ.test(sql)) return 'manager count';
  return CONTROL.find(([pattern]) => pattern.test(sql))?.[1];
}

async function sequenceOf(send: () => Promise<Response>, status = 200): Promise<string[]> {
  const { result, live } = await traceStatements(async () => {
    const res = await send();
    await res.arrayBuffer();
    return res.status;
  });
  expect(result, live.sent.join('\n')).toBe(status);
  return live.sent.map(label).filter((step): step is string => step !== undefined);
}

function guarded(...writes: string[]): string[] {
  return ['guard begins', 'manager count', ...writes, 'manager count', 'guard ends'];
}

let ctx: TestApp;
let admin: Invitee;
let member: Invitee;
let as: RequestFn;

beforeEach(async () => {
  ctx = await createTestApp();
  admin = await createInvitee(ctx, 'audit-admin');
  member = await createInvitee(ctx, 'audit-member');
  await assignServerRole(appContext().asyncDb, admin.id, 'admin');
  as = admin.request;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function createServerRole(): Promise<string> {
  const res = await as('POST', '/api/v1/roles', {
    scope: 'server',
    name: 'Support',
    permissions: ['server.users.read'],
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<{ id: string }>>(res)).data.id;
}

async function auditActions(): Promise<string[]> {
  const rows = await ctx.sql.all<{ action: string }>(
    'SELECT action FROM audit_events ORDER BY occurred_at, id'
  );
  return rows.map((row) => row.action);
}

describe('server role writes are audited after the write, in the same transaction', () => {
  test('creating a role inserts the role, then its permissions, then the audit row', async () => {
    const steps = await sequenceOf(
      () =>
        as('POST', '/api/v1/roles', {
          scope: 'server',
          name: 'Support',
          permissions: ['server.users.read'],
        }),
      201
    );
    expect(steps).toEqual([
      'begin',
      'insert roles',
      'insert role_permissions',
      'insert audit_events',
      'commit',
    ]);
  });

  test('giving out a role inserts the assignment, then the audit row', async () => {
    const roleId = await createServerRole();
    const steps = await sequenceOf(
      () => as('POST', '/api/v1/role-assignments', { userId: member.id, roleId }),
      201
    );
    expect(steps).toEqual(['begin', 'insert role_assignments', 'insert audit_events', 'commit']);
  });

  test('removing a role deletes inside the manager guard, then audits', async () => {
    const roleId = await createServerRole();
    const give = await as('POST', '/api/v1/role-assignments', { userId: member.id, roleId });
    expect(give.status).toBe(201);
    const query = new URLSearchParams({ userId: member.id, roleId });
    const steps = await sequenceOf(() => as('DELETE', `/api/v1/role-assignments?${query}`));
    expect(steps).toEqual([
      'begin',
      ...guarded('delete role_assignments'),
      'insert audit_events',
      'commit',
    ]);
  });

  test('replacing a role’s permissions runs both statements inside the guard, then audits', async () => {
    const roleId = await createServerRole();
    const steps = await sequenceOf(() =>
      as('PUT', `/api/v1/roles/${roleId}/permissions`, {
        permissions: ['server.users.read', 'server.audit.read'],
      })
    );
    expect(steps).toEqual([
      'begin',
      ...guarded('delete role_permissions', 'insert role_permissions'),
      'insert audit_events',
      'commit',
    ]);
  });

  test('setting a server override runs both statements inside the guard, then audits', async () => {
    const steps = await sequenceOf(() =>
      as('PUT', '/api/v1/overrides', {
        userId: member.id,
        scope: 'server',
        permission: 'server.users.read',
        effect: 'allow',
      })
    );
    expect(steps).toEqual([
      'begin',
      ...guarded('delete permission_overrides', 'insert permission_overrides'),
      'insert audit_events',
      'commit',
    ]);
  });

  test('a replacement the guard refuses keeps neither statement nor an audit row', async () => {
    const before = await auditActions();
    const res = await as('PUT', '/api/v1/overrides', {
      userId: admin.id,
      scope: 'server',
      permission: 'server.roles.manage',
      effect: 'deny',
    });
    expect(res.status).toBe(409);
    expect(await auditActions()).toEqual(before);
    const kept = await ctx.sql.all('SELECT id FROM permission_overrides WHERE user_id = ?', [
      admin.id,
    ]);
    expect(kept).toEqual([]);
  });
});

describe('vehicle role writes skip the guard and the audit log', () => {
  test('a vehicle override replacement runs both statements in the request transaction', async () => {
    const carId = await seedVehicle(ctx, { make: 'Honda', model: 'Fit', year: 2020 });
    await member.acceptShare(carId, 'editor');
    const steps = await sequenceOf(() =>
      ctx.authed('PUT', '/api/v1/overrides', {
        userId: member.id,
        scope: 'vehicle',
        scopeId: carId,
        permission: 'vehicle.expense.write',
        effect: 'deny',
      })
    );
    expect(steps).toEqual([
      'begin',
      'delete permission_overrides',
      'insert permission_overrides',
      'commit',
    ]);
  });
});
