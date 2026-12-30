import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { unpackRules } from '@casl/ability/extra';
import { appContext } from '../../../app-context';
import { CONFIG } from '../../../config';
import {
  assignServerRole,
  builtInRoleId,
  grantShareRole,
  resolverFor,
  syncBuiltInRoles,
} from '../../../permissions/grants';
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
import { DEMO_USER_ID } from '../../auth/demo-account';
import { pauseFirstCallBefore } from '../../sync/__tests__/money-lock-fixtures';

interface Person {
  userId: string;
  owner: boolean;
  you: boolean;
  roles: { key: string | null }[];
  overrides: { permission: string; effect: string }[];
  permissions: { permission: string; via: string; roleIds?: string[] }[];
}

let ctx: TestApp;
let vehicleId: string;
let coOwner: Invitee;
let editor: Invitee;
let viewer: Invitee;
let stranger: Invitee;
let disabled: Invitee;

const CO_OWNER = builtInRoleId('co_owner');
const asOwner: RequestFn = (method, path, body) => ctx.authed(method, path, body);

async function count(table: string, userId: string): Promise<number> {
  return (
    (await ctx.sql.get(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ? AND scope_id = ?`, [
      userId,
      vehicleId,
    ])) as { n: number }
  ).n;
}

async function people(request: RequestFn): Promise<Person[]> {
  const res = await request('GET', `/api/v1/vehicles/${vehicleId}/people`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Person[]>>(res)).data;
}

const override = (userId: string, permission: string, effect: 'allow' | 'deny') => ({
  userId,
  scope: 'vehicle',
  scopeId: vehicleId,
  permission,
  effect,
});

async function shareIdOf(userId: string): Promise<string> {
  return (
    (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [userId])) as {
      id: string;
    }
  ).id;
}

async function seedMember(member: Invitee, level: 'viewer' | 'editor'): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, ?, 'accepted', ?)",
    [`share-${member.id}`, vehicleId, ctx.user.id, member.id, level, member.email]
  );
  await grantShareRole(appContext().asyncDb, {
    vehicleId,
    sharedWithId: member.id,
    level,
    grantedBy: ctx.user.id,
  });
}

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = `roles-car-${crypto.randomUUID()}`;
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Toyota', 'Camry', 2022)",
    [vehicleId, ctx.user.id]
  );
  coOwner = await createInvitee(ctx, 'co-owner');
  editor = await createInvitee(ctx, 'editor');
  viewer = await createInvitee(ctx, 'viewer');
  stranger = await createInvitee(ctx, 'stranger');
  disabled = await createInvitee(ctx, 'disabled');
  await seedMember(coOwner, 'viewer');
  await seedMember(editor, 'editor');
  await seedMember(viewer, 'viewer');
  await seedMember(disabled, 'editor');
  await ctx.sql.run('UPDATE users SET disabled_at = 1 WHERE id = ?', [disabled.id]);
  await ctx.sql.run(
    'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
    [`ra-${coOwner.id}`, coOwner.id, CO_OWNER, vehicleId, ctx.user.id]
  );
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

describe('GET /api/v1/vehicles/:id/people', () => {
  test('lists every member with roles and the source of each permission', async () => {
    const list = await people(asOwner);
    expect(list.find((p) => p.owner)?.userId).toBe(ctx.user.id);
    const editorRow = list.find((p) => p.userId === editor.id);
    expect(editorRow?.roles.map((r) => r.key)).toEqual(['editor']);
    expect(editorRow?.permissions).toContainEqual(
      expect.objectContaining({ permission: 'vehicle.expense.write', via: 'role' })
    );
    expect(
      list
        .find((p) => p.userId === coOwner.id)
        ?.roles.map((r) => r.key)
        .sort()
    ).toEqual(['co_owner', 'viewer']);
    expect((await people(viewer.request)).length).toBe(list.length);
  });

  test('members without share.manage see only names and role names', async () => {
    const res = await viewer.request('GET', `/api/v1/vehicles/${vehicleId}/people`);
    const list = (await json<DataEnvelope<Record<string, unknown>[]>>(res)).data;
    expect(list.length).toBeGreaterThan(1);
    for (const person of list) {
      expect(Object.keys(person).sort()).toEqual(['displayName', 'owner', 'roles', 'you']);
    }
    expect(list.filter((person) => person.you === true)).toHaveLength(1);
    const detailed = await people(coOwner.request);
    expect(detailed.find((p) => p.userId === editor.id)?.permissions.length).toBeGreaterThan(0);
  });

  test("marks the caller's own row, and only that row, as you", async () => {
    const asViewer = await people(viewer.request);
    const viewerRows = asViewer.filter((p) => p.you);
    expect(viewerRows).toHaveLength(1);
    expect(viewerRows[0]?.owner).toBe(false);
    expect(viewerRows[0]?.roles.map((r) => (r as { name?: string }).name)).toEqual(['Viewer']);
    const asOwnerList = await people(asOwner);
    expect(asOwnerList.filter((p) => p.you).map((p) => p.userId)).toEqual([ctx.user.id]);
    const asEditor = await people(editor.request);
    expect(
      asEditor.filter((p) => p.you).map((p) => p.roles.map((r) => (r as { name?: string }).name))
    ).toEqual([['Editor']]);
  });

  test('lists the owner first, then members in share order with ties broken by share id', async () => {
    const sharedAt = [
      [viewer, 100],
      [disabled, 200],
      [coOwner, 300],
      [editor, 300],
    ] as const;
    for (const [member, at] of sharedAt) {
      await ctx.sql.run('UPDATE vehicle_shares SET created_at = ? WHERE shared_with_id = ?', [
        at,
        member.id,
      ]);
    }
    await ctx.sql.run("UPDATE vehicle_shares SET id = 'share-0' WHERE shared_with_id = ?", [
      editor.id,
    ]);
    await ctx.sql.run("UPDATE vehicle_shares SET id = 'share-z' WHERE shared_with_id = ?", [
      coOwner.id,
    ]);
    const expected = [ctx.user.id, viewer.id, disabled.id, editor.id, coOwner.id];
    expect((await people(asOwner)).map((p) => p.userId)).toEqual(expected);
    const coOwnerRow = (await people(asOwner)).find((p) => p.userId === coOwner.id);
    expect(coOwnerRow?.roles.map((r) => r.key)).toEqual(['co_owner', 'viewer']);
  });

  test('a permission held through two roles lists their role ids in id order', async () => {
    const row = (await people(asOwner)).find((p) => p.userId === coOwner.id);
    const shared = row?.permissions.filter((p) => (p.roleIds?.length ?? 0) > 1) ?? [];
    expect(shared.length).toBeGreaterThan(0);
    const both = [CO_OWNER, builtInRoleId('viewer')].sort();
    for (const permission of shared) expect(permission.roleIds).toEqual(both);
  });

  test('a stranger gets 404 and a disabled member 401', async () => {
    const path = `/api/v1/vehicles/${vehicleId}/people`;
    expect((await stranger.request('GET', path)).status).toBe(404);
    expect((await disabled.request('GET', path)).status).toBe(401);
  });
});

describe('role assignments', () => {
  const assign = (request: RequestFn, userId: string, roleId: string, scopeId = vehicleId) =>
    request('POST', '/api/v1/role-assignments', { userId, roleId, scopeId });

  test('the owner and a co-owner assign; an editor, viewer, stranger or disabled user cannot', async () => {
    expect((await assign(coOwner.request, viewer.id, builtInRoleId('editor'))).status).toBe(201);
    expect((await assign(editor.request, viewer.id, CO_OWNER)).status).toBe(403);
    expect((await assign(viewer.request, editor.id, CO_OWNER)).status).toBe(403);
    expect((await assign(stranger.request, editor.id, CO_OWNER)).status).toBe(404);
    expect((await assign(disabled.request, editor.id, CO_OWNER)).status).toBe(401);
  });

  test('the owner is not a member to assign, and a held role conflicts', async () => {
    expect((await assign(coOwner.request, ctx.user.id, CO_OWNER)).status).toBe(404);
    expect((await assign(asOwner, coOwner.id, CO_OWNER)).status).toBe(409);
  });

  test('only roles whose permissions the assigner holds can be assigned', async () => {
    await asOwner('PUT', '/api/v1/overrides', override(editor.id, 'vehicle.share.manage', 'allow'));
    expect((await assign(editor.request, viewer.id, builtInRoleId('editor'))).status).toBe(201);
    expect((await assign(editor.request, viewer.id, CO_OWNER)).status).toBe(403);
  });

  test('a custom vehicle role is assignable only on its library owner’s cars', async () => {
    const created = await asOwner('POST', '/api/v1/roles', {
      scope: 'vehicle',
      name: 'Driver',
      permissions: ['vehicle.trip.write'],
    });
    const roleId = (await json<DataEnvelope<{ id: string }>>(created)).data.id;
    expect((await assign(coOwner.request, viewer.id, roleId)).status).toBe(201);
    const otherCar = await seedVehicle(
      { ...ctx, authed: stranger.request },
      { nickname: 'Not yours' }
    );
    await stranger.request('POST', '/api/v1/shares', {
      vehicleId: otherCar,
      email: viewer.email,
      level: 'viewer',
    });
    const invite = (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE vehicle_id = ?', [
      otherCar,
    ])) as { id: string };
    await viewer.request('POST', `/api/v1/shares/${invite.id}/accept`);
    expect((await assign(stranger.request, viewer.id, roleId, otherCar)).status).toBe(404);
  });

  test('removing an assignment takes its permissions away', async () => {
    const query = `userId=${coOwner.id}&roleId=${CO_OWNER}&scopeId=${vehicleId}`;
    expect((await editor.request('DELETE', `/api/v1/role-assignments?${query}`)).status).toBe(403);
    expect((await asOwner('DELETE', `/api/v1/role-assignments?${query}`)).status).toBe(200);
    const row = (await people(asOwner)).find((p) => p.userId === coOwner.id);
    expect(row?.permissions.map((p) => p.permission)).not.toContain('vehicle.financing.read');
  });
});

describe('overrides', () => {
  test('a deny override takes write away from an editor; removing it gives it back', async () => {
    const put = await asOwner(
      'PUT',
      '/api/v1/overrides',
      override(editor.id, 'vehicle.expense.read', 'deny')
    );
    expect(put.status).toBe(200);
    const denied = (await people(asOwner)).find((p) => p.userId === editor.id);
    expect(denied?.permissions.map((p) => p.permission)).not.toContain('vehicle.expense.write');
    const query = `userId=${editor.id}&scope=vehicle&scopeId=${vehicleId}&permission=vehicle.expense.read`;
    expect((await asOwner('DELETE', `/api/v1/overrides?${query}`)).status).toBe(200);
    const restored = (await people(asOwner)).find((p) => p.userId === editor.id);
    expect(restored?.permissions.map((p) => p.permission)).toContain('vehicle.expense.write');
  });

  test('a co-owner can allow what they hold; an editor with share.manage cannot', async () => {
    const allowLoan = (request: RequestFn) =>
      request('PUT', '/api/v1/overrides', override(viewer.id, 'vehicle.financing.read', 'allow'));
    expect((await allowLoan(coOwner.request)).status).toBe(200);
    expect((await allowLoan(editor.request)).status).toBe(403);
    await asOwner('PUT', '/api/v1/overrides', override(editor.id, 'vehicle.share.manage', 'allow'));
    expect((await allowLoan(editor.request)).status).toBe(403);
    expect((await allowLoan(stranger.request)).status).toBe(404);
  });

  test('a co-owner cannot change or delete what the owner set; the owner still can', async () => {
    const path = `/api/v1/overrides?userId=${editor.id}&scope=vehicle&scopeId=${vehicleId}&permission=vehicle.trip.read`;
    const set = (request: RequestFn, effect: 'allow' | 'deny') =>
      request('PUT', '/api/v1/overrides', override(editor.id, 'vehicle.trip.read', effect));
    expect((await set(asOwner, 'deny')).status).toBe(200);
    expect((await set(coOwner.request, 'allow')).status).toBe(403);
    expect((await coOwner.request('DELETE', path)).status).toBe(403);
    expect((await set(asOwner, 'allow')).status).toBe(200);
    expect((await asOwner('DELETE', path)).status).toBe(200);
    expect((await set(coOwner.request, 'deny')).status).toBe(200);
    expect((await set(coOwner.request, 'allow')).status).toBe(200);
    expect((await coOwner.request('DELETE', path)).status).toBe(200);
  });

  test('a co-owner cannot remove a role the owner granted', async () => {
    const query = `userId=${editor.id}&roleId=${builtInRoleId('editor')}&scopeId=${vehicleId}`;
    expect((await coOwner.request('DELETE', `/api/v1/role-assignments?${query}`)).status).toBe(403);
    expect(await count('role_assignments', editor.id)).toBe(1);
  });

  test('non-grantable permissions, other scopes and the owner are refused', async () => {
    const put = (body: unknown) => asOwner('PUT', '/api/v1/overrides', body);
    expect((await put(override(editor.id, 'vehicle.delete', 'allow'))).status).toBe(400);
    expect((await put(override(editor.id, 'account.delete', 'deny'))).status).toBe(400);
    expect((await put(override(ctx.user.id, 'vehicle.read', 'deny'))).status).toBe(404);
    expect((await put(override(stranger.id, 'vehicle.read', 'allow'))).status).toBe(404);
  });

  test('a member who leaves or is revoked loses their roles and overrides', async () => {
    await asOwner('PUT', '/api/v1/overrides', override(editor.id, 'vehicle.trip.read', 'deny'));
    await asOwner('PUT', '/api/v1/overrides', override(viewer.id, 'vehicle.trip.read', 'deny'));
    expect(
      (await editor.request('POST', `/api/v1/shares/${await shareIdOf(editor.id)}/decline`)).status
    ).toBe(200);
    expect((await asOwner('DELETE', `/api/v1/shares/${await shareIdOf(viewer.id)}`)).status).toBe(
      200
    );
    for (const member of [editor, viewer]) {
      expect(await count('role_assignments', member.id)).toBe(0);
      expect(await count('permission_overrides', member.id)).toBe(0);
    }
  });

  test('a full restore keeps a per-person change made through the API', async () => {
    await asOwner('PUT', '/api/v1/overrides', override(editor.id, 'vehicle.trip.read', 'deny'));
    const { backupService } = await import('../../sync/backup');
    const { restoreService } = await import('../../sync/restore');
    const zip = await backupService.exportAsZip(ctx.user.id);
    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
    expect(result.grants?.dropped).toEqual([]);
    expect(await count('permission_overrides', editor.id)).toBe(1);
  });
});

describe('vehicle roles: the owner’s own library', () => {
  const create = (request: RequestFn, body: Record<string, unknown>) =>
    request('POST', '/api/v1/roles', { scope: 'vehicle', name: 'Driver', ...body });

  test('an owner creates, renames, assigns and deletes a custom role', async () => {
    const res = await create(asOwner, { permissions: ['vehicle.trip.write'] });
    expect(res.status).toBe(201);
    const role = (await json<DataEnvelope<{ id: string; key: string | null }>>(res)).data;
    expect(role.key).toBeNull();
    const patch = await asOwner('PATCH', `/api/v1/roles/${role.id}`, { name: 'Weekend driver' });
    expect(patch.status).toBe(200);
    const assign = await asOwner('POST', '/api/v1/role-assignments', {
      userId: viewer.id,
      roleId: role.id,
      scopeId: vehicleId,
    });
    expect(assign.status).toBe(201);
    expect((await stranger.request('GET', `/api/v1/roles/${role.id}/permissions`)).status).toBe(
      404
    );
    expect((await asOwner('DELETE', `/api/v1/roles/${role.id}`)).status).toBe(200);
    expect(await count('role_assignments', viewer.id)).toBe(1);
  });

  test('the vehicle role list counts holders on the caller’s own cars only', async () => {
    const holders = async (request: RequestFn) => {
      const res = await request('GET', '/api/v1/roles?scope=vehicle');
      const list = (await json<DataEnvelope<{ id: string; holders: number }[]>>(res)).data;
      return Object.fromEntries(list.map((role) => [role.id, role.holders]));
    };
    const role = (await json<DataEnvelope<{ id: string }>>(await create(asOwner, {}))).data;
    const secondCar = await seedVehicle(ctx, { nickname: 'Second' });
    await asOwner('POST', '/api/v1/shares', {
      vehicleId: secondCar,
      email: viewer.email,
      level: 'viewer',
    });
    const invite = (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE vehicle_id = ?', [
      secondCar,
    ])) as { id: string };
    await viewer.request('POST', `/api/v1/shares/${invite.id}/accept`);
    for (const scopeId of [vehicleId, secondCar]) {
      const given = await asOwner('POST', '/api/v1/role-assignments', {
        userId: viewer.id,
        roleId: role.id,
        scopeId,
      });
      expect(given.status).toBe(201);
    }

    const mine = await holders(asOwner);
    expect(mine[role.id]).toBe(1);
    expect(mine[builtInRoleId('editor')]).toBeGreaterThanOrEqual(1);
    const theirs = await holders(stranger.request);
    expect(theirs[role.id]).toBeUndefined();
    expect(theirs[builtInRoleId('editor')]).toBe(0);
  });

  test('built-in roles can be duplicated but not changed or deleted', async () => {
    const copy = await create(asOwner, { copyFrom: builtInRoleId('editor') });
    expect(copy.status).toBe(201);
    const body = await json<DataEnvelope<{ permissions: string[] }>>(copy);
    expect(body.data.permissions).toContain('vehicle.expense.delete_own');
    const editorRole = `/api/v1/roles/${builtInRoleId('editor')}`;
    expect((await asOwner('PATCH', editorRole, { name: 'Mine' })).status).toBe(403);
    expect((await asOwner('PUT', `${editorRole}/permissions`, { permissions: [] })).status).toBe(
      403
    );
    expect((await asOwner('DELETE', editorRole)).status).toBe(403);
  });

  test('registry validation, reserved keys, fixed scope and disabled users', async () => {
    expect((await create(asOwner, { permissions: ['vehicle.delete'] })).status).toBe(400);
    expect((await create(asOwner, { permissions: ['account.delete'] })).status).toBe(400);
    expect((await create(asOwner, { permissions: ['vehicle.nope.read'] })).status).toBe(400);
    expect((await create(asOwner, { key: 'editor' })).status).toBe(400);
    const role = (await json<DataEnvelope<{ id: string }>>(await create(asOwner, {}))).data;
    expect((await asOwner('PATCH', `/api/v1/roles/${role.id}`, { scope: 'server' })).status).toBe(
      400
    );
    expect((await asOwner('PATCH', `/api/v1/roles/${role.id}`, { key: 'demo' })).status).toBe(400);
    expect((await create(disabled.request, {})).status).toBe(401);
  });

  test('a role name is taken once per library, whatever its case', async () => {
    const first = (await json<DataEnvelope<{ id: string }>>(await create(asOwner, {}))).data;
    expect((await create(asOwner, { name: 'driver' })).status).toBe(409);
    expect((await create(asOwner, { name: 'EDITOR' })).status).toBe(409);
    expect((await create(stranger.request, {})).status).toBe(201);
    const second = (
      await json<DataEnvelope<{ id: string }>>(await create(asOwner, { name: 'Helper' }))
    ).data;
    const rename = (id: string, name: string) => asOwner('PATCH', `/api/v1/roles/${id}`, { name });
    expect((await rename(second.id, 'Driver')).status).toBe(409);
    expect((await rename(first.id, 'DRIVER')).status).toBe(200);
  });

  test('the boot sync survives a custom role holding a built-in key', async () => {
    const role = (await json<DataEnvelope<{ id: string }>>(await create(asOwner, {}))).data;
    await ctx.sql.run('DELETE FROM roles WHERE id = ?', [CO_OWNER]);
    await ctx.sql.run("UPDATE roles SET key = 'co_owner' WHERE id = ?", [role.id]);
    await syncBuiltInRoles(appContext().asyncDb);
    expect(await ctx.sql.get('SELECT key FROM roles WHERE id = ?', [CO_OWNER])).toEqual({
      key: 'co_owner',
    });
    expect(await ctx.sql.get('SELECT key FROM roles WHERE id = ?', [role.id])).toEqual({
      key: null,
    });
  });
});

describe('server roles', () => {
  let admin: RequestFn;

  beforeEach(async () => {
    await assignServerRole(appContext().asyncDb, editor.id, 'admin');
    admin = editor.request;
  });

  test('need server.roles.manage, and refuse vehicle permissions', async () => {
    expect((await asOwner('GET', '/api/v1/roles?scope=server')).status).toBe(403);
    expect((await admin('GET', '/api/v1/roles?scope=server')).status).toBe(200);
    const create = (permissions: string[]) =>
      admin('POST', '/api/v1/roles', { scope: 'server', name: 'Support', permissions });
    expect((await create(['vehicle.read'])).status).toBe(400);
    expect((await create(['server.users.read'])).status).toBe(201);
    const demoCopy = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Fake demo',
      copyFrom: builtInRoleId('demo'),
    });
    expect(demoCopy.status).toBe(400);
    const again = await admin('POST', '/api/v1/roles', { scope: 'server', name: ' support ' });
    expect(again.status).toBe(409);
    const builtInName = await admin('POST', '/api/v1/roles', { scope: 'server', name: 'Admin' });
    expect(builtInName.status).toBe(409);
  });

  test('the server role list counts who holds each role on the server', async () => {
    const holders = async () => {
      const res = await admin('GET', '/api/v1/roles?scope=server');
      const list = (await json<DataEnvelope<{ id: string; holders: number }[]>>(res)).data;
      return Object.fromEntries(list.map((role) => [role.id, role.holders]));
    };
    const before = await holders();
    expect(before[builtInRoleId('admin')]).toBeGreaterThanOrEqual(1);
    await admin('POST', '/api/v1/role-assignments', {
      userId: viewer.id,
      roleId: builtInRoleId('admin'),
    });
    const after = await holders();
    expect(after[builtInRoleId('admin')]).toBe((before[builtInRoleId('admin')] ?? 0) + 1);
    expect(after[builtInRoleId('demo')]).toBe(0);
  });

  test('the Demo role can be neither given out nor removed', async () => {
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('demo-holder', 'dh@x.test', 'D')"
    );
    await assignServerRole(appContext().asyncDb, 'demo-holder', 'demo');
    const held = { userId: 'demo-holder', roleId: builtInRoleId('demo') };
    const remove = await admin('DELETE', `/api/v1/role-assignments?${new URLSearchParams(held)}`);
    expect(remove.status).toBe(400);
    const give = await admin('POST', '/api/v1/role-assignments', { ...held, userId: viewer.id });
    expect(give.status).toBe(400);
    const left = await ctx.sql.all<{ n: number }>(
      'SELECT COUNT(*) AS n FROM role_assignments WHERE user_id = ? AND role_id = ?',
      ['demo-holder', builtInRoleId('demo')]
    );
    expect(Number(left[0]?.n)).toBe(1);
  });

  describe('the demo garage account', () => {
    beforeEach(async () => {
      await ctx.sql.run('INSERT INTO users (id, email, display_name) VALUES (?, ?, ?)', [
        DEMO_USER_ID,
        'demo@x.test',
        'Demo Garage',
      ]);
      await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'demo');
    });

    test('cannot be given roles or overrides, or have them cleared', async () => {
      const role = { userId: DEMO_USER_ID, roleId: builtInRoleId('admin') };
      expect((await admin('POST', '/api/v1/role-assignments', role)).status).toBe(400);
      const removal = `/api/v1/role-assignments?${new URLSearchParams(role)}`;
      expect((await admin('DELETE', removal)).status).toBe(400);
      const grant = { userId: DEMO_USER_ID, scope: 'server', permission: 'server.users.read' };
      expect((await admin('PUT', '/api/v1/overrides', { ...grant, effect: 'allow' })).status).toBe(
        400
      );
      const clear = `/api/v1/overrides?${new URLSearchParams(grant)}`;
      expect((await admin('DELETE', clear)).status).toBe(400);
      const held = await ctx.sql.all<{ n: number }>(
        'SELECT COUNT(*) AS n FROM role_assignments WHERE user_id = ?',
        [DEMO_USER_ID]
      );
      expect(Number(held[0]?.n)).toBe(1);
    });

    test('keeps only what its Demo role allows on the server', async () => {
      await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'admin');
      await ctx.sql.run(
        "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('po-demo', ?, 'server', NULL, 'server.users.read', 'allow')",
        [DEMO_USER_ID]
      );
      const server = { kind: 'server' as const };
      const resolver = await resolverFor(DEMO_USER_ID, [server]);
      expect(resolver.can('server.roles.manage', server).allow).toBe(false);
      expect(resolver.can('server.users.read', server).allow).toBe(false);
    });

    test('gets nothing from a share on someone else’s car', async () => {
      await ctx.sql.run(
        "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES ('share-demo', ?, ?, ?, 'co_owner', 'accepted', 'demo@x.test')",
        [vehicleId, ctx.user.id, DEMO_USER_ID]
      );
      await grantShareRole(appContext().asyncDb, {
        vehicleId,
        sharedWithId: DEMO_USER_ID,
        level: 'co_owner',
        grantedBy: ctx.user.id,
      });
      const car = { kind: 'vehicle' as const, vehicleId };
      const resolver = await resolverFor(DEMO_USER_ID, [car]);
      expect(resolver.can('vehicle.read', car).allow).toBe(false);
      expect(resolver.can('vehicle.share.manage', car).allow).toBe(false);
      const owner = await resolverFor(ctx.user.id, [car]);
      expect(owner.can('vehicle.share.manage', car).allow).toBe(true);
    });

    test('never counts as a remaining role manager', async () => {
      await assignServerRole(appContext().asyncDb, DEMO_USER_ID, 'admin');
      const own = `userId=${editor.id}&roleId=${builtInRoleId('admin')}`;
      expect((await admin('DELETE', `/api/v1/role-assignments?${own}`)).status).toBe(409);
    });
  });

  test('the last holder of server.roles.manage cannot lose it', async () => {
    const query = `userId=${editor.id}&roleId=${builtInRoleId('admin')}`;
    expect((await admin('DELETE', `/api/v1/role-assignments?${query}`)).status).toBe(409);
    const deny = { userId: editor.id, scope: 'server', permission: 'server.roles.manage' };
    expect((await admin('PUT', '/api/v1/overrides', { ...deny, effect: 'deny' })).status).toBe(409);
    const second = await admin('POST', '/api/v1/role-assignments', {
      userId: ctx.user.id,
      roleId: builtInRoleId('admin'),
    });
    expect(second.status).toBe(201);
    expect((await admin('DELETE', `/api/v1/role-assignments?${query}`)).status).toBe(200);
  });

  test('an account waiting for approval never counts as the last role manager', async () => {
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name, pending_approval_at) VALUES ('waiting-1', 'w@x.test', 'W', 1)"
    );
    const grant = { userId: 'waiting-1', roleId: builtInRoleId('admin') };
    expect((await admin('POST', '/api/v1/role-assignments', grant)).status).toBe(201);
    const own = `userId=${editor.id}&roleId=${builtInRoleId('admin')}`;
    expect((await admin('DELETE', `/api/v1/role-assignments?${own}`)).status).toBe(409);
    expect((await admin('DELETE', '/api/v1/admin/pending-accounts/waiting-1')).status).toBe(200);
    expect((await admin('GET', '/api/v1/roles?scope=server')).status).toBe(200);
  });

  test('a role that held a permission now kept for later can still be edited and assigned', async () => {
    const created = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support',
      permissions: ['server.users.read'],
    });
    const roleId = (await json<DataEnvelope<{ id: string }>>(created)).data.id;
    await ctx.sql.run('INSERT INTO role_permissions (role_id, permission) VALUES (?, ?)', [
      roleId,
      'server.ai.use',
    ]);

    await syncBuiltInRoles(appContext().asyncDb);

    const assign = await admin('POST', '/api/v1/role-assignments', { userId: viewer.id, roleId });
    expect(assign.status).toBe(201);
    const copy = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support copy',
      copyFrom: roleId,
    });
    expect(copy.status).toBe(201);
    const rows = await ctx.sql.all('SELECT permission FROM role_permissions WHERE role_id = ?', [
      roleId,
    ]);
    expect(rows).not.toContainEqual({ permission: 'server.ai.use' });
  });

  test('a server role is refused to a caller who lost one of its permissions after their request was authorized', async () => {
    const created = await admin('POST', '/api/v1/roles', {
      scope: 'server',
      name: 'Support',
      permissions: ['server.users.read'],
    });
    const roleId = (await json<DataEnvelope<{ id: string }>>(created)).data.id;
    for (const permission of ['server.roles.manage', 'server.users.read']) {
      const allow = { userId: viewer.id, scope: 'server', permission, effect: 'allow' };
      expect((await admin('PUT', '/api/v1/overrides', allow)).status).toBe(200);
    }
    const pause = pauseFirstCallBefore(appContext().asyncDb, 'transaction');
    try {
      const assigning = viewer.request('POST', '/api/v1/role-assignments', {
        userId: stranger.id,
        roleId,
      });
      await pause.reached;
      await ctx.sql.run(
        "DELETE FROM permission_overrides WHERE user_id = ? AND permission = 'server.users.read'",
        [viewer.id]
      );
      pause.resume();
      expect((await assigning).status).toBe(403);
    } finally {
      pause.restore();
    }
    const given = await ctx.sql.all('SELECT id FROM role_assignments WHERE role_id = ?', [roleId]);
    expect(given).toEqual([]);
  });

  test('members cannot assign server roles', async () => {
    const res = await asOwner('POST', '/api/v1/role-assignments', {
      userId: viewer.id,
      roleId: builtInRoleId('admin'),
    });
    expect(res.status).toBe(403);
  });
});

describe('GET /api/v1/auth/capabilities rules', () => {
  const actions = async (request: RequestFn) => {
    const res = await request('GET', '/api/v1/auth/capabilities');
    const body = await json<DataEnvelope<{ rules: [string, string][] }>>(res);
    return unpackRules(body.data.rules).flatMap((rule) => [rule.action].flat());
  };

  test('a member gets their server and account rules; a disabled user is refused', async () => {
    const member = await actions(asOwner);
    expect(member).toContain('account.profile.write');
    expect(member).not.toContain('server.roles.manage');
    expect((await disabled.request('GET', '/api/v1/auth/capabilities')).status).toBe(401);
  });
});

describe('CORS', () => {
  test('a cross-origin preflight for PATCH is allowed', async () => {
    const origin = CONFIG.cors.origins[0] ?? 'http://localhost:5173';
    const res = await ctx.app.request(`/api/v1/roles/any`, {
      method: 'OPTIONS',
      headers: {
        Origin: origin,
        'Access-Control-Request-Method': 'PATCH',
        'Access-Control-Request-Headers': 'Content-Type',
      },
    });
    expect(res.status).toBeLessThan(300);
    expect(res.headers.get('Access-Control-Allow-Methods')).toContain('PATCH');
  });
});
