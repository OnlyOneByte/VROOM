import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { asc, eq } from 'drizzle-orm';
import { createPostgresAppContext, installAppContext } from '../../../app-context';
import {
  type AsyncPgDatabase,
  bunSqlConnection,
  openAsyncPostgres,
} from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import { lockVehicles } from '../../../db/row-locks';
import {
  type OdometerEntry,
  odometerEntries,
  type Trip,
  trips,
  users,
  vehicles,
} from '../../../db/schema';
import { ValidationError } from '../../../errors';
import { saveTripEdit } from '../../trips/service';
import { OdometerRepository, readingCheck } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const HOLD_MS = 300;
const TEST_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function databaseUrl(base: string, name: string): string {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
}

describe.skipIf(!SERVER_URL || ACTIVE_DIALECT !== 'pg')(
  'the trip-overlap and odometer-order guards hold across two backend connections',
  () => {
    const name = `vroom_guards_${crypto.randomUUID().replaceAll('-', '')}`;
    const admin = new Bun.SQL(SERVER_URL ?? '', { max: 1 });
    const clients: InstanceType<typeof Bun.SQL>[] = [];
    const reservations: ReservedSQL[] = [];
    const userId = 'guard-user';
    let first: AppDb;
    let second: AppDb;

    async function open(): Promise<AsyncPgDatabase> {
      const client = new Bun.SQL(databaseUrl(SERVER_URL ?? '', name), { max: 1 });
      clients.push(client);
      const reserved = await client.reserve();
      reservations.push(reserved);
      return openAsyncPostgres(bunSqlConnection(reserved)).db;
    }

    beforeAll(async () => {
      await admin.unsafe(`CREATE DATABASE ${name}`);
      await bunSqlStart(databaseUrl(SERVER_URL ?? '', name)).migrate();
      const opened = await open();
      first = opened as unknown as AppDb;
      second = (await open()) as unknown as AppDb;
      installAppContext(createPostgresAppContext(opened));
      await first
        .insert(users)
        .values({ id: userId, email: 'guards@vroom.test', displayName: 'Guards' });
    }, TEST_TIMEOUT_MS);

    afterAll(async () => {
      for (const reserved of reservations) reserved.release();
      await Promise.all(clients.map((client) => client.close()));
      await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.close();
    });

    async function car(id: string): Promise<string> {
      await first.insert(vehicles).values({ id, userId, make: 'Guard', model: 'Car', year: 2020 });
      return id;
    }

    function holdCarWhile(vehicleId: string, change: (tx: AppDb) => Promise<unknown>) {
      let held: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => {
        held = resolve;
      });
      const holder = second.transaction(async (tx) => {
        await lockVehicles(tx, [vehicleId]);
        await change(tx as unknown as AppDb);
        held();
        await sleep(HOLD_MS);
      });
      return { locked, holder };
    }

    test(
      'a trip edit that waits on another trip edit is refused when the two would overlap',
      async () => {
        const vehicleId = await car('overlap-car');
        const tripOn = (id: string, startOdometer: number, endOdometer: number) => ({
          id,
          vehicleId,
          userId,
          startOdometer,
          endOdometer,
          purpose: 'business' as const,
          tripDate: new Date('2025-01-10T12:00:00.000Z'),
        });
        await first
          .insert(trips)
          .values([tripOn('trip-u', 1000, 2000), tripOn('trip-t', 3000, 4000)]);
        const [seen] = (await first.select().from(trips).where(eq(trips.id, 'trip-t'))) as Trip[];

        const { locked, holder } = holdCarWhile(vehicleId, (tx) =>
          tx.update(trips).set({ endOdometer: 2700 }).where(eq(trips.id, 'trip-u'))
        );
        await locked;
        const started = performance.now();
        const edit = saveTripEdit(userId, seen as Trip, { startOdometer: 2500 }, 'UTC');
        await expect(edit).rejects.toBeInstanceOf(ValidationError);
        const waited = performance.now() - started;
        await holder;

        expect(waited, 'the edit waited for the other edit to commit').toBeGreaterThan(HOLD_MS / 2);
        const spans = await first
          .select({ id: trips.id, start: trips.startOdometer, end: trips.endOdometer })
          .from(trips)
          .where(eq(trips.vehicleId, vehicleId))
          .orderBy(asc(trips.startOdometer));
        expect(spans).toEqual([
          { id: 'trip-u', start: 1000, end: 2700 },
          { id: 'trip-t', start: 3000, end: 4000 },
        ]);
      },
      TEST_TIMEOUT_MS
    );

    test(
      'an odometer edit without a client version that waits on another edit is refused out of order',
      async () => {
        const vehicleId = await car('order-car');
        const readingOn = (id: string, odometer: number, date: string) => ({
          id,
          vehicleId,
          userId,
          odometer,
          recordedAt: new Date(`${date}T12:00:00.000Z`),
        });
        await first
          .insert(odometerEntries)
          .values([
            readingOn('reading-a', 5000, '2025-01-10'),
            readingOn('reading-b', 6000, '2025-02-01'),
          ]);
        const [seen] = (await first
          .select()
          .from(odometerEntries)
          .where(eq(odometerEntries.id, 'reading-a'))) as OdometerEntry[];
        const entry = seen as OdometerEntry;
        const edit = {
          changes: { odometer: 5500 },
          check: await readingCheck(vehicleId, 5500, entry.recordedAt, 'UTC', entry.id, {
            initialMileage: null,
          }),
        };
        const readings = new OdometerRepository(first);

        const { locked, holder } = holdCarWhile(vehicleId, (tx) =>
          tx
            .update(odometerEntries)
            .set({ odometer: 5200 })
            .where(eq(odometerEntries.id, 'reading-b'))
        );
        await locked;
        const started = performance.now();
        const save = (async () =>
          (await readings.updateInOneStatement(entry, userId, edit)) ??
          (await readings.updateLocked(entry, userId, edit)))();
        await expect(save).rejects.toBeInstanceOf(ValidationError);
        const waited = performance.now() - started;
        await holder;

        expect(waited, 'the edit waited for the other edit to commit').toBeGreaterThan(HOLD_MS / 2);
        const stored = await first
          .select({ id: odometerEntries.id, odometer: odometerEntries.odometer })
          .from(odometerEntries)
          .where(eq(odometerEntries.vehicleId, vehicleId))
          .orderBy(asc(odometerEntries.recordedAt));
        expect(stored).toEqual([
          { id: 'reading-a', odometer: 5000 },
          { id: 'reading-b', odometer: 5200 },
        ]);
      },
      TEST_TIMEOUT_MS
    );
  }
);
