import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface VehicleRow {
  id: string;
  archivedAt: string | null;
  soldAt: string | null;
  salePrice: number | null;
  archiveNote: string | null;
}

const FUEL = {
  category: 'fuel',
  expenseAmount: 40,
  volume: 10,
  mileage: 30000,
  fuelType: 'Regular',
  date: '2024-06-01T00:00:00.000Z',
};

async function listIds(request: RequestFn, query = ''): Promise<string[]> {
  const body = await json<DataEnvelope<VehicleRow[]>>(
    await request('GET', `/api/v1/vehicles${query}`)
  );
  return body.data.map((v) => v.id);
}

async function markSold(vehicleId: string, body: Record<string, unknown>): Promise<VehicleRow> {
  const res = await ctx.authed('PUT', `/api/v1/vehicles/${vehicleId}/archive`, body);
  const parsed = await json<DataEnvelope<VehicleRow>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(200);
  return parsed.data;
}

describe('archiving a car', () => {
  test('marking a car sold stores the sale and hides it from the default list', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2015 });
    const sold = await markSold(vehicleId, {
      soldAt: '2024-09-01',
      salePrice: 4500.5,
      note: 'Sold to a neighbour',
    });
    expect(sold.archivedAt).not.toBeNull();
    expect(sold.soldAt?.startsWith('2024-09-01')).toBe(true);
    expect(sold.salePrice).toBe(4500.5);
    expect(sold.archiveNote).toBe('Sold to a neighbour');

    expect(await listIds(ctx.authed)).not.toContain(vehicleId);
    expect(await listIds(ctx.authed, '?archived=include')).toContain(vehicleId);
    expect((await ctx.authed('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(200);
  });

  test('archiving without selling keeps no sale, and a price needs a sale date', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Scrap', model: 'Car', year: 2005 });
    const priced = await ctx.authed('PUT', `/api/v1/vehicles/${vehicleId}/archive`, {
      salePrice: 100,
    });
    expect(priced.status).toBe(400);
    const archived = await markSold(vehicleId, {});
    expect(archived.archivedAt).not.toBeNull();
    expect(archived.soldAt).toBeNull();
    expect(archived.salePrice).toBeNull();
  });

  test('a claim on an archived car is refused even when the policy covers a live car', async () => {
    const live = await seedVehicle(ctx, { make: 'Live', model: 'Car', year: 2021 });
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2012 });
    const policy = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme',
      terms: [
        {
          startDate: '2024-01-01',
          endDate: '2024-12-31',
          vehicleCoverage: { vehicleIds: [live, sold] },
        },
      ],
    });
    const { data } = await json<DataEnvelope<{ id: string }>>(policy);
    expect(policy.status).toBe(201);
    await markSold(sold, { soldAt: '2024-09-01' });

    const claim = (vehicleId: string) =>
      ctx.authed('POST', `/api/v1/insurance/${data.id}/claims`, {
        claimDate: '2024-05-01',
        claimType: 'collision',
        vehicleId,
      });
    expect((await claim(sold)).status).toBe(400);
    expect((await claim(live)).status).toBe(201);
  });

  test('a term that covers an archived car is refused for edits and keeps its premiums', async () => {
    const live = await seedVehicle(ctx, { make: 'Live', model: 'Car', year: 2021 });
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2012 });
    const created = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme',
      terms: [
        {
          startDate: '2024-01-01',
          endDate: '2024-12-31',
          totalCost: 1200,
          vehicleCoverage: { vehicleIds: [live, sold] },
        },
      ],
    });
    const { data } = await json<DataEnvelope<{ id: string; terms: { id: string }[] }>>(created);
    expect(created.status).toBe(201);
    const termId = data.terms[0]?.id;
    await markSold(sold, { soldAt: '2024-09-01' });
    const premiums = () =>
      ctx.sql.all('SELECT vehicle_id, expense_amount FROM expenses ORDER BY vehicle_id');
    const before = await premiums();

    const path = `/api/v1/insurance/${data.id}/terms/${termId}`;
    for (const body of [
      { totalCost: 1800, vehicleCoverage: { vehicleIds: [live, sold] } },
      { totalCost: 1800 },
    ]) {
      const res = await ctx.authed('PUT', path, body);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('This car is archived');
    }
    expect(await premiums()).toEqual(before);
  });

  test('unarchiving a car that is not archived is refused', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Active', model: 'Car', year: 2020 });
    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}/archive`)).status).toBe(409);
  });

  test('a CSV row that names an archived car says so, and never lands on a same-named live car', async () => {
    const sold = await seedVehicle(ctx, {
      make: 'Honda',
      model: 'Civic',
      year: 2018,
      nickname: 'Old Civic',
    });
    await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2018 });
    await markSold(sold, { soldAt: '2024-09-01' });

    const csv = [
      'date,vehicle,category,amount',
      '2024-06-01T00:00:00.000Z,Old Civic,misc,52.40',
      '2024-06-02T00:00:00.000Z,2018 Honda Civic,misc,40.00',
    ].join('\n');
    type Plan = { readyCount: number; rows: { status: string; message?: string }[] };
    const res = await ctx.authed('POST', '/api/v1/expenses/import', { csv, dryRun: true });
    const plan = await json<DataEnvelope<Plan>>(res);
    expect(res.status, JSON.stringify(plan)).toBe(200);
    expect(plan.data.readyCount).toBe(0);
    expect(plan.data.rows[0]?.message).toContain('This car is archived');
    expect(plan.data.rows[1]?.status).toBe('error');
  });

  test('importing or insuring an archived car is refused', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Honda',
      model: 'Civic',
      year: 2018,
      nickname: 'Old Civic',
    });
    await markSold(vehicleId, { soldAt: '2024-09-01' });

    const csv = 'date,vehicle,category,amount\n2024-06-01T00:00:00.000Z,Old Civic,fuel,52.40';
    const imported = await ctx.authed('POST', '/api/v1/expenses/import', { csv });
    const importBody = await json<DataEnvelope<{ imported?: number }>>(imported);
    expect(importBody.data?.imported ?? 0).toBe(0);

    const insured = await ctx.authed('POST', '/api/v1/insurance', {
      company: 'Acme',
      terms: [
        {
          startDate: '2024-01-01',
          endDate: '2024-12-31',
          totalCost: 600,
          vehicleCoverage: { vehicleIds: [vehicleId] },
        },
      ],
    });
    expect(insured.status).toBe(400);
    const rows = (await ctx.sql.get('SELECT COUNT(*) AS n FROM expenses WHERE vehicle_id = ?', [
      vehicleId,
    ])) as { n: number };
    expect(rows.n).toBe(0);
  });

  test('an archived car is read-only until it is unarchived', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Frozen', model: 'Car', year: 2015 });
    await markSold(vehicleId, { soldAt: '2024-09-01' });

    const write = await ctx.authed('POST', '/api/v1/expenses', { ...FUEL, vehicleId });
    expect([403, 404]).toContain(write.status);
    const edit = await ctx.authed('PUT', `/api/v1/vehicles/${vehicleId}`, { nickname: 'x' });
    expect([403, 404]).toContain(edit.status);

    const restore = await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}/archive`);
    const restored = await json<DataEnvelope<VehicleRow>>(restore);
    expect(restore.status, JSON.stringify(restored)).toBe(200);
    expect(restored.data.archivedAt).toBeNull();
    expect(restored.data.soldAt?.startsWith('2024-09-01')).toBe(true);
    expect(await listIds(ctx.authed)).toContain(vehicleId);
    expect((await ctx.authed('POST', '/api/v1/expenses', { ...FUEL, vehicleId })).status).toBe(201);
  });

  test('the sale price counts as resale value in the car total cost', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Resale',
      model: 'Car',
      year: 2015,
      extra: { purchasePrice: 10000, purchaseDate: '2023-01-01' },
    });
    await ctx.authed('POST', '/api/v1/expenses', { ...FUEL, vehicleId });
    await markSold(vehicleId, { soldAt: '2024-01-01', salePrice: 6000 });

    const res = await ctx.authed('GET', `/api/v1/analytics/vehicle-tco?vehicleId=${vehicleId}`);
    const body =
      await json<DataEnvelope<{ totalCost: number; salePrice: number; ownershipMonths: number }>>(
        res
      );
    expect(res.status, JSON.stringify(body)).toBe(200);
    expect(body.data.salePrice).toBe(6000);
    expect(body.data.totalCost).toBe(10000 - 6000 + 40);
    expect(body.data.ownershipMonths).toBe(12);

    await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}/archive`);
    const after = await json<DataEnvelope<{ totalCost: number; salePrice: number | null }>>(
      await ctx.authed('GET', `/api/v1/analytics/vehicle-tco?vehicleId=${vehicleId}`)
    );
    expect(after.data.salePrice).toBeNull();
    expect(after.data.totalCost).toBe(10000 + 40);
  });

  test('a sale price only offsets a purchase price the total counts', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Unpriced', model: 'Car', year: 2015 });
    await ctx.authed('POST', '/api/v1/expenses', { ...FUEL, vehicleId });
    await markSold(vehicleId, { soldAt: '2024-09-01', salePrice: 5000 });

    const body = await json<DataEnvelope<{ totalCost: number; salePrice: number }>>(
      await ctx.authed('GET', `/api/v1/analytics/vehicle-tco?vehicleId=${vehicleId}`)
    );
    expect(body.data.salePrice).toBe(5000);
    expect(body.data.totalCost).toBe(40);
  });

  test('an archived car with no sale date stops its ownership at the archive date', async () => {
    const vehicleId = await seedVehicle(ctx, {
      make: 'Retired',
      model: 'Car',
      year: 2015,
      extra: { purchasePrice: 10000, purchaseDate: '2023-01-01' },
    });
    setSystemTime(new Date('2024-01-01T12:00:00Z'));
    try {
      await markSold(vehicleId, {});
    } finally {
      setSystemTime();
    }
    const body = await json<DataEnvelope<{ ownershipMonths: number }>>(
      await ctx.authed('GET', `/api/v1/analytics/vehicle-tco?vehicleId=${vehicleId}`)
    );
    expect(body.data.ownershipMonths).toBe(12);
  });

  test('insurance analytics leave out an archived car unless it is asked for', async () => {
    const live = await seedVehicle(ctx, { make: 'Live', model: 'Car', year: 2021 });
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2012 });
    const gone = await seedVehicle(ctx, { make: 'Gone', model: 'Car', year: 2010 });
    const day = (offset: number) =>
      new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    for (const [vehicleId, totalCost] of [
      [live, 1200],
      [sold, 2400],
      [gone, 600],
    ] as const) {
      const policy = await ctx.authed('POST', '/api/v1/insurance', {
        company: `Acme ${totalCost}`,
        terms: [
          {
            startDate: day(-200),
            endDate: day(200),
            totalCost,
            vehicleCoverage: { vehicleIds: [vehicleId] },
          },
        ],
      });
      expect(policy.status).toBe(201);
    }
    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${gone}`)).status).toBe(200);
    await markSold(sold, { soldAt: day(-10) });

    type Insurance = {
      summary: { activePoliciesCount: number };
      vehicleDetails: { vehicleId: string }[];
    };
    const read = async (query = '') =>
      (
        await json<DataEnvelope<Insurance>>(
          await ctx.authed('GET', `/api/v1/analytics/insurance${query}`)
        )
      ).data;
    const all = await read();
    expect(all.vehicleDetails.map((d) => d.vehicleId)).toEqual([live]);
    expect(all.summary.activePoliciesCount).toBe(2);
    const picked = await read(`?vehicleIds=${sold}`);
    expect(picked.vehicleDetails.map((d) => d.vehicleId)).toEqual([sold]);
  });
});

