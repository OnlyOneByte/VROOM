import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import type { SqlParam } from '../../../test-helpers/test-sql';
import { handOverRules } from '../hand-over-rules';

let ctx: TestApp;
let car: string;
let other: string;
let member: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'Blue Fit', extra: { licensePlate: 'ABC123' } });
  other = await seedVehicle(ctx, { nickname: 'Red Jazz' });
  member = await createInvitee(ctx, 'records-member', 'Sam');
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

async function accepted(choices: Record<string, unknown> = {}): Promise<string> {
  const id = await offer(choices);
  const res = await member.request('POST', `/api/v1/transfers/${id}/accept`);
  expect(res.status, await res.clone().text()).toBe(200);
  return id;
}

async function rows(query: string, params: SqlParam[] = []) {
  return ctx.sql.all<Record<string, unknown>>(query, params);
}

async function reminder(vehicleIds: string[], extra: Record<string, unknown> = {}) {
  const res = await ctx.authed('POST', '/api/v1/reminders', {
    name: 'Oil change',
    type: 'expense',
    expenseCategory: 'maintenance',
    expenseAmount: 100,
    frequency: 'monthly',
    startDate: '2026-01-15T00:00:00.000Z',
    vehicleIds,
    ...extra,
  });
  const body = await json<DataEnvelope<{ reminder: { id: string } }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.reminder.id;
}

async function expenseFrom(source: string, sourceId: string, vehicleId = car, group?: string) {
  const id = `exp-${source}-${vehicleId}`;
  await ctx.sql.run(
    'INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, source_type, source_id, group_id, group_total, split_method) VALUES (?, ?, ?, ?, 1767225600, 6000, ?, ?, ?, ?, ?)',
    [
      id,
      vehicleId,
      ctx.user.id,
      'financial',
      source,
      sourceId,
      group ?? null,
      group ? 12000 : null,
      group ? 'even' : null,
    ]
  );
  return id;
}

async function remindersOf(userId: string) {
  return rows(
    'SELECT r.id, r.expense_amount, r.expense_split_config, rv.vehicle_id FROM reminders r JOIN reminder_vehicles rv ON rv.reminder_id = r.id WHERE r.user_id = ? ORDER BY rv.vehicle_id',
    [userId]
  );
}

async function restores(userId: string) {
  const { backupService } = await import('../../sync/backup');
  const { restoreService } = await import('../../sync/restore');
  const zip = await backupService.exportAsZip(userId);
  const result = await restoreService.restoreFromBackup(userId, zip, 'replace');
  expect(result.success, JSON.stringify(result)).toBe(true);
}

