import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  type PaginatedEnvelope,
  type RequestFn,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import {
  type Members,
  memberDriverId,
  overrideOn,
  seedCar,
  seedMembers,
} from '../../../test-helpers/members';
import { traceRequest } from '../../../test-helpers/query-trace';

let ctx: TestApp;
let m: Members;
const CAR = 'dr-car';
const OTHER = 'dr-other';
const drivers = `/api/v1/vehicles/${CAR}/drivers`;
const sharing = `/api/v1/vehicles/${CAR}/car-share`;

interface Driver {
  id: string;
  userId?: string;
  guest: boolean;
  name: string;
  color: string | null;
  archived: boolean;
}

beforeEach(async () => {
  ctx = await createTestApp();
  await seedCar(ctx, CAR);
  await seedCar(ctx, OTHER);
  m = await seedMembers(ctx, CAR, 'dr');
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const status = (request: RequestFn, method: string, path: string, body?: unknown) =>
  request(method, path, body).then((res) => res.status);

async function listDrivers(request: RequestFn = ctx.authed): Promise<Driver[]> {
  const res = await request('GET', drivers);
  expect(res.status).toBe(200);
  return (await json<DataEnvelope<Driver[]>>(res)).data;
}

async function driverOf(list: Driver[], userId: string, car = CAR): Promise<Driver | undefined> {
  const id = await memberDriverId(ctx, car, userId);
  return list.find((d) => d.id === id);
}

const trip = (extra: Record<string, unknown> = {}) => ({
  vehicleId: CAR,
  startOdometer: 150,
  endOdometer: 150,
  purpose: 'personal',
  tripDate: '2024-03-01',
  ...extra,
});

describe('turning car sharing on and managing drivers', () => {
  test('only managers turn it on, and it creates a driver for the owner and each member', async () => {
    expect(await status(ctx.authed, 'GET', drivers)).toBe(404);
    expect(await status(m.editor.request, 'PUT', sharing, { enabled: true })).toBe(403);
    expect(await status(m.viewer.request, 'PUT', sharing, { enabled: true })).toBe(403);
    expect(await status(m.stranger.request, 'PUT', sharing, { enabled: true })).toBe(404);
    expect(await status(m.coOwner.request, 'PUT', sharing, { enabled: true })).toBe(200);

    const list = await listDrivers();
    for (const userId of [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id]) {
      expect((await driverOf(list, userId))?.archived).toBe(false);
    }
    expect(await status(m.editor.request, 'GET', drivers)).toBe(200);
    expect(await status(m.viewer.request, 'GET', drivers)).toBe(403);
  });

  test('each member gets driver rows that mark guests and name only their own account', async () => {
    const turnedOn = await m.coOwner.request('PUT', sharing, { enabled: true });
    const shared = (await json<DataEnvelope<{ drivers: Driver[] }>>(turnedOn)).data.drivers;
    await m.coOwner.request('POST', drivers, { name: 'Riley' });
    const accounts = [ctx.user.id, m.coOwner.id, m.editor.id, m.viewer.id];
    const callers = [
      { me: m.coOwner.id, rows: shared },
      { me: m.coOwner.id, rows: await listDrivers(m.coOwner.request) },
      { me: m.editor.id, rows: await listDrivers(m.editor.request) },
      { me: ctx.user.id, rows: await listDrivers() },
    ];
    for (const { me, rows } of callers) {
      const own = await driverOf(rows, me);
      expect(own?.userId).toBe(me);
      expect(rows.filter((d) => d.userId !== undefined)).toEqual([own as Driver]);
      const text = JSON.stringify(rows.filter((d) => d !== own));
      for (const id of accounts) expect(text.includes(id)).toBe(false);
      expect(rows.filter((d) => d.guest).map((d) => d.name)).toEqual(
        rows === shared ? [] : ['Riley']
      );
    }
  });

  test('guests can be added, renamed, recoloured and archived; members keep their own name', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    expect(await status(m.editor.request, 'POST', drivers, { name: 'Riley' })).toBe(403);
    const added = await m.coOwner.request('POST', drivers, { name: 'Riley', color: 'chart-3' });
    expect(added.status).toBe(201);
    const guest = (await json<DataEnvelope<Driver>>(added)).data;
    expect(guest).toMatchObject({ guest: true, name: 'Riley', color: 'chart-3' });
    expect(guest.userId).toBeUndefined();

    expect(await status(ctx.authed, 'PATCH', `${drivers}/${guest.id}`, { name: 'Ri' })).toBe(200);
    expect(await status(ctx.authed, 'PATCH', `${drivers}/${guest.id}`, { color: 'red' })).toBe(400);
    expect(await status(ctx.authed, 'PATCH', `${drivers}/${guest.id}`, { archived: true })).toBe(
      200
    );
    const member = await driverOf(await listDrivers(), m.editor.id);
    expect(await status(ctx.authed, 'PATCH', `${drivers}/${member?.id}`, { name: 'X' })).toBe(400);
    expect(
      await status(ctx.authed, 'PATCH', `${drivers}/${member?.id}`, { color: 'chart-5' })
    ).toBe(200);
  });

  test('accepting a share adds a driver, and declining it archives the driver', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    const newcomer = await createInvitee(ctx, 'dr-newcomer');
    await newcomer.acceptShare(CAR, 'editor');
    expect((await driverOf(await listDrivers(), newcomer.id))?.archived).toBe(false);
    const share = (await ctx.sql.get('SELECT id FROM vehicle_shares WHERE shared_with_id = ?', [
      newcomer.id,
    ])) as { id: string };
    expect(await status(newcomer.request, 'POST', `/api/v1/shares/${share.id}/decline`)).toBe(200);
    expect((await driverOf(await listDrivers(), newcomer.id))?.archived).toBe(true);
  });
});

