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
