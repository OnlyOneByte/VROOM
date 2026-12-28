import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

const CHANGED_ELSEWHERE =
  'This expense was changed elsewhere. Reload it, then make your change again.';

let ctx: TestApp;
let member: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  member = await createInvitee(ctx, 'locked-legs-member', 'Member');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Method = (...args: unknown[]) => Promise<unknown>;

function pauseBeforeWriteTransaction() {
  const host = repos().preferences as unknown as Record<string, Method>;
  const original = host.writeAtScale as Method;
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  host.writeAtScale = async (...args: unknown[]) => {
    host.writeAtScale = original;
    reached.resolve();
    await resume.promise;
    return original.apply(repos().preferences, args);
  };
  return {
    reached: reached.promise,
    resume: () => resume.resolve(),
    restore: () => {
      host.writeAtScale = original;
    },
  };
}

async function editWhile(
  send: () => Promise<Response>,
  meanwhile: () => Promise<unknown>
): Promise<{ status: number; message?: string }> {
  const paused = pauseBeforeWriteTransaction();
  try {
    const pending = send();
    await paused.reached;
    await meanwhile();
    paused.resume();
    const res = await pending;
    const body = await json<{ error?: { message: string } }>(res);
    return { status: res.status, message: body.error?.message };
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

    expect(outcome).toEqual({ status: 409, message: CHANGED_ELSEWHERE });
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

    expect(outcome).toEqual({ status: 409, message: CHANGED_ELSEWHERE });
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

    expect(outcome).toEqual({ status: 409, message: CHANGED_ELSEWHERE });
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

    expect(outcome).toEqual({ status: 409, message: CHANGED_ELSEWHERE });
    expect(await legRows(groupId)).toEqual([]);
    expect((await edit('never-a-split-group')()).status).toBe(404);
  });

  test('a removed leg the member may not delete still gives 403 and writes nothing', async () => {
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

    expect(res.status).toBe(403);
    expect(await legRows(groupId)).toEqual(before);
  });
});
