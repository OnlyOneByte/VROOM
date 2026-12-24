import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { ReservedSQL } from 'bun';
import { and, asc, eq, isNull, sql } from 'drizzle-orm';
import { createPostgresAppContext, installAppContext } from '../../../app-context';
import {
  type AsyncPgDatabase,
  bunSqlConnection,
  openAsyncPostgres,
} from '../../../db/async-postgres';
import { bunSqlStart } from '../../../db/connection';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import type { AppDb } from '../../../db/handle';
import { lockVehicles } from '../../../db/row-locks';
import {
  type OdometerEntry,
  odometerEntries,
  photoRefs,
  photos,
  type Trip,
  trips,
  userProviders,
  users,
  vehicleDrivers,
  vehicles,
} from '../../../db/schema';
import { ValidationError } from '../../../errors';
import * as photoService from '../../photos/photo-service';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { createTrip, deleteTrip, saveTripEdit } from '../../trips/service';
import { OdometerRepository, readingCheck, STALE_ENTRY } from '../repository';

const SERVER_URL = process.env.POSTGRES_LOCK_TEST_URL;
const BLOCKED_WITHIN_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const DASH_UPLOAD = {
  fileName: 'dash.jpg',
  buffer: Buffer.from('dash'),
  mimeType: 'image/jpeg',
  entityType: 'odometer_entry',
  entityId: 'late-photo',
  pathHint: 'photos',
  rawPath: 'photos',
};

