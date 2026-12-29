import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { AppContext } from '../../../app-context';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  type RequestFn,
  requestAs,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';
import { sendSweepCall } from '../../../test-helpers/route-bodies';
import { seedVehicle } from '../../../test-helpers/seed';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import type { StorageProvider } from '../../providers/domains/storage/storage-provider';
import { photoCleanupsSettled } from '../delete-expense';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

let restoreDeletes: (() => Promise<void>) | null = null;

async function blockExpenseDeletes(): Promise<void> {
  restoreDeletes = await failWrites(ctx.sql, {
    name: 'test_block_expense_delete',
    table: 'expenses',
    event: 'DELETE',
    message: 'expense delete blocked by test',
  });
}
async function unblockExpenseDeletes(): Promise<void> {
  await restoreDeletes?.();
  restoreDeletes = null;
}

async function photoCount(): Promise<number> {
  const r = (await ctx.sql.get('SELECT COUNT(*) as n FROM photos')) as { n: number };
  return r.n;
}
async function expenseCount(): Promise<number> {
  const r = (await ctx.sql.get('SELECT COUNT(*) as n FROM expenses')) as { n: number };
  return r.n;
}

async function attachPhoto(expenseId: string, id: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, entity_type, entity_id, user_id, file_name, mime_type, file_size)
     VALUES (?, 'expense', ?, ?, 'receipt.jpg', 'image/jpeg', 1234)`,
    [id, expenseId, ctx.user.id]
  );
}

describe('expense deletes that also drop photos are atomic', () => {
  test('deleteBySource: a failing expense delete leaves the photo rows intact', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });

    const created = await repos().expenses.create({
      vehicleId,
      userId: ctx.user.id,
      category: 'insurance',
      date: new Date(Date.UTC(2024, 5, 1, 12)),
      expenseAmount: 42_000,
      sourceType: 'insurance_term',
      sourceId: 'term-1',
    } as Parameters<AppContext['repos']['expenses']['create']>[0]);
    await attachPhoto(created.id, 'photo-source-1');

    expect(await photoCount()).toBe(1);

    await blockExpenseDeletes();
    let threw = false;
    try {
      await repos().expenses.deleteBySource('insurance_term', 'term-1', ctx.user.id);
    } catch {
      threw = true;
    } finally {
      await unblockExpenseDeletes();
    }

    expect(threw, 'the blocked expense delete should surface as a throw').toBe(true);
    expect(await expenseCount(), 'the expense survived the failed delete').toBe(1);
    expect(await photoCount(), 'its photo row rolled back with it').toBe(1);
  });

  test('deleteSplitExpense: a failing sibling delete leaves the photo rows intact', async () => {
    const v1 = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const v2 = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });

    const res = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [v1, v2] },
      category: 'maintenance',
      date: '2024-06-01T12:00:00.000Z',
      totalAmount: 100,
    });
    const body =
      await json<DataEnvelope<{ groupId: string; siblings: Array<{ id: string }> }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    const { groupId } = body.data;
    await attachPhoto(body.data.siblings[0].id, 'photo-split-1');

    expect(await expenseCount()).toBe(2);
    expect(await photoCount()).toBe(1);

    await blockExpenseDeletes();
    let threw = false;
    try {
      await repos().expenses.deleteSplitExpense(groupId, ctx.user.id);
    } catch {
      threw = true;
    } finally {
      await unblockExpenseDeletes();
    }

    expect(threw, 'the blocked sibling delete should surface as a throw').toBe(true);
    expect(await expenseCount(), 'both siblings survived the failed delete').toBe(2);
    expect(await photoCount(), 'the attached photo row rolled back with them').toBe(1);
  });

  test('DELETE /expenses/split/:id: a failing leg delete rolls back the photo rows', async () => {
    const v1 = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const v2 = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    const res = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [v1, v2] },
      category: 'maintenance',
      date: '2024-06-01T12:00:00.000Z',
      totalAmount: 100,
    });
    const body =
      await json<DataEnvelope<{ groupId: string; siblings: Array<{ id: string }> }>>(res);
    expect(res.status, JSON.stringify(body)).toBe(201);
    await attachPhoto(body.data.siblings[0].id, 'photo-split-a');
    await attachPhoto(body.data.siblings[1].id, 'photo-split-b');

    await blockExpenseDeletes();
    let status = 0;
    try {
      status = (await ctx.authed('DELETE', `/api/v1/expenses/split/${body.data.groupId}`)).status;
    } finally {
      await unblockExpenseDeletes();
    }

    expect(status, 'the blocked leg delete fails the request').toBeGreaterThanOrEqual(500);
    expect(await expenseCount(), 'both legs survived the failed delete').toBe(2);
    expect(await photoCount(), 'the photo rows rolled back with them').toBe(2);
  });
});

describe('DELETE /expenses/:id with stored photos', () => {
  const config = CONFIG as {
    allowFakeStorageProvider: boolean;
    privateProviderEndpoints: { block: boolean; allow: string };
    adminEmails: string[];
  };
  let saved: { fake: boolean; block: boolean; allow: string; adminEmails: string[] };
  let providerId: string;
  let storage: StorageProvider;

  beforeEach(async () => {
    const endpoints = config.privateProviderEndpoints;
    saved = {
      fake: config.allowFakeStorageProvider,
      block: endpoints.block,
      allow: endpoints.allow,
      adminEmails: config.adminEmails,
    };
    config.allowFakeStorageProvider = true;
    Object.assign(endpoints, { block: false, allow: '' });
    config.adminEmails = [];
    providerId = `prov-${crypto.randomUUID()}`;
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES (?, ?, 'storage', 'fake', 'Fake storage', 'unused', 'active')`,
      [providerId, ctx.user.id]
    );
    storage = await getStorageProviderRegistry().getProvider(providerId, ctx.user.id);
  });
  afterEach(() => {
    config.allowFakeStorageProvider = saved.fake;
    Object.assign(config.privateProviderEndpoints, { block: saved.block, allow: saved.allow });
    config.adminEmails = saved.adminEmails;
  });

  const storedFiles = async () => (await storage.list('')).map((file) => file.key).sort();

  async function expenseWithStoredPhotos(prefix = ''): Promise<{
    id: string;
    vehicleId: string;
    updatedAt: string;
  }> {
    const vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const res = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId,
      category: 'maintenance',
      expenseAmount: 50,
      date: '2024-06-01T00:00:00.000Z',
    });
    const body = await json<DataEnvelope<{ id: string; updatedAt: string }>>(res);
    expect(res.status).toBe(201);
    for (const photoId of [`${prefix}receipt-a`, `${prefix}receipt-b`]) {
      await attachPhoto(body.data.id, photoId);
      const stored = await storage.upload({
        fileName: `${photoId}.jpg`,
        buffer: Buffer.from(photoId),
        mimeType: 'image/jpeg',
        entityType: 'expense',
        entityId: body.data.id,
        pathHint: 'photos',
        rawPath: 'photos',
      });
      await ctx.sql.run(
        `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
         VALUES (?, ?, ?, ?, 'active')`,
        [`${photoId}-ref`, photoId, providerId, stored.externalId]
      );
    }
    expect(await storedFiles()).toEqual([
      `photos/${prefix}receipt-a.jpg`,
      `photos/${prefix}receipt-b.jpg`,
    ]);
    return { ...body.data, vehicleId };
  }

  const refCount = async () =>
    Number(
      ((await ctx.sql.get('SELECT COUNT(*) AS n FROM photo_refs')) as { n: number | string }).n
    );

  test('removes the photo rows, then the stored files through the owner’s provider', async () => {
    const { id } = await expenseWithStoredPhotos();

    const res = await ctx.authed('DELETE', `/api/v1/expenses/${id}`);
    expect(res.status, await res.text()).toBe(200);
    await photoCleanupsSettled();

    expect(await expenseCount()).toBe(0);
    expect(await photoCount()).toBe(0);
    expect(await refCount()).toBe(0);
    expect(await storedFiles()).toEqual([]);
  });

  test('a stale expectedUpdatedAt keeps the expense, its photos and their stored files', async () => {
    const { id, updatedAt } = await expenseWithStoredPhotos();
    const edit = await ctx.authed('PUT', `/api/v1/expenses/${id}`, { description: 'Edited' });
    expect(edit.status).toBe(200);

    const res = await ctx.authed(
      'DELETE',
      `/api/v1/expenses/${id}?expectedUpdatedAt=${encodeURIComponent(updatedAt)}`
    );
    await photoCleanupsSettled();

    expect(res.status).toBe(409);
    expect(await expenseCount()).toBe(1);
    expect(await photoCount()).toBe(2);
    expect(await refCount()).toBe(2);
    expect(await storedFiles()).toHaveLength(2);
  });

  test('a hand-over committed after the permission check refuses the delete with 409', async () => {
    const { id, vehicleId } = await expenseWithStoredPhotos();
    const newOwner = await createInvitee(ctx, 'new-owner');
    const expenseRepo = repos().expenses;
    const handOverFirst = spyOn(expenseRepo, 'delete');
    const deleteExpense = expenseRepo.delete.bind(expenseRepo);
    handOverFirst.mockImplementationOnce(async (...args) => {
      await ctx.sql.run('UPDATE vehicles SET user_id = ? WHERE id = ?', [newOwner.id, vehicleId]);
      await ctx.sql.run('UPDATE expenses SET user_id = ? WHERE vehicle_id = ?', [
        newOwner.id,
        vehicleId,
      ]);
      return deleteExpense(...args);
    });

    const res = await ctx.authed('DELETE', `/api/v1/expenses/${id}`);
    handOverFirst.mockRestore();
    await photoCleanupsSettled();

    expect(res.status).toBe(409);
    expect(await expenseCount()).toBe(1);
    expect(await photoCount()).toBe(2);
    expect(await refCount()).toBe(2);
    expect(await storedFiles()).toHaveLength(2);
  });

  test('an expense moved to another car after the permission check refuses the delete with 409', async () => {
    const { id } = await expenseWithStoredPhotos();
    const otherCar = await seedVehicle(ctx, { make: 'Mazda', model: 'MX-5', year: 2020 });
    const expenseRepo = repos().expenses;
    const moveFirst = spyOn(expenseRepo, 'delete');
    const deleteExpense = expenseRepo.delete.bind(expenseRepo);
    moveFirst.mockImplementationOnce(async (...args) => {
      await ctx.sql.run('UPDATE expenses SET vehicle_id = ? WHERE id = ?', [otherCar, id]);
      return deleteExpense(...args);
    });

    let body = '';
    const trace = await traceRequest(async () => {
      const res = await ctx.authed('DELETE', `/api/v1/expenses/${id}`);
      body = await res.clone().text();
      return res;
    }, false);
    moveFirst.mockRestore();
    await photoCleanupsSettled();

    expect(trace.status).toBe(409);
    expect(body).toContain('moved to another car');
    if (ON_POSTGRES) {
      const write = trace.sql.findIndex((q) => q.startsWith('with observed as (select'));
      expect(write, 'the delete reports what it saw under the locks').toBeGreaterThan(0);
      expect(trace.sql[write + 1]).toBe('COMMIT');
      const writesAfter = trace.sql
        .slice(write + 2)
        .filter((q) => /^(delete|update|insert)/i.test(q));
      expect(writesAfter, 'nothing is deleted after the refusal').toEqual([]);
    }
    const row = (await ctx.sql.get('SELECT vehicle_id FROM expenses WHERE id = ?', [id])) as {
      vehicle_id: string;
    };
    expect(row.vehicle_id).toBe(otherCar);
    expect(await photoCount()).toBe(2);
    expect(await refCount()).toBe(2);
    expect(await storedFiles()).toHaveLength(2);
  });

  async function splitWithReceipt(carA: string, carB: string, author: RequestFn = ctx.authed) {
    const created = await author('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [carA, carB] },
      category: 'maintenance',
      date: '2024-06-01T12:00:00.000Z',
      totalAmount: 100,
    });
    const body =
      await json<DataEnvelope<{ groupId: string; siblings: Array<{ id: string }> }>>(created);
    expect(created.status, JSON.stringify(body)).toBe(201);
    const { groupId, siblings } = body.data;
    const legOnB = (await ctx.sql.get(
      'SELECT id FROM expenses WHERE group_id = ? AND vehicle_id = ?',
      [groupId, carB]
    )) as { id: string };
    await attachPhoto(siblings[0].id, 'split-receipt');
    const stored = await storage.upload({
      fileName: 'split-receipt.jpg',
      buffer: Buffer.from('split-receipt'),
      mimeType: 'image/jpeg',
      entityType: 'expense',
      entityId: siblings[0].id,
      pathHint: 'photos',
      rawPath: 'photos',
    });
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES ('split-receipt-ref', 'split-receipt', ?, ?, 'active')`,
      [providerId, stored.externalId]
    );
    return { groupId, legOnB };
  }

  function moveLegAfterLookup(legId: string, toCar: string, afterLookup: number) {
    const expenseRepo = repos().expenses;
    const lookup = expenseRepo.getSplitGroupAccessInfo.bind(expenseRepo);
    const seen = { lookups: 0 };
    const spy = spyOn(expenseRepo, 'getSplitGroupAccessInfo').mockImplementation(
      async (...args) => {
        const group = await lookup(...args);
        seen.lookups++;
        if (seen.lookups === afterLookup) {
          await ctx.sql.run('UPDATE expenses SET vehicle_id = ? WHERE id = ?', [toCar, legId]);
        }
        return group;
      }
    );
    return { seen, restore: () => spy.mockRestore() };
  }

  async function expectSplitKept(groupId: string, cars: string[]) {
    const legs = (await ctx.sql.all(
      'SELECT vehicle_id FROM expenses WHERE group_id = ? ORDER BY vehicle_id',
      [groupId]
    )) as { vehicle_id: string }[];
    expect(legs.map((leg) => leg.vehicle_id)).toEqual([...cars].sort());
    expect(await photoCount()).toBe(1);
    expect(await refCount()).toBe(1);
    expect(await storedFiles()).toEqual(['photos/split-receipt.jpg']);
  }

  test('a split whose cars changed after the access check refuses the delete with 409', async () => {
    const carA = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const carB = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    const carC = await seedVehicle(ctx, { make: 'Mazda', model: 'MX-5', year: 2020 });
    const { groupId, legOnB } = await splitWithReceipt(carA, carB);
    const moved = moveLegAfterLookup(legOnB.id, carC, 2);

    const res = await ctx.authed('DELETE', `/api/v1/expenses/split/${groupId}`);
    moved.restore();
    await photoCleanupsSettled();

    expect(moved.seen.lookups, 'the handler looks the split up again').toBe(2);
    expect(res.status, await res.clone().text()).toBe(409);
    expect(await res.text()).toContain('split changed while deleting');
    await expectSplitKept(groupId, [carA, carC]);
  });

  test('a split whose cars changed between the permission check and the handler refuses the delete with 409', async () => {
    const carA = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const carB = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    const carC = await seedVehicle(ctx, { make: 'Mazda', model: 'MX-5', year: 2020 });
    const member = await createInvitee(ctx, 'split-co-owner');
    await shareCar(ctx, carA, member, 'co_owner');
    await shareCar(ctx, carB, member, 'co_owner');
    await shareCar(ctx, carC, member, 'viewer');
    const { groupId, legOnB } = await splitWithReceipt(carA, carB);
    const moved = moveLegAfterLookup(legOnB.id, carC, 1);

    const res = await member.request('DELETE', `/api/v1/expenses/split/${groupId}`);
    moved.restore();
    await photoCleanupsSettled();

    expect(moved.seen.lookups, 'the handler looks the split up again').toBe(2);
    expect(res.status, await res.clone().text()).toBe(409);
    expect(await res.text()).toContain('split changed while deleting');
    await expectSplitKept(groupId, [carA, carC]);
  });

  test('a split moved onto a car the caller cannot see after the permission check is not found', async () => {
    const carA = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const carB = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    const carC = await seedVehicle(ctx, { make: 'Mazda', model: 'MX-5', year: 2020 });
    const member = await createInvitee(ctx, 'split-co-owner-unseen');
    await shareCar(ctx, carA, member, 'co_owner');
    await shareCar(ctx, carB, member, 'co_owner');
    const { groupId, legOnB } = await splitWithReceipt(carA, carB);
    const moved = moveLegAfterLookup(legOnB.id, carC, 1);

    const res = await member.request('DELETE', `/api/v1/expenses/split/${groupId}`);
    moved.restore();
    await photoCleanupsSettled();

    expect(moved.seen.lookups, 'the handler looks the split up again').toBe(2);
    expect(res.status, await res.clone().text()).toBe(404);
    await expectSplitKept(groupId, [carA, carC]);
  });

  test('a split that became financial after the permission check is not found for an editor', async () => {
    const carA = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    const carB = await seedVehicle(ctx, { make: 'Toyota', model: 'Camry', year: 2022 });
    const member = await createInvitee(ctx, 'split-editor');
    await shareCar(ctx, carA, member, 'editor');
    await shareCar(ctx, carB, member, 'editor');
    const { groupId } = await splitWithReceipt(carA, carB, member.request);
    const expenseRepo = repos().expenses;
    const lookup = expenseRepo.getSplitGroupAccessInfo.bind(expenseRepo);
    let lookups = 0;
    const spy = spyOn(expenseRepo, 'getSplitGroupAccessInfo').mockImplementation(
      async (...args) => {
        const group = await lookup(...args);
        if (++lookups === 1) {
          await ctx.sql.run(
            "UPDATE expenses SET source_type = 'financing', source_id = 'restored-loan' WHERE group_id = ?",
            [groupId]
          );
        }
        return group;
      }
    );

    const res = await member.request('DELETE', `/api/v1/expenses/split/${groupId}`);
    spy.mockRestore();
    await photoCleanupsSettled();

    expect(lookups, 'the handler looks the split up again').toBe(2);
    expect(res.status, await res.clone().text()).toBe(404);
    await expectSplitKept(groupId, [carA, carB]);
  });

  test('the response waits for two round trips and the file cleanup runs after it', async () => {
    const { cookie } = await requestAs(ctx, ctx.user.id);
    const remove = (id: string) =>
      sendSweepCall(ctx.app, cookie, 'DELETE', `/api/v1/expenses/${id}`, {});
    const warmUp = await expenseWithStoredPhotos('warm-');
    expect((await remove(warmUp.id)).status).toBe(200);
    await photoCleanupsSettled();
    const { id } = await expenseWithStoredPhotos();

    const trace = await traceRequest(() => remove(id), false);
    await photoCleanupsSettled();

    expect(trace.status).toBe(200);
    expect(await photoCount()).toBe(0);
    expect(await storedFiles()).toEqual([]);
    if (!ON_POSTGRES) return;
    const accountCount = (q: string) => q.startsWith('select count(*) from "users"');
    expect(trace.sql.filter(accountCount)).toEqual([]);
    expect(trace.detachedSql.filter(accountCount)).toHaveLength(1);
    expect(trace.roundTrips).toBeLessThanOrEqual(2);
    const [session, ...pipelined] = trace.sql;
    expect(session).toContain('as s0');
    expect(pipelined[0]).toBe('BEGIN');
    const lock = pipelined[1] ?? '';
    expect(lock).toMatch(
      /^with "locked_0" as \(select 1 from "vehicles" where .* for share\), "locked_1" as \(select 1 from "expenses" /
    );
    expect(lock).toContain(
      'from "expenses" where "expenses"."id" = $2 and (select count(*) from "locked_0") >= 0 for update'
    );
    expect(pipelined[2]).toStartWith('with observed as (select');
    expect(pipelined[2]).toContain('gone as (delete from "expenses"');
  });
});
