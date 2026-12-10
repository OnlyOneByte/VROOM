import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createId } from '@paralleldrive/cuid2';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import type { AsyncAppDatabase } from '../../../db/async-sqlite';
import { firstRow } from '../../../db/first-row';
import { expenses, photos } from '../../../db/schema';
import { openTestDatabase, type TestDatabase } from '../../../test-helpers/test-db';
import { ExpenseRepository } from '../repository';
import type { SplitConfig } from '../validation';

let testDb: TestDatabase;
let repo: ExpenseRepository;

const USER_ID = 'test-user-1';
const VEHICLE_IDS = ['v-1', 'v-2', 'v-3', 'v-4', 'v-5'];

async function seedTestData(): Promise<void> {
  await testDb.sql.run(
    `INSERT INTO users (id, email, display_name) VALUES ('${USER_ID}', 'user1@test.invalid', 'User One')`
  );
  for (const vid of VEHICLE_IDS) {
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('${vid}', '${USER_ID}', 'Toyota', 'Camry', 2022)`
    );
  }
}

beforeEach(async () => {
  testDb = await openTestDatabase();
  repo = new ExpenseRepository(testDb.asyncDb);
  await seedTestData();
});

afterEach(() => {
  testDb.close();
});

const positiveAmountArb = fc.integer({ min: 1, max: 1_000_000 });

const dbVehicleIdsArb = fc
  .subarray(VEHICLE_IDS, { minLength: 2, maxLength: VEHICLE_IDS.length })
  .filter((arr) => arr.length >= 2);

const dbEvenConfigArb: fc.Arbitrary<SplitConfig> = dbVehicleIdsArb.map((vehicleIds) => ({
  method: 'even' as const,
  vehicleIds,
}));

const dbPercentageConfigArb: fc.Arbitrary<SplitConfig> = dbVehicleIdsArb.chain((vehicleIds) => {
  const n = vehicleIds.length;
  return fc
    .array(fc.integer({ min: 1, max: 10000 }), { minLength: n, maxLength: n })
    .map((weights) => {
      const weightSum = weights.reduce((s, w) => s + w, 0);
      const pcts = weights.map((w) => Math.floor((w / weightSum) * 100));
      let remainder = 100 - pcts.reduce((s, p) => s + p, 0);
      for (let i = 0; remainder > 0; i++) {
        pcts[i]++;
        remainder--;
      }
      const allocations = vehicleIds.map((vehicleId, i) => ({
        vehicleId,
        percentage: pcts[i],
      }));
      return { method: 'percentage' as const, allocations };
    });
});

const dbAbsoluteConfigArb = (totalAmount: number): fc.Arbitrary<SplitConfig> =>
  dbVehicleIdsArb.chain((vehicleIds) => {
    const n = vehicleIds.length;
    const totalCents = totalAmount;
    return fc
      .array(fc.integer({ min: 1, max: 10000 }), { minLength: n, maxLength: n })
      .map((weights) => {
        const weightSum = weights.reduce((s, w) => s + w, 0);
        const cents = weights.map((w) => Math.floor((w / weightSum) * totalCents));
        let rem = totalCents - cents.reduce((s, c) => s + c, 0);
        for (let i = 0; rem > 0; i++) {
          cents[i]++;
          rem--;
        }
        const allocations = vehicleIds.map((vehicleId, i) => ({
          vehicleId,
          amount: cents[i],
        }));
        return { method: 'absolute' as const, allocations };
      });
  });

const dbConfigAndTotalArb: fc.Arbitrary<{ config: SplitConfig; totalAmount: number }> =
  positiveAmountArb.chain((totalAmount) =>
    fc.oneof(
      dbEvenConfigArb.map((config) => ({ config, totalAmount })),
      dbPercentageConfigArb.map((config) => ({ config, totalAmount })),
      dbAbsoluteConfigArb(totalAmount).map((config) => ({ config, totalAmount }))
    )
  );

const photoCountArb = fc.integer({ min: 0, max: 5 });

const categoryArb = fc.constantFrom(
  'fuel',
  'maintenance',
  'financial',
  'regulatory',
  'enhancement',
  'misc'
);

async function insertPhotos(
  drizzleDb: AsyncAppDatabase,
  expenseIds: string[],
  count: number
): Promise<string[]> {
  const photoIds: string[] = [];
  for (let i = 0; i < count; i++) {
    const targetExpenseId = expenseIds[i % expenseIds.length] as string;
    const photoId = createId();
    await drizzleDb.insert(photos).values({
      id: photoId,
      userId: USER_ID,
      entityType: 'expense',
      entityId: targetExpenseId,
      fileName: `photo-${i}.jpg`,
      mimeType: 'image/jpeg',
      fileSize: 1024,
    });
    photoIds.push(photoId);
  }
  return photoIds;
}

describe('Split expense update preserves groupId and migrates photos', () => {
  test('update preserves groupId: new siblings share the same groupId as old siblings', async () => {
    await fc.assert(
      fc.asyncProperty(
        dbConfigAndTotalArb,
        dbConfigAndTotalArb,
        categoryArb,
        async (initial, updated, category) => {
          const oldSiblings = await repo.createSplitExpense(
            {
              splitConfig: initial.config,
              category,
              date: new Date(2024, 5, 15),
              totalAmount: initial.totalAmount,
            },
            { ownerId: USER_ID, createdBy: null }
          );

          const originalGroupId = oldSiblings[0]?.groupId;
          expect(originalGroupId).toBeTruthy();

          const newSiblings = await repo.updateSplitExpense(
            originalGroupId as string,
            { splitConfig: updated.config, totalAmount: updated.totalAmount },
            USER_ID
          );

          for (const sibling of newSiblings) {
            expect(sibling.groupId).toBe(originalGroupId);
          }

          const dbSiblings = await testDb.asyncDb
            .select()
            .from(expenses)
            .where(eq(expenses.groupId, originalGroupId as string));

          expect(dbSiblings.length).toBe(newSiblings.length);
          for (const row of dbSiblings) {
            expect(row.groupId).toBe(originalGroupId);
          }
        }
      ),
      { numRuns: 50 }
    );
  });

  test('update preserves sourceType/sourceId on the new siblings (reminder link survives an edit)', async () => {
    const reminderId = createId();

    const oldSiblings = await repo.createSplitExpense(
      {
        splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2'] },
        category: 'financial',
        date: new Date(2024, 5, 15),
        totalAmount: 150,
        sourceType: 'reminder',
        sourceId: reminderId,
      },
      { ownerId: USER_ID, createdBy: null }
    );
    const groupId = oldSiblings[0]?.groupId as string;
    expect(groupId).toBeTruthy();
    for (const s of oldSiblings) {
      expect(s.sourceType).toBe('reminder');
      expect(s.sourceId).toBe(reminderId);
    }

    const newSiblings = await repo.updateSplitExpense(
      groupId,
      { splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2', 'v-3'] }, totalAmount: 180 },
      USER_ID
    );

    expect(newSiblings.length).toBe(3);
    for (const s of newSiblings) {
      expect(s.sourceType).toBe('reminder');
      expect(s.sourceId).toBe(reminderId);
    }

    const dbRows = await testDb.asyncDb
      .select()
      .from(expenses)
      .where(eq(expenses.groupId, groupId));
    expect(dbRows.length).toBe(3);
    for (const row of dbRows) {
      expect(row.sourceType).toBe('reminder');
      expect(row.sourceId).toBe(reminderId);
    }
  });

  test('photos stay on surviving legs; photos of removed legs move to the first leg', async () => {
    await fc.assert(
      fc.asyncProperty(
        dbConfigAndTotalArb,
        dbConfigAndTotalArb,
        categoryArb,
        photoCountArb,
        async (initial, updated, category, photoCount) => {
          const oldSiblings = await repo.createSplitExpense(
            {
              splitConfig: initial.config,
              category,
              date: new Date(2024, 5, 15),
              totalAmount: initial.totalAmount,
            },
            { ownerId: USER_ID, createdBy: null }
          );

          const originalGroupId = oldSiblings[0]?.groupId;
          expect(originalGroupId).toBeTruthy();
          const oldSiblingIds = oldSiblings.map((s) => s.id);

          const insertedPhotoIds = await insertPhotos(testDb.asyncDb, oldSiblingIds, photoCount);
          const photosBefore = await testDb.asyncDb.select().from(photos);

          const newSiblings = await repo.updateSplitExpense(
            originalGroupId as string,
            { splitConfig: updated.config, totalAmount: updated.totalAmount },
            USER_ID
          );

          const newSiblingIds = new Set(newSiblings.map((s) => s.id));
          const photosAfter = (await testDb.asyncDb.select().from(photos)).filter((p) =>
            insertedPhotoIds.includes(p.id)
          );
          expect(photosAfter.length).toBe(insertedPhotoIds.length);

          for (const photo of photosAfter) {
            const before = photosBefore.find((p) => p.id === photo.id);
            const expectedOwner = newSiblingIds.has(before?.entityId as string)
              ? before?.entityId
              : newSiblings[0]?.id;
            expect(photo.entityId).toBe(expectedOwner as string);
            expect(photo.entityType).toBe('expense');
          }
        }
      ),
      { numRuns: 50 }
    );
  });
});

describe('split delete/update is userId-scoped at the destructive write (cross-tenant safety)', () => {
  const USER_2 = 'test-user-2';

  async function injectForeignSibling(groupId: string, id: string): Promise<void> {
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${USER_2}', 'user2@test.invalid', 'User Two')`
    );
    await testDb.sql.run(
      `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v-other', '${USER_2}', 'Honda', 'Civic', 2021)`
    );
    await testDb.sql.run(
      `INSERT INTO expenses (id, user_id, vehicle_id, category, expense_amount, date, group_id)
       VALUES ('${id}', '${USER_2}', 'v-other', 'financial', 99, 1718000000, '${groupId}')`
    );
  }

  test('deleteSplitExpense(groupId, USER_ID) must NOT delete another user’s same-groupId row', async () => {
    const siblings = await repo.createSplitExpense(
      {
        splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2'] },
        category: 'financial',
        date: new Date(2024, 5, 15),
        totalAmount: 100,
      },
      { ownerId: USER_ID, createdBy: null }
    );
    const groupId = siblings[0]?.groupId as string;
    await injectForeignSibling(groupId, 'foreign-del');

    await repo.deleteSplitExpense(groupId, USER_ID);

    const mine = await testDb.asyncDb.select().from(expenses).where(eq(expenses.userId, USER_ID));
    expect(mine.length).toBe(0);
    const foreign = await testDb.asyncDb
      .select()
      .from(expenses)
      .where(eq(expenses.id, 'foreign-del'));
    expect(foreign.length).toBe(1);
  });

  test('updateSplitExpense(groupId, USER_ID) must NOT delete another user’s same-groupId row', async () => {
    const siblings = await repo.createSplitExpense(
      {
        splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2'] },
        category: 'financial',
        date: new Date(2024, 5, 15),
        totalAmount: 100,
      },
      { ownerId: USER_ID, createdBy: null }
    );
    const groupId = siblings[0]?.groupId as string;
    await injectForeignSibling(groupId, 'foreign-upd');

    await repo.updateSplitExpense(
      groupId,
      { splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2', 'v-3'] }, totalAmount: 120 },
      USER_ID
    );

    const foreign = await testDb.asyncDb
      .select()
      .from(expenses)
      .where(eq(expenses.id, 'foreign-upd'));
    expect(foreign.length).toBe(1);
    expect(foreign[0]?.userId).toBe(USER_2);
  });
});

