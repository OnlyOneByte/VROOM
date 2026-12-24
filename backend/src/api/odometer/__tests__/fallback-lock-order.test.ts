import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import * as photoService from '../../photos/photo-service';
import { oneStatementTrip } from '../../trips/service';

let ctx: TestApp;
let vehicleId: string;
let readingId: string;
let tripId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx, { extra: { initialMileage: 1_000 } });
  const reading = await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, {
    odometer: 3_000,
    recordedAt: '2025-01-10T12:00:00.000Z',
  });
  readingId = (await json<DataEnvelope<{ id: string }>>(reading)).data.id;
  const trip = await ctx.authed('POST', '/api/v1/trips', {
    vehicleId,
    startOdometer: 3_000,
    endOdometer: 3_200,
    purpose: 'business',
    tripDate: '2025-01-12T12:00:00.000Z',
  });
  tripId = (await json<DataEnvelope<{ id: string }>>(trip)).data.id;
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('dash', ?, 'odometer_entry', ?, 'dash.jpg', 'image/jpeg', 1)`,
    [ctx.user.id, readingId]
  );
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

const CHILD_TABLES = /"(odometer_entries|trips|trip_checkins|photos|photo_refs)"/;
const OWNED_CAR_LOCK = ON_POSTGRES
  ? /^select "vehicles"\."initial_mileage" as initial_mileage from "vehicles" where \("vehicles"\."id" = \$1 and "vehicles"\."user_id" = \$2\) for no key update$/
  : /^select "vehicles"\."initial_mileage" as initial_mileage from "vehicles" where \("vehicles"\."id" = \? and "vehicles"\."user_id" = \?\)$/;

function inTransaction(sql: string[]): string[] {
  const begin = sql.findIndex((text) => /^begin\b/i.test(text));
  expect(begin, sql.join('\n')).toBeGreaterThanOrEqual(0);
  return sql.slice(begin + 1);
}

type Before = () => Promise<void>;

interface Fallback {
  name: string;
  fast: (before: Before) => { mockRestore(): void };
  send: () => Promise<Response>;
}

const skipFast = (before: Before) => async () => {
  await before();
  return null;
};

const fallbacks = (): Fallback[] => [
  {
    name: 'PUT /odometer/:id',
    fast: (before) =>
      spyOn(repos().odometer, 'updateInOneStatement').mockImplementation(skipFast(before)),
    send: () => ctx.authed('PUT', `/api/v1/odometer/${readingId}`, { odometer: 3_100 }),
  },
  {
    name: 'DELETE /odometer/:id',
    fast: (before) =>
      spyOn(repos().odometer, 'deleteInOneStatement').mockImplementation(skipFast(before)),
    send: () => ctx.authed('DELETE', `/api/v1/odometer/${readingId}`),
  },
  {
    name: 'PUT /trips/:id',
    fast: (before) => spyOn(oneStatementTrip, 'update').mockImplementation(skipFast(before)),
    send: () => ctx.authed('PUT', `/api/v1/trips/${tripId}`, { startOdometer: 3_050 }),
  },
  {
    name: 'DELETE /trips/:id',
    fast: (before) => spyOn(oneStatementTrip, 'delete').mockImplementation(skipFast(before)),
    send: () => ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`),
  },
];

async function traced(fallback: Fallback, before: Before = async () => {}) {
  const spy = fallback.fast(before);
  try {
    return await traceRequest(fallback.send, false);
  } finally {
    spy.mockRestore();
  }
}

async function childRows(): Promise<unknown> {
  return {
    readings: await ctx.sql.all(
      'SELECT odometer, source_trip_id FROM odometer_entries ORDER BY odometer'
    ),
    trips: await ctx.sql.all('SELECT start_odometer, end_odometer FROM trips'),
    photos: await ctx.sql.all('SELECT id FROM photos'),
  };
}

