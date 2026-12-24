import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { shareRoleId } from '../../../permissions/grants';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { type Members, seedCar, seedMembers, shareCar } from '../../../test-helpers/members';
import * as repo from '../repository';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const db = () => appContext().asyncDb;

async function setOverride(
  id: string,
  row: { userId: string; scope: string; scopeId: string | null; permission: string; setBy?: string }
) {
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect, set_by) VALUES (?, ?, ?, ?, ?, 'allow', ?)",
    [id, row.userId, row.scope, row.scopeId, row.permission, row.setBy ?? null]
  );
}

async function overrideIds(): Promise<string[]> {
  const rows = await ctx.sql.all<{ id: string }>('SELECT id FROM permission_overrides ORDER BY id');
  return rows.map((row) => row.id);
}

async function assignmentIds(userId: string): Promise<string[]> {
  const rows = await ctx.sql.all<{ id: string }>(
    'SELECT id FROM role_assignments WHERE user_id = ? ORDER BY id',
    [userId]
  );
  return rows.map((row) => row.id);
}

describe('grant writes take the full key, so they only touch the keyed row', () => {
  let member: Invitee;

  beforeEach(async () => {
    member = await createInvitee(ctx, 'gk-member');
    await seedCar(ctx, 'gk-car');
    await seedCar(ctx, 'gk-other');
  });

  test('deleting an assignment leaves the same role on another car and at server scope', async () => {
    const viewer = shareRoleId('viewer');
    await ctx.sql.run(
      'INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES (?, ?, ?, ?), (?, ?, ?, ?)',
      ['ra-a', member.id, viewer, 'gk-car', 'ra-b', member.id, viewer, 'gk-other']
    );
    const before = await assignmentIds(member.id);
    const key = { userId: member.id, roleId: viewer, scopeId: 'gk-car' };
    expect((await repo.findAssignment(db(), key))?.id).toBe('ra-a');
    await repo.deleteAssignment(db(), key);
    expect(await assignmentIds(member.id)).toEqual(before.filter((id) => id !== 'ra-a'));
    await repo.deleteAssignment(db(), { userId: member.id, roleId: viewer, scopeId: null });
    expect(await assignmentIds(member.id)).toEqual(before.filter((id) => id !== 'ra-a'));
  });

  test('replacing or clearing an override leaves every other override alone', async () => {
    const base = { userId: member.id, scope: 'vehicle', permission: 'vehicle.expense.read' };
    await setOverride('po-1-car', { ...base, scopeId: 'gk-car' });
    await setOverride('po-2-other', { ...base, scopeId: 'gk-other' });
    await setOverride('po-3-perm', { ...base, scopeId: 'gk-car', permission: 'vehicle.read' });
    await setOverride('po-4-server', {
      userId: member.id,
      scope: 'server',
      scopeId: null,
      permission: 'server.users.read',
    });
    const key = { ...base, scope: 'vehicle' as const, scopeId: 'gk-car' };
    const replaced = await repo.replaceOverride(db(), key, { effect: 'deny', setBy: ctx.user.id });
    expect(replaced).toMatchObject({ ...key, effect: 'deny', setBy: ctx.user.id });
    expect(await overrideIds()).toEqual(
      ['po-2-other', 'po-3-perm', 'po-4-server', replaced?.id ?? ''].sort()
    );
    await repo.deleteOverride(db(), key);
    expect(await overrideIds()).toEqual(['po-2-other', 'po-3-perm', 'po-4-server']);
    await repo.deleteOverride(db(), { ...key, scope: 'server', scopeId: null });
    expect(await overrideIds()).toEqual(['po-2-other', 'po-3-perm', 'po-4-server']);
  });

  test('the write API refuses a missing key at compile time', () => {
    const missing = undefined;
    const calls = [
      // @ts-expect-error a key is required
      () => repo.deleteAssignment(db(), missing),
      // @ts-expect-error a key is required
      () => repo.deleteOverride(db(), missing),
      // @ts-expect-error a key is required
      () => repo.replaceOverride(db(), missing, { effect: 'deny', setBy: null }),
    ];
    expect(calls).toHaveLength(3);
  });
});

