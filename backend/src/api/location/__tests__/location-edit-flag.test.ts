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

const CAR = 'lef-car';

let ctx: TestApp;
let m: Members;

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  m = await seedMembers(ctx, CAR, 'lef');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

type Row = { id: string; canEdit?: boolean; canEditLocation?: boolean };

async function created(request: RequestFn, path: string, body: object): Promise<string> {
  const res = await request('POST', path, body);
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Row>>(res)).data.id;
}

async function listed(request: RequestFn, path: string): Promise<Map<string, Row>> {
  const rows = (await json<DataEnvelope<Row[]>>(await request('GET', path))).data;
  return new Map(rows.map((row) => [row.id, row]));
}

const AREAS = [
  {
    name: 'expenses',
    create: '/api/v1/expenses',
    list: `/api/v1/expenses?vehicleId=${CAR}`,
    body: (n: number) => ({
      vehicleId: CAR,
      category: 'maintenance',
      expenseAmount: 10 + n,
      date: '2024-02-01T00:00:00.000Z',
    }),
  },
  {
    name: 'odometer readings',
    create: `/api/v1/odometer/${CAR}`,
    list: `/api/v1/odometer/${CAR}`,
    body: (n: number) => ({ odometer: 1000 + n * 100, recordedAt: '2024-02-01T00:00:00.000Z' }),
  },
  {
    name: 'trips',
    create: '/api/v1/trips',
    list: '/api/v1/trips',
    body: (n: number) => ({
      vehicleId: CAR,
      startOdometer: 100 + n * 100,
      endOdometer: 150 + n * 100,
      purpose: 'personal',
      tripDate: `2024-03-0${n + 1}`,
    }),
  },
] as const;

describe('location edits on shared entries', () => {
  for (const area of AREAS) {
    test(`${area.name}: only the owner and the entry's author may change its location`, async () => {
      const owners = await created(ctx.authed, area.create, area.body(0));
      const editors = await created(m.editor.request, area.create, area.body(1));

      const asOwner = await listed(ctx.authed, area.list);
      expect(asOwner.get(owners)?.canEditLocation).toBe(true);
      expect(asOwner.get(editors)?.canEditLocation).toBe(true);

      const asEditor = await listed(m.editor.request, area.list);
      expect(asEditor.get(editors)?.canEditLocation).toBe(true);
      expect(asEditor.get(owners)?.canEdit).toBe(true);
      expect(asEditor.get(owners)?.canEditLocation).toBe(false);

      const asCoOwner = await listed(m.coOwner.request, area.list);
      expect(asCoOwner.get(editors)?.canEditLocation).toBe(false);
    });
  }
});
