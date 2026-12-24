import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { logger } from '../../../utils/logger';
import { referenceApp } from '../../odometer/__tests__/reference/app';
import * as photoService from '../../photos/photo-service';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import * as tripService from '../service';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function tripWithOdometerPhoto(): Promise<string> {
  const vehRes = await ctx.authed('POST', '/api/v1/vehicles', {
    make: 'Honda',
    model: 'Fit',
    year: 2014,
  });
  const vehicle = await json<DataEnvelope<{ id: string }>>(vehRes);
  expect(vehRes.status, JSON.stringify(vehicle)).toBe(201);
  const tripRes = await ctx.authed('POST', '/api/v1/trips', {
    vehicleId: vehicle.data.id,
    startOdometer: 500,
    endOdometer: 620,
    purpose: 'business',
    tripDate: '2026-05-01T00:00:00.000Z',
  });
  const trip = await json<DataEnvelope<{ id: string }>>(tripRes);
  expect(tripRes.status, JSON.stringify(trip)).toBe(201);
  const entry = (await ctx.sql.get('SELECT id FROM odometer_entries')) as { id: string };
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('photo-dash', ?, 'odometer_entry', ?, 'dash.jpg', 'image/jpeg', 1)`,
    [ctx.user.id, entry.id]
  );
  return trip.data.id;
}

async function addManualReading(tripId: string, odometer: number): Promise<void> {
  const { vehicle_id } = (await ctx.sql.get('SELECT vehicle_id FROM trips WHERE id = ?', [
    tripId,
  ])) as { vehicle_id: string };
  const res = await ctx.authed('POST', `/api/v1/odometer/${vehicle_id}`, {
    odometer,
    recordedAt: '2026-05-01T00:01:00.000Z',
  });
  expect(res.status).toBe(201);
}

async function photoCount(): Promise<number> {
  return ((await ctx.sql.get('SELECT COUNT(*) AS n FROM photos')) as { n: number }).n;
}

function failTwiceThenRun() {
  const real = photoService.tryDeleteStoredPhotoObjects;
  return spyOn(photoService, 'tryDeleteStoredPhotoObjects')
    .mockImplementationOnce(() => Promise.reject(new Error('database is locked')))
    .mockImplementationOnce(() => Promise.reject(new Error('database is locked')))
    .mockImplementation(real);
}

describe('a trip photo cleanup that fails briefly is retried', () => {
  test('moving the trip end onto an existing reading still removes the replaced entry photo', async () => {
    const tripId = await tripWithOdometerPhoto();
    await addManualReading(tripId, 650);
    const spy = failTwiceThenRun();
    try {
      const res = await ctx.authed('PUT', `/api/v1/trips/${tripId}`, { endOdometer: 650 });
      expect(res.status).toBeLessThan(300);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
    expect(await photoCount()).toBe(0);
  });

  test('deleting the trip with keepOdometer=false still removes the entry photo', async () => {
    const tripId = await tripWithOdometerPhoto();
    const spy = failTwiceThenRun();
    try {
      const res = await ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`);
      expect(res.status).toBeLessThan(300);
      expect(spy).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
    }
    expect(await photoCount()).toBe(0);
  });

  test('a cleanup that keeps failing gives up after three tries and logs the entry ids', async () => {
    const tripId = await tripWithOdometerPhoto();
    const entryId = ((await ctx.sql.get('SELECT id FROM odometer_entries')) as { id: string }).id;
    await addManualReading(tripId, 700);
    const spy = spyOn(photoService, 'tryDeleteStoredPhotoObjects').mockRejectedValue(
      new Error('storage down')
    );
    const warn = spyOn(logger, 'warn');
    try {
      const res = await ctx.authed('PUT', `/api/v1/trips/${tripId}`, { endOdometer: 700 });
      expect(res.status).toBeLessThan(300);
      expect(spy).toHaveBeenCalledTimes(3);
      const gaveUp = warn.mock.calls.find(([message]) =>
        String(message).includes('trip photo cleanup gave up')
      );
      expect(gaveUp?.[1]).toMatchObject({ tripId, odometerEntryIds: [entryId], attempts: 3 });
    } finally {
      spy.mockRestore();
      warn.mockRestore();
    }
    expect(await photoCount()).toBe(1);
  });
});