describe('share guards match a stored vehicle id exactly, even an empty one', () => {
  let member: Invitee;

  beforeEach(async () => {
    member = await createInvitee(ctx, 'gk-blank');
    await seedCar(ctx, '');
    await setOverride('po-blank', {
      userId: member.id,
      scope: 'vehicle',
      scopeId: '',
      permission: 'vehicle.financing.read',
      setBy: ctx.user.id,
    });
    await setOverride('po-null', {
      userId: member.id,
      scope: 'vehicle',
      scopeId: null,
      permission: 'vehicle.insurance.read',
      setBy: ctx.user.id,
    });
  });

  test('the overrides removed with a share are the ones on that car id', async () => {
    const rows = await repo.vehicleOverridesOf(db(), { userId: member.id, vehicleId: '' });
    expect(rows).toEqual([{ permission: 'vehicle.financing.read', setBy: ctx.user.id }]);
  });

  test('owner-set financial overrides are found on that car id', async () => {
    const blankCar = { userId: member.id, vehicleId: '' };
    expect(
      await repo.hasVehicleOverridesSetBy(db(), blankCar, ctx.user.id, ['vehicle.financing.read'])
    ).toBe(true);
    expect(
      await repo.hasVehicleOverridesSetBy(db(), blankCar, ctx.user.id, ['vehicle.insurance.read'])
    ).toBe(false);
  });
});

describe('a role the owner granted beside a share limits what a co-owner changes', () => {
  const CAR = 'gk-share-car';
  let m: Members;
  const shareOf = (who: Invitee) => `/api/v1/shares/share-${CAR}-${who.id}`;

  beforeEach(async () => {
    await seedCar(ctx, CAR);
    m = await seedMembers(ctx, CAR, 'gk');
    await ctx.sql.run(
      "INSERT INTO roles (id, scope, name, owner_user_id) VALUES ('gk-role', 'vehicle', 'Logbook', ?)",
      [ctx.user.id]
    );
    await ctx.sql.run(
      "INSERT INTO role_permissions (role_id, permission) VALUES ('gk-role', 'vehicle.read')"
    );
  });

  async function grantCustomRole(grantedBy: string) {
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES ('ra-gk-custom', ?, 'gk-role', ?, ?)",
      [m.viewer.id, CAR, grantedBy]
    );
  }

  async function viewerAccess() {
    const share = await ctx.sql.all<{ level: string }>(
      'SELECT level FROM vehicle_shares WHERE id = ?',
      [`share-${CAR}-${m.viewer.id}`]
    );
    const grants = await assignmentIds(m.viewer.id);
    return { share, grants };
  }

  test('the co-owner can neither change nor revoke a viewer holding an owner-granted role', async () => {
    await grantCustomRole(ctx.user.id);
    const before = await viewerAccess();
    expect(before.share).toEqual([{ level: 'viewer' }]);
    expect(before.grants).toContain('ra-gk-custom');

    const changed = await m.coOwner.request('PUT', shareOf(m.viewer), { level: 'editor' });
    expect(changed.status).toBe(403);
    expect(await changed.text()).toContain('Only the owner can change what the owner set');
    const revoked = await m.coOwner.request('DELETE', shareOf(m.viewer));
    expect(revoked.status).toBe(403);
    expect(await revoked.text()).toContain('Only the owner can change what the owner set');
    expect(await viewerAccess()).toEqual(before);
  });

  test('the same role granted by the co-owner does not stop them', async () => {
    await grantCustomRole(m.coOwner.id);
    const changed = await m.coOwner.request('PUT', shareOf(m.viewer), { level: 'editor' });
    expect(changed.status).toBe(200);
  });

  test('the owner still changes and revokes that viewer', async () => {
    await grantCustomRole(ctx.user.id);
    expect((await ctx.authed('PUT', shareOf(m.viewer), { level: 'editor' })).status).toBe(200);
    expect((await ctx.authed('DELETE', shareOf(m.viewer))).status).toBe(200);
  });

  test('the built-in share roles do not count as owner-granted extras', async () => {
    const appointed = await createInvitee(ctx, 'gk-plain');
    await shareCar(ctx, CAR, appointed, 'viewer');
    expect((await m.coOwner.request('PUT', shareOf(appointed), { level: 'editor' })).status).toBe(
      200
    );
  });
});
