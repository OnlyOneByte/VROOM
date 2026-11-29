import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ForbiddenError } from '../../../../../errors';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers } from '../../../../../test-helpers/members';
import { ASSISTANT_TOOLS } from '../tools';

const CAR = 'assist-car';
const VEHICLE_TOOLS = ['getExpenseSummary', 'getFuelStats'] as const;

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'assist');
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

describe('assistant questions about a shared car', () => {
  test('every member who can see its expenses may ask, as before', async () => {
    for (const member of [m.coOwner, m.editor, m.viewer]) {
      for (const tool of VEHICLE_TOOLS) {
        await expect(ask(tool, member.id, CAR)).resolves.toBeDefined();
      }
    }
  });

  test("a per-person deny stops one member's questions, in every vehicle tool", async () => {
    const denied = await ctx.authed('PUT', '/api/v1/overrides', {
      userId: m.editor.id,
      scope: 'vehicle',
      scopeId: CAR,
      permission: 'vehicle.assistant.use',
      effect: 'deny',
    });
    expect(denied.status).toBe(200);

    for (const tool of VEHICLE_TOOLS) {
      await expect(ask(tool, m.editor.id, CAR)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(ask(tool, m.viewer.id, CAR)).resolves.toBeDefined();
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
    const total = async (userId: string, vehicleId?: string) =>
      ((await ask('getExpenseSummary', userId, vehicleId)) as { totalAmount: number }).totalAmount;

    expect(await total(ctx.user.id)).toBeGreaterThan(0);
    expect(await total(m.editor.id, CAR)).toBe(await total(ctx.user.id));
    expect(await total(m.editor.id)).toBe(0);
  });
});
