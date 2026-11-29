import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { zipToBuffer } from '../../../utils/zip';
import {
  type FakePhotoStorage,
  installFakePhotoStorage,
} from '../../photos/__tests__/fake-photo-storage';
import { restoreService } from '../restore';
import { latestPhotoRestore, type PhotoRestoreStatus } from '../restore-photos';

const FIXTURE_DIR = join(import.meta.dir, 'fixtures', 'backup-3.2.0-photos');
const FIXTURE_SHA256 = 'd9e9cdb31a7ec4b464803d249260d3594156b97e4c67d4aab02060bcd841319d';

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

function fixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(FIXTURE_DIR.length + 1))
    .sort();
}

function fixtureZip(): Promise<Buffer> {
  return zipToBuffer(
    fixtureFiles().map((name) => ({
      name,
      data: readFileSync(join(FIXTURE_DIR, name)),
      store: name.startsWith('photos/'),
    }))
  );
}

async function finished(): Promise<PhotoRestoreStatus> {
  for (let i = 0; i < 500; i++) {
    const status = latestPhotoRestore(ctx.user.id);
    if (status?.finished) return status;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the photo restore did not finish');
}

describe('the frozen 3.2.0 backup fixture with a photo', () => {
  test('is unchanged: add a new fixture for a new format instead of editing this one', () => {
    const hash = createHash('sha256');
    for (const name of fixtureFiles()) {
      hash.update(name);
      hash.update(readFileSync(join(FIXTURE_DIR, name)));
    }
    expect(hash.digest('hex')).toBe(FIXTURE_SHA256);
  });

  test('restores its data and puts its photo file back on the user’s storage', async () => {
    const result = await restoreService.restoreFromBackup(
      ctx.user.id,
      await fixtureZip(),
      'replace'
    );

    expect(result.success, JSON.stringify(result)).toBe(true);
    expect(await finished()).toMatchObject({ total: 1, restored: 1, failed: 0 });
    const ref = await ctx.sql.get<{ storage_ref: string }>(
      `SELECT storage_ref FROM photo_refs WHERE photo_id = 'photo-1' AND status = 'active'`
    );
    const stored = await storage.provider.download({
      providerType: 'fake',
      externalId: ref?.storage_ref ?? '',
    });
    expect([...stored]).toEqual([...readFileSync(join(FIXTURE_DIR, 'photos', 'photo-1.jpg'))]);
  });
});
