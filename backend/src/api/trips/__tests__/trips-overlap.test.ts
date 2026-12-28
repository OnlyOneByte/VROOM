import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const log = (startOdometer: number, endOdometer: number, tripDate = '2024-06-20T12:00:00.000Z') =>
  ctx.authed('POST', '/api/v1/trips', {
    vehicleId,
    startOdometer,
    endOdometer,
    purpose: 'business',
    tripDate,
  });

describe('overlapping trips', () => {
  test('a trip whose distance overlaps another trip on the vehicle is refused', async () => {
    expect((await log(1000, 1100)).status).toBe(201);

    const res = await log(1050, 1200, '2024-06-21T12:00:00.000Z');

    expect(res.status).toBe(400);
    expect(await res.text()).toContain('overlaps another trip');
  });

  test('trips that only touch end to start, or have no distance, are accepted', async () => {
    expect((await log(1000, 1100)).status).toBe(201);
    expect((await log(1100, 1200, '2024-06-21T12:00:00.000Z')).status).toBe(201);
    expect((await log(1200, 1200, '2024-06-21T13:00:00.000Z')).status).toBe(201);
  });

  test('an edit that makes a trip overlap another is refused and changes nothing', async () => {
    expect((await log(1000, 1100)).status).toBe(201);
    const second = await log(1100, 1200, '2024-06-21T12:00:00.000Z');
    const { id } = (await json<DataEnvelope<{ id: string }>>(second)).data;

    const res = await ctx.authed('PUT', `/api/v1/trips/${id}`, { startOdometer: 1080 });

    expect(res.status).toBe(400);
    const row = (await ctx.sql.get('SELECT start_odometer AS s FROM trips WHERE id = ?', [id])) as {
      s: number;
    };
    expect(row.s).toBe(1100);
  });
});

describe('an edit racing another write to the same trip', () => {
  async function created(res: Response): Promise<string> {
    expect(res.status).toBe(201);
    return (await json<DataEnvelope<{ id: string }>>(res)).data.id;
  }

  function commitAfterRead(write: () => Promise<Response>) {
    const trips = repos().trips;
    const read = trips.findById.bind(trips);
    let pending = true;
    return spyOn(trips, 'findById').mockImplementation(async (id: string) => {
      const row = await read(id);
      if (pending) {
        pending = false;
        expect((await write()).status).toBe(200);
      }
      return row;
    });
  }

  const span = async (id: string) =>
    ctx.sql.get('SELECT start_odometer, end_odometer FROM trips WHERE id = ?', [id]);

  test('an edit read before another save to the trip is refused with 409, even one that would overlap', async () => {
    const tripT = await created(await log(1000, 2000));
    const tripU = await created(await log(2000, 3000));
    const spy = commitAfterRead(() =>
      ctx.authed('PUT', `/api/v1/trips/${tripT}`, { startOdometer: 2500, endOdometer: 2500 })
    );
    try {
      const res = await ctx.authed('PUT', `/api/v1/trips/${tripT}`, { startOdometer: 1500 });
      expect(res.status, await res.clone().text()).toBe(409);
      expect(await res.text()).toContain('changed while saving');
    } finally {
      spy.mockRestore();
    }
    expect(await span(tripT)).toEqual({ start_odometer: 2500, end_odometer: 2500 });
    expect(await span(tripU)).toEqual({ start_odometer: 2000, end_odometer: 3000 });
  });

  test('an edit read before another save to the trip is refused with 409, not merged into the new span', async () => {
    const tripT = await created(await log(1000, 2000));
    const spy = commitAfterRead(() =>
      ctx.authed('PUT', `/api/v1/trips/${tripT}`, { endOdometer: 2500 })
    );
    try {
      const res = await ctx.authed('PUT', `/api/v1/trips/${tripT}`, { startOdometer: 2200 });
      expect(res.status, await res.clone().text()).toBe(409);
    } finally {
      spy.mockRestore();
    }
    expect(await span(tripT)).toEqual({ start_odometer: 1000, end_odometer: 2500 });
  });

  test('a delete relinks the reading the trip holds when it is deleted', async () => {
    const tripA = await created(await log(1000, 1100));
    const tripB = await created(await log(1100, 1100));
    const spy = commitAfterRead(() =>
      ctx.authed('PUT', `/api/v1/trips/${tripA}`, { endOdometer: 1120 })
    );
    try {
      const res = await ctx.authed('DELETE', `/api/v1/trips/${tripA}?keepOdometer=false`);
      expect(res.status, await res.clone().text()).toBe(200);
    } finally {
      spy.mockRestore();
    }
    const readings = await ctx.sql.all(
      'SELECT odometer, source_trip_id FROM odometer_entries ORDER BY odometer'
    );
    expect(readings).toEqual([{ odometer: 1100, source_trip_id: tripB }]);
  });

  test('a trip whose car the request no longer sees as owned is refused untouched', async () => {
    const tripT = await created(await log(1000, 2000));
    const trips = repos().trips;
    const read = trips.findById.bind(trips);
    const spy = spyOn(trips, 'findById').mockImplementation(async (id: string) => {
      const row = await read(id);
      return row && { ...row, userId: 'next-owner' };
    });
    try {
      const edit = await ctx.authed('PUT', `/api/v1/trips/${tripT}`, { note: 'Mine' });
      const removal = await ctx.authed('DELETE', `/api/v1/trips/${tripT}?keepOdometer=false`);
      expect([edit.status, removal.status]).toEqual([409, 409]);
    } finally {
      spy.mockRestore();
    }
    expect(await ctx.sql.get('SELECT note FROM trips WHERE id = ?', [tripT])).toEqual({
      note: null,
    });
  });
});
