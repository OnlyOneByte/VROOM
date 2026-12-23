import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';

let ctx: TestApp;
let viewer: Invitee;
let shared: string;
let other: string;
let groupId: string;
let sharedLegId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  viewer = await createInvitee(ctx, 'split-detail-viewer', 'Viewer');
  shared = await car('Shared');
  other = await car('Other');
  const invite = await post<{ id: string }>('/api/v1/shares', {
    vehicleId: shared,
    email: viewer.email,
    level: 'viewer',
  });
  expect((await viewer.request('POST', `/api/v1/shares/${invite.id}/accept`)).status).toBe(200);
  const split = await post<{ groupId: string; siblings: { id: string; vehicleId: string }[] }>(
    '/api/v1/expenses/split',
    {
      splitConfig: {
        method: 'absolute',
        allocations: [
          { vehicleId: shared, amount: 40 },
          { vehicleId: other, amount: 260 },
        ],
      },
      category: 'maintenance',
      totalAmount: 300,
      date: '2024-06-01T00:00:00.000Z',
      description: 'Two cars',
    }
  );
  groupId = split.groupId;
  sharedLegId = split.siblings.find((leg) => leg.vehicleId === shared)?.id ?? '';
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await ctx.authed('POST', path, body);
  const data = await json<DataEnvelope<T>>(res);
  expect(res.status, `${path}: ${JSON.stringify(data)}`).toBeLessThan(300);
  return data.data;
}

async function car(make: string): Promise<string> {
  return (await post<{ id: string }>('/api/v1/vehicles', { make, model: 'X', year: 2020 })).id;
}

async function viewerGet<T>(path: string): Promise<{ status: number; body: DataEnvelope<T> }> {
  const res = await viewer.request('GET', path);
  return { status: res.status, body: await json<DataEnvelope<T>>(res) };
}

function expectOnlySharedPart(row: Record<string, unknown>) {
  expect(row.vehicleId).toBe(shared);
  expect(row.expenseAmount).toBe(40);
  expect(row.groupTotal ?? null).toBeNull();
  expect(row.splitMethod ?? null).toBeNull();
  expect(JSON.stringify(row)).not.toContain(other);
}

describe('split expense details for someone a car is shared with', () => {
  test('the car’s expense list shows only the shared car’s part', async () => {
    const { status, body } = await viewerGet<Record<string, unknown>[]>(
      `/api/v1/expenses?vehicleId=${shared}`
    );
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.data).toHaveLength(1);
    expectOnlySharedPart(body.data[0] as Record<string, unknown>);
  });

  test('reading one expense shows only the shared car’s part', async () => {
    const { status, body } = await viewerGet<Record<string, unknown>>(
      `/api/v1/expenses/${sharedLegId}`
    );
    expect(status, JSON.stringify(body)).toBe(200);
    expectOnlySharedPart(body.data);
  });

  test('the split group read is not found when a car in it is not shared', async () => {
    const { status, body } = await viewerGet<Record<string, unknown>>(
      `/api/v1/expenses/split/${groupId}`
    );
    expect(status).toBe(404);
    expect(JSON.stringify(body)).not.toContain(other);
  });

  test('the owner still sees the whole split', async () => {
    const res = await ctx.authed('GET', `/api/v1/expenses/${sharedLegId}`);
    const body = await json<DataEnvelope<Record<string, unknown>>>(res);
    expect(body.data.groupTotal).toBe(300);
    expect(body.data.splitMethod).toBe('absolute');
  });
});

describe('split group read by someone every car in it is shared with', () => {
  type SplitDetail = {
    groupTotal: number;
    splitMethod: string;
    siblings: { vehicleId: string; expenseAmount: number }[];
  };

  test('shows the whole split in the owner’s currency', async () => {
    expect((await ctx.authed('PUT', '/api/v1/settings', { currencyUnit: 'JPY' })).status).toBe(200);
    await viewer.acceptShare(other, 'viewer');
    const { status, body } = await viewerGet<SplitDetail>(`/api/v1/expenses/split/${groupId}`);
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body.data.groupTotal).toBe(300);
    expect(body.data.splitMethod).toBe('absolute');
    const amounts = Object.fromEntries(
      body.data.siblings.map((leg) => [leg.vehicleId, leg.expenseAmount])
    );
    expect(amounts).toEqual({ [shared]: 40, [other]: 260 });
  });
});