function failingTwiceThenReal() {
  const real = photoService.tryDeleteStoredPhotoObjects;
  return spyOn(photoService, 'tryDeleteStoredPhotoObjects')
    .mockImplementationOnce(() => Promise.reject(new Error('database is locked')))
    .mockImplementationOnce(() => Promise.reject(new Error('database is locked')))
    .mockImplementation(real);
}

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
    let firstPid: number;
    let secondPid: number;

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
      firstPid = await backendPid(first);
      secondPid = await backendPid(second);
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

    async function backendPid(db: AppDb): Promise<number> {
      const [row] = await rawAll<{ pid: unknown }>(db, sql`select pg_backend_pid() as pid`);
      return Number(row?.pid);
    }

    async function waitUntilFirstIsBlockedBySecond(): Promise<void> {
      const deadline = Date.now() + BLOCKED_WITHIN_MS;
      while (Date.now() < deadline) {
        const [row] = (await admin.unsafe(
          'select $2::int = any(pg_blocking_pids($1::int)) as blocked',
          [firstPid, secondPid]
        )) as { blocked: boolean }[];
        if (row?.blocked) return;
        await sleep(10);
      }
      throw new Error('the second write never waited on the held lock');
    }

    function holdWhile(change: (tx: AppDb) => Promise<unknown>, lockCar?: string) {
      let held: () => void = () => undefined;
      let release: () => void = () => undefined;
      const locked = new Promise<void>((resolve) => {
        held = resolve;
      });
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const holder = second.transaction(async (tx) => {
        if (lockCar) await lockVehicles(tx, [lockCar]);
        await change(tx as unknown as AppDb);
        held();
        await released;
      });
      return { locked, holder, release };
    }

    async function raceHeldWrite<T>(
      held: ReturnType<typeof holdWhile>,
      write: () => Promise<T>
    ): Promise<T | unknown> {
      await held.locked;
      const outcome = write().then(
        (value) => value,
        (error: unknown) => error
      );
      try {
        await waitUntilFirstIsBlockedBySecond();
      } finally {
        held.release();
        await held.holder;
      }
      return outcome;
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

        const held = holdWhile(
          (tx) => tx.update(trips).set({ endOdometer: 2700 }).where(eq(trips.id, 'trip-u')),
          vehicleId
        );
        const outcome = await raceHeldWrite(held, () =>
          saveTripEdit(userId, seen as Trip, { startOdometer: 2500 }, 'UTC')
        );

        expect(outcome).toBeInstanceOf(ValidationError);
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

        const held = holdWhile(
          (tx) =>
            tx
              .update(odometerEntries)
              .set({ odometer: 5200 })
              .where(eq(odometerEntries.id, 'reading-b')),
          vehicleId
        );
        const outcome = await raceHeldWrite(
          held,
          async () =>
            (await readings.updateInOneStatement(entry, userId, edit)) ??
            (await readings.updateLocked(entry, userId, edit))
        );

        expect(outcome).toBeInstanceOf(ValidationError);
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

    test(
      'an odometer edit that waits on a driver backfill of the same reading saves nothing and retries',
      async () => {
        const vehicleId = await car('backfill-car');
        await first
          .insert(vehicleDrivers)
          .values({ id: 'backfilled-driver', vehicleId, name: 'Sam' });
        await first.insert(odometerEntries).values({
          id: 'reading-d',
          vehicleId,
          userId,
          odometer: 7000,
          recordedAt: new Date('2025-03-01T12:00:00.000Z'),
        });
        const [seen] = (await first
          .select()
          .from(odometerEntries)
          .where(eq(odometerEntries.id, 'reading-d'))) as OdometerEntry[];
        const entry = seen as OdometerEntry;
        expect(entry.driverId).toBeNull();
        const clear = { changes: { driverId: null, note: 'cleared' }, check: null };
        const readings = new OdometerRepository(first);

        const held = holdWhile((tx) =>
          tx
            .update(odometerEntries)
            .set({ driverId: 'backfilled-driver' })
            .where(and(eq(odometerEntries.id, 'reading-d'), isNull(odometerEntries.driverId)))
        );
        const fast = await raceHeldWrite(held, () =>
          readings.updateInOneStatement(entry, userId, clear)
        );

        expect(
          fast,
          'the one-statement edit matched no row once the backfill committed'
        ).toBeNull();
        expect(await readings.updateLocked(entry, userId, clear)).toBe(STALE_ENTRY);
        const [stored] = await first
          .select({ driverId: odometerEntries.driverId, note: odometerEntries.note })
          .from(odometerEntries)
          .where(eq(odometerEntries.id, 'reading-d'));
        expect(stored).toEqual({ driverId: 'backfilled-driver', note: null });
      },
      TEST_TIMEOUT_MS
    );

    test(
      'a backup ref that turns active while the trip delete removes the photo row stays recoverable',
      async () => {
        const vehicleId = await car('late-ref-car');
        const created = await createTrip(
          userId,
          {
            vehicleId,
            startOdometer: 500,
            endOdometer: 620,
            purpose: 'business',
            tripDate: new Date('2025-04-01T12:00:00.000Z'),
          },
          null,
          first
        );
        const [entry] = await first
          .select({ id: odometerEntries.id })
          .from(odometerEntries)
          .where(eq(odometerEntries.vehicleId, vehicleId));
        await first.insert(userProviders).values(
          ['late-primary', 'late-backup'].map((id) => ({
            id,
            userId,
            domain: 'storage',
            providerType: 's3',
            displayName: id,
            credentials: 'unused',
            status: 'active',
          }))
        );
        await first.insert(photos).values({
          id: 'late-photo',
          userId,
          entityType: 'odometer_entry',
          entityId: entry?.id ?? '',
          fileName: 'dash.jpg',
          mimeType: 'image/jpeg',
          fileSize: 1,
        });
        const primary = new FakeStorageProvider();
        const backup = new FakeStorageProvider();
        const stored = await primary.upload(DASH_UPLOAD);
        await first.insert(photoRefs).values([
          {
            id: 'late-primary-ref',
            photoId: 'late-photo',
            providerId: 'late-primary',
            storageRef: stored.externalId,
            status: 'active',
          },
          {
            id: 'late-backup-ref',
            photoId: 'late-photo',
            providerId: 'late-backup',
            storageRef: '',
            status: 'pending',
          },
        ]);
        const registry = getStorageProviderRegistry();
        registry.createProviderInstance = async (row) =>
          row.id === 'late-backup' ? backup : primary;
        const cleanup = failingTwiceThenReal();
        const original = OdometerRepository.prototype.deleteEntryPhotos;
        const racedDelete = spyOn(
          OdometerRepository.prototype,
          'deleteEntryPhotos'
        ).mockImplementationOnce(async function (this: OdometerRepository, ...args) {
          const uploaded = await backup.upload(DASH_UPLOAD);
          const held = holdWhile((tx) =>
            tx
              .update(photoRefs)
              .set({ status: 'active', storageRef: uploaded.externalId })
              .where(eq(photoRefs.id, 'late-backup-ref'))
          );
          const outcome = await raceHeldWrite(held, () => original.apply(this, args));
          if (outcome instanceof Error) throw outcome;
          return outcome as string[];
        });
        try {
          await deleteTrip(userId, created, { keepOdometer: false, timeZone: 'UTC' }, first);
          expect(racedDelete).toHaveBeenCalled();
          expect(cleanup).toHaveBeenCalledTimes(3);
        } finally {
          racedDelete.mockRestore();
          cleanup.mockRestore();
        }
        try {
          expect(
            await first
              .select({ id: odometerEntries.id })
              .from(odometerEntries)
              .where(eq(odometerEntries.vehicleId, vehicleId))
          ).toEqual([]);
          expect(
            await first.select({ id: photoRefs.id, status: photoRefs.status }).from(photoRefs)
          ).toEqual([{ id: 'late-backup-ref', status: 'active' }]);
          expect(await primary.list('')).toEqual([]);
          expect(await backup.list('')).toHaveLength(1);
          expect(await photoService.countOrphanedPhotos(userId)).toBe(1);

          expect(await photoService.removeOrphanedPhotos(userId)).toEqual({
            removed: 1,
            failed: 0,
          });
          expect([await first.select().from(photos), await backup.list('')]).toEqual([[], []]);
        } finally {
          Reflect.deleteProperty(registry, 'createProviderInstance');
        }
      },
      TEST_TIMEOUT_MS
    );
  }
);