interface StoredDash {
  storage: FakeStorageProvider;
  files: () => Promise<string[]>;
  restore: () => void;
}

async function storeDashPhoto(): Promise<StoredDash> {
  const providerId = 'dash-store';
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 's3', 'Test storage', 'unused', 'active')`,
    [providerId, ctx.user.id]
  );
  const storage = new FakeStorageProvider();
  const file = await storage.upload({
    fileName: 'dash.jpg',
    buffer: Buffer.from('dash'),
    mimeType: 'image/jpeg',
    entityType: 'odometer_entry',
    entityId: 'photo-dash',
    pathHint: 'photos',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES ('photo-dash-ref', 'photo-dash', ?, ?, 'active')`,
    [providerId, file.externalId]
  );
  const registry = getStorageProviderRegistry();
  registry.createProviderInstance = async () => storage;
  return {
    storage,
    files: async () => (await storage.list('')).map((stored) => stored.key),
    restore: () => Reflect.deleteProperty(registry, 'createProviderInstance'),
  };
}

const devApp = referenceApp();

const deleteOn = {
  current: (path: string) => ctx.authed('DELETE', path),
  dev: (path: string) =>
    devApp.request(path, {
      method: 'DELETE',
      headers: { 'Sec-Fetch-Site': 'same-origin', Cookie: ctx.cookie },
    }),
};

const cleanupStep = {
  current: () => spyOn(photoService, 'tryDeleteStoredPhotoObjects'),
  dev: () => spyOn(photoService, 'deletePhotosForEntities'),
};

describe('a trip delete whose stored-photo cleanup never runs leaves the photo recoverable', () => {
  for (const app of ['current', 'dev'] as const) {
    test(`the photo row, its ref and the stored file stay for orphan cleanup (${app})`, async () => {
      const tripId = await tripWithOdometerPhoto();
      const stored = await storeDashPhoto();
      const failing = cleanupStep[app]().mockRejectedValue(new Error('backend stopped'));
      try {
        const res = await deleteOn[app](`/api/v1/trips/${tripId}?keepOdometer=false`);
        expect(res.status, await res.text()).toBe(200);
        expect(failing).toHaveBeenCalledTimes(3);
      } finally {
        failing.mockRestore();
      }
      try {
        expect(await ctx.sql.get('SELECT COUNT(*) AS n FROM odometer_entries')).toEqual({ n: 0 });
        expect(await ctx.sql.all('SELECT id FROM photo_refs')).toEqual([{ id: 'photo-dash-ref' }]);
        expect(await stored.files()).toHaveLength(1);
        expect(await photoService.countOrphanedPhotos(ctx.user.id)).toBe(1);

        expect(await photoService.removeOrphanedPhotos(ctx.user.id)).toEqual({
          removed: 1,
          failed: 0,
        });
        expect([await photoCount(), await stored.files()]).toEqual([0, []]);
      } finally {
        stored.restore();
      }
    });
  }
});