describe('recording who drove or paid', () => {
  test('an entry defaults to the person logging it, and recording someone else needs driver.record', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    const list = await listDrivers();
    const editorDriver = await driverOf(list, m.editor.id);
    const coOwnerDriver = await driverOf(list, m.coOwner.id);

    const mine = await m.editor.request('POST', '/api/v1/trips', trip());
    expect(mine.status).toBe(201);
    expect((await json<DataEnvelope<{ driverId?: string }>>(mine)).data.driverId).toBe(
      editorDriver?.id
    );
    expect(
      await status(m.editor.request, 'POST', '/api/v1/trips', trip({ driverId: coOwnerDriver?.id }))
    ).toBe(201);

    const paid = await m.editor.request('POST', '/api/v1/expenses', {
      vehicleId: CAR,
      category: 'maintenance',
      expenseAmount: 12,
      date: '2024-03-02',
      clientId: 'member-default-payer',
    });
    expect(paid.status).toBe(201);
    expect((await json<DataEnvelope<{ paidByDriverId?: string }>>(paid)).data.paidByDriverId).toBe(
      editorDriver?.id
    );

    await overrideOn(ctx, CAR, m.editor, 'vehicle.driver.record', 'deny');
    expect(
      await status(m.editor.request, 'POST', '/api/v1/trips', trip({ driverId: coOwnerDriver?.id }))
    ).toBe(403);
    const reading = await m.editor.request('POST', `/api/v1/odometer/${CAR}`, {
      odometer: 2000,
      recordedAt: '2024-04-01',
      driverId: editorDriver?.id,
    });
    expect(reading.status).toBe(201);
  });

  test('a driver must be active and drive this car, and car sharing must be on', async () => {
    expect(await status(ctx.authed, 'POST', '/api/v1/trips', trip({ driverId: 'nope' }))).toBe(400);
    await ctx.authed('PUT', sharing, { enabled: true });
    await ctx.sql.run(
      "INSERT INTO vehicle_drivers (id, vehicle_id, name) VALUES ('elsewhere', ?, 'X')",
      [OTHER]
    );
    expect(await status(ctx.authed, 'POST', '/api/v1/trips', trip({ driverId: 'elsewhere' }))).toBe(
      400
    );
    const guest = (
      await json<DataEnvelope<Driver>>(await ctx.authed('POST', drivers, { name: 'Riley' }))
    ).data;
    await ctx.authed('PATCH', `${drivers}/${guest.id}`, { archived: true });
    expect(await status(ctx.authed, 'POST', '/api/v1/trips', trip({ driverId: guest.id }))).toBe(
      400
    );
  });

  test('the payer is recorded on expenses and cleared when the expense moves to another car', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    const own = await driverOf(await listDrivers(), ctx.user.id);
    const created = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId: CAR,
      category: 'maintenance',
      date: '2024-03-01',
      expenseAmount: 40,
    });
    const expense = (await json<DataEnvelope<{ id: string; paidByDriverId?: string }>>(created))
      .data;
    expect(expense.paidByDriverId).toBe(own?.id);
    await ctx.authed('PUT', `/api/v1/expenses/${expense.id}`, { vehicleId: OTHER });
    expect(
      await ctx.sql.get('SELECT paid_by_driver_id FROM expenses WHERE id = ?', [expense.id])
    ).toEqual({ paid_by_driver_id: null });
  });

  test('people who neither record drivers nor see driver figures get no driver fields', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    await ctx.authed('POST', '/api/v1/trips', trip());
    const rows = async (request: RequestFn) =>
      (
        await json<PaginatedEnvelope<Record<string, unknown>>>(
          await request('GET', `/api/v1/trips?vehicleId=${CAR}`)
        )
      ).data;
    expect((await rows(m.editor.request))[0]).toHaveProperty('driverId');
    expect((await rows(m.viewer.request))[0]).not.toHaveProperty('driverId');
  });

  test('split expenses keep the payer hidden from people who cannot see drivers', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    const res = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [CAR] },
      category: 'maintenance',
      totalAmount: 60,
      date: '2024-06-01T00:00:00.000Z',
    });
    const { groupId } = (await json<DataEnvelope<{ groupId: string }>>(res)).data;
    const own = await driverOf(await listDrivers(), ctx.user.id);
    await ctx.sql.run('UPDATE expenses SET paid_by_driver_id = ? WHERE group_id = ?', [
      own?.id ?? null,
      groupId,
    ]);
    const legs = async (request: RequestFn) =>
      (
        await json<DataEnvelope<{ siblings: Record<string, unknown>[] }>>(
          await request('GET', `/api/v1/expenses/split/${groupId}`)
        )
      ).data.siblings;
    expect((await legs(m.editor.request))[0]?.paidByDriverId).toBe(own?.id);
    expect((await legs(m.viewer.request))[0]).not.toHaveProperty('paidByDriverId');
  });

  test("moving an expense to another car can't clear someone else's payer without driver.record", async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    await seedCarShared();
    const own = await driverOf(await listDrivers(), ctx.user.id);
    const created = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId: CAR,
      category: 'maintenance',
      date: '2024-03-01',
      expenseAmount: 40,
    });
    const expense = (await json<DataEnvelope<{ id: string }>>(created)).data;
    await overrideOn(ctx, CAR, m.editor, 'vehicle.driver.record', 'deny');
    expect(
      await status(m.editor.request, 'PUT', `/api/v1/expenses/${expense.id}`, { vehicleId: OTHER })
    ).toBe(403);
    expect(
      await ctx.sql.get('SELECT paid_by_driver_id FROM expenses WHERE id = ?', [expense.id])
    ).toEqual({ paid_by_driver_id: own?.id });
  });

  test('each split leg defaults its payer to the person logging it', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    const res = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [CAR, OTHER] },
      category: 'maintenance',
      totalAmount: 60,
      date: '2024-06-01T00:00:00.000Z',
    });
    const legs = (await json<DataEnvelope<{ siblings: Record<string, unknown>[] }>>(res)).data
      .siblings;
    const own = await driverOf(await listDrivers(), ctx.user.id);
    expect(legs.find((leg) => leg.vehicleId === CAR)?.paidByDriverId).toBe(own?.id);
    expect(legs.find((leg) => leg.vehicleId === OTHER)?.paidByDriverId).toBeNull();
  });

  test("each split leg's payer is the logger's driver on that leg's car", async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    await ctx.authed('PUT', `/api/v1/vehicles/${OTHER}/car-share`, { enabled: true });
    const own = await driverOf(await listDrivers(), ctx.user.id);
    const otherRes = await ctx.authed('GET', `/api/v1/vehicles/${OTHER}/drivers`);
    const otherOwn = await driverOf(
      (await json<DataEnvelope<Driver[]>>(otherRes)).data,
      ctx.user.id,
      OTHER
    );
    expect(own?.id).toBeDefined();
    expect(otherOwn?.id).toBeDefined();
    expect(otherOwn?.id).not.toBe(own?.id);
    const res = await ctx.authed('POST', '/api/v1/expenses/split', {
      splitConfig: { method: 'even', vehicleIds: [CAR, OTHER] },
      category: 'maintenance',
      totalAmount: 60,
      date: '2024-06-01T00:00:00.000Z',
    });
    expect(res.status).toBe(201);
    const legs = (await json<DataEnvelope<{ siblings: Record<string, unknown>[] }>>(res)).data
      .siblings;
    expect(legs.find((leg) => leg.vehicleId === CAR)?.paidByDriverId).toBe(own?.id);
    expect(legs.find((leg) => leg.vehicleId === OTHER)?.paidByDriverId).toBe(otherOwn?.id);
  });

  test('moving an expense still needs driver.record after car sharing is turned off', async () => {
    await ctx.authed('PUT', sharing, { enabled: true });
    await seedCarShared();
    const created = await ctx.authed('POST', '/api/v1/expenses', {
      vehicleId: CAR,
      category: 'maintenance',
      date: '2024-03-01',
      expenseAmount: 40,
    });
    const expense = (await json<DataEnvelope<{ id: string }>>(created)).data;
    await ctx.authed('PUT', sharing, { enabled: false });
    await overrideOn(ctx, CAR, m.editor, 'vehicle.driver.record', 'deny');
    expect(
      await status(m.editor.request, 'PUT', `/api/v1/expenses/${expense.id}`, { vehicleId: OTHER })
    ).toBe(403);
  });

  test('the car and the car list tell the app whether sharing is on and what you may do', async () => {
    const carShare = async (request: RequestFn) =>
      (
        await json<DataEnvelope<{ carShare: unknown }>>(
          await request('GET', `/api/v1/vehicles/${CAR}`)
        )
      ).data.carShare;
    const listed = async (request: RequestFn) =>
      (
        await json<DataEnvelope<{ id: string; carShare: unknown }[]>>(
          await request('GET', '/api/v1/vehicles?include=shared')
        )
      ).data.find((v) => v.id === CAR)?.carShare;
    const access = (enabled: boolean, manage: boolean, record: boolean) => ({
      enabled,
      manage,
      record,
    });
    expect(await carShare(ctx.authed)).toEqual(access(false, true, true));
    await ctx.authed('PUT', sharing, { enabled: true });
    expect(await carShare(m.coOwner.request)).toEqual(access(true, true, true));
    expect(await carShare(m.editor.request)).toEqual(access(true, false, true));
    expect(await listed(m.viewer.request)).toEqual(access(true, false, false));
    expect(await listed(ctx.authed)).toEqual(access(true, true, true));
  });

  async function seedCarShared(): Promise<void> {
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('other-share', ?, ?, ?, 'editor', 'accepted')",
      [OTHER, ctx.user.id, m.editor.id]
    );
    await ctx.sql.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES ('other-ra', ?, 'builtin_editor', ?, ?)",
      [m.editor.id, OTHER, ctx.user.id]
    );
  }
});

describe('car sharing checks reuse the car loaded for the permission check', () => {
  const carReads = (sql: string[]) =>
    sql.filter((text) => /^select "id", "user_id", "make", .* from "vehicles" where/.test(text));

  test('driver routes read the car once and still 404 while sharing is off', async () => {
    expect(await status(m.editor.request, 'GET', `${drivers}/rules`)).toBe(404);
    expect(await status(ctx.authed, 'PUT', sharing, { enabled: true })).toBe(200);
    const rules = { running: { kind: 'distance' }, ownership: { kind: 'payer' } };
    for (const send of [
      () => m.editor.request('GET', drivers),
      () => ctx.authed('PUT', `${drivers}/rules`, rules),
      () => ctx.authed('POST', drivers, { name: 'Guest' }),
      () => ctx.authed('GET', `${drivers}/stats`),
    ]) {
      const trace = await traceRequest(send, false);
      expect(trace.status).toBeLessThan(300);
      expect(carReads(trace.sql)).toEqual([]);
    }
  });
});
