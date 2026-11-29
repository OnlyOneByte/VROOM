import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ForbiddenError } from '../../../../../errors';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../../../test-helpers/invitee';
import { type Members, seedCar, seedMembers, shareCar } from '../../../../../test-helpers/members';
import { ASSISTANT_TOOLS } from '../tools';

const CAR = 'assist-car';
const VEHICLE_TOOLS = ['getExpenseSummary', 'getFuelStats'] as const;

let ctx: TestApp;
let m: Members;
let bookkeeper: Invitee;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'assist');
  bookkeeper = await createInvitee(ctx, 'assist-bookkeeper');
  await shareCar(ctx, CAR, bookkeeper, 'viewer');
  await ctx.sql.run(
    "INSERT INTO roles (id, scope, name, built_in) VALUES ('custom-books', 'vehicle', 'Bookkeeper', 0)"
  );
  await ctx.sql.run(
    "INSERT INTO role_permissions (role_id, permission) VALUES ('custom-books', 'vehicle.expense.read'), ('custom-books', 'vehicle.expense.write')"
  );
  await ctx.sql.run(
    "INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES ('ra-books', ?, 'custom-books', ?, ?)",
    [bookkeeper.id, CAR, ctx.user.id]
  );
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('assist-exp', ?, ?, 'maintenance', ?, 4200)",
    [CAR, ctx.user.id, Math.floor(Date.now() / 1000) - 86_400]
  );
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const ask = (tool: (typeof VEHICLE_TOOLS)[number], userId: string, vehicleId?: string) =>
  ASSISTANT_TOOLS[tool]?.run(
    { range: '30d', ...(vehicleId ? { vehicleId } : {}) },
    userId,
    Date.now()
  );

const setOverride = (userId: string, effect: 'allow' | 'deny') =>
  ctx.authed('PUT', '/api/v1/overrides', {
    userId,
    scope: 'vehicle',
    scopeId: CAR,
    permission: 'vehicle.assistant.use',
    effect,
  });

describe('assistant questions about a shared car', () => {
  test('are off for editors, viewers and custom roles until the owner allows them', async () => {
    for (const member of [m.editor, m.viewer, bookkeeper]) {
      for (const tool of VEHICLE_TOOLS) {
        await expect(ask(tool, member.id, CAR)).rejects.toBeInstanceOf(ForbiddenError);
      }
    }
  });

  test('co-owners and the owner may ask without a per-person setting', async () => {
    for (const userId of [m.coOwner.id, ctx.user.id]) {
      for (const tool of VEHICLE_TOOLS) {
        await expect(ask(tool, userId, CAR)).resolves.toBeDefined();
      }
    }
  });

  test("an owner's allow turns them on for that member only", async () => {
    expect((await setOverride(m.editor.id, 'allow')).status).toBe(200);
    expect((await setOverride(bookkeeper.id, 'allow')).status).toBe(200);

    for (const tool of VEHICLE_TOOLS) {
      await expect(ask(tool, m.editor.id, CAR)).resolves.toBeDefined();
      await expect(ask(tool, bookkeeper.id, CAR)).resolves.toBeDefined();
      await expect(ask(tool, m.viewer.id, CAR)).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  test("a per-person deny stops a co-owner's questions, in every vehicle tool", async () => {
    expect((await setOverride(m.coOwner.id, 'deny')).status).toBe(200);

    for (const tool of VEHICLE_TOOLS) {
      await expect(ask(tool, m.coOwner.id, CAR)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(ask(tool, ctx.user.id, CAR)).resolves.toBeDefined();
    }
  });

  test('someone the car is not shared with is refused, and the owner never is', async () => {
    for (const tool of VEHICLE_TOOLS) {
      await expect(ask(tool, m.stranger.id, CAR)).rejects.toThrow();
      await expect(ask(tool, m.disabled.id, CAR)).rejects.toThrow();
      await expect(ask(tool, ctx.user.id, CAR)).resolves.toBeDefined();
    }
  });

  test("without a car, a member's question covers only their own cars", async () => {
    await setOverride(m.editor.id, 'allow');
    const total = async (userId: string, vehicleId?: string) =>
      ((await ask('getExpenseSummary', userId, vehicleId)) as { totalAmount: number }).totalAmount;

    expect(await total(ctx.user.id)).toBeGreaterThan(0);
    expect(await total(m.editor.id, CAR)).toBe(await total(ctx.user.id));
    expect(await total(m.editor.id)).toBe(0);
  });
});