describe('reminders on the handed-over car', () => {
  test('a reminder for this car alone goes with it', async () => {
    const id = await reminder([car]);
    const expense = await expenseFrom('reminder', id);
    await ctx.sql.run(
      'INSERT INTO reminder_notifications (id, reminder_id, user_id) VALUES (?, ?, ?)',
      ['rn-1', id, ctx.user.id]
    );
    await accepted();
    expect(await rows('SELECT user_id, created_by FROM reminders WHERE id = ?', [id])).toEqual([
      { user_id: member.id, created_by: ctx.user.id },
    ]);
    expect(await rows('SELECT id FROM reminder_notifications WHERE reminder_id = ?', [id])).toEqual(
      []
    );
    expect(await rows('SELECT source_id FROM expenses WHERE id = ?', [expense])).toEqual([
      { source_id: id },
    ]);
  });

  test('a shared reminder is copied for this car by default', async () => {
    const id = await reminder([car, other], {
      expenseSplitConfig: { method: 'even', vehicleIds: [car, other] },
    });
    const expense = await expenseFrom('reminder', id);
    await accepted();
    expect(await remindersOf(ctx.user.id)).toEqual([
      { id, expense_amount: 10000, expense_split_config: null, vehicle_id: other },
    ]);
    const copies = await remindersOf(member.id);
    expect(copies).toHaveLength(1);
    expect(copies[0]).toMatchObject({
      expense_amount: 5000,
      expense_split_config: null,
      vehicle_id: car,
    });
    expect(copies[0]?.id).not.toBe(id);
    expect(await rows('SELECT source_id FROM expenses WHERE id = ?', [expense])).toEqual([
      { source_id: copies[0]?.id },
    ]);
  });

  test('several shared reminders are each copied for this car', async () => {
    const first = await reminder([car, other]);
    const second = await reminder([car, other], { name: 'Tyres', expenseAmount: 40 });
    await accepted();
    const copies = await rows(
      'SELECT r.name, r.expense_amount, rv.vehicle_id FROM reminders r JOIN reminder_vehicles rv ON rv.reminder_id = r.id WHERE r.user_id = ? ORDER BY r.name',
      [member.id]
    );
    expect(copies).toEqual([
      { name: 'Oil change', expense_amount: 10000, vehicle_id: car },
      { name: 'Tyres', expense_amount: 4000, vehicle_id: car },
    ]);
    expect(
      await rows('SELECT reminder_id FROM reminder_vehicles WHERE reminder_id IN (?, ?)', [
        first,
        second,
      ])
    ).toHaveLength(2);
    await restores(member.id);
    await restores(ctx.user.id);
  });

  test('a shared reminder can just let go of this car', async () => {
    const third = await seedVehicle(ctx, { nickname: 'Third' });
    const id = await reminder([car, other, third], {
      expenseSplitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: car, amount: 50 },
          { vehicleId: other, amount: 30 },
          { vehicleId: third, amount: 20 },
        ],
      },
    });
    const expense = await expenseFrom('reminder', id);
    await accepted({ reminders: 'remove' });
    expect(await rows('SELECT id FROM reminders WHERE user_id = ?', [member.id])).toEqual([]);
    const [kept] = await rows(
      'SELECT expense_amount, expense_split_config FROM reminders WHERE id = ?',
      [id]
    );
    const config = kept?.expense_split_config;
    expect({
      amount: kept?.expense_amount,
      config: typeof config === 'string' ? JSON.parse(config) : config,
    }).toEqual({
      amount: 5000,
      config: {
        method: 'absolute',
        allocations: [
          { vehicleId: other, amount: 3000 },
          { vehicleId: third, amount: 2000 },
        ],
      },
    });
    expect(
      await rows('SELECT vehicle_id FROM reminder_vehicles WHERE vehicle_id = ?', [car])
    ).toEqual([]);
    expect(
      await rows('SELECT source_type, source_id FROM expenses WHERE id = ?', [expense])
    ).toEqual([{ source_type: null, source_id: null }]);
  });

  test('a reminder linked while the offer is being accepted stops the hand-over', async () => {
    const { appContext } = await import('../../../app-context');
    const { completeAcceptance, planAcceptance } = await import('../accept');
    await reminder([car]);
    const id = await offer();
    const plan = await planAcceptance(appContext().asyncDb, id, member.id);
    await reminder([car, other]);
    await expect(completeAcceptance(appContext().asyncDb, plan, 'Sam')).rejects.toThrow(
      'changed in the meantime'
    );
    expect(await rows('SELECT user_id FROM vehicles WHERE id = ?', [car])).toEqual([
      { user_id: ctx.user.id },
    ]);
  });

  test('a reminder edited while the offer is being accepted stops the hand-over', async () => {
    const { appContext } = await import('../../../app-context');
    const { completeAcceptance, planAcceptance } = await import('../accept');
    const rid = await reminder([car, other]);
    const id = await offer();
    const plan = await planAcceptance(appContext().asyncDb, id, member.id);
    await ctx.sql.run('UPDATE reminders SET expense_amount = 20000 WHERE id = ?', [rid]);
    await expect(completeAcceptance(appContext().asyncDb, plan, 'Sam')).rejects.toThrow(
      'changed in the meantime'
    );
    expect(await rows('SELECT expense_amount FROM reminders WHERE id = ?', [rid])).toEqual([
      { expense_amount: 20000 },
    ]);
  });

  test("both owners' backups restore when a moving reminder once covered other cars", async () => {
    const id = await reminder([car]);
    const left = await expenseFrom('reminder', id, other);
    const moved = await expenseFrom('reminder', id);
    await accepted();
    expect(await rows('SELECT source_id FROM expenses WHERE id = ?', [left])).toEqual([
      { source_id: null },
    ]);
    expect(await rows('SELECT source_id FROM expenses WHERE id = ?', [moved])).toEqual([
      { source_id: id },
    ]);
    await restores(ctx.user.id);
    await restores(member.id);
  });
});

async function insured() {
  await ctx.sql.run(
    "INSERT INTO insurance_policies (id, user_id, company) VALUES ('pol-1', ?, 'Acme')",
    [ctx.user.id]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_terms (id, policy_id, start_date, end_date) VALUES ('term-1', 'pol-1', 1767225600, 1782864000)"
  );
  for (const vehicleId of [car, other]) {
    await ctx.sql.run(
      "INSERT INTO insurance_term_vehicles (term_id, vehicle_id) VALUES ('term-1', ?)",
      [vehicleId]
    );
  }
  await ctx.sql.run(
    "INSERT INTO insurance_coverages (id, term_id, vehicle_id, code) VALUES ('cov-1', 'term-1', ?, 'collision')",
    [car]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_claims (id, policy_id, term_id, vehicle_id, claim_date, claim_type) VALUES ('claim-1', 'pol-1', 'term-1', ?, 1767225600, 'collision')",
    [car]
  );
  return {
    mine: await expenseFrom('insurance_term', 'term-1', car, 'grp-1'),
    theirs: await expenseFrom('insurance_term', 'term-1', other, 'grp-1'),
  };
}

