import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import { expenses } from '../../../db/schema';
import { activityChecksSettled } from '../../../middleware/activity';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

const REFUSED = {
  status: 409,
  message: 'This expense was changed elsewhere. Reload it, then make your change again.',
  details: { updatedAt: null },
};

interface Outcome {
  status: number;
  message?: string;
  details?: unknown;
}

async function outcomeOf(res: Response): Promise<Outcome> {
  const body = await json<{ error?: { message: string; details?: unknown } }>(res);
  return { status: res.status, message: body.error?.message, details: body.error?.details };
}

let ctx: TestApp;
let member: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  member = await createInvitee(ctx, 'locked-legs-member', 'Member');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Method = (...args: unknown[]) => Promise<unknown>;

type PausePoint = 'before the write transaction' | 'after locating the group';

function pauseAt(point: PausePoint) {
  const repo = point === 'before the write transaction' ? repos().preferences : repos().expenses;
  const name =
    point === 'before the write transaction' ? 'writeAtScale' : 'getSplitGroupAccessInfo';
  const host = repo as unknown as Record<string, Method>;
  const original = host[name] as Method;
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  host[name] = async (...args: unknown[]) => {
    host[name] = original;
    if (point === 'after locating the group') {
      const located = await original.apply(repo, args);
      reached.resolve();
      await resume.promise;
      return located;
    }
    reached.resolve();
    await resume.promise;
    return original.apply(repo, args);
  };
  return {
    reached: reached.promise,
    resume: () => resume.resolve(),
    restore: () => {
      host[name] = original;
    },
  };
}

async function editWhile(
  send: () => Promise<Response>,
  meanwhile: () => Promise<unknown>,
  point: PausePoint = 'before the write transaction'
): Promise<Outcome> {
  const paused = pauseAt(point);
  try {
    const pending = send();
    await paused.reached;
    await meanwhile();
    paused.resume();
    return await outcomeOf(await pending);
  } finally {
    paused.restore();
  }
}

async function car(model: string): Promise<string> {
  return seedVehicle(ctx, { make: 'Locked', model, year: 2021 });
}

async function ownerSplit(vehicleIds: string[], extra: Record<string, unknown> = {}) {
  const res = await ctx.authed('POST', '/api/v1/expenses/split', {
    splitConfig: { method: 'even', vehicleIds },
    category: 'financial',
    totalAmount: 30,
    date: '2024-02-01T00:00:00.000Z',
    ...extra,
  });
  const body = await json<DataEnvelope<{ groupId: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBe(201);
  return body.data.groupId;
}

const legRows = (groupId: string) =>
  ctx.sql.all(
    'SELECT id, vehicle_id, expense_amount, source_type, source_id, updated_at FROM expenses WHERE group_id = ? ORDER BY vehicle_id, id',
    [groupId]
  );

async function financingOn(vehicleId: string): Promise<string> {
  const res = await ctx.authed('POST', `/api/v1/financing/vehicles/${vehicleId}/financing`, {
    financingType: 'loan',
    provider: 'TestBank',
    originalAmount: 20000,
    termMonths: 60,
    startDate: '2024-01-01T00:00:00.000Z',
    paymentAmount: 400,
    apr: 5,
  });
  const body = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(body)).toBeLessThan(300);
  return body.data.id;
}

async function denyMember(vehicleId: string, permission: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'vehicle', ?, ?, 'deny')",
    [`deny-${permission}-${vehicleId}`, member.id, vehicleId, permission]
  );
}

