import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { traceStatements } from '../../../db/statement-count';
import { shareRoleId } from '../../../permissions/grants';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import type { SqlParam } from '../../../test-helpers/test-sql';

let ctx: TestApp;
let car: string;
let member: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, {
    nickname: 'Blue Fit',
    extra: { licensePlate: 'ABC123' },
  });
  member = await createInvitee(ctx, 'accept-member', 'Sam');
  await shareCar(ctx, car, member, 'editor');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function offer(choices: Record<string, unknown> = {}): Promise<string> {
  const res = await ctx.authed('POST', '/api/v1/transfers', {
    vehicleId: car,
    toUserId: member.id,
    ...choices,
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

function accept(id: string, as: Invitee['request'] = member.request) {
  return as('POST', `/api/v1/transfers/${id}/accept`);
}

async function accepted(choices: Record<string, unknown> = {}): Promise<string> {
  const id = await offer(choices);
  const res = await accept(id);
  expect(res.status, await res.clone().text()).toBe(200);
  return id;
}

async function addExpense(request: Invitee['request'], vehicleId = car): Promise<string> {
  const res = await request('POST', '/api/v1/expenses', {
    vehicleId,
    category: 'misc',
    expenseAmount: 25,
    date: '2026-03-01T00:00:00.000Z',
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.id;
}

async function ownerOf(vehicleId: string): Promise<string | undefined> {
  const row = await ctx.sql.get<{ user_id: string }>('SELECT user_id FROM vehicles WHERE id = ?', [
    vehicleId,
  ]);
  return row?.user_id;
}

async function rows(query: string, params: SqlParam[] = []) {
  return ctx.sql.all<Record<string, unknown>>(query, params);
}

async function addPerson(prefix: string, level: 'editor' | 'viewer'): Promise<Invitee> {
  const person = await createInvitee(ctx, prefix);
  await shareCar(ctx, car, person, level);
  return person;
}

describe('accepting an ownership offer', () => {
  test.skipIf(!ON_POSTGRES)('locks the car before its transfer row', async () => {
    const id = await offer();
    const { result, live } = await traceStatements(() => accept(id));
    expect(result.status, await result.clone().text()).toBe(200);
    const locks = live.sent.filter(
      (text) => text.startsWith('with "locked_0"') && text.includes('from vehicle_transfers')
    );
    expect(locks).toHaveLength(1);
    const lock = locks[0] ?? '';
    expect(lock.indexOf('from "vehicles"')).toBeGreaterThan(-1);
    expect(lock.indexOf('from "vehicles"')).toBeLessThan(lock.indexOf('from vehicle_transfers'));
  });

  test('moves the car and its records, and keeps who wrote each one', async () => {
    const mine = await addExpense(ctx.authed);
    const theirs = await addExpense(member.request);
    await ctx.sql.run("UPDATE expenses SET client_id = 'offline-1' WHERE id = ?", [mine]);
    await ctx.sql.run(
      "INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at, client_id) VALUES ('odo-1', ?, ?, 1200, 1700000000, 'offline-2')",
      [car, ctx.user.id]
    );

    const id = await accepted();

    expect(await ownerOf(car)).toBe(member.id);
    expect(
      await rows(
        'SELECT id, user_id, created_by, client_id FROM expenses WHERE vehicle_id = ? ORDER BY id',
        [car]
      )
    ).toEqual(
      [
        {
          id: mine,
          user_id: member.id,
          created_by: ctx.user.id,
          client_id: null,
        },
        {
          id: theirs,
          user_id: member.id,
          created_by: member.id,
          client_id: null,
        },
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
    expect(
      await rows("SELECT user_id, created_by, client_id FROM odometer_entries WHERE id = 'odo-1'")
    ).toEqual([{ user_id: member.id, created_by: ctx.user.id, client_id: null }]);
    expect(await rows('SELECT status FROM vehicle_transfers WHERE id = ?', [id])).toEqual([
      { status: 'accepted' },
    ]);
    expect(
      await rows('SELECT kind, person_id FROM share_notifications WHERE user_id = ?', [ctx.user.id])
    ).toEqual([{ kind: 'transfer_accepted', person_id: member.id }]);
  });

  test("credits unattributed expenses to the previous owner, but keeps a former member's without an author", async () => {
    const mine = await addExpense(ctx.authed);
    const legacy = await addExpense(ctx.authed);
    const former = await addExpense(member.request);
    await ctx.sql.run('UPDATE expenses SET created_by = NULL WHERE id = ?', [legacy]);
    await ctx.sql.run(
      'UPDATE expenses SET created_by = NULL, created_by_deleted_at = 1700000500 WHERE id = ?',
      [former]
    );

    await accepted();

    expect(
      await rows(
        'SELECT id, user_id, created_by, created_by_deleted_at FROM expenses WHERE vehicle_id = ? ORDER BY id',
        [car]
      )
    ).toEqual(
      [
        { id: mine, user_id: member.id, created_by: ctx.user.id, created_by_deleted_at: null },
        { id: legacy, user_id: member.id, created_by: ctx.user.id, created_by_deleted_at: null },
        { id: former, user_id: member.id, created_by: null, created_by_deleted_at: 1700000500 },
      ].sort((a, b) => a.id.localeCompare(b.id))
    );
  });

  test("a former member's expense stays the new owner's to delete, not an editor's", async () => {
    const mine = await addExpense(ctx.authed);
    const former = await addExpense(member.request);
    await ctx.sql.run(
      'UPDATE expenses SET created_by = NULL, created_by_deleted_at = 1700000500 WHERE id = ?',
      [former]
    );
    await accepted();
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES ('share-back', ?, ?, ?, 'editor', 'accepted', ?)",
      [car, member.id, ctx.user.id, ctx.user.email]
    );
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES ('ra-back', ?, ?, ?, ?)",
      [ctx.user.id, shareRoleId('editor'), car, member.id]
    );

    expect((await ctx.authed('DELETE', `/api/v1/expenses/${former}`)).status).toBe(403);
    expect((await ctx.authed('DELETE', `/api/v1/expenses/${mine}`)).status).toBe(200);
    expect((await member.request('DELETE', `/api/v1/expenses/${former}`)).status).toBe(200);
  });

  test('makes the recipient the owner and ends their membership', async () => {
    const res = await accept(await offer());
    const body = await json<DataEnvelope<{ personName: string | null }>>(res);
    const owner = await ctx.sql.get<{ display_name: string }>(
      'SELECT display_name FROM users WHERE id = ?',
      [ctx.user.id]
    );
    expect(res.status).toBe(200);
    expect(body.data.personName).toBe(String(owner?.display_name));
    expect((await member.request('GET', `/api/v1/vehicles/${car}`)).status).toBe(200);
    expect(
      await rows('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [member.id])
    ).toEqual([]);
    expect(
      await rows('SELECT id FROM role_assignments WHERE user_id = ? AND scope_id = ?', [
        member.id,
        car,
      ])
    ).toEqual([]);
    expect((await member.request('DELETE', `/api/v1/vehicles/${car}`)).status).toBe(200);
  });

  test('the previous owner who leaves no longer reaches the car', async () => {
    const expense = await addExpense(ctx.authed);
    await accepted();
    expect((await ctx.authed('GET', `/api/v1/vehicles/${car}`)).status).toBe(404);
    expect((await ctx.authed('GET', `/api/v1/expenses/${expense}`)).status).toBe(404);
    const list = await json<DataEnvelope<{ id: string }[]>>(
      await ctx.authed('GET', '/api/v1/vehicles')
    );
    expect(list.data.map((v) => v.id)).not.toContain(car);
  });

  test('the previous owner can stay on as a co-owner', async () => {
    await accepted({ oldOwnerStays: true });
    expect((await ctx.authed('GET', `/api/v1/vehicles/${car}`)).status).toBe(200);
    expect(
      await rows('SELECT owner_id, level, status FROM vehicle_shares WHERE shared_with_id = ?', [
        ctx.user.id,
      ])
    ).toEqual([{ owner_id: member.id, level: 'co_owner', status: 'accepted' }]);
    expect(
      await rows(
        'SELECT role_id, granted_by FROM role_assignments WHERE user_id = ? AND scope_id = ?',
        [ctx.user.id, car]
      )
    ).toEqual([{ role_id: 'builtin_co_owner', granted_by: member.id }]);
  });

  test('other members keep the access they had, now granted by the new owner', async () => {
    const viewer = await addPerson('accept-viewer', 'viewer');
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect, set_by) VALUES ('po-1', ?, 'vehicle', ?, 'expense.read', 'allow', ?)",
      [viewer.id, car, ctx.user.id]
    );
    await accepted();
    expect(
      await rows(
        'SELECT role_id, granted_by FROM role_assignments WHERE user_id = ? AND scope_id = ?',
        [viewer.id, car]
      )
    ).toEqual([{ role_id: 'builtin_viewer', granted_by: member.id }]);
    expect(
      await rows('SELECT owner_id FROM vehicle_shares WHERE shared_with_id = ?', [viewer.id])
    ).toEqual([{ owner_id: member.id }]);
    expect(await rows("SELECT set_by FROM permission_overrides WHERE id = 'po-1'")).toEqual([
      { set_by: member.id },
    ]);
    expect((await viewer.request('GET', `/api/v1/vehicles/${car}`)).status).toBe(200);
  });

  describe('custom roles on the car', () => {
    async function libraryRole(id: string, name: string, ownerId: string) {
      await ctx.sql.run(
        "INSERT INTO roles (id, scope, name, built_in, owner_user_id) VALUES (?, 'vehicle', ?, FALSE, ?)",
        [id, name, ownerId]
      );
      await ctx.sql.run(
        "INSERT INTO role_permissions (role_id, permission) VALUES (?, 'vehicle.read'), (?, 'expense.read')",
        [id, id]
      );
    }

    async function assign(id: string, roleId: string, person: Invitee) {
      await ctx.sql.run(
        'INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES (?, ?, ?, ?, ?)',
        [id, person.id, roleId, car, ctx.user.id]
      );
    }

    async function customRole(person: Invitee) {
      await libraryRole('mine-1', 'Mechanic', ctx.user.id);
      await assign('ra-1', 'mine-1', person);
    }

    test('copies get names that are free in the new owner library', async () => {
      const viewer = await addPerson('accept-mechanic', 'viewer');
      await libraryRole('theirs-1', 'mechanic', member.id);
      await customRole(viewer);
      await libraryRole('mine-2', 'Mechanic (copy)', ctx.user.id);
      await assign('ra-2', 'mine-2', viewer);
      await accepted();
      const names = await rows(
        'SELECT r.name FROM role_assignments a JOIN roles r ON r.id = a.role_id WHERE a.id IN (?, ?) ORDER BY a.id',
        ['ra-1', 'ra-2']
      );
      expect(names).toEqual([{ name: 'Mechanic (copy 2)' }, { name: 'Mechanic (copy)' }]);
    });

    test('a role assigned while the offer is being accepted stops the hand-over', async () => {
      const { appContext } = await import('../../../app-context');
      const { completeAcceptance, planAcceptance } = await import('../accept');
      const viewer = await addPerson('accept-mechanic', 'viewer');
      await customRole(viewer);
      const id = await offer();
      const plan = await planAcceptance(appContext().asyncDb, id, member.id);
      await libraryRole('mine-2', 'Inspector', ctx.user.id);
      await assign('ra-2', 'mine-2', viewer);
      await expect(completeAcceptance(appContext().asyncDb, plan, 'Sam')).rejects.toThrow(
        'changed in the meantime'
      );
      expect(await ownerOf(car)).toBe(ctx.user.id);
      expect(await rows('SELECT status FROM vehicle_transfers WHERE id = ?', [id])).toEqual([
        { status: 'pending' },
      ]);
      expect(await rows('SELECT id FROM roles WHERE owner_user_id = ?', [member.id])).toEqual([]);
    });

    test('are copied into the new owner library by default', async () => {
      const viewer = await addPerson('accept-mechanic', 'viewer');
      await customRole(viewer);
      await accepted();
      const [assigned] = await rows("SELECT role_id FROM role_assignments WHERE id = 'ra-1'");
      const copy = String(assigned?.role_id);
      expect(copy).not.toBe('mine-1');
      expect(await rows('SELECT name, owner_user_id FROM roles WHERE id = ?', [copy])).toEqual([
        { name: 'Mechanic', owner_user_id: member.id },
      ]);
      expect(
        await rows(
          'SELECT permission FROM role_permissions WHERE role_id = ? ORDER BY permission',
          [copy]
        )
      ).toEqual([{ permission: 'expense.read' }, { permission: 'vehicle.read' }]);
      expect(await rows("SELECT owner_user_id FROM roles WHERE id = 'mine-1'")).toEqual([
        { owner_user_id: ctx.user.id },
      ]);
    });

    test('are dropped when the owner chose to', async () => {
      const viewer = await addPerson('accept-mechanic', 'viewer');
      await customRole(viewer);
      await accepted({ copyRoles: false });
      expect(await rows("SELECT id FROM role_assignments WHERE id = 'ra-1'")).toEqual([]);
      expect(await rows('SELECT id FROM roles WHERE owner_user_id = ?', [member.id])).toEqual([]);
      expect(
        await rows('SELECT role_id FROM role_assignments WHERE user_id = ? AND scope_id = ?', [
          viewer.id,
          car,
        ])
      ).toEqual([{ role_id: 'builtin_viewer' }]);
    });
  });

  test('a split with the previous owner other cars is separated', async () => {
    const other = await seedVehicle(ctx, { nickname: 'Red Jazz' });
    const split = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [car, other] },
      totalAmount: 100,
      category: 'maintenance',
      date: '2026-03-01',
    });
    expect(split.status).toBe(201);
    const { groupId } = (await json<DataEnvelope<{ groupId: string }>>(split)).data;
    await accepted();
    expect(
      await rows('SELECT user_id, group_id, group_total FROM expenses WHERE vehicle_id = ?', [car])
    ).toEqual([{ user_id: member.id, group_id: null, group_total: null }]);
    expect(
      await rows('SELECT user_id, group_id, group_total FROM expenses WHERE vehicle_id = ?', [
        other,
      ])
    ).toEqual([{ user_id: ctx.user.id, group_id: groupId, group_total: 5000 }]);
    expect((await member.request('GET', `/api/v1/expenses/split/${groupId}`)).status).toBe(404);
  });

  test("leaves the previous owner's other cars as they were", async () => {
    const other = await seedVehicle(ctx, { nickname: 'Red Jazz' });
    await addExpense(ctx.authed, other);
    const before = await rows('SELECT * FROM expenses WHERE vehicle_id = ? ORDER BY id', [other]);
    const carsBefore = await rows('SELECT * FROM vehicles WHERE id = ?', [other]);
    await accepted();
    expect(await rows('SELECT * FROM expenses WHERE vehicle_id = ? ORDER BY id', [other])).toEqual(
      before
    );
    expect(await rows('SELECT * FROM vehicles WHERE id = ?', [other])).toEqual(carsBefore);
  });

  test("the new owner's backup restores after the hand-over", async () => {
    await ctx.sql.run(
      "INSERT INTO reminders (id, user_id, name, type, frequency, start_date) VALUES ('rem-p', ?, 'Oil', 'expense', 'monthly', 1700000000)",
      [ctx.user.id]
    );
    const expense = await addExpense(ctx.authed);
    await ctx.sql.run(
      "UPDATE expenses SET source_type = 'reminder', source_id = 'rem-p' WHERE id = ?",
      [expense]
    );
    await accepted();
    expect(
      await rows('SELECT source_type, source_id FROM expenses WHERE id = ?', [expense])
    ).toEqual([{ source_type: null, source_id: null }]);
    const { backupService } = await import('../../sync/backup');
    const { restoreService } = await import('../../sync/restore');
    const zip = await backupService.exportAsZip(member.id);
    const result = await restoreService.restoreFromBackup(member.id, zip, 'replace');
    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await ownerOf(car)).toBe(member.id);
  });

  test('keeps the car with its new owner when the previous account goes away', async () => {
    const viewer = await addPerson('accept-stays', 'viewer');
    await accepted();
    await ctx.sql.run('DELETE FROM users WHERE id = ?', [ctx.user.id]);
    expect(await ownerOf(car)).toBe(member.id);
    expect(
      await rows('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [viewer.id])
    ).toHaveLength(1);
  });
});

describe('when an offer cannot be accepted', () => {
  test('only the recipient can accept an open offer, once', async () => {
    const id = await offer();
    const stranger = await createInvitee(ctx, 'accept-stranger');
    expect((await accept(id, stranger.request)).status).toBe(404);
    expect((await accept(id, ctx.authed)).status).toBe(404);
    expect((await accept(id)).status).toBe(200);
    expect((await accept(id)).status).toBe(404);
  });

  test('a withdrawn, declined or expired offer is gone', async () => {
    const withdrawn = await offer();
    await ctx.authed('DELETE', `/api/v1/transfers/${withdrawn}`);
    expect((await accept(withdrawn)).status).toBe(404);
    const declined = await offer();
    await member.request('POST', `/api/v1/transfers/${declined}/decline`);
    expect((await accept(declined)).status).toBe(404);
    const expired = await offer();
    await ctx.sql.run('UPDATE vehicle_transfers SET expires_at = 1 WHERE id = ?', [expired]);
    expect((await accept(expired)).status).toBe(404);
    expect(await ownerOf(car)).toBe(ctx.user.id);
  });

  test('re-checks currency, plate and the car itself', async () => {
    const id = await offer();
    await ctx.sql.run(
      "INSERT INTO user_preferences (user_id, currency_unit) VALUES (?, 'EUR') ON CONFLICT (user_id) DO UPDATE SET currency_unit = 'EUR'",
      [member.id]
    );
    const currency = await accept(id);
    expect(currency.status).toBe(400);
    await ctx.sql.run("UPDATE user_preferences SET currency_unit = 'USD' WHERE user_id = ?", [
      member.id,
    ]);

    await ctx.sql.run(
      "INSERT INTO vehicles (id, user_id, make, model, year, license_plate) VALUES ('their-car', ?, 'Kia', 'Rio', 2020, 'ABC123')",
      [member.id]
    );
    expect((await accept(id)).status).toBe(409);
    await ctx.sql.run("DELETE FROM vehicles WHERE id = 'their-car'");
    expect(await ownerOf(car)).toBe(ctx.user.id);
  });

  test('an offer that copies photos waits while the car has any', async () => {
    const id = await offer({ copyPhotos: true });
    await ctx.sql.run(
      "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('ph-1', ?, 'vehicle', ?, 'a.jpg', 'image/jpeg', 10)",
      [ctx.user.id, car]
    );
    expect((await accept(id)).status).toBe(409);
    await ctx.sql.run("DELETE FROM photos WHERE id = 'ph-1'");
    expect((await accept(id)).status).toBe(200);
  });

  test('nothing moves if any step fails', async () => {
    const expense = await addExpense(ctx.authed);
    const id = await offer({ oldOwnerStays: true });
    const restore = await failWrites(ctx.sql, {
      name: 'accept_fails',
      table: 'role_assignments',
      event: 'INSERT',
      message: 'blocked for the test',
    });
    expect((await accept(id)).status).toBe(500);
    await restore();
    expect(await ownerOf(car)).toBe(ctx.user.id);
    expect(await rows('SELECT user_id FROM expenses WHERE id = ?', [expense])).toEqual([
      { user_id: ctx.user.id },
    ]);
    expect(await rows('SELECT status FROM vehicle_transfers WHERE id = ?', [id])).toEqual([
      { status: 'pending' },
    ]);
    expect(
      await rows('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [member.id])
    ).toHaveLength(1);
  });
});
