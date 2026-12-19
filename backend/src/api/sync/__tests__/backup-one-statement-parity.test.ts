import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { eq } from 'drizzle-orm';
import { appContext, repos } from '../../../app-context';
import {
  odometerEntries,
  tripCheckins,
  trips,
  vehicleDrivers,
  vehicleFinancing,
  vehicles,
} from '../../../db/schema';
import { countStatements } from '../../../db/statement-count';
import {
  createTestApp,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { zipToBuffer } from '../../../utils/zip';
import { addGuestDriver } from '../../drivers/repository';
import {
  type FakePhotoStorage,
  installFakePhotoStorage,
} from '../../photos/__tests__/fake-photo-storage';
import { backupService } from '../backup';
import { restoreService } from '../restore';
import { latestPhotoRestore } from '../restore-photos';

const FIXTURE_DIR = join(import.meta.dir, 'fixtures', 'backup-3.2.0-photos');

let ctx: TestApp;
let storage: FakePhotoStorage;

beforeEach(async () => {
  ctx = await createTestApp();
  storage = await installFakePhotoStorage(ctx);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage.restore();
  ctx.close();
});

function fixtureZip(): Promise<Buffer> {
  const names = readdirSync(FIXTURE_DIR, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(FIXTURE_DIR, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
  return zipToBuffer(
    names.map((name) => ({
      name,
      data: readFileSync(join(FIXTURE_DIR, name)),
      store: name.startsWith('photos/'),
    }))
  );
}

type Backup = Awaited<ReturnType<typeof backupService.createBackup>>;

function checkinOn(tripId: string, vehicleId: string, userId: string, id: string) {
  return {
    id,
    tripId,
    vehicleId,
    userId,
    recordedAt: new Date('2024-05-01T12:00:00Z'),
    latE6: 47_606_234,
    lngE6: -122_332_178,
    locPrecision: 'exact' as const,
    kind: 'auto' as const,
  };
}

async function seedInsuranceDetails(prefix: string, policyId: string, termId: string) {
  await ctx.sql.run(
    "INSERT INTO insurance_coverages (id, term_id, code, deductible) VALUES (?, ?, 'collision', 50000)",
    [`${prefix}-coverage`, termId]
  );
  await ctx.sql.run(
    'INSERT INTO insurance_policy_drivers (id, policy_id, name, position) VALUES (?, ?, ?, 0)',
    [`${prefix}-named-driver`, policyId, 'Named']
  );
  await ctx.sql.run(
    "INSERT INTO insurance_term_discounts (id, term_id, label, amount) VALUES (?, ?, 'Multi-car', 2000)",
    [`${prefix}-discount`, termId]
  );
  return [`${prefix}-coverage`, `${prefix}-named-driver`, `${prefix}-discount`];
}

async function seedAnotherAccount(otherId: string, otherCar: string): Promise<string[]> {
  const db = appContext().asyncDb;
  await db.insert(vehicleFinancing).values({
    id: 'leak-financing',
    vehicleId: otherCar,
    provider: 'Bank',
    originalAmount: 500_000,
    termMonths: 24,
    startDate: new Date('2024-01-01T00:00:00Z'),
    paymentAmount: 20_000,
  });
  const policy = await repos().insurancePolicies.create(
    {
      company: 'Other carrier',
      terms: [
        {
          startDate: new Date('2024-01-01T00:00:00Z'),
          endDate: new Date('2025-01-01T00:00:00Z'),
          totalCost: 90_000,
          vehicleCoverage: { vehicleIds: [otherCar] },
        },
      ],
    },
    otherId
  );
  const claim = await repos().insuranceClaims.create(policy.id, {
    claimDate: new Date('2024-07-01T00:00:00Z'),
    claimType: 'glass',
  });
  const details = await seedInsuranceDetails('leak', policy.id, policy.terms[0]?.id as string);
  await db.insert(odometerEntries).values({
    id: 'leak-odometer',
    vehicleId: otherCar,
    userId: otherId,
    odometer: 40_000,
    recordedAt: new Date('2024-03-01T00:00:00Z'),
  });
  await db.insert(trips).values({
    id: 'leak-trip',
    vehicleId: otherCar,
    userId: otherId,
    startOdometer: 40_000,
    endOdometer: 40_010,
    purpose: 'business',
    tripDate: new Date('2024-03-01T12:00:00Z'),
  });
  await db.insert(tripCheckins).values(checkinOn('leak-trip', otherCar, otherId, 'leak-checkin'));
  await db.insert(vehicleDrivers).values({
    id: 'leak-driver',
    vehicleId: otherCar,
    name: 'Other driver',
    createdBy: otherId,
  });
  await ctx.sql.run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status) VALUES ('leak-provider', ?, 'storage', 'fake', 'Other storage', 'unused', 'active')",
    [otherId]
  );
  await ctx.sql.run(
    "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES ('leak-photo', ?, 'vehicle', ?, 'other.jpg', 'image/jpeg', 10)",
    [otherId, otherCar]
  );
  await ctx.sql.run(
    "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES ('leak-ref', 'leak-photo', 'leak-provider', 'other/ref', 'active')",
    []
  );
  const { reminder } = await repos().reminders.createWithVehicles(
    {
      userId: otherId,
      name: 'Other reminder',
      type: 'notification',
      frequency: 'monthly',
      startDate: new Date('2024-01-01T00:00:00Z'),
    },
    [otherCar]
  );
  const notification = await repos().reminders.createMileageNotification(
    reminder.id,
    otherId,
    50_000
  );
  expect(notification).not.toBeNull();
  await ctx.sql.run(
    "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES ('leak-share', ?, ?, ?, 'viewer', 'accepted')",
    [otherCar, otherId, ctx.user.id]
  );
  return [
    otherCar,
    'leak-financing',
    policy.id,
    ...policy.terms.map((term) => term.id),
    claim.id,
    ...details,
    'leak-odometer',
    'leak-trip',
    'leak-checkin',
    'leak-driver',
    'leak-provider',
    'leak-photo',
    'leak-ref',
    reminder.id,
    notification?.id as string,
    'leak-share',
  ];
}

function comparable(backup: Backup) {
  const { metadata, ...tables } = backup;
  const byId = (rows: unknown[]) =>
    [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return {
    storageProviders: metadata.storageProviders,
    tables: Object.fromEntries(
      Object.entries(tables).map(([name, rows]) => [name, byId(rows as unknown[])])
    ),
    termVehicleOrder: backup.insuranceTermVehicles.map((row) => `${row.termId}:${row.vehicleId}`),
  };
}

describe.skipIf(!ON_POSTGRES)('the one-statement backup read', () => {
  test('exports exactly what the snapshot transaction exports, in one statement', async () => {
    const restored = await restoreService.restoreFromBackup(
      ctx.user.id,
      await fixtureZip(),
      'replace'
    );
    expect(restored.success, JSON.stringify(restored)).toBe(true);
    for (let i = 0; i < 500 && !latestPhotoRestore(ctx.user.id)?.finished; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(latestPhotoRestore(ctx.user.id)?.restored).toBe(1);
    const db = appContext().asyncDb;
    const [car] = await db.select().from(vehicles).where(eq(vehicles.userId, ctx.user.id));
    await db.insert(vehicleFinancing).values({
      vehicleId: car?.id as string,
      provider: 'Bank',
      originalAmount: 1_000_000,
      termMonths: 36,
      startDate: new Date('2024-01-01T00:00:00Z'),
      paymentAmount: 30_000,
    });
    const carId = car?.id as string;
    const policy = await repos().insurancePolicies.create(
      {
        company: 'Carrier',
        terms: [
          {
            startDate: new Date('2024-01-01T00:00:00Z'),
            endDate: new Date('2025-01-01T00:00:00Z'),
            totalCost: 120_000,
            vehicleCoverage: { vehicleIds: [carId] },
          },
        ],
      },
      ctx.user.id
    );
    await repos().insuranceClaims.create(policy.id, {
      claimDate: new Date('2024-06-01T00:00:00Z'),
      claimType: 'collision',
    });
    await seedInsuranceDetails('own', policy.id, policy.terms[0]?.id as string);
    const { reminder } = await repos().reminders.createWithVehicles(
      {
        userId: ctx.user.id,
        name: 'Oil',
        type: 'notification',
        frequency: 'monthly',
        startDate: new Date('2024-01-01T00:00:00Z'),
      },
      [carId]
    );
    await repos().reminders.createMileageNotification(reminder.id, ctx.user.id, 20_000);
    const trip = await ctx.authed('POST', '/api/v1/trips', {
      vehicleId: carId,
      startOdometer: 100_000,
      endOdometer: 100_050,
      purpose: 'business',
      tripDate: '2024-05-01T12:00:00.000Z',
    });
    expect(trip.status).toBe(201);
    const tripId = ((await trip.json()) as { data: { id: string } }).data.id;
    await db.insert(tripCheckins).values(checkinOn(tripId, carId, ctx.user.id, 'own-checkin'));
    await addGuestDriver(db, carId, { name: 'Guest' }, ctx.user.id);
    const member = await createInvitee(ctx, 'backup-member');
    await shareCar(ctx, carId, member, 'viewer');
    const otherCar = await member.request('POST', '/api/v1/vehicles', {
      make: 'Other',
      model: 'Owner',
      year: 2021,
    });
    expect(otherCar.status).toBe(201);
    const otherCarId = ((await otherCar.json()) as { data: { id: string } }).data.id;
    const leaks = await seedAnotherAccount(member.id, otherCarId);
    await db
      .insert(tripCheckins)
      .values(checkinOn(tripId, otherCarId, member.id, 'leak-same-trip-id'));
    leaks.push('leak-same-trip-id');
    const unnamed = await createInvitee(ctx, 'backup-unnamed');
    await ctx.sql.run(
      "INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES (?, ?, ?, ?, 'viewer', 'accepted')",
      ['share-unnamed', carId, ctx.user.id, unnamed.id]
    );
    const service = backupService as unknown as {
      readBackup: (db: unknown, userId: string) => Promise<Backup>;
    };
    const viaTransaction = await db.transaction((tx) => service.readBackup(tx, ctx.user.id), {
      behavior: 'deferred',
    });
    const { result: viaOne, statements } = await countStatements(() =>
      backupService.createBackup(ctx.user.id)
    );
    expect(statements).toBe(1);
    expect(comparable(viaOne)).toEqual(comparable(viaTransaction));
    const exported = JSON.stringify(viaOne);
    expect(leaks.filter((marker) => exported.includes(marker))).toEqual([]);
    const filled = Object.entries(viaTransaction).flatMap(([name, rows]) =>
      name !== 'metadata' && (rows as unknown[]).length > 0 ? [name] : []
    );
    expect(filled).toEqual(expect.arrayContaining(['vehicles', 'expenses', 'financing', 'photos']));
    expect(filled.sort()).toEqual(
      Object.keys(viaTransaction)
        .filter((name) => name !== 'metadata')
        .sort()
    );
  });
});