describe('insurance on the handed-over car', () => {
  test('the car leaves the policy and its past costs stay behind', async () => {
    const legs = await insured();
    await accepted();
    expect(
      await rows("SELECT vehicle_id FROM insurance_term_vehicles WHERE term_id = 'term-1'")
    ).toEqual([{ vehicle_id: other }]);
    expect(await rows("SELECT id FROM insurance_coverages WHERE id = 'cov-1'")).toEqual([]);
    expect(await rows("SELECT vehicle_id FROM insurance_claims WHERE id = 'claim-1'")).toEqual([
      { vehicle_id: null },
    ]);
    expect(await rows('SELECT id FROM expenses WHERE id = ?', [legs.mine])).toEqual([]);
    expect(
      await rows('SELECT user_id, group_total FROM expenses WHERE id = ?', [legs.theirs])
    ).toEqual([{ user_id: ctx.user.id, group_total: 6000 }]);
    const res = await member.request('GET', `/api/v1/insurance/vehicles/${car}/policies`);
    const text = await res.text();
    expect(text).not.toContain('Acme');
    await restores(member.id);
    await restores(ctx.user.id);
  });

  test('past costs can come along as plain expenses', async () => {
    const legs = await insured();
    await accepted({ copyInsuranceCosts: true });
    expect(
      await rows('SELECT user_id, group_id, source_type, source_id FROM expenses WHERE id = ?', [
        legs.mine,
      ])
    ).toEqual([{ user_id: member.id, group_id: null, source_type: null, source_id: null }]);
    await restores(member.id);
  });
});

async function photo(id: string, entityType: string, entityId: string) {
  await ctx.sql.run(
    'INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, ?, ?, ?, ?, 10)',
    [id, ctx.user.id, entityType, entityId, `${id}.jpg`, 'image/jpeg']
  );
}

describe('photos and pending invites', () => {
  test('photos stay with the previous owner unless the rules say otherwise', async () => {
    await photo('ph-car', 'vehicle', car);
    await accepted();
    expect(await rows("SELECT user_id FROM photos WHERE id = 'ph-car'")).toEqual([
      { user_id: ctx.user.id },
    ]);
    const res = await member.request('GET', `/api/v1/photos/vehicle/${car}`);
    expect(await res.text()).not.toContain('ph-car');
  });

  test('the delete rule removes the car photos and hands back their stored files', async () => {
    const { appContext } = await import('../../../app-context');
    const { completeAcceptance, planAcceptance } = await import('../accept');
    await ctx.sql.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials) VALUES ('prov-1', ?, 'storage', 'test', 'Test', 'unused')",
      [ctx.user.id]
    );
    await photo('ph-car', 'vehicle', car);
    await photo('ph-other', 'vehicle', other);
    await ctx.sql.run(
      "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('ref-1', 'ph-car', 'prov-1', 'obj-1', 'active')"
    );
    const id = await offer();
    const plan = await planAcceptance(appContext().asyncDb, id, member.id, {
      ...handOverRules(),
      photosNotCopied: 'delete',
    });
    const done = await completeAcceptance(appContext().asyncDb, plan, 'Sam');
    expect(done.leftPhotos).toEqual([
      expect.objectContaining({ providerId: 'prov-1', storageRef: 'obj-1', status: 'active' }),
    ]);
    expect(await rows('SELECT id FROM photos ORDER BY id')).toEqual([{ id: 'ph-other' }]);
  });

  async function pendingInvite() {
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, level, status, invited_email) VALUES ('inv-1', ?, ?, 'viewer', 'pending', 'friend@example.com')",
      [car, ctx.user.id]
    );
  }

  test('pending invites move to the new owner by default', async () => {
    await pendingInvite();
    await accepted();
    expect(await rows("SELECT owner_id FROM vehicle_shares WHERE id = 'inv-1'")).toEqual([
      { owner_id: member.id },
    ]);
  });

  test('the cancel rule withdraws pending invites', async () => {
    const { appContext } = await import('../../../app-context');
    const { completeAcceptance, planAcceptance } = await import('../accept');
    await pendingInvite();
    const id = await offer();
    const plan = await planAcceptance(appContext().asyncDb, id, member.id, {
      ...handOverRules(),
      pendingInvites: 'cancel',
    });
    await completeAcceptance(appContext().asyncDb, plan, 'Sam');
    expect(await rows("SELECT id FROM vehicle_shares WHERE id = 'inv-1'")).toEqual([]);
  });
});
