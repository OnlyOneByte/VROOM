import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import type { BackupPhotoFile } from '../../../types';
import { OPERATION_TIMEOUTS } from '../../../utils/timeout';
import { inspectZip, readZipEntries } from '../../../utils/zip';
import {
  FAKE_PROVIDER_ID,
  type FakePhotoStorage,
  installFakePhotoStorage,
} from '../../photos/__tests__/fake-photo-storage';

const RECEIPT = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const CAR = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9]);

let ctx: TestApp;
let storage: FakePhotoStorage;

async function storePhoto(
  id: string,
  entity: { type: string; id: string },
  bytes: Buffer,
  mimeType: string
): Promise<void> {
  const ref = await storage.provider.upload({
    fileName: `${id}.bin`,
    buffer: bytes,
    mimeType,
    entityType: entity.type,
    entityId: entity.id,
    pathHint: '',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, ctx.user.id, entity.type, entity.id, `${id}.bin`, mimeType, bytes.length]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES (?, ?, ?, ?, 'active')`,
    [`ref-${id}`, id, FAKE_PROVIDER_ID, ref.externalId]
  );
}

function exportDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('vroom-backup-'));
}

async function download(query: string): Promise<Buffer> {
  const res = await ctx.app.request(`/api/v1/sync/backups/download${query}`, {
    headers: { Cookie: ctx.cookie },
  });
  expect(res.status).toBe(200);
  const body = Buffer.from(await res.arrayBuffer());
  expect(res.headers.get('content-length')).toBe(String(body.length));
  return body;
}

beforeEach(async () => {
  ctx = await createTestApp();
  storage = await installFakePhotoStorage(ctx);
  await ctx.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-1', ?, 'Toyota', 'Camry', 2022)`,
    [ctx.user.id]
  );
  await ctx.sql.run(
    `INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount)
     VALUES ('exp-1', 'veh-1', ?, 'maintenance', 1700000000, 100.0)`,
    [ctx.user.id]
  );
  await storePhoto('photo-receipt', { type: 'expense', id: 'exp-1' }, RECEIPT, 'image/jpeg');
  await storePhoto('photo-car', { type: 'vehicle', id: 'veh-1' }, CAR, 'image/png');
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage.restore();
  ctx.close();
});

describe('backup download with photos', () => {
  test('carries each photo file, stored, with a manifest that names its checksum', async () => {
    const zip = await download('?photos=1');
    const files = readZipEntries(zip);

    expect([...(files.get('photos/photo-receipt.jpg') ?? [])]).toEqual([...RECEIPT]);
    expect([...(files.get('photos/photo-car.png') ?? [])]).toEqual([...CAR]);
    for (const entry of inspectZip(zip).filter((e) => e.name.startsWith('photos/'))) {
      expect(entry.compressedSize, `${entry.name} is stored`).toBe(entry.size);
    }

    const metadata = JSON.parse(Buffer.from(files.get('metadata.json') ?? []).toString('utf-8'));
    expect(metadata.version).toBe('3.2.0');
    expect(metadata.photosLeftOut).toEqual({ overBudget: 0, unreadable: 0 });
    const manifest = new Map((metadata.photoFiles as BackupPhotoFile[]).map((f) => [f.photoId, f]));
    expect(manifest.get('photo-receipt')).toEqual({
      photoId: 'photo-receipt',
      file: 'photos/photo-receipt.jpg',
      size: RECEIPT.length,
      sha256: createHash('sha256').update(RECEIPT).digest('hex'),
      mimeType: 'image/jpeg',
    });
    expect(manifest.size).toBe(2);
  });

  test('a photo whose file cannot be read is counted, and the rest still come through', async () => {
    await ctx.sql.run(`UPDATE photo_refs SET storage_ref = 'gone' WHERE photo_id = 'photo-car'`);

    const files = readZipEntries(await download('?photos=1'));

    expect(files.has('photos/photo-car.png')).toBe(false);
    expect(files.has('photos/photo-receipt.jpg')).toBe(true);
    const metadata = JSON.parse(Buffer.from(files.get('metadata.json') ?? []).toString('utf-8'));
    expect(metadata.photosLeftOut).toEqual({ overBudget: 0, unreadable: 1 });
  });

  test('without the photos option the backup is data only, as before', async () => {
    const files = readZipEntries(await download(''));

    expect([...files.keys()].some((name) => name.startsWith('photos/'))).toBe(false);
    const metadata = JSON.parse(Buffer.from(files.get('metadata.json') ?? []).toString('utf-8'));
    expect(metadata.photoFiles).toBeUndefined();
    expect(metadata.version).toBe('3.2.0');
  });

  test('no export file is left on disk, whether the body is read or the request never wants one', async () => {
    const before = exportDirs();

    await download('?photos=1');
    const head = await ctx.app.request('/api/v1/sync/backups/download?photos=1', {
      method: 'HEAD',
      headers: { Cookie: ctx.cookie },
    });

    expect(head.status).toBe(405);
    expect(exportDirs()).toEqual(before);
  });

  test('an export that runs out of time stops reading photos and removes its file', async () => {
    const before = exportDirs();
    const timeouts = OPERATION_TIMEOUTS as { BACKUP: number };
    const limit = timeouts.BACKUP;
    let reads = 0;
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const original = storage.provider.download.bind(storage.provider);
    storage.provider.download = async (ref, options) => {
      reads++;
      await held;
      return original(ref, options);
    };
    timeouts.BACKUP = 50;
    let readsAtTimeout = -1;
    try {
      const res = await ctx.app.request('/api/v1/sync/backups/download?photos=1', {
        headers: { Cookie: ctx.cookie },
      });
      readsAtTimeout = reads;
      expect(res.status).toBe(503);
    } finally {
      timeouts.BACKUP = limit;
      release();
    }

    for (let i = 0; i < 100 && exportDirs().length > before.length; i++) await Bun.sleep(20);
    await Bun.sleep(200);
    expect(exportDirs()).toEqual(before);
    expect(readsAtTimeout).toBeLessThanOrEqual(1);
    expect(reads).toBe(readsAtTimeout);
  });

  test('an unknown photos value is refused', async () => {
    const res = await ctx.app.request('/api/v1/sync/backups/download?photos=yes', {
      headers: { Cookie: ctx.cookie },
    });
    expect(res.status).toBe(400);
  });

  test('a backup with photos still restores its data', async () => {
    const { restoreService } = await import('../restore');
    const zip = await download('?photos=1');

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');

    expect(result.success, JSON.stringify(result)).toBe(true);
    const photos = await ctx.sql.all<{ id: string }>('SELECT id FROM photos ORDER BY id');
    expect(photos.map((p) => p.id)).toEqual(['photo-car', 'photo-receipt']);
  });
});
