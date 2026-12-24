import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee, type Invitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { seedVehicle } from '../../../test-helpers/seed';
import * as photoService from '../../photos/photo-service';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import { oneStatementTrip } from '../../trips/service';

let ctx: TestApp;
let car: string;
let member: Invitee;
let storage: FakeStorageProvider;
let readingId: string;
let tripId: string;
let restoreRegistry: () => void;

const OLD_STORE = 'old-owner-store';

async function created(path: string, body: object): Promise<string> {
  const res = await ctx.authed('POST', path, body);
  const parsed = await json<DataEnvelope<{ id: string }>>(res);
  expect(res.status, JSON.stringify(parsed)).toBe(201);
  return parsed.data.id;
}

async function oldOwnerPhoto(photoId: string, entryId: string): Promise<void> {
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, 'odometer_entry', ?, 'dash.jpg', 'image/jpeg', 4)`,
    [photoId, ctx.user.id, entryId]
  );
  const file = await storage.upload({
    fileName: `${photoId}.jpg`,
    buffer: Buffer.from(photoId),
    mimeType: 'image/jpeg',
    entityType: 'odometer_entry',
    entityId: entryId,
    pathHint: 'photos',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, ?, ?, 'active')`,
    [`${photoId}-ref`, photoId, OLD_STORE, file.externalId]
  );
}

async function handOverWithoutPhotos(): Promise<void> {
  const offered = await ctx.authed('POST', '/api/v1/transfers', {
    vehicleId: car,
    toUserId: member.id,
    copyPhotos: false,
  });
  const offer = await json<DataEnvelope<{ id: string }>>(offered);
  expect(offered.status, JSON.stringify(offer)).toBe(201);
  const accepted = await member.request('POST', `/api/v1/transfers/${offer.data.id}/accept`);
  expect(accepted.status, await accepted.clone().text()).toBe(200);
}

async function oldOwnerPhotos(): Promise<unknown> {
  return {
    photos: await ctx.sql.all('SELECT id, user_id FROM photos ORDER BY id'),
    refs: await ctx.sql.all('SELECT id FROM photo_refs ORDER BY id'),
    files: (await storage.list('')).map((file) => file.key).sort(),
  };
}

beforeEach(async () => {
  ctx = await createTestApp();
  storage = new FakeStorageProvider();
  const registry = getStorageProviderRegistry();
  registry.createProviderInstance = async () => storage;
  restoreRegistry = () => Reflect.deleteProperty(registry, 'createProviderInstance');
  car = await seedVehicle(ctx, { extra: { initialMileage: 1_000 } });
  member = await createInvitee(ctx, 'handover-recipient', 'Sam');
  await shareCar(ctx, car, member, 'editor');
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', 's3', 'Old owner storage', 'unused', 'active')`,
    [OLD_STORE, ctx.user.id]
  );
  readingId = await created(`/api/v1/odometer/${car}`, {
    odometer: 3_000,
    recordedAt: '2025-01-10T12:00:00.000Z',
  });
  tripId = await created('/api/v1/trips', {
    vehicleId: car,
    startOdometer: 3_000,
    endOdometer: 3_200,
    purpose: 'business',
    tripDate: '2025-01-12T12:00:00.000Z',
  });
  const tripReading = (await ctx.sql.get(
    'SELECT id FROM odometer_entries WHERE source_trip_id = ?',
    [tripId]
  )) as { id: string };
  await oldOwnerPhoto('reading-photo', readingId);
  await oldOwnerPhoto('trip-photo', tripReading.id);
  await handOverWithoutPhotos();
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  restoreRegistry();
  return ctx.close();
});

function forwardedToCleanup() {
  const forwarded: string[] = [];
  const odometer = repos().odometer;
  const realRowDelete = odometer.deleteEntryPhotos.bind(odometer);
  const realTry = photoService.tryDeleteStoredPhotoObjects;
  const realDelete = photoService.deleteStoredPhotoObjects;
  const spies = [
    spyOn(odometer, 'deleteEntryPhotos').mockImplementation(async (photoIds, ...rest) => {
      forwarded.push(...photoIds);
      return realRowDelete(photoIds, ...rest);
    }),
    spyOn(photoService, 'tryDeleteStoredPhotoObjects').mockImplementation(async (refs, ...rest) => {
      forwarded.push(...refs.map((ref) => ref.id));
      return realTry(refs, ...rest);
    }),
    spyOn(photoService, 'deleteStoredPhotoObjects').mockImplementation(async (refs, ...rest) => {
      forwarded.push(...refs.map((ref) => ref.id));
      return realDelete(refs, ...rest);
    }),
  ];
  return { forwarded, spies };
}

const paths = [
  { name: 'one-statement path', spies: () => [] },
  {
    name: 'locked fallback',
    spies: () => [
      spyOn(repos().odometer, 'deleteInOneStatement').mockResolvedValue(null),
      spyOn(oneStatementTrip, 'delete').mockResolvedValue(null),
    ],
  },
];

describe("deleting a handed-over car's readings leaves the former owner's photos alone", () => {
  for (const { name, spies } of paths) {
    test(`a reading and a trip with its reading are deleted on the ${name}`, async () => {
      const before = await oldOwnerPhotos();
      expect(before).toMatchObject({
        refs: [{ id: 'reading-photo-ref' }, { id: 'trip-photo-ref' }],
      });
      const cleanup = forwardedToCleanup();
      const active = [...spies(), ...cleanup.spies];
      try {
        const reading = await member.request('DELETE', `/api/v1/odometer/${readingId}`);
        expect(reading.status, await reading.clone().text()).toBe(200);
        const trip = await member.request('DELETE', `/api/v1/trips/${tripId}?keepOdometer=false`);
        expect(trip.status, await trip.clone().text()).toBe(200);
      } finally {
        for (const spy of active) spy.mockRestore();
      }

      expect(await ctx.sql.all('SELECT id FROM odometer_entries')).toEqual([]);
      expect(cleanup.forwarded).toEqual([]);
      expect(await oldOwnerPhotos()).toEqual(before);
    });
  }
});
