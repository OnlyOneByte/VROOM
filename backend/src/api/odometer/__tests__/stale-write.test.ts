import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { repos } from '../../../app-context';
import { CONFIG } from '../../../config';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import type { StorageProvider } from '../../providers/domains/storage/storage-provider';

let ctx: TestApp;
let vehicleId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  vehicleId = await seedVehicle(ctx);
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

interface Row {
  id: string;
  odometer: number;
  note: string | null;
  updatedAt: string;
}

interface ErrorBody {
  error: { code: string; details?: { updatedAt: string | null } };
}

async function createEntry(): Promise<Row> {
  const res = await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, {
    odometer: 30_000,
    recordedAt: '2024-06-01T00:00:00.000Z',
    note: 'First',
  });
  expect(res.status).toBe(201);
  return (await json<DataEnvelope<Row>>(res)).data;
}

const put = (id: string, body: object) => ctx.authed('PUT', `/api/v1/odometer/${id}`, body);

const remove = (id: string, expected?: string) =>
  ctx.authed(
    'DELETE',
    `/api/v1/odometer/${id}${expected ? `?expectedUpdatedAt=${encodeURIComponent(expected)}` : ''}`
  );

function stored(id: string): Promise<unknown> {
  return ctx.sql.get('SELECT * FROM odometer_entries WHERE id = ?', [id]);
}

describe('PUT /odometer/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and nothing is written', async () => {
    const row = await createEntry();
    const fresh = await put(row.id, { note: 'Second', expectedUpdatedAt: row.updatedAt });
    expect(fresh.status).toBe(200);
    const current = (await json<DataEnvelope<Row>>(fresh)).data;
    const before = await stored(row.id);

    const stale = await put(row.id, { note: 'Late', expectedUpdatedAt: row.updatedAt });
    expect(stale.status).toBe(409);
    const body = await json<ErrorBody>(stale);
    expect(body.error.code).toBe('ODOMETER_CHANGED');
    expect(body.error.details?.updatedAt).toBe(current.updatedAt);
    expect(await stored(row.id)).toEqual(before);
  });

  test('a matching value saves and moves the version on', async () => {
    const row = await createEntry();
    const res = await put(row.id, { odometer: 30_500, expectedUpdatedAt: row.updatedAt });
    expect(res.status).toBe(200);
    const saved = (await json<DataEnvelope<Row>>(res)).data;
    expect(saved.odometer).toBe(30_500);
    expect(saved.updatedAt).not.toBe(row.updatedAt);
  });

  test('no value saves as before, even after other writes', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'A' });
    const res = await put(row.id, { note: 'B' });
    expect(res.status).toBe(200);
    expect((await json<DataEnvelope<Row>>(res)).data.note).toBe('B');
  });

  test('two writes in the same second still leave the older value stale', async () => {
    const row = await createEntry();
    const first = await put(row.id, { note: 'A', expectedUpdatedAt: row.updatedAt });
    const afterFirst = (await json<DataEnvelope<Row>>(first)).data;
    const second = await put(row.id, { note: 'B', expectedUpdatedAt: afterFirst.updatedAt });
    expect(second.status).toBe(200);

    const late = await put(row.id, { note: 'C', expectedUpdatedAt: afterFirst.updatedAt });
    expect(late.status).toBe(409);
  });

  test('a write that lands between the read and the update is caught', async () => {
    const row = await createEntry();
    const seen = new Date(row.updatedAt);
    await put(row.id, { note: 'Elsewhere' });

    const update = repos().odometer.updateChecked(row.id, { note: 'Mine' }, async () => undefined, {
      seen,
      expected: seen,
    });
    await expect(update).rejects.toMatchObject({ code: 'ODOMETER_CHANGED' });
    expect(((await stored(row.id)) as { note: string }).note).toBe('Elsewhere');
  });
});

describe('odometer history rows', () => {
  test("a reading's row carries the version an edit can send back", async () => {
    const row = await createEntry();
    const history = await ctx.authed('GET', `/api/v1/odometer/${vehicleId}/history`);
    const rows = (await json<DataEnvelope<{ sourceId: string; updatedAt?: string }[]>>(history))
      .data;
    const listed = rows.find((entry) => entry.sourceId === row.id);
    expect(listed?.updatedAt).toBe(row.updatedAt);

    const res = await put(row.id, { note: 'From the list', expectedUpdatedAt: listed?.updatedAt });
    expect(res.status).toBe(200);
  });
});

describe('DELETE /odometer/:id with expectedUpdatedAt', () => {
  test('a stale value is refused with 409 and the reading stays', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'Changed' });

    const res = await remove(row.id, row.updatedAt);
    expect(res.status).toBe(409);
    expect((await json<ErrorBody>(res)).error.code).toBe('ODOMETER_CHANGED');
    expect(await stored(row.id)).toBeTruthy();
  });

  test('a matching value deletes', async () => {
    const row = await createEntry();
    const res = await remove(row.id, row.updatedAt);
    expect(res.status).toBe(200);
    expect(await stored(row.id)).toBeFalsy();
  });

  test('a change that lands before the delete statement is caught', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'Elsewhere' });

    const deletion = repos().odometer.deleteIfUnchanged(row.id, new Date(row.updatedAt));
    await expect(deletion).rejects.toMatchObject({ code: 'ODOMETER_CHANGED' });
    expect(await stored(row.id)).toBeTruthy();
  });

  test('an unknown id is still 404', async () => {
    const res = await remove('does-not-exist', new Date().toISOString());
    expect(res.status).toBe(404);
  });
});

