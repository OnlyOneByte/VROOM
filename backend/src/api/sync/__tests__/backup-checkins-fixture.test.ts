import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appContext } from '../../../app-context';
import { tripCheckins } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import { backupService } from '../backup';
import { restoreService } from '../restore';

const FIXTURE_DIR = join(import.meta.dir, 'fixtures', 'backup-3.3.0-checkins');
const FIXTURE_SHA256 = 'bf04cb600677ea8fb3260276006807d112faaa34be4b2fba5f13a198ab442742';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function fixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR).sort();
}

function fixtureZip(
  edit: (name: string, content: string) => string = (_, c) => c,
  extra: Record<string, string> = {}
): Buffer {
  const zip = new ZipArchive();
  for (const name of fixtureFiles()) {
    const content = edit(name, readFileSync(join(FIXTURE_DIR, name), 'utf-8'));
    zip.addFile(name, Buffer.from(content, 'utf-8'));
  }
  for (const [name, content] of Object.entries(extra)) {
    zip.addFile(name, Buffer.from(content, 'utf-8'));
  }
  return zip.toBuffer();
}

const tripReading = (tripId: string) =>
  [
    'id,vehicleId,userId,odometer,recordedAt,sourceTripId',
    `"odo-trip","veh-1","test-user-1","1042","2026-12-06T10:30:00.000Z","${tripId}"`,
    '"odo-plain","veh-1","test-user-1","900","2026-12-01T10:00:00.000Z",',
  ].join('\n');

const settings = (body: object) => ctx.authed('PUT', '/api/v1/settings', body);

const checkins = () =>
  ctx.sql.all<{ id: string; lat_e6: unknown; loc_precision: string }>(
    'SELECT id, lat_e6, loc_precision FROM trip_checkins ORDER BY id'
  );

async function restore(zip: Buffer) {
  const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
  expect(result.success, JSON.stringify(result)).toBe(true);
  return result;
}

describe('the frozen 3.3.0 backup fixture with trip check-ins', () => {
  test('is unchanged: add a new fixture for a new format instead of editing this one', () => {
    const hash = createHash('sha256');
    for (const name of fixtureFiles()) {
      hash.update(`${name}\0`);
      hash.update(readFileSync(join(FIXTURE_DIR, name)));
      hash.update('\0');
    }
    expect(hash.digest('hex')).toBe(FIXTURE_SHA256);
  });

  test('restores check-ins at the account’s current precision', async () => {
    expect((await settings({ locationEnabled: true, locationPrecision: 'approx' })).status).toBe(
      200
    );
    const result = await restore(fixtureZip());
    expect(result.imported?.tripCheckins).toBe(2);
    expect(
      (await checkins()).map((row) => [row.id, Number(row.lat_e6), row.loc_precision])
    ).toEqual([
      ['chk-1', 47_610_000, 'approx'],
      ['chk-2', 47_610_000, 'approx'],
    ]);
  });

  test('keeps no check-ins while the account’s location is off', async () => {
    const result = await restore(fixtureZip());
    expect(result.imported?.trips).toBe(1);
    expect(result.imported?.tripCheckins).toBe(0);
    expect(await checkins()).toEqual([]);
  });

  test('round-trips: an export carries the check-ins and restores them again', async () => {
    expect((await settings({ locationEnabled: true })).status).toBe(200);
    await restore(fixtureZip());
    const exported = await backupService.exportAsZip(ctx.user.id);
    expect(new ZipArchive(exported).readAsText('trip_checkins.csv')).toContain('chk-2');
    await restore(exported);
    expect((await checkins()).map((row) => row.id)).toEqual(['chk-1', 'chk-2']);
  });

  test('an export leaves out another account’s check-ins that carry one of its trip ids', async () => {
    expect((await settings({ locationEnabled: true })).status).toBe(200);
    await restore(fixtureZip());
    const other = await createInvitee(ctx, 'checkins-other');
    const car = await other.request('POST', '/api/v1/vehicles', {
      make: 'Other',
      model: 'Car',
      year: 2020,
    });
    const carId = ((await car.json()) as { data: { id: string } }).data.id;
    await appContext()
      .asyncDb.insert(tripCheckins)
      .values({
        id: 'chk-other',
        tripId: 'trip-1',
        vehicleId: carId,
        userId: other.id,
        recordedAt: new Date('2024-06-01T12:00:00Z'),
        latE6: 1,
        lngE6: 1,
        locPrecision: 'exact',
        kind: 'auto',
      });
    const exported = await backupService.exportAsZip(ctx.user.id);
    expect(new ZipArchive(exported).readAsText('trip_checkins.csv')).not.toContain('chk-other');
  });

  test('a backup trip with the id of a trip in progress is not restored, nor are its check-ins', async () => {
    expect((await settings({ locationEnabled: true })).status).toBe(200);
    const other = await createInvitee(ctx, 'checkins-driver');
    const car = await other.request('POST', '/api/v1/vehicles', {
      make: 'Other',
      model: 'Car',
      year: 2020,
    });
    const carId = ((await car.json()) as { data: { id: string } }).data.id;
    const started = await other.request('POST', '/api/v1/trips/active', {
      vehicleId: carId,
      startOdometer: 10,
      purpose: 'business',
      startedAt: '2024-06-01T09:00:00.000Z',
    });
    expect(started.status).toBe(201);
    const draftId = ((await started.json()) as { data: { id: string } }).data.id;
    const result = await restore(
      fixtureZip((_, content) => content.replaceAll('"trip-1"', `"${draftId}"`), {
        'odometer_entries.csv': tripReading(draftId),
      })
    );
    expect(result.imported?.trips).toBe(0);
    expect(result.imported?.tripCheckins).toBe(0);
    expect(result.skipped).toEqual({ trips: 1 });
    const readings = await ctx.sql.all<{ id: string }>(
      "SELECT id FROM odometer_entries WHERE vehicle_id = 'veh-1'"
    );
    expect(readings.map((row) => row.id)).toEqual(['odo-plain']);
    const ended = await other.request('POST', `/api/v1/trips/active/${draftId}/end`, {
      vehicleId: carId,
      endOdometer: 20,
      tripDate: '2024-06-01T12:00:00.000Z',
      endedAt: '2024-06-01T10:00:00.000Z',
    });
    expect(ended.status).toBe(201);
  });

  test('a check-in on a trip that is not in the backup is refused before anything is wiped', async () => {
    const orphan = fixtureZip((name, content) =>
      name === 'trip_checkins.csv' ? content.replaceAll('"trip-1"', '"trip-x"') : content
    );
    await restore(fixtureZip());
    const refused = await restoreService
      .restoreFromBackup(ctx.user.id, orphan, 'replace')
      .then(() => [] as string[])
      .catch((error: { details?: string[] }) => error.details ?? [String(error)]);
    expect(refused.join('\n')).toContain("references a trip that isn't in the backup");
    const kept = await ctx.sql.get<{ n: unknown }>('SELECT COUNT(*) AS n FROM trips');
    expect(Number(kept?.n)).toBe(1);
  });
});
