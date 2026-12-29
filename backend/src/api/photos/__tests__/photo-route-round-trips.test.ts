import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  FakePhotosStore,
  makeFakePhotosClient,
} from '../../../test-helpers/fake-google-photos-client';
import {
  createTestApp,
  type DataEnvelope,
  json,
  ON_POSTGRES,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { createInvitee } from '../../../test-helpers/invitee';
import { shareCar } from '../../../test-helpers/members';
import { type QueryTrace, traceRequest } from '../../../test-helpers/query-trace';
import { encrypt } from '../../../utils/encryption';
import { GooglePhotosService } from '../../providers/services/google-photos-service';
import { clearReceiptDraftCache } from '../receipt-draft-cache';
import { setPhotosServiceBuilderForTest } from '../receipt-drafts-route';
import {
  FAKE_PROVIDER_ID,
  type FakePhotoStorage,
  installFakePhotoStorage,
} from './fake-photo-storage';

type Count = { roundTrips: number; detached: number };
type Measured = Record<'sqlite' | 'postgres', Count>;

const DB = ON_POSTGRES ? 'postgres' : 'sqlite';
const CAR = 'trip-car';
const JUNE_2024 = 1_717_200_000;
const realFetch = globalThis.fetch;
const generatedCredential = (): string => crypto.randomUUID();

let ctx: TestApp;
let storage: FakePhotoStorage;

beforeEach(async () => {
  ctx = await createTestApp();
  await ctx.sql.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES (?, ?, 'Toyota', 'Camry', 2022)",
    [CAR, ctx.user.id]
  );
  storage = await installFakePhotoStorage(ctx);
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  setPhotosServiceBuilderForTest(null);
  clearReceiptDraftCache();
  globalThis.fetch = realFetch;
  storage.restore();
  ctx.close();
});

function send(
  method: string,
  path: string,
  body?: FormData,
  cookie = ctx.cookie
): () => Promise<Response> {
  return async () =>
    ctx.app.request(path, {
      method,
      ...(body && { body }),
      headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' },
    });
}

function photoForm(): FormData {
  const form = new FormData();
  form.append('photo', new File([new Uint8Array([1, 2, 3])], 'a.jpg', { type: 'image/jpeg' }));
  return form;
}

async function trace(
  method: string,
  path: string,
  body?: () => FormData,
  cookie = ctx.cookie
): Promise<QueryTrace> {
  await (await send('GET', '/api/v1/auth/me', undefined, cookie)()).arrayBuffer();
  return traceRequest(send(method, path, body?.(), cookie), false);
}

function expectMeasured(result: QueryTrace, measured: Measured, okStatus = 200): void {
  expect(result.status, result.sql.join('\n')).toBe(okStatus);
  expect(
    { roundTrips: result.roundTrips, detached: result.detached },
    [...result.sql, '-- detached --', ...result.detachedSql].join('\n')
  ).toEqual(measured[DB]);
}

async function seedPhoto(id: string, entityType: string, entityId: string): Promise<void> {
  await ctx.sql.run(
    "INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size) VALUES (?, ?, ?, ?, 'a.jpg', 'image/jpeg', 3)",
    [id, ctx.user.id, entityType, entityId]
  );
}

async function storedRef(photoId: string): Promise<void> {
  const ref = await storage.provider.upload({
    buffer: Buffer.from('jpeg'),
    fileName: `${photoId}.jpg`,
    mimeType: 'image/jpeg',
    entityType: 'odometer_entry',
    entityId: 'gone',
    pathHint: 'Odometer',
  });
  await ctx.sql.run(
    "INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status) VALUES (?, ?, ?, ?, 'active')",
    [`ref-${photoId}`, photoId, FAKE_PROVIDER_ID, ref.externalId]
  );
}

async function seedEntities(): Promise<Record<string, string>> {
  await ctx.sql.run(
    "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('exp-1', ?, ?, 'fuel', ?, 100)",
    [CAR, ctx.user.id, JUNE_2024]
  );
  await ctx.sql.run(
    'INSERT INTO odometer_entries (id, vehicle_id, user_id, odometer, recorded_at) VALUES (?, ?, ?, 10, ?)',
    ['odo-1', CAR, ctx.user.id, JUNE_2024]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_policies (id, user_id, company) VALUES ('pol-1', ?, 'Mutual')",
    [ctx.user.id]
  );
  await ctx.sql.run(
    "INSERT INTO insurance_claims (id, policy_id, vehicle_id, claim_date, claim_type) VALUES ('claim-1', 'pol-1', ?, ?, 'collision')",
    [CAR, JUNE_2024]
  );
  return {
    vehicle: CAR,
    expense: 'exp-1',
    odometer_entry: 'odo-1',
    insurance_policy: 'pol-1',
    insurance_claim: 'claim-1',
  };
}