describe('the one-statement odometer writes', () => {
  test('a stale version changes nothing, so the checked path decides the answer', async () => {
    const row = await createEntry();
    await put(row.id, { note: 'Elsewhere' });
    const seen = new Date(row.updatedAt);

    const edit = repos().odometer.updateInOneStatement(row.id, { note: 'Mine' }, null, {
      seen,
      expected: seen,
      recheck: sql`false`,
    });
    expect(await edit).toBeNull();
    expect(await repos().odometer.deleteInOneStatement(row.id, seen)).toBeNull();
    expect(await stored(row.id)).toMatchObject({ note: 'Elsewhere' });
  });
});

describe('DELETE /odometer/:id with stored photos', () => {
  const config = CONFIG as {
    allowFakeStorageProvider: boolean;
    privateProviderEndpoints: { block: boolean; allow: string };
  };
  let saved: { fake: boolean; block: boolean; allow: string };
  let storage: StorageProvider;
  let providerId: string;

  beforeEach(async () => {
    const endpoints = config.privateProviderEndpoints;
    saved = {
      fake: config.allowFakeStorageProvider,
      block: endpoints.block,
      allow: endpoints.allow,
    };
    config.allowFakeStorageProvider = true;
    Object.assign(endpoints, { block: false, allow: '' });
    providerId = `prov-${crypto.randomUUID()}`;
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES (?, ?, 'storage', 'fake', 'Fake storage', 'unused', 'active')`,
      [providerId, ctx.user.id]
    );
    storage = await getStorageProviderRegistry().getProvider(providerId, ctx.user.id);
  });
  afterEach(() => {
    config.allowFakeStorageProvider = saved.fake;
    Object.assign(config.privateProviderEndpoints, { block: saved.block, allow: saved.allow });
  });

  const storedFiles = async () => (await storage.list('')).map((file) => file.key).sort();
  const count = async (table: string) =>
    Number(((await ctx.sql.get(`SELECT COUNT(*) AS n FROM ${table}`)) as { n: number | string }).n);

  async function readingWithPhotos(): Promise<Row> {
    const row = await createEntry();
    for (const photoId of ['dash-a', 'dash-b']) {
      await ctx.sql.run(
        `INSERT INTO photos (id, entity_type, entity_id, user_id, file_name, mime_type, file_size)
         VALUES (?, 'odometer_entry', ?, ?, 'dash.jpg', 'image/jpeg', 1234)`,
        [photoId, row.id, ctx.user.id]
      );
      const file = await storage.upload({
        fileName: `${photoId}.jpg`,
        buffer: Buffer.from(photoId),
        mimeType: 'image/jpeg',
        entityType: 'odometer_entry',
        entityId: row.id,
        pathHint: 'photos',
        rawPath: 'photos',
      });
      await ctx.sql.run(
        `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
         VALUES (?, ?, ?, ?, 'active')`,
        [`${photoId}-ref`, photoId, providerId, file.externalId]
      );
    }
    expect(await storedFiles()).toEqual(['photos/dash-a.jpg', 'photos/dash-b.jpg']);
    return row;
  }

  test('removes the reading, its photo rows and their stored files before answering', async () => {
    const row = await readingWithPhotos();

    const res = await remove(row.id, row.updatedAt);

    expect(res.status, await res.text()).toBe(200);
    expect(await stored(row.id)).toBeFalsy();
    expect([await count('photos'), await count('photo_refs')]).toEqual([0, 0]);
    expect(await storedFiles()).toEqual([]);
  });

  test('a stale version keeps the reading, its photos and their stored files', async () => {
    const row = await readingWithPhotos();
    await put(row.id, { note: 'Changed' });

    const res = await remove(row.id, row.updatedAt);

    expect(res.status).toBe(409);
    expect(await stored(row.id)).toBeTruthy();
    expect([await count('photos'), await count('photo_refs')]).toEqual([2, 2]);
    expect(await storedFiles()).toHaveLength(2);
  });

  test('a failing reading delete keeps the photo rows and their stored files', async () => {
    const row = await readingWithPhotos();
    const restore = await failWrites(ctx.sql, {
      name: 'test_block_odometer_delete',
      table: 'odometer_entries',
      event: 'DELETE',
      message: 'odometer delete blocked by test',
    });
    try {
      const res = await remove(row.id);
      expect(res.status).toBe(500);
    } finally {
      await restore();
    }

    expect(await stored(row.id)).toBeTruthy();
    expect([await count('photos'), await count('photo_refs')]).toEqual([2, 2]);
    expect(await storedFiles()).toHaveLength(2);
  });
});