describe('archiving a shared car', () => {
  let asB: RequestFn;
  let vehicleId: string;

  beforeEach(async () => {
    const b = await createInvitee(ctx, 'archive-invitee', 'Invitee B');
    asB = b.request;
    vehicleId = await seedVehicle(ctx, { make: 'Shared', model: 'Car', year: 2019 });
    const share = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: b.email,
      level: 'editor',
    });
    const { data } = await json<DataEnvelope<{ id: string }>>(share);
    expect((await asB('POST', `/api/v1/shares/${data.id}/accept`)).status).toBe(200);
  });

  test('a member without financials sees no private archive details', async () => {
    const c = await createInvitee(ctx, 'archive-viewer', 'Viewer C');
    const share = await ctx.authed('POST', '/api/v1/shares', {
      vehicleId,
      email: c.email,
      level: 'viewer',
    });
    const { data } = await json<DataEnvelope<{ id: string }>>(share);
    expect((await c.request('POST', `/api/v1/shares/${data.id}/accept`)).status).toBe(200);
    await markSold(vehicleId, { soldAt: '2024-09-01', salePrice: 4000, note: 'Private note' });

    const one = await json<DataEnvelope<VehicleRow>>(
      await c.request('GET', `/api/v1/vehicles/${vehicleId}`)
    );
    const listed = await json<DataEnvelope<VehicleRow[]>>(
      await c.request('GET', '/api/v1/vehicles?include=shared&archived=include')
    );
    for (const row of [one.data, listed.data.find((v) => v.id === vehicleId)]) {
      expect(row?.archivedAt).not.toBeNull();
      expect(row?.salePrice).toBeNull();
      expect(row?.archiveNote).toBeNull();
    }
    const owner = await json<DataEnvelope<VehicleRow>>(
      await ctx.authed('GET', `/api/v1/vehicles/${vehicleId}`)
    );
    expect(owner.data.archiveNote).toBe('Private note');
  });

  test('an editor invite to an archived car says the car is archived; a viewer invite works', async () => {
    await markSold(vehicleId, {});
    const invite = (email: string, level: string) =>
      ctx.authed('POST', '/api/v1/shares', { vehicleId, email, level });
    const editor = await invite('archived-editor@example.com', 'editor');
    expect(editor.status).toBe(400);
    expect(await editor.text()).toContain('This car is archived');
    expect((await invite('archived-viewer@example.com', 'viewer')).status).toBe(201);
  });

  test('only the owner can archive', async () => {
    const res = await asB('PUT', `/api/v1/vehicles/${vehicleId}/archive`, {});
    expect([403, 404]).toContain(res.status);
  });

  test('an editor keeps reading the archived car but can no longer write to it', async () => {
    await markSold(vehicleId, {});
    expect((await asB('GET', `/api/v1/vehicles/${vehicleId}`)).status).toBe(200);
    expect(await listIds(asB, '?include=shared')).not.toContain(vehicleId);
    expect(await listIds(asB, '?include=shared&archived=include')).toContain(vehicleId);
    const write = await asB('POST', '/api/v1/expenses', { ...FUEL, vehicleId });
    expect([403, 404]).toContain(write.status);
  });
});

