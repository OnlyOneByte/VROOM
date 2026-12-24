import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { repos } from '../../../app-context';
import type { OdometerEntry } from '../../../db/schema';
import { failWrites } from '../../../test-helpers/fail-writes';
import {
  createTestApp,
  type DataEnvelope,
  json,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../test-helpers/http-client';
import { traceRequest } from '../../../test-helpers/query-trace';
import { seedVehicle } from '../../../test-helpers/seed';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import type { StorageProvider } from '../../providers/domains/storage/storage-provider';
import { type EntryEdit, STALE_ENTRY } from '../repository';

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

const mine: EntryEdit = { changes: { note: 'Mine' }, check: null };

async function readBack(id: string): Promise<OdometerEntry> {
  const entry = await repos().odometer.findById(id);
  if (!entry) throw new Error(`no odometer entry ${id}`);
  return entry;
}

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
    const seen = await readBack(row.id);
    await put(row.id, { note: 'Elsewhere' });

    const update = repos().odometer.updateLocked(seen, ctx.user.id, mine, new Date(row.updatedAt));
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
    const seen = await readBack(row.id);
    await put(row.id, { note: 'Elsewhere' });

    const deletion = repos().odometer.deleteIfUnchanged(seen, ctx.user.id, new Date(row.updatedAt));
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
    const seenRow = await readBack(row.id);
    await put(row.id, { note: 'Elsewhere' });
    const seen = new Date(row.updatedAt);

    const edit = repos().odometer.updateInOneStatement(seenRow, ctx.user.id, mine, seen);
    expect(await edit).toBeNull();
    expect(await repos().odometer.deleteInOneStatement(seenRow, ctx.user.id, seen)).toBeNull();
    expect(await stored(row.id)).toMatchObject({ note: 'Elsewhere' });
  });

  test('without a client version, a row changed since the read is retried, not overwritten', async () => {
    const row = await createEntry();
    const seenRow = await readBack(row.id);
    await put(row.id, { odometer: 31_000 });

    const edit = repos().odometer.updateInOneStatement(seenRow, ctx.user.id, mine);
    expect(await edit).toBeNull();
    expect(await repos().odometer.updateLocked(seenRow, ctx.user.id, mine)).toBe(STALE_ENTRY);
    expect(await stored(row.id)).toMatchObject({ odometer: 31_000, note: 'First' });
  });

  test('a write for an owner who no longer holds the car changes nothing', async () => {
    const row = await createEntry();
    const seenRow = await readBack(row.id);
    const formerOwner = 'former-owner';

    const edit = repos().odometer.updateInOneStatement(seenRow, formerOwner, mine);
    expect(await edit).toBeNull();
    expect(await repos().odometer.deleteInOneStatement(seenRow, formerOwner)).toBeNull();
    await expect(repos().odometer.updateLocked(seenRow, formerOwner, mine)).rejects.toMatchObject({
      statusCode: 409,
    });
    await expect(repos().odometer.deleteIfUnchanged(seenRow, formerOwner)).rejects.toMatchObject({
      statusCode: 409,
    });
    expect(await stored(row.id)).toMatchObject({ note: 'First' });
  });
});

describe('DELETE /odometer/:id with stored photos', () => {
  let storage: StorageProvider;
  let providerId: string;
  let restoreRegistry: () => void;

  beforeEach(async () => {
    providerId = `prov-${crypto.randomUUID()}`;
    await ctx.sql.run(
      `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
       VALUES (?, ?, 'storage', 's3', 'Test storage', 'unused', 'active')`,
      [providerId, ctx.user.id]
    );
    storage = new FakeStorageProvider();
    const registry = getStorageProviderRegistry();
    registry.createProviderInstance = async () => storage;
    restoreRegistry = () => {
      Reflect.deleteProperty(registry, 'createProviderInstance');
    };
  });
  afterEach(() => restoreRegistry());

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

  test('the locked fallback checks the car owner before it touches the photo rows', async () => {
    const row = await readingWithPhotos();
    const spy = spyOn(repos().odometer, 'deleteInOneStatement').mockResolvedValue(null);
    let trace: Awaited<ReturnType<typeof traceRequest>>;
    try {
      trace = await traceRequest(() => remove(row.id, row.updatedAt), false);
    } finally {
      spy.mockRestore();
    }

    expect(trace.status).toBe(200);
    const ownerCheck = trace.sql.findIndex((text) =>
      /^select exists \(select 1 from "vehicles"/i.test(text)
    );
    const firstPhotoStatement = trace.sql.findIndex((text) => text.includes('"photos"'));
    expect(ownerCheck).toBeGreaterThanOrEqual(0);
    expect(ownerCheck).toBeLessThan(firstPhotoStatement);
    expect(await stored(row.id)).toBeFalsy();
    expect([await count('photos'), await count('photo_refs')]).toEqual([0, 0]);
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

describe('an odometer edit racing another write to the same reading', () => {
  async function reading(odometer: number, recordedAt: string): Promise<Row> {
    const res = await ctx.authed('POST', `/api/v1/odometer/${vehicleId}`, { odometer, recordedAt });
    expect(res.status).toBe(201);
    return (await json<DataEnvelope<Row>>(res)).data;
  }

  function commitAfterRead(write: () => Promise<Response>) {
    const odometer = repos().odometer;
    const read = odometer.findById.bind(odometer);
    let pending = true;
    return spyOn(odometer, 'findById').mockImplementation(async (id: string) => {
      const row = await read(id);
      if (pending) {
        pending = false;
        expect((await write()).status).toBe(200);
      }
      return row;
    });
  }

  test('checks the order against the reading as it is when it saves, without a client version', async () => {
    await reading(3_000, '2024-01-03T08:00:00.000Z');
    const later = await reading(4_000, '2024-01-03T18:00:00.000Z');
    const spy = commitAfterRead(() => put(later.id, { recordedAt: '2024-01-04T18:00:00.000Z' }));
    try {
      const res = await put(later.id, { odometer: 2_000 });
      expect(res.status, await res.clone().text()).toBe(400);
    } finally {
      spy.mockRestore();
    }
    expect(await stored(later.id)).toMatchObject({ odometer: 4_000 });
  });

  test('a reading whose car the request no longer sees as owned is refused untouched', async () => {
    const row = await createEntry();
    const odometer = repos().odometer;
    const read = odometer.findById.bind(odometer);
    const spy = spyOn(odometer, 'findById').mockImplementation(async (id: string) => {
      const found = await read(id);
      return found && { ...found, userId: 'next-owner' };
    });
    try {
      const view = await ctx.authed('GET', `/api/v1/odometer/entry/${row.id}`);
      const edit = await put(row.id, { note: 'Mine' });
      const removal = await remove(row.id);
      expect([view.status, edit.status, removal.status]).toEqual([409, 409, 409]);
    } finally {
      spy.mockRestore();
    }
    expect(await stored(row.id)).toMatchObject({ note: 'First' });
  });
});