const refusedCleanups = [
  {
    name: 'deleting the trip with its reading',
    send: (tripId: string) => ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`),
  },
  {
    name: 'moving the trip end onto an existing reading',
    send: async (tripId: string) => {
      await addManualReading(tripId, 650);
      return ctx.authed('PUT', `/api/v1/trips/${tripId}`, { endOdometer: 650 });
    },
  },
];

describe('a storage provider that refuses the delete leaves the replaced photo recoverable', () => {
  for (const { name, send } of refusedCleanups) {
    test(`${name} keeps the photo row, its ref and the file for orphan cleanup`, async () => {
      const tripId = await tripWithOdometerPhoto();
      const replaced = ((await ctx.sql.get('SELECT id FROM odometer_entries')) as { id: string })
        .id;
      const stored = await storeDashPhoto();
      const refusing = spyOn(stored.storage, 'delete').mockRejectedValue(
        new Error('provider unavailable')
      );
      try {
        const res = await send(tripId);
        expect(res.status, await res.text()).toBe(200);
        expect(refusing).toHaveBeenCalledTimes(3);
      } finally {
        refusing.mockRestore();
      }
      try {
        expect(
          await ctx.sql.get('SELECT COUNT(*) AS n FROM odometer_entries WHERE id = ?', [replaced])
        ).toEqual({ n: 0 });
        expect(await ctx.sql.all('SELECT id FROM photo_refs')).toEqual([{ id: 'photo-dash-ref' }]);
        expect(await stored.files()).toHaveLength(1);
        expect(await photoService.countOrphanedPhotos(ctx.user.id)).toBe(1);

        expect(await photoService.removeOrphanedPhotos(ctx.user.id)).toEqual({
          removed: 1,
          failed: 0,
        });
        expect([await photoCount(), await stored.files()]).toEqual([0, []]);
      } finally {
        stored.restore();
      }
    });
  }
});

async function addPendingBackup(primary: FakeStorageProvider): Promise<FakeStorageProvider> {
  const backupId = 'dash-backup';
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 's3', 'Backup storage', 'unused', 'active')`,
    [backupId, ctx.user.id]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES ('photo-dash-backup', 'photo-dash', ?, '', 'pending')`,
    [backupId]
  );
  const backup = new FakeStorageProvider();
  getStorageProviderRegistry().createProviderInstance = async (row) =>
    row.id === backupId ? backup : primary;
  return backup;
}

async function finishBackupUpload(backup: FakeStorageProvider): Promise<void> {
  const file = await backup.upload({
    fileName: 'dash.jpg',
    buffer: Buffer.from('dash'),
    mimeType: 'image/jpeg',
    entityType: 'odometer_entry',
    entityId: 'photo-dash',
    pathHint: 'photos',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `UPDATE photo_refs SET status = 'active', storage_ref = ? WHERE id = 'photo-dash-backup'`,
    [file.externalId]
  );
}

const backupFinishesFirst = {
  current: (backup: FakeStorageProvider) => {
    const real = photoService.tryDeleteStoredPhotoObjects;
    return spyOn(photoService, 'tryDeleteStoredPhotoObjects').mockImplementationOnce(
      async (...args) => {
        await finishBackupUpload(backup);
        return real(...args);
      }
    );
  },
  dev: (backup: FakeStorageProvider) => {
    const real = photoService.deletePhotosForEntities;
    return spyOn(photoService, 'deletePhotosForEntities').mockImplementationOnce(
      async (...args) => {
        await finishBackupUpload(backup);
        return real(...args);
      }
    );
  },
};

describe('a backup that finishes uploading while the trip is deleted is not lost', () => {
  for (const app of ['current', 'dev'] as const) {
    test(`the backup file is deleted from storage or its ref stays recoverable (${app})`, async () => {
      const tripId = await tripWithOdometerPhoto();
      const stored = await storeDashPhoto();
      const backup = await addPendingBackup(stored.storage);
      const spy = backupFinishesFirst[app](backup);
      try {
        const res = await deleteOn[app](`/api/v1/trips/${tripId}?keepOdometer=false`);
        expect(res.status, await res.text()).toBe(200);
      } finally {
        spy.mockRestore();
      }
      try {
        const backupFiles = (await backup.list('')).map((file) => file.key);
        const backupRefs = await ctx.sql.all(
          `SELECT id FROM photo_refs WHERE id = 'photo-dash-backup'`
        );
        expect(
          backupFiles.length === 0 || backupRefs.length === 1,
          JSON.stringify({ backupFiles, backupRefs })
        ).toBe(true);
        expect(await stored.files()).toEqual([]);
        await photoService.removeOrphanedPhotos(ctx.user.id);
        expect([await photoCount(), (await backup.list('')).length]).toEqual([0, 0]);
      } finally {
        stored.restore();
      }
    });
  }
});

function backupFinishesOnTheLastCleanupAttempt(backup: FakeStorageProvider) {
  const real = photoService.tryDeleteStoredPhotoObjects;
  return spyOn(photoService, 'tryDeleteStoredPhotoObjects')
    .mockImplementationOnce(() => Promise.reject(new Error('database is locked')))
    .mockImplementationOnce(() => Promise.reject(new Error('database is locked')))
    .mockImplementationOnce(async (...args) => {
      await finishBackupUpload(backup);
      return real(...args);
    });
}

const tripDeletePaths = {
  'one statement': () => undefined,
  locked: () => spyOn(tripService.oneStatementTrip, 'delete').mockResolvedValue(null),
};

describe('a backup that finishes uploading after the photo snapshot survives the trip delete', () => {
  for (const [path, choose] of Object.entries(tripDeletePaths)) {
    test(`its ref and file stay for orphan cleanup (${path})`, async () => {
      const tripId = await tripWithOdometerPhoto();
      const stored = await storeDashPhoto();
      const backup = await addPendingBackup(stored.storage);
      const forced = choose();
      const cleanup = backupFinishesOnTheLastCleanupAttempt(backup);
      try {
        const res = await ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`);
        expect(res.status, await res.text()).toBe(200);
        expect(cleanup).toHaveBeenCalledTimes(3);
      } finally {
        cleanup.mockRestore();
        forced?.mockRestore();
      }
      try {
        expect(await ctx.sql.get('SELECT COUNT(*) AS n FROM odometer_entries')).toEqual({ n: 0 });
        expect(await ctx.sql.all('SELECT id, status FROM photo_refs')).toEqual([
          { id: 'photo-dash-backup', status: 'active' },
        ]);
        expect(await stored.files()).toEqual([]);
        expect(await backup.list('')).toHaveLength(1);
        expect(await photoService.countOrphanedPhotos(ctx.user.id)).toBe(1);

        expect(await photoService.removeOrphanedPhotos(ctx.user.id)).toEqual({
          removed: 1,
          failed: 0,
        });
        expect([await photoCount(), await backup.list('')]).toEqual([0, []]);
      } finally {
        stored.restore();
      }
    });
  }
});