describe('reminders on an archived car', () => {
  async function seedOverdueReminder(id: string, carId: string): Promise<void> {
    await ctx.sql.run(
      `INSERT INTO reminders
         (id, user_id, name, type, action_mode, frequency, trigger_mode, start_date, next_due_date, is_active)
       VALUES (?, ?, 'Monthly', 'notification', 'automatic', 'monthly', 'time', 1577836800, 1577836800, TRUE)`,
      [id, ctx.user.id]
    );
    await ctx.sql.run('INSERT INTO reminder_vehicles (reminder_id, vehicle_id) VALUES (?, ?)', [
      id,
      carId,
    ]);
  }

  const notificationsFor = async (id: string) =>
    (
      (await ctx.sql.get('SELECT COUNT(*) AS n FROM reminder_notifications WHERE reminder_id = ?', [
        id,
      ])) as { n: number }
    ).n;

  test('do not fire while archived, and do not catch up after unarchiving', async () => {
    const vehicleId = await seedVehicle(ctx, { make: 'Paused', model: 'Car', year: 2016 });
    await seedOverdueReminder('paused1', vehicleId);
    await markSold(vehicleId, {});

    expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
    expect(await notificationsFor('paused1')).toBe(0);

    expect((await ctx.authed('DELETE', `/api/v1/vehicles/${vehicleId}/archive`)).status).toBe(200);
    const next = (await ctx.sql.get('SELECT next_due_date AS due FROM reminders WHERE id = ?', [
      'paused1',
    ])) as { due: number };
    expect(next.due * 1000).toBeGreaterThan(Date.now());

    expect((await ctx.authed('POST', '/api/v1/reminders/trigger')).status).toBe(200);
    expect(await notificationsFor('paused1')).toBe(0);
  });

  test('the owner can still delete a reminder and a split that touch an archived car', async () => {
    const live = await seedVehicle(ctx, { make: 'Live', model: 'Car', year: 2021 });
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2012 });
    const reminder = await ctx.authed('POST', '/api/v1/reminders', {
      name: 'Shared wash',
      type: 'expense',
      frequency: 'monthly',
      startDate: '2024-01-15T00:00:00.000Z',
      vehicleIds: [live, sold],
      expenseCategory: 'misc',
      expenseAmount: 20,
      expenseSplitConfig: { method: 'even', vehicleIds: [live, sold] },
    });
    const reminderBody = await json<DataEnvelope<{ reminder: { id: string } }>>(reminder);
    expect(reminder.status, JSON.stringify(reminderBody)).toBe(201);
    const split = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [live, sold] },
      category: 'maintenance',
      date: '2024-02-01',
      totalAmount: 50,
    });
    const splitBody = await json<DataEnvelope<{ groupId: string }>>(split);
    expect(split.status, JSON.stringify(splitBody)).toBe(201);
    await markSold(sold, { soldAt: '2024-09-01' });

    const removeReminder = await ctx.authed(
      'DELETE',
      `/api/v1/reminders/${reminderBody.data.reminder.id}`
    );
    expect(removeReminder.status, await removeReminder.text()).toBe(200);
    const removeSplit = await ctx.authed(
      'DELETE',
      `/api/v1/expenses/split/${splitBody.data.groupId}`
    );
    expect(removeSplit.status, await removeSplit.text()).toBe(200);
  });
});

describe('deleting on an archived car someone else owns', () => {
  test('a member still cannot delete a split that touches it', async () => {
    const b = await createInvitee(ctx, 'archive-member-delete', 'Member D');
    const live = await seedVehicle(ctx, { make: 'Live', model: 'Car', year: 2021 });
    const sold = await seedVehicle(ctx, { make: 'Sold', model: 'Car', year: 2012 });
    for (const vehicleId of [live, sold]) {
      const share = await ctx.authed('POST', '/api/v1/shares', {
        vehicleId,
        email: b.email,
        level: 'editor',
      });
      const { data } = await json<DataEnvelope<{ id: string }>>(share);
      expect((await b.request('POST', `/api/v1/shares/${data.id}/accept`)).status).toBe(200);
    }
    const split = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [live, sold] },
      category: 'maintenance',
      date: '2024-02-01',
      totalAmount: 50,
    });
    const splitBody = await json<DataEnvelope<{ groupId: string }>>(split);
    await markSold(sold, { soldAt: '2024-09-01' });

    const res = await b.request('DELETE', `/api/v1/expenses/split/${splitBody.data.groupId}`);
    expect([403, 404]).toContain(res.status);
  });
});