describe('every locked fallback locks the owned car before any child row', () => {
  for (const fallback of fallbacks()) {
    test(`${fallback.name} opens its transaction with the owner-gated car lock`, async () => {
      const trace = await traced(fallback);

      expect(trace.status, trace.sql.join('\n')).toBe(200);
      const [first, ...rest] = inTransaction(trace.sql);
      expect(first).toMatch(OWNED_CAR_LOCK);
      expect(rest.some((text) => CHILD_TABLES.test(text))).toBe(true);
    });

    test(`${fallback.name} refuses a car handed over before its fallback, touching no child row`, async () => {
      await ctx.sql.run(
        "INSERT INTO users (id, email, display_name) VALUES ('new-owner', 'new@x.invalid', 'New')"
      );
      const before = await childRows();

      const trace = await traced(fallback, async () => {
        await ctx.sql.run("UPDATE vehicles SET user_id = 'new-owner' WHERE id = ?", [vehicleId]);
      });

      expect(trace.status).toBe(409);
      const [first, ...rest] = inTransaction(trace.sql);
      expect(first).toMatch(OWNED_CAR_LOCK);
      expect(rest.filter((text) => CHILD_TABLES.test(text))).toEqual([]);
      expect(await childRows()).toEqual(before);
    });
  }
});

const PHOTO_WRITE = /^(delete from|update|insert into) "photos"/;
const GATED_PHOTO_DELETE = ON_POSTGRES
  ? /^delete from "photos" where \(exists \(select 1 from "vehicles" where \("vehicles"\."id" = \$1 and "vehicles"\."user_id" = \$2\) for no key update\) and /
  : /^delete from "photos" where \(exists \(select 1 from "vehicles" where \("vehicles"\."id" = \? and "vehicles"\."user_id" = \?\)\) and /;

const tripDeletePaths = [
  { name: 'one-statement path', spies: () => [] },
  {
    name: 'locked fallback',
    spies: () => [spyOn(oneStatementTrip, 'delete').mockResolvedValue(null)],
  },
];

async function photoOnTripReading(): Promise<void> {
  const linked = (await ctx.sql.get('SELECT id FROM odometer_entries WHERE source_trip_id = ?', [
    tripId,
  ])) as { id: string };
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('trip-dash', ?, 'odometer_entry', ?, 'trip-dash.jpg', 'image/jpeg', 1)`,
    [ctx.user.id, linked.id]
  );
}

function handOverBeforeStorageCleanup() {
  const real = photoService.tryDeleteStoredPhotoObjects;
  return spyOn(photoService, 'tryDeleteStoredPhotoObjects').mockImplementation(async (...args) => {
    await ctx.sql.run(
      "INSERT INTO users (id, email, display_name) VALUES ('new-owner', 'new@x.invalid', 'New')"
    );
    await ctx.sql.run("UPDATE vehicles SET user_id = 'new-owner' WHERE id = ?", [vehicleId]);
    return real(...args);
  });
}

describe("a trip delete removes its reading's photo rows only under the owner-gated car lock", () => {
  for (const { name, spies } of tripDeletePaths) {
    test(`the photo row write on the ${name} locks and checks the owned car in the same statement`, async () => {
      await photoOnTripReading();
      const active = spies();
      try {
        const trace = await traceRequest(
          () => ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`),
          false
        );
        expect(trace.status, trace.sql.join('\n')).toBe(200);
        const photoWrites = trace.sql.filter((text) => PHOTO_WRITE.test(text));
        expect(photoWrites).toHaveLength(1);
        expect(photoWrites[0]).toMatch(GATED_PHOTO_DELETE);
      } finally {
        for (const spy of active) spy.mockRestore();
      }
      expect(await ctx.sql.all('SELECT id FROM photos ORDER BY id')).toEqual([{ id: 'dash' }]);
    });

    test(`a car handed over before the photo row write on the ${name} keeps the photo row`, async () => {
      await photoOnTripReading();
      const active = [...spies(), handOverBeforeStorageCleanup()];
      try {
        const res = await ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`);
        expect(res.status, await res.text()).toBe(200);
      } finally {
        for (const spy of active) spy.mockRestore();
      }
      expect(await ctx.sql.all('SELECT id FROM photos ORDER BY id')).toEqual([
        { id: 'dash' },
        { id: 'trip-dash' },
      ]);
    });
  }
});