describe('a split edit authorizes the legs it locked', () => {
  async function memberSplitWithThirdCar(thirdLevel: 'editor' | 'co_owner') {
    const [a, b, third] = [await car('A'), await car('B'), await car('C')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    await member.acceptShare(third, thirdLevel);
    const groupId = await ownerSplit([a, b]);
    const moveLegToThirdCar = () =>
      ctx.sql.run('UPDATE expenses SET vehicle_id = ? WHERE group_id = ? AND vehicle_id = ?', [
        third,
        groupId,
        b,
      ]);
    const edit = () =>
      member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
        splitConfig: { method: 'even', vehicleIds: [a, b] },
        totalAmount: 40,
      });
    return { cars: { a, b, third }, groupId, moveLegToThirdCar, edit };
  }

  test('refuses locked legs the caller may not write, and writes nothing', async () => {
    const { groupId, moveLegToThirdCar, edit } = await memberSplitWithThirdCar('editor');

    let moved: Record<string, unknown>[] = [];
    const outcome = await editWhile(edit, async () => {
      await moveLegToThirdCar();
      moved = await legRows(groupId);
    });

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(moved);
  });

  test('refuses a locked leg on a car where the caller may write expenses but not financials', async () => {
    const { cars, groupId, moveLegToThirdCar, edit } = await memberSplitWithThirdCar('co_owner');
    await denyMember(cars.third, 'vehicle.financing.write');

    let moved: Record<string, unknown>[] = [];
    const outcome = await editWhile(edit, async () => {
      await moveLegToThirdCar();
      moved = await legRows(groupId);
    });

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(moved);
  });

  test('edits the locked legs when the caller may write them', async () => {
    const { cars, groupId, moveLegToThirdCar, edit } = await memberSplitWithThirdCar('co_owner');

    const outcome = await editWhile(edit, moveLegToThirdCar);

    expect(outcome.status).toBe(200);
    const rows = (await legRows(groupId)) as { vehicle_id: string }[];
    expect(rows.map((row) => row.vehicle_id).sort()).toEqual([cars.a, cars.b].sort());
  });

  test('checks the locked source against the new cars', async () => {
    const [a, b] = [await car('Financed'), await car('Plain')];
    const financingId = await financingOn(a);
    const groupId = await ownerSplit([a]);
    const edit = () =>
      ctx.authed('PUT', `/api/v1/expenses/split/${groupId}`, {
        splitConfig: { method: 'even', vehicleIds: [a, b] },
        totalAmount: 40,
      });

    let linked: Record<string, unknown>[] = [];
    const outcome = await editWhile(edit, async () => {
      await ctx.sql.run(
        "UPDATE expenses SET source_type = 'financing', source_id = ? WHERE group_id = ?",
        [financingId, groupId]
      );
      linked = await legRows(groupId);
    });

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(linked);
  });

  test('refuses a locked group managed elsewhere', async () => {
    const [a, b] = [await car('Term A'), await car('Term B')];
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });
    const edit = () =>
      ctx.authed('PUT', `/api/v1/expenses/split/${groupId}`, {
        splitConfig: { method: 'even', vehicleIds: [a, b] },
        totalAmount: 40,
      });

    let termed: Record<string, unknown>[] = [];
    const outcome = await editWhile(edit, async () => {
      await ctx.sql.run(
        "UPDATE expenses SET source_type = 'insurance_term', source_id = 'some-term' WHERE group_id = ?",
        [groupId]
      );
      termed = await legRows(groupId);
    });

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(termed);
  });

  test('a group that is gone by the locked read gives 409, one that never existed 404', async () => {
    const [a, b] = [await car('Gone A'), await car('Gone B')];
    const groupId = await ownerSplit([a, b]);
    const edit = (id: string) => () =>
      ctx.authed('PUT', `/api/v1/expenses/split/${id}`, {
        splitConfig: { method: 'even', vehicleIds: [a, b] },
        totalAmount: 40,
      });

    const outcome = await editWhile(edit(groupId), () =>
      ctx.sql.run('DELETE FROM expenses WHERE group_id = ?', [groupId])
    );

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual([]);
    expect((await edit('never-a-split-group')()).status).toBe(404);
  });

  test('a removed leg the member may not delete gives the plain 409 and writes nothing', async () => {
    const [a, b] = [await car('Keep'), await car('Drop')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });
    await ctx.sql.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES ('deny-delete', ?, 'vehicle', ?, 'vehicle.expense.delete', 'deny')",
      [member.id, b]
    );
    const before = await legRows(groupId);

    const res = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [a] },
      totalAmount: 40,
    });

    expect(await outcomeOf(res)).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(before);
  });

  test('refuses a locked leg the member may not write even when they may delete it', async () => {
    const [a, b, third] = [await car('Write A'), await car('Write B'), await car('Write C')];
    for (const vehicleId of [a, b, third]) await member.acceptShare(vehicleId, 'co_owner');
    await denyMember(third, 'vehicle.expense.write');
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });

    let moved: Record<string, unknown>[] = [];
    const outcome = await editWhile(
      () =>
        member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
          splitConfig: { method: 'even', vehicleIds: [a, b] },
          totalAmount: 40,
        }),
      async () => {
        await ctx.sql.run(
          'UPDATE expenses SET vehicle_id = ? WHERE group_id = ? AND vehicle_id = ?',
          [third, groupId, b]
        );
        moved = await legRows(groupId);
      }
    );

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(moved);
  });

  test('reads the permissions again under the locks for a car the request already loaded', async () => {
    const [a, b] = [await car('Kept A'), await car('Kept B')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });
    const [share] = (await ctx.sql.all(
      'SELECT id FROM vehicle_shares WHERE vehicle_id = ? AND shared_with_id = ?',
      [b, member.id]
    )) as { id: string }[];
    const before = await legRows(groupId);

    const outcome = await editWhile(
      () =>
        member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
          splitConfig: { method: 'even', vehicleIds: [a, b] },
          totalAmount: 40,
        }),
      async () => {
        expect((await ctx.authed('DELETE', `/api/v1/shares/${share?.id}`)).status).toBe(200);
      }
    );

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(before);
  });

  test('checks the delete permission on the exact legs the edit removes', async () => {
    const [a, b] = [await car('Twice A'), await car('Once B')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    await denyMember(a, 'vehicle.expense.delete');
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });
    const db = appContext().asyncDb;
    const [legOnA] = await db.select().from(expenses).where(eq(expenses.vehicleId, a));
    if (!legOnA) throw new Error('the split has no leg on car A');
    await db.insert(expenses).values({ ...legOnA, id: 'second-leg-on-a' });
    const before = await legRows(groupId);

    const res = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [a, b] },
      totalAmount: 40,
    });

    expect(await outcomeOf(res)).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(before);
  });

  test('a group lost right after it was located gives 409', async () => {
    const [a, b] = [await car('Lost A'), await car('Lost B')];
    const groupId = await ownerSplit([a, b]);

    const outcome = await editWhile(
      () =>
        ctx.authed('PUT', `/api/v1/expenses/split/${groupId}`, {
          splitConfig: { method: 'even', vehicleIds: [a, b] },
          totalAmount: 40,
        }),
      () => ctx.sql.run('DELETE FROM expenses WHERE group_id = ?', [groupId]),
      'after locating the group'
    );

    expect(outcome).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual([]);
  });

  test('a source unlinked before the locks is not checked and not copied', async () => {
    const [a, b] = [await car('Was financed'), await car('Never financed')];
    const financingId = await financingOn(a);
    const groupId = await ownerSplit([a], { sourceType: 'financing', sourceId: financingId });

    const outcome = await editWhile(
      () =>
        ctx.authed('PUT', `/api/v1/expenses/split/${groupId}`, {
          splitConfig: { method: 'even', vehicleIds: [a, b] },
          totalAmount: 40,
        }),
      () =>
        ctx.sql.run('UPDATE expenses SET source_type = NULL, source_id = NULL WHERE group_id = ?', [
          groupId,
        ]),
      'before the write transaction'
    );

    expect(outcome.status).toBe(200);
    const rows = (await legRows(groupId)) as { vehicle_id: string; source_type: unknown }[];
    expect(rows.map((row) => [row.vehicle_id, row.source_type])).toEqual(
      [a, b].sort().map((vehicleId) => [vehicleId, null])
    );
  });

  test('a caller who cannot see the stored cars gets the 404 before any locked read', async () => {
    const [a, b, viewed] = [await car('Hidden A'), await car('Hidden B'), await car('Viewed')];
    await member.acceptShare(viewed, 'viewer');
    const groupId = await ownerSplit([a, b]);
    const before = await legRows(groupId);

    const res = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [viewed] },
      totalAmount: 40,
    });

    expect(await outcomeOf(res)).toEqual({
      status: 404,
      message: 'Vehicle not found',
      details: undefined,
    });
    expect(await legRows(groupId)).toEqual(before);
  });

  test('moving the split onto the caller own car is refused at the locked read', async () => {
    const [a, b] = [await car('Theirs A'), await car('Theirs B')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    const created = await member.request('POST', '/api/v1/vehicles', {
      make: 'Mine',
      model: 'Own',
      year: 2022,
    });
    const own = (await json<DataEnvelope<{ id: string }>>(created)).data.id;
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });
    const before = await legRows(groupId);
    const edit = (vehicleIds: string[]) =>
      member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
        splitConfig: { method: 'even', vehicleIds },
        totalAmount: 40,
      });

    expect(await outcomeOf(await edit([own]))).toEqual(REFUSED);
    expect((await outcomeOf(await edit([a, own]))).status).toBe(400);
    expect(await legRows(groupId)).toEqual(before);
  });

  test('edits only the group the request located when another owner has a group with that id', async () => {
    const [a, b] = [await car('Other A'), await car('Other B')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    const created = await member.request('POST', '/api/v1/vehicles', {
      make: 'Mine',
      model: 'Same id',
      year: 2022,
    });
    const own = (await json<DataEnvelope<{ id: string }>>(created)).data.id;
    const memberSplit = await member.request('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [own] },
      category: 'maintenance',
      totalAmount: 30,
      date: '2024-02-01T00:00:00.000Z',
    });
    expect(memberSplit.status).toBe(201);
    const groupId = (await json<DataEnvelope<{ groupId: string }>>(memberSplit)).data.groupId;
    const ownerGroup = await ownerSplit([a, b], { category: 'maintenance' });
    await ctx.sql.run('UPDATE expenses SET group_id = ? WHERE group_id = ?', [groupId, ownerGroup]);
    const before = await legRows(groupId);

    const res = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [a, b] },
      totalAmount: 40,
    });

    expect(await outcomeOf(res)).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(before);
  });

  test('a refusal in an account with no settings row writes no settings row', async () => {
    const [financed, plain] = [await car('Row financed'), await car('Row plain')];
    await member.acceptShare(financed, 'co_owner');
    await member.acceptShare(plain, 'co_owner');
    const financingId = await financingOn(financed);
    const groupId = await ownerSplit([financed], {
      sourceType: 'financing',
      sourceId: financingId,
    });
    const settingsRows = () =>
      ctx.sql.all('SELECT user_id FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    await activityChecksSettled();
    expect(await settingsRows()).toHaveLength(1);
    await ctx.sql.run('DELETE FROM user_preferences WHERE user_id = ?', [ctx.user.id]);
    const before = await legRows(groupId);

    const res = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [plain] },
      totalAmount: 40,
    });

    expect(await outcomeOf(res)).toEqual(REFUSED);
    expect(await legRows(groupId)).toEqual(before);
    expect(await settingsRows()).toEqual([]);

    const allowed = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
      splitConfig: { method: 'even', vehicleIds: [financed] },
      totalAmount: 40,
    });
    expect(allowed.status).toBe(200);
    expect(await settingsRows()).toHaveLength(1);
  });

  test('the response hides what the permissions read under the locks hide', async () => {
    const [a, b] = [await car('Shown A'), await car('Shown B')];
    await member.acceptShare(a, 'co_owner');
    await member.acceptShare(b, 'co_owner');
    const groupId = await ownerSplit([a, b], { category: 'maintenance' });
    await ctx.sql.run(
      'UPDATE expenses SET lat_e6 = 52520000, lng_e6 = 13405000 WHERE group_id = ?',
      [groupId]
    );
    for (const vehicleId of [a, b]) {
      await ctx.sql.run(
        "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, ?, 'vehicle', ?, 'vehicle.location.read', 'allow')",
        [`allow-location-${vehicleId}`, member.id, vehicleId]
      );
    }

    type EditedSplit = DataEnvelope<{
      siblings: { vehicleId: string; latE6: number | null; canDelete: boolean }[];
    }>;
    let edited: EditedSplit | undefined;
    const outcome = await editWhile(
      async () => {
        const res = await member.request('PUT', `/api/v1/expenses/split/${groupId}`, {
          splitConfig: { method: 'even', vehicleIds: [a, b] },
          totalAmount: 40,
        });
        edited = (await res.clone().json()) as EditedSplit;
        return res;
      },
      async () => {
        await ctx.sql.run('DELETE FROM permission_overrides WHERE id = ?', [`allow-location-${a}`]);
        await denyMember(a, 'vehicle.expense.delete');
      }
    );

    expect(outcome.status).toBe(200);
    const byCar = new Map(
      edited?.data.siblings.map((leg) => [leg.vehicleId, [leg.latE6, leg.canDelete]])
    );
    expect(Object.fromEntries(byCar)).toEqual({ [a]: [null, false], [b]: [52520000, false] });
  });
});
