import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { ZipArchive } from '../../../test-helpers/zip-archive';
import {
  FAKE_PROVIDER_ID,
  type FakePhotoStorage,
  installFakePhotoStorage,
} from '../../photos/__tests__/fake-photo-storage';
import { FakeStorageProvider } from '../../providers/domains/storage/fake-provider';
import { getStorageProviderRegistry } from '../../providers/domains/storage/registry';
import type { RestoreResponse } from '../restore';
import { latestPhotoRestore, type PhotoRestoreStatus } from '../restore-photos';

const RECEIPT = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

let ctx: TestApp;
let storage: FakePhotoStorage;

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
  const ref = await storage.provider.upload({
    fileName: 'receipt.jpg',
    buffer: RECEIPT,
    mimeType: 'image/jpeg',
    entityType: 'expense',
    entityId: 'exp-1',
    pathHint: '',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('photo-1', ?, 'expense', 'exp-1', 'receipt.jpg', 'image/jpeg', ?)`,
    [ctx.user.id, RECEIPT.length]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES ('ref-1', 'photo-1', ?, ?, 'active')`,
    [FAKE_PROVIDER_ID, ref.externalId]
  );
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  storage.restore();
  ctx.close();
});

async function backupWithPhotos(): Promise<Buffer> {
  const res = await ctx.app.request('/api/v1/sync/backups/download?photos=1', {
    headers: { Cookie: ctx.cookie },
  });
  expect(res.status).toBe(200);
  return Buffer.from(await res.arrayBuffer());
}

function withoutStoredCopies(zip: Buffer): ZipArchive {
  const archive = new ZipArchive(zip);
  const header = archive.readAsText('photo_refs.csv').split('\n')[0] ?? '';
  archive.updateFile('photo_refs.csv', Buffer.from(`${header}\n`, 'utf-8'));
  return archive;
}

async function backupFromAnotherServer(): Promise<ZipArchive> {
  const archive = withoutStoredCopies(await backupWithPhotos());
  const empty = new FakeStorageProvider();
  getStorageProviderRegistry().createProviderInstance = async () => empty;
  storage = { ...storage, provider: empty };
  return archive;
}

async function restore(zip: Buffer): Promise<RestoreResponse> {
  const { restoreService } = await import('../restore');
  return restoreService.restoreFromBackup(ctx.user.id, zip, 'replace');
}

async function finished(): Promise<PhotoRestoreStatus> {
  for (let i = 0; i < 500; i++) {
    const status = latestPhotoRestore(ctx.user.id);
    if (status?.finished) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the photo restore did not finish');
}

function stagingDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith('vroom-restore-'));
}

