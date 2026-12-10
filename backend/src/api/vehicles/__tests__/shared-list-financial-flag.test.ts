import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { overrideOn, seedCar, shareCar } from '../../../test-helpers/members';
import {
  FINANCIAL_PERMISSIONS,
  type PackedRules,
  rulesAllow,
} from '../../../test-helpers/vehicle-rules';

let ctx: TestApp;
let viewer: Invitee;
let editor: Invitee;
const CAR = 'slf-car';

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  viewer = await createInvitee(ctx, 'slf-viewer');
  editor = await createInvitee(ctx, 'slf-editor');
  await shareCar(ctx, CAR, viewer, 'viewer');
  await shareCar(ctx, CAR, editor, 'editor');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Row = { id: string; rules?: PackedRules; sharedAccess?: Record<string, unknown> };

async function listed(member: Invitee): Promise<Row | undefined> {
  const res = await member.request('GET', '/api/v1/vehicles?include=shared');
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row[]>>(res)).data.find((v) => v.id === CAR);
}

async function single(member: Invitee): Promise<Row> {
  const res = await member.request('GET', `/api/v1/vehicles/${CAR}`);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Row>>(res)).data;
}

describe("each car carries the caller's own rules", () => {
  test('financial reads follow the per-person setting, in the list and the single view', async () => {
    expect(rulesAllow((await listed(viewer))?.rules, ...FINANCIAL_PERMISSIONS)).toBe(false);

    await overrideOn(ctx, CAR, viewer, 'vehicle.financing.read', 'allow');
    await overrideOn(ctx, CAR, viewer, 'vehicle.insurance.read', 'allow');
    expect(rulesAllow((await listed(viewer))?.rules, ...FINANCIAL_PERMISSIONS)).toBe(true);
    expect(rulesAllow((await single(viewer)).rules, ...FINANCIAL_PERMISSIONS)).toBe(true);
  });

  test('a Viewer allowed to add expenses may, and an Editor denied it may not', async () => {
    await overrideOn(ctx, CAR, viewer, 'vehicle.expense.write', 'allow');
    await overrideOn(ctx, CAR, editor, 'vehicle.expense.write', 'deny');

    expect(rulesAllow((await single(viewer)).rules, 'vehicle.expense.write')).toBe(true);
    expect(rulesAllow((await single(editor)).rules, 'vehicle.expense.write')).toBe(false);
    expect(rulesAllow((await single(editor)).rules, 'vehicle.odometer.write')).toBe(true);
  });

  test('the owner may do everything, and the old one-off flags are gone', async () => {
    const own = (await json<DataEnvelope<Row>>(await ctx.authed('GET', `/api/v1/vehicles/${CAR}`)))
      .data;
    expect(rulesAllow(own.rules, 'vehicle.expense.write', 'vehicle.share.manage')).toBe(true);
    const shared = await single(viewer);
    expect(Object.keys(shared.sharedAccess ?? {}).sort()).toEqual(['level', 'shareId', 'sharedBy']);
    expect('managesSharing' in shared).toBe(false);
  });
});
