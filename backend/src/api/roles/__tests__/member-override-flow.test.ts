import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers } from '../../../test-helpers/members';
import { type PackedRules, rulesAllow } from '../../../test-helpers/vehicle-rules';

const CAR = 'flow-car';

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'flow');
  trips = 0;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

let trips = 0;
const logTrip = (request: Members['editor']['request']) => {
  trips += 1;
  return request('POST', '/api/v1/trips', {
    vehicleId: CAR,
    startOdometer: trips * 200,
    endOdometer: trips * 200 + 120,
    purpose: 'business',
    tripDate: `2026-05-0${trips}T00:00:00.000Z`,
  });
};

async function writesTrips(): Promise<boolean> {
  const res = await m.editor.request('GET', `/api/v1/vehicles/${CAR}`);
  const body = await json<DataEnvelope<{ rules: PackedRules }>>(res);
  return rulesAllow(body.data.rules, 'vehicle.trip.write');
}

type Person = { userId: string; overrides: { permission: string; effect: string }[] };

describe("the owner's per-person settings, end to end through the API", () => {
  test('a deny refuses the action, the member view stops offering it, and Default restores it', async () => {
    expect((await logTrip(m.editor.request)).status).toBe(201);
    expect(await writesTrips()).toBe(true);

    const target = { userId: m.editor.id, scope: 'vehicle', scopeId: CAR };
    const denied = await ctx.authed('PUT', '/api/v1/overrides', {
      ...target,
      permission: 'vehicle.trip.write',
      effect: 'deny',
    });
    expect(denied.status).toBe(200);

    expect((await logTrip(m.editor.request)).status).toBe(403);
    expect(await writesTrips()).toBe(false);
    const people = await json<DataEnvelope<Person[]>>(
      await ctx.authed('GET', `/api/v1/vehicles/${CAR}/people`)
    );
    expect(people.data.find((p) => p.userId === m.editor.id)?.overrides).toEqual([
      { permission: 'vehicle.trip.write', effect: 'deny' },
    ]);

    const query = new URLSearchParams({ ...target, permission: 'vehicle.trip.write' });
    expect((await ctx.authed('DELETE', `/api/v1/overrides?${query}`)).status).toBe(200);
    expect((await logTrip(m.editor.request)).status).toBe(201);
    expect(await writesTrips()).toBe(true);
  });

  test('a member cannot change their own settings on the car', async () => {
    const res = await m.editor.request('PUT', '/api/v1/overrides', {
      userId: m.editor.id,
      scope: 'vehicle',
      scopeId: CAR,
      permission: 'vehicle.financing.read',
      effect: 'allow',
    });

    expect(res.status).toBe(403);
  });
});