describe('absolute split edit recomputes groupTotal from allocations (no stale header)', () => {
  async function createAbsolute(
    allocations: Array<{ vehicleId: string; amount: number }>
  ): Promise<string> {
    const total = allocations.reduce((s, a) => s + a.amount, 0);
    const siblings = await repo.createSplitExpense(
      {
        splitConfig: { method: 'absolute', allocations },
        category: 'financial',
        date: new Date(2024, 5, 15),
        totalAmount: total,
      },
      { ownerId: USER_ID, createdBy: null }
    );
    return siblings[0]?.groupId as string;
  }

  test('absolute edit with NO totalAmount stores groupTotal = sum(new allocations), legs reconcile', async () => {
    const groupId = await createAbsolute([
      { vehicleId: 'v-1', amount: 30 },
      { vehicleId: 'v-2', amount: 30 },
    ]);

    const newSiblings = await repo.updateSplitExpense(
      groupId,
      {
        splitConfig: {
          method: 'absolute',
          allocations: [
            { vehicleId: 'v-1', amount: 40 },
            { vehicleId: 'v-2', amount: 40 },
          ],
        },
      },
      USER_ID
    );

    const legsSum = newSiblings.reduce((s, r) => s + r.expenseAmount, 0);
    expect(legsSum).toBe(80);
    for (const s of newSiblings) {
      expect(s.groupTotal).toBe(80);
    }

    const dbRows = await testDb.asyncDb
      .select()
      .from(expenses)
      .where(eq(expenses.groupId, groupId));
    expect(dbRows.length).toBe(2);
    const dbLegsSum = dbRows.reduce((s, r) => s + r.expenseAmount, 0);
    expect(dbLegsSum).toBe(80);
    for (const row of dbRows) {
      expect(row.groupTotal).toBe(80);
    }
  });

  test('an absolute-split edit with a matching totalAmount stores that total as groupTotal', async () => {
    const groupId = await createAbsolute([
      { vehicleId: 'v-1', amount: 30 },
      { vehicleId: 'v-2', amount: 30 },
    ]);

    const newSiblings = await repo.updateSplitExpense(
      groupId,
      {
        splitConfig: {
          method: 'absolute',
          allocations: [
            { vehicleId: 'v-1', amount: 45 },
            { vehicleId: 'v-2', amount: 35 },
          ],
        },
        totalAmount: 80,
      },
      USER_ID
    );

    for (const s of newSiblings) {
      expect(s.groupTotal).toBe(80);
    }
    expect(newSiblings.reduce((s, r) => s + r.expenseAmount, 0)).toBe(80);
  });

  test('an even-split edit without totalAmount uses the stored groupTotal', async () => {
    const siblings = await repo.createSplitExpense(
      {
        splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2'] },
        category: 'financial',
        date: new Date(2024, 5, 15),
        totalAmount: 60,
      },
      { ownerId: USER_ID, createdBy: null }
    );
    const groupId = siblings[0]?.groupId as string;

    const newSiblings = await repo.updateSplitExpense(
      groupId,
      { splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2', 'v-3'] } },
      USER_ID
    );

    expect(newSiblings.length).toBe(3);
    for (const s of newSiblings) {
      expect(s.groupTotal).toBe(60);
    }
    expect(newSiblings.reduce((s, r) => s + r.expenseAmount, 0)).toBe(60);
  });
});

describe('split edit updates legs in place (per-leg data survives)', () => {
  const CREATED_AT = new Date(2024, 0, 2);
  const EDITOR_ID = 'editor-1';

  beforeEach(async () => {
    await testDb.sql.run(
      `INSERT INTO users (id, email, display_name) VALUES ('${EDITOR_ID}', 'editor@test.invalid', 'Editor')`
    );
  });

  async function createDetailedSplit(vehicleIds: string[]): Promise<{
    groupId: string;
    legIdByVehicle: Map<string, string>;
  }> {
    const siblings = await repo.createSplitExpense(
      {
        splitConfig: { method: 'even', vehicleIds },
        category: 'maintenance',
        date: new Date(2024, 5, 15),
        totalAmount: 100 * vehicleIds.length,
        description: 'group note',
      },
      { ownerId: USER_ID, createdBy: null }
    );
    for (const [i, leg] of siblings.entries()) {
      await testDb.asyncDb
        .update(expenses)
        .set({
          mileage: 1000 + i,
          location: `Shop ${i}`,
          description: `leg note ${i}`,
          volume: 10 + i,
          createdBy: USER_ID,
          createdAt: CREATED_AT,
        })
        .where(eq(expenses.id, leg.id));
    }
    return {
      groupId: siblings[0]?.groupId as string,
      legIdByVehicle: new Map(siblings.map((s) => [s.vehicleId, s.id])),
    };
  }

  function legRow(id: string) {
    return testDb.asyncDb.select().from(expenses).where(eq(expenses.id, id)).then(firstRow);
  }

  test('an edit that changes nothing keeps every leg id and per-leg field', async () => {
    const { groupId, legIdByVehicle } = await createDetailedSplit(['v-1', 'v-2']);
    const before = await testDb.asyncDb
      .select()
      .from(expenses)
      .where(eq(expenses.groupId, groupId));

    const result = await repo.updateSplitExpense(
      groupId,
      { splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-2'] }, totalAmount: 200 },
      USER_ID
    );

    expect(result.map((s) => s.id)).toEqual([
      legIdByVehicle.get('v-1') as string,
      legIdByVehicle.get('v-2') as string,
    ]);
    for (const old of before) {
      const after = await legRow(old.id);
      expect(after).toEqual({ ...old, updatedAt: after?.updatedAt ?? null });
    }
  });

  test('reordering vehicles keeps each leg bound to its vehicle and its data', async () => {
    const { groupId, legIdByVehicle } = await createDetailedSplit(['v-1', 'v-2', 'v-3']);
    const before = new Map(
      (await testDb.asyncDb.select().from(expenses).where(eq(expenses.groupId, groupId))).map(
        (r) => [r.vehicleId, r]
      )
    );

    const result = await repo.updateSplitExpense(
      groupId,
      {
        splitConfig: {
          method: 'absolute',
          allocations: [
            { vehicleId: 'v-3', amount: 150 },
            { vehicleId: 'v-1', amount: 100 },
            { vehicleId: 'v-2', amount: 50 },
          ],
        },
      },
      USER_ID
    );

    expect(result.map((s) => s.vehicleId)).toEqual(['v-3', 'v-1', 'v-2']);
    for (const leg of result) {
      const old = before.get(leg.vehicleId);
      expect(leg.id).toBe(legIdByVehicle.get(leg.vehicleId) as string);
      expect(leg.mileage).toBe(old?.mileage as number);
      expect(leg.location).toBe(old?.location as string);
      expect(leg.description).toBe(old?.description as string);
      expect(leg.createdAt).toEqual(CREATED_AT);
      expect(leg.splitMethod).toBe('absolute');
      expect(leg.groupTotal).toBe(300);
    }
    expect(result.map((s) => s.expenseAmount)).toEqual([150, 100, 50]);
  });

  test('adding and removing a leg touches only those legs; photos are kept', async () => {
    const { groupId, legIdByVehicle } = await createDetailedSplit(['v-1', 'v-2']);
    const keptId = legIdByVehicle.get('v-1') as string;
    const removedId = legIdByVehicle.get('v-2') as string;
    const [keptPhoto] = await insertPhotos(testDb.asyncDb, [keptId], 1);
    const [removedPhoto] = await insertPhotos(testDb.asyncDb, [removedId], 1);
    const keptBefore = await legRow(keptId);

    const result = await repo.updateSplitExpense(
      groupId,
      { splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-3'] }, totalAmount: 200 },
      USER_ID
    );

    expect(result.length).toBe(2);
    const [kept, added] = result;
    expect(kept?.id).toBe(keptId);
    expect(kept?.mileage).toBe(keptBefore?.mileage as number);
    expect(kept?.description).toBe(keptBefore?.description as string);
    expect(kept?.createdBy).toBe(USER_ID);
    expect(added?.vehicleId).toBe('v-3');
    expect(added?.id).not.toBe(removedId);
    expect(added?.createdBy, "a new leg keeps the split's author").toBe(USER_ID);
    expect(added?.category).toBe('maintenance');
    expect(added?.groupId).toBe(groupId);
    expect(await legRow(removedId)).toBeUndefined();

    const photoRows = await testDb.asyncDb.select().from(photos);
    expect(photoRows.find((p) => p.id === keptPhoto)?.entityId).toBe(keptId);
    expect(photoRows.find((p) => p.id === removedPhoto)?.entityId).toBe(keptId);
  });

  test('a failure mid-edit rolls back every leg change', async () => {
    const { groupId } = await createDetailedSplit(['v-1', 'v-2']);
    const before = await testDb.asyncDb
      .select()
      .from(expenses)
      .where(eq(expenses.groupId, groupId));

    await expect(
      repo.updateSplitExpense(
        groupId,
        { splitConfig: { method: 'even', vehicleIds: ['v-1', 'v-missing'] }, totalAmount: 300 },
        USER_ID
      )
    ).rejects.toThrow();

    const after = await testDb.asyncDb.select().from(expenses).where(eq(expenses.groupId, groupId));
    expect(after).toEqual(before);
  });
});
