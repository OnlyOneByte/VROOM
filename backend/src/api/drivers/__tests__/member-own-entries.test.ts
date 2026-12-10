import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { type Members, seedCar, seedMembers } from '../../../test-helpers/members';

const CAR = 'moe-car';

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'moe');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Row = { id: string; canDelete?: boolean } & Record<string, unknown>;

const hidesAuthors = (rows: Row[]) =>
  rows.every((r) => !('userId' in r || 'createdBy' in r || 'ownEntry' in r));

const addExpense = async (request: RequestFn, amount: number) => {
  const res = await request('POST', '/api/v1/expenses', {
    vehicleId: CAR,
    category: 'maintenance',
    expenseAmount: amount,
    date: '2024-02-01T00:00:00.000Z',
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Row>>(res)).data;
};

const addReading = async (request: RequestFn, odometer: number) => {
  const res = await request('POST', `/api/v1/odometer/${CAR}`, {
    odometer,
    recordedAt: '2024-02-01T00:00:00.000Z',
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Row>>(res)).data;
};

describe("a member's view of entries on a shared car", () => {
  test("flags the expenses the member may remove, without anyone's ids", async () => {
    const owners = await addExpense(ctx.authed, 40);
    const mine = await addExpense(m.editor.request, 25);
    expect(mine.canDelete).toBe(true);
    expect(hidesAuthors([mine])).toBe(true);

    const res = await m.editor.request('GET', `/api/v1/expenses?vehicleId=${CAR}`);
    const rows = (await json<DataEnvelope<Row[]>>(res)).data;
    expect(rows.find((r) => r.id === mine.id)?.canDelete).toBe(true);
    expect(rows.find((r) => r.id === owners.id)?.canDelete).toBe(false);
    expect(hidesAuthors(rows)).toBe(true);
  });

  test("flags the odometer readings the member may remove, without anyone's ids", async () => {
    const owners = await addReading(ctx.authed, 1000);
    const mine = await addReading(m.editor.request, 1200);
    expect(mine.canDelete).toBe(true);
    expect(hidesAuthors([mine])).toBe(true);

    const res = await m.editor.request('GET', `/api/v1/odometer/${CAR}`);
    const rows = (await json<DataEnvelope<Row[]>>(res)).data;
    expect(rows.find((r) => r.id === mine.id)?.canDelete).toBe(true);
    expect(rows.find((r) => r.id === owners.id)?.canDelete).toBe(false);
    expect(hidesAuthors(rows)).toBe(true);
  });
});
