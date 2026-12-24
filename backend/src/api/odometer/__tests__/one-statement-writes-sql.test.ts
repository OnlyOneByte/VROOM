import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { appContext, repos } from '../../../app-context';
import * as active from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import type { OdometerEntry, Trip } from '../../../db/schema';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { oneStatementTrip } from '../../trips/service';
import { OdometerRepository, readingCheck } from '../repository';

const NY = 'America/New_York';
const pg = new PgDialect();

let ctx: TestApp;
let car: string;
let reading: OdometerEntry;
let trip: Trip;

interface Sent {
  lock?: SQL;
  write: SQL;
}

async function created(path: string, body: object): Promise<string> {
  const res = await ctx.authed('POST', path, body);
  const parsed = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'one-statement', extra: { initialMileage: 1_000 } });
  const readingId = await created(`/api/v1/odometer/${car}`, {
    odometer: 3_000,
    recordedAt: '2025-01-10T12:00:00.000Z',
    timeZone: NY,
  });
  const tripId = await created('/api/v1/trips', {
    vehicleId: car,
    startOdometer: 3_000,
    endOdometer: 3_200,
    purpose: 'business',
    tripDate: '2025-01-12T12:00:00.000Z',
    timeZone: NY,
  });
  reading = (await repos().odometer.findById(readingId)) as OdometerEntry;
  trip = (await repos().trips.findById(tripId)) as Trip;
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function capturing(rows: Record<string, unknown>[]): { db: AppDb; sent: Sent[] } {
  const sent: Sent[] = [];
  const real = appContext().asyncDb;
  const db = new Proxy(real, {
    get(target, prop) {
      if (prop === 'pipeline') {
        return async (lock: SQL, write: SQL) => {
          sent.push({ lock, write });
          return rows;
        };
      }
      if (prop === 'all' || prop === 'execute') {
        return async (write: SQL) => {
          sent.push({ write });
          return rows;
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { db, sent };
}

async function asOnPostgres<T>(run: () => Promise<T>): Promise<T> {
  const real = active.dbCapabilities();
  const spy = spyOn(active, 'dbCapabilities').mockReturnValue({
    ...real,
    oneStatement: true,
    rowLocks: true,
  });
  try {
    return await run();
  } finally {
    spy.mockRestore();
  }
}

function only(sent: Sent[]): Sent {
  expect(sent).toHaveLength(1);
  return sent[0] as Sent;
}

function boundTo(query: SQL, pattern: RegExp): unknown[] {
  const { sql: text, params } = pg.sqlToQuery(query);
  const every = new RegExp(pattern.source, 'g');
  const bound = [...text.matchAll(every)].map((match) => params[Number(match[1]) - 1]);
  expect(bound.length, text).toBeGreaterThan(0);
  return bound;
}

const CAR_OWNER_LOCKED = /"vehicles"\."user_id" = \$(\d+) for share\)/;
const PHOTO_OWNER = /from "photos" where [\s\S]*?"photos"\."user_id" = \$(\d+)/;

function expectCarLock(lock: SQL | undefined, vehicleId: string): void {
  expect(lock).toBeDefined();
  const { sql: text, params } = pg.sqlToQuery(lock as SQL);
  expect(text).toContain('for no key update');
  expect(params).toContain(vehicleId);
}

describe('the Postgres one-statement odometer and trip writes', () => {
  test('an odometer delete gates the entry on the owner-locked car and removes only owner photos', async () => {
    const owner = ctx.user.id;
    const { db, sent } = capturing([{ deleted: 1, photo_id: 'photo-1', r0: null, p0: null }]);

    const removed = await asOnPostgres(() =>
      new OdometerRepository(db).deleteInOneStatement(reading, owner)
    );

    expect(removed).toEqual({ photoIds: ['photo-1'], refs: [], providers: [] });
    const { write } = only(sent);
    expect(new Set(boundTo(write, CAR_OWNER_LOCKED))).toEqual(new Set([owner]));
    expect(new Set(boundTo(write, PHOTO_OWNER))).toEqual(new Set([owner]));
  });

  test('an odometer delete that matched no row reports nothing removed', async () => {
    const { db } = capturing([{ deleted: 0, photo_id: null, r0: null, p0: null }]);

    const removed = await asOnPostgres(() =>
      new OdometerRepository(db).deleteInOneStatement(reading, ctx.user.id)
    );

    expect(removed).toBeNull();
  });

  test('an odometer edit that moves the reading locks the car and checks the owner in the same statement', async () => {
    const owner = ctx.user.id;
    const check = await readingCheck(car, 3_100, reading.recordedAt, NY, reading.id);
    const { db, sent } = capturing([]);

    const updated = await asOnPostgres(() =>
      new OdometerRepository(db).updateInOneStatement(reading, owner, {
        changes: { odometer: 3_100 },
        check,
      })
    );

    expect(updated).toBeNull();
    const { lock, write } = only(sent);
    expectCarLock(lock, car);
    expect(pg.sqlToQuery(write).sql).toContain('update "odometer_entries" set');
    expect(new Set(boundTo(write, CAR_OWNER_LOCKED))).toEqual(new Set([owner]));
  });

  test('an odometer note edit needs no car lock and still checks the owner', async () => {
    const { db, sent } = capturing([]);

    await asOnPostgres(() =>
      new OdometerRepository(db).updateInOneStatement(reading, ctx.user.id, {
        changes: { note: 'edited' },
        check: null,
      })
    );

    const { lock, write } = only(sent);
    expect(lock).toBeUndefined();
    expect(new Set(boundTo(write, CAR_OWNER_LOCKED))).toEqual(new Set([ctx.user.id]));
  });

  test('a trip edit with a new span and driver locks the car, guards overlap and moves the reading driver', async () => {
    const owner = ctx.user.id;
    const { db, sent } = capturing([]);

    const updated = await asOnPostgres(() =>
      oneStatementTrip.update(
        db,
        owner,
        trip,
        { endOdometer: 3_300, driverId: 'driver-1' },
        { start: trip.startOdometer, end: 3_300 }
      )
    );

    expect(updated).toBeNull();
    const { lock, write } = only(sent);
    expectCarLock(lock, car);
    const text = pg.sqlToQuery(write).sql;
    expect(text).toContain('not exists (select 1 from "trips"');
    expect(text).toContain('entry_driver as (update "odometer_entries"');
    expect(new Set(boundTo(write, CAR_OWNER_LOCKED))).toEqual(new Set([owner]));
  });

  test('a trip delete locks the car, removes the reading and selects only owner photos', async () => {
    const owner = ctx.user.id;
    const key = {
      tripId: trip.id,
      vehicleId: car,
      userId: owner,
      odometer: trip.endOdometer,
      recordedAt: trip.tripDate,
      timeZone: NY,
    };
    const { db, sent } = capturing([
      { deleted: 1, handed_over: false, entry_id: 'entry-1', photo_id: 'photo-1', r0: null },
      { deleted: 1, handed_over: false, entry_id: 'entry-1', photo_id: 'photo-2', r0: null },
    ]);

    const deleted = await asOnPostgres(() => oneStatementTrip.delete(db, trip, key, false));

    expect(deleted).toEqual({
      removedEntryIds: ['entry-1'],
      photos: { photoIds: ['photo-1', 'photo-2'], refs: [], providers: [] },
      handedOver: false,
    });
    const { lock, write } = only(sent);
    expectCarLock(lock, car);
    const text = pg.sqlToQuery(write).sql;
    expect(text).toContain('gone_checkins as (delete from "trip_checkins"');
    expect(text).toContain('removed_entries as (delete from "odometer_entries"');
    expect(new Set(boundTo(write, CAR_OWNER_LOCKED))).toEqual(new Set([owner]));
    expect(new Set(boundTo(write, PHOTO_OWNER))).toEqual(new Set([owner]));
  });

  test('a trip delete that keeps the reading and matched no trip reports nothing removed', async () => {
    const key = {
      tripId: trip.id,
      vehicleId: car,
      userId: ctx.user.id,
      odometer: trip.endOdometer,
      recordedAt: trip.tripDate,
    };
    const { db, sent } = capturing([{ deleted: 0, handed_over: false, entry_id: null }]);

    const deleted = await asOnPostgres(() => oneStatementTrip.delete(db, trip, key, true));

    expect(deleted).toBeNull();
    expect(pg.sqlToQuery(only(sent).write).sql).toContain('select null as entry_id where false');
  });
});