async function seedReceiptAlbum(): Promise<void> {
  const store = new FakePhotosStore();
  store.seedSearchablePhotos([{ filename: 'r1.jpg' }, { filename: 'r2.jpg' }]);
  setPhotosServiceBuilderForTest(
    () => new GooglePhotosService(generatedCredential(), makeFakePhotosClient(store), 'album-vroom')
  );
  const credentials = encrypt(JSON.stringify({ refreshToken: generatedCredential() }), {
    rowId: 'photos-prov-1',
    userId: ctx.user.id,
    domain: 'storage',
  });
  await ctx.sql.run(
    "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, config, status) VALUES ('photos-prov-1', ?, 'storage', 'google-photos', 'My Photos', ?, ?, 'active')",
    [ctx.user.id, credentials, JSON.stringify({ albumId: 'album-vroom' })]
  );
  const vlm = await ctx.authed('POST', '/api/v1/providers', {
    domain: 'vlm',
    providerType: 'openai-compatible',
    displayName: 'My VLM',
    credentials: { apiKey: generatedCredential() },
    config: { model: 'gpt-4o-mini', baseUrl: 'https://api.openai.com/v1' },
  });
  expect(vlm.status).toBe(201);
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ choices: [{ message: { content: '{"amount": 9}' } }] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
}

const onBoth = (roundTrips: number, detached: number): Measured => ({
  sqlite: { roundTrips, detached },
  postgres: { roundTrips, detached },
});

describe('round trips of the photo routes on their success paths', () => {
  test('POST /api/v1/photos/:entityType/:entityId stores a vehicle photo', async () => {
    const result = await trace('POST', `/api/v1/photos/vehicle/${CAR}`, photoForm);
    expectMeasured(result, onBoth(15, 3), 201);
  });

  test('POST /api/v1/vehicles/:vehicleId/photos stores a vehicle photo', async () => {
    const result = await trace('POST', `/api/v1/vehicles/${CAR}/photos`, photoForm);
    expectMeasured(result, onBoth(15, 3), 201);
  });

  test('GET /api/v1/photos/receipt-drafts reads a fresh album', async () => {
    await seedReceiptAlbum();
    clearReceiptDraftCache();
    const result = await trace('GET', '/api/v1/photos/receipt-drafts');
    expectMeasured(result, onBoth(5, 0));
    const cached = await ctx.authed('GET', '/api/v1/photos/receipt-drafts');
    expect((await json<DataEnvelope<{ drafts: unknown[] }>>(cached)).data.drafts).toHaveLength(2);
  });

  test('DELETE /api/v1/photos/orphans removes an orphan and its stored file', async () => {
    await seedPhoto('gone', 'odometer_entry', 'missing-entry');
    await storedRef('gone');
    const result = await trace('DELETE', '/api/v1/photos/orphans');
    expectMeasured(result, onBoth(6, 3));
    expect(await ctx.sql.all("SELECT id FROM photos WHERE id = 'gone'")).toEqual([]);
  });

  const ENTITY_LISTS: Record<string, Measured> = {
    vehicle: onBoth(5, 0),
    expense: onBoth(7, 0),
    odometer_entry: onBoth(7, 0),
    insurance_policy: onBoth(5, 0),
    insurance_claim: onBoth(5, 0),
  };

  for (const [entityType, measured] of Object.entries(ENTITY_LISTS)) {
    test(`GET /api/v1/photos/:entityType/:entityId lists the two photos of a ${entityType}`, async () => {
      const ids = await seedEntities();
      const entityId = ids[entityType] as string;
      await seedPhoto(`${entityType}-photo`, entityType, entityId);
      await seedPhoto(`${entityType}-photo-2`, entityType, entityId);
      const result = await trace('GET', `/api/v1/photos/${entityType}/${entityId}`);
      expectMeasured(result, measured);
    });
  }
});

describe('round trips of the photo thumbnail reads', () => {
  const ENTITY_THUMBNAILS: Record<string, Measured> = {
    vehicle: onBoth(10, 0),
    expense: onBoth(13, 0),
    odometer_entry: onBoth(13, 0),
    insurance_policy: onBoth(9, 0),
    insurance_claim: onBoth(9, 0),
  };

  for (const [entityType, measured] of Object.entries(ENTITY_THUMBNAILS)) {
    test(`GET /api/v1/photos/:entityType/:entityId/:photoId/thumbnail serves a ${entityType} photo through the default provider`, async () => {
      const ids = await seedEntities();
      const entityId = ids[entityType] as string;
      await seedPhoto(`${entityType}-photo`, entityType, entityId);
      await storedRef(`${entityType}-photo`);
      const result = await trace(
        'GET',
        `/api/v1/photos/${entityType}/${entityId}/${entityType}-photo/thumbnail`
      );
      expectMeasured(result, measured);
    });
  }

  test('GET /api/v1/vehicles/:vehicleId/photos/:photoId/thumbnail serves a vehicle photo through the default provider', async () => {
    await seedPhoto('car-photo', 'vehicle', CAR);
    await storedRef('car-photo');
    const result = await trace('GET', `/api/v1/vehicles/${CAR}/photos/car-photo/thumbnail`);
    expectMeasured(result, onBoth(9, 0));
  });

  const VIEWER_THUMBNAILS: Record<string, Measured> = {
    [`/api/v1/photos/vehicle/${CAR}/car-photo/thumbnail`]: onBoth(10, 0),
    [`/api/v1/vehicles/${CAR}/photos/car-photo/thumbnail`]: onBoth(9, 0),
  };

  for (const [path, measured] of Object.entries(VIEWER_THUMBNAILS)) {
    test(`${path} serves the owner's photo to a viewer the car is shared with`, async () => {
      const viewer = await createInvitee(ctx, 'thumb-viewer');
      await shareCar(ctx, CAR, viewer, 'viewer');
      await seedPhoto('car-photo', 'vehicle', CAR);
      await storedRef('car-photo');
      const result = await trace('GET', path, undefined, viewer.cookie);
      expectMeasured(result, measured);
    });
  }
});