async function addActiveBackup(primary: FakeStorageProvider): Promise<FakeStorageProvider> {
  const backup = await addPendingBackup(primary);
  await finishBackupUpload(backup);
  return backup;
}

function failsOnAMissingFile(storage: FakeStorageProvider) {
  const realDelete = storage.delete.bind(storage);
  return spyOn(storage, 'delete').mockImplementation(async (ref) => {
    if ((await storage.getExternalUrl(ref)) === null) throw new Error('404: file not found');
    return realDelete(ref);
  });
}

const PHOTO_REF_WRITE = /^(delete from|update|insert into) "photo_refs"/;
const GATED_REF_DELETE = ON_POSTGRES
  ? /^delete from "photo_refs" where \(exists \(select 1 from "vehicles" where \("vehicles"\."id" = \$1 and "vehicles"\."user_id" = \$2\) for no key update\) and /
  : /^delete from "photo_refs" where \(exists \(select 1 from "vehicles" where \("vehicles"\."id" = \? and "vehicles"\."user_id" = \?\)\) and /;

describe('a trip delete where one provider removes the file and another keeps refusing', () => {
  test('orphan cleanup later removes the photo once the refusing provider recovers', async () => {
    const tripId = await tripWithOdometerPhoto();
    const stored = await storeDashPhoto();
    const backup = await addActiveBackup(stored.storage);
    const drive = failsOnAMissingFile(stored.storage);
    const refusing = spyOn(backup, 'delete').mockRejectedValue(new Error('backup unavailable'));
    try {
      const trace = await traceRequest(
        () => ctx.authed('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`),
        false
      );
      expect(trace.status, trace.sql.join('\n')).toBe(200);
      expect(refusing).toHaveBeenCalledTimes(3);
      const refWrites = trace.sql.filter((text) => PHOTO_REF_WRITE.test(text));
      expect(refWrites.length, trace.sql.join('\n')).toBeGreaterThan(0);
      for (const write of refWrites) expect(write).toMatch(GATED_REF_DELETE);
    } finally {
      refusing.mockRestore();
    }
    try {
      expect(await ctx.sql.get('SELECT COUNT(*) AS n FROM odometer_entries')).toEqual({ n: 0 });
      expect(await ctx.sql.all('SELECT id FROM photo_refs')).toEqual([{ id: 'photo-dash-backup' }]);
      expect(await stored.files()).toEqual([]);
      expect(await backup.list('')).toHaveLength(1);
      expect(await photoService.countOrphanedPhotos(ctx.user.id)).toBe(1);

      expect(await photoService.removeOrphanedPhotos(ctx.user.id)).toEqual({
        removed: 1,
        failed: 0,
      });
      expect([
        await photoCount(),
        await backup.list(''),
        await ctx.sql.all('SELECT id FROM photo_refs'),
      ]).toEqual([0, [], []]);
    } finally {
      drive.mockRestore();
      stored.restore();
    }
  });
});