describe('restoring the photo files in a backup', () => {
  test('a photo whose stored file is gone is uploaded again from the backup after the restore', async () => {
    const zip = (await backupFromAnotherServer()).toBuffer();
    const before = stagingDirs();

    const result = await restore(zip);

    expect(result.success).toBe(true);
    expect(result.photos).toMatchObject({ total: 1, finished: false });
    const status = await finished();
    expect(status).toMatchObject({ total: 1, restored: 1, failed: 0, needStorage: 0 });
    const refs = await ctx.sql.all<{ storage_ref: string; status: string }>(
      `SELECT storage_ref, status FROM photo_refs WHERE photo_id = 'photo-1'`
    );
    expect(refs).toHaveLength(1);
    expect(refs[0]?.status).toBe('active');
    const stored = await storage.provider.download({
      providerType: 'fake',
      externalId: refs[0]?.storage_ref ?? '',
    });
    expect([...stored]).toEqual([...RECEIPT]);
    expect(stagingDirs()).toEqual(before);
  });

  test('photos whose files are still on a provider the user owns are left alone', async () => {
    const result = await restore(await backupWithPhotos());

    expect(result.success).toBe(true);
    expect(result.photos).toBeUndefined();
  });

  test('without storage to put them in, photos are counted as needing storage', async () => {
    const zip = (await backupFromAnotherServer()).toBuffer();
    await ctx.sql.run('DELETE FROM user_providers WHERE id = ?', [FAKE_PROVIDER_ID]);

    expect((await restore(zip)).success).toBe(true);

    const status = await finished();
    expect(status).toMatchObject({ total: 1, restored: 0, needStorage: 1 });
  });

  test('a photo file that does not match its checksum is not uploaded', async () => {
    const archive = await backupFromAnotherServer();
    archive.updateFile('photos/photo-1.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9, 9, 9]));

    expect((await restore(archive.toBuffer())).success).toBe(true);

    const status = await finished();
    expect(status).toMatchObject({ total: 1, restored: 0, failed: 1 });
    const refs = await ctx.sql.all('SELECT id FROM photo_refs');
    expect(refs).toHaveLength(0);
  });

  test('a photo entry that is damaged fails on its own, and the committed data restore still succeeds', async () => {
    const archive = await backupFromAnotherServer();
    const zip = archive.toBuffer();
    const header = zip.indexOf(Buffer.from('photos/photo-1.jpg')) - 30;
    const at = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
    zip[at] = (zip[at] ?? 0) ^ 0xff;

    const result = await restore(zip);

    expect(result.success).toBe(true);
    expect(await finished()).toMatchObject({ total: 1, restored: 0, failed: 1 });
  });

  test('a malformed photo list starts no photo job and leaves the data restore standing', async () => {
    const archive = await backupFromAnotherServer();
    const metadata = JSON.parse(archive.readAsText('metadata.json'));
    archive.updateFile(
      'metadata.json',
      Buffer.from(JSON.stringify({ ...metadata, photoFiles: [{ photoId: 'photo-1' }] }))
    );

    const result = await restore(archive.toBuffer());

    expect(result.success).toBe(true);
    expect(result.photos).toBeUndefined();
  });

  test('a photo whose recorded type is not an allowed image or PDF is never stored', async () => {
    const zip = (await backupFromAnotherServer()).toBuffer();
    const restored = await restore(zip);
    await finished();
    expect(restored.photos?.total).toBe(1);
    await ctx.sql.run('DELETE FROM photo_refs');
    await ctx.sql.run(`UPDATE photos SET mime_type = 'text/html' WHERE id = 'photo-1'`);
    const { stagePhotoRestore } = await import('../restore-photos');
    const metadata = JSON.parse(new ZipArchive(zip).readAsText('metadata.json'));

    await stagePhotoRestore(ctx.user.id, zip, metadata.photoFiles);

    expect(await finished()).toMatchObject({ total: 1, restored: 0, failed: 1 });
    expect(await ctx.sql.all('SELECT id FROM photo_refs')).toHaveLength(0);
  });

  test('a second restore while photos are still uploading does not start another job', async () => {
    const zip = (await backupFromAnotherServer()).toBuffer();
    const gated = storage.provider;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const upload = gated.upload.bind(gated);
    gated.upload = async (params) => {
      await gate;
      return upload(params);
    };

    const first = await restore(zip);
    const second = await restore(zip);
    release();

    expect(first.photos?.finished).toBe(false);
    expect(second.photos).toEqual(first.photos);
    expect(await finished()).toMatchObject({ total: 1, restored: 1, failed: 0 });
  });

  test('a photo that gets a stored copy while the job runs is skipped, not counted as restored', async () => {
    await ctx.sql.run(
      `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
       VALUES ('photo-2', ?, 'expense', 'exp-1', 'second.jpg', 'image/jpeg', ?)`,
      [ctx.user.id, RECEIPT.length]
    );
    const second = await storage.provider.upload({
      fileName: 'second.jpg',
      buffer: RECEIPT,
      mimeType: 'image/jpeg',
      entityType: 'expense',
      entityId: 'exp-1',
      pathHint: '',
      rawPath: 'photos',
    });
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES ('ref-2', 'photo-2', ?, ?, 'active')`,
      [FAKE_PROVIDER_ID, second.externalId]
    );
    const zip = (await backupFromAnotherServer()).toBuffer();
    const gated = storage.provider;
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let uploading = (_fileName: string) => {};
    const firstUpload = new Promise<string>((resolve) => {
      uploading = resolve;
    });
    const upload = gated.upload.bind(gated);
    gated.upload = async (params) => {
      uploading(params.fileName);
      await gate;
      return upload(params);
    };

    expect((await restore(zip)).photos?.total).toBe(2);
    const other = (await firstUpload) === 'receipt.jpg' ? 'photo-2' : 'photo-1';
    await ctx.sql.run(
      `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
       VALUES ('ref-late', ?, ?, 'already-there', 'active')`,
      [other, FAKE_PROVIDER_ID]
    );
    release();

    expect(await finished()).toMatchObject({ total: 1, restored: 1, failed: 0, needStorage: 0 });
  });

  test('the restored-photo store refuses a type that a normal upload would refuse', async () => {
    const { storeRestoredPhoto } = await import('../../photos/photo-service');
    const before = await storage.provider.list('');
    const photo = {
      id: 'photo-1',
      userId: ctx.user.id,
      entityType: 'expense',
      entityId: 'exp-1',
      fileName: 'page.html',
      mimeType: 'text/html',
    } as Parameters<typeof storeRestoredPhoto>[0];

    await expect(storeRestoredPhoto(photo, Buffer.from('<p>hi</p>'))).rejects.toThrow(
      /not allowed/
    );
    expect(await storage.provider.list('')).toEqual(before);
  });

  test('a preview stages nothing', async () => {
    const zip = (await backupFromAnotherServer()).toBuffer();
    await ctx.sql.run('DELETE FROM photo_refs');
    const { restoreService } = await import('../restore');

    const result = await restoreService.restoreFromBackup(ctx.user.id, zip, 'preview');

    expect(result.photos).toBeUndefined();
    expect(latestPhotoRestore(ctx.user.id)).toBeNull();
  });

  test('the progress route shows the latest photo restore of the user who asked, and only theirs', async () => {
    const empty = await ctx.app.request('/api/v1/sync/restore/photos', {
      headers: { Cookie: ctx.cookie },
    });
    expect(((await empty.json()) as { data: unknown }).data).toBeNull();

    await restore((await backupFromAnotherServer()).toBuffer());
    await finished();

    const own = await ctx.app.request('/api/v1/sync/restore/photos', {
      headers: { Cookie: ctx.cookie },
    });
    expect(own.status).toBe(200);
    expect(((await own.json()) as { data: PhotoRestoreStatus }).data).toMatchObject({
      total: 1,
      restored: 1,
      finished: true,
    });
    expect(latestPhotoRestore('someone-else')).toBeNull();
  });
});
