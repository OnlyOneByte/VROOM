import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CONFIG } from '../../../config';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import type { BackupMetadata } from '../../../types';
import { encrypt } from '../../../utils/encryption';
import { readZipEntries } from '../../../utils/zip';
import {
  FAKE_PROVIDER_ID,
  type FakePhotoStorage,
  installFakePhotoStorage,
} from '../../photos/__tests__/fake-photo-storage';
import { backupService } from '../backup';
import { backupOrchestrator } from '../backup-orchestrator';
import { backupStrategyRegistry } from '../backup-strategy-registry';

const PROBE_TYPE = 'fake-photo-backup-probe';
const RECEIPT = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

let ctx: TestApp;
let storage: FakePhotoStorage;
let sent: Map<string, Buffer | null>;

async function addBackupProvider(id: string, includePhotos?: boolean): Promise<void> {
  const creds = encrypt(JSON.stringify({ token: 'fake' }), {
    rowId: id,
    userId: ctx.user.id,
    domain: 'storage',
  });
  await ctx.sql.run(
    `INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials, status)
     VALUES (?, ?, 'storage', ?, 'Probe', ?, 'active')`,
    [id, ctx.user.id, PROBE_TYPE, creds]
  );
  const row = await ctx.sql.get<{ backup_config: string | null }>(
    'SELECT backup_config FROM user_preferences WHERE user_id = ?',
    [ctx.user.id]
  );
  const config = row?.backup_config ? JSON.parse(row.backup_config) : { providers: {} };
  config.providers[id] = {
    enabled: true,
    folderPath: 'Backups',
    retentionCount: 5,
    ...(includePhotos !== undefined && { includePhotos }),
  };
  await ctx.sql.run('UPDATE user_preferences SET backup_config = ? WHERE user_id = ?', [
    JSON.stringify(config),
    ctx.user.id,
  ]);
}

function metadataOf(zip: Buffer | null | undefined): BackupMetadata {
  const entry = readZipEntries(zip ?? Buffer.alloc(0)).get('metadata.json');
  return JSON.parse(Buffer.from(entry ?? []).toString('utf-8'));
}

beforeEach(async () => {
  ctx = await createTestApp();
  storage = await installFakePhotoStorage(ctx);
  sent = new Map();
  backupStrategyRegistry.register(PROBE_TYPE, {
    async execute(context) {
      sent.set(context.providerId, context.zipBuffer);
      return { success: true, capabilities: { zip: { success: true } } };
    },
  });
  await ctx.sql.run(
    `INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('veh-1', ?, 'Toyota', 'Camry', 2022)`,
    [ctx.user.id]
  );
  const ref = await storage.provider.upload({
    fileName: 'receipt.bin',
    buffer: RECEIPT,
    mimeType: 'image/jpeg',
    entityType: 'vehicle',
    entityId: 'veh-1',
    pathHint: '',
    rawPath: 'photos',
  });
  await ctx.sql.run(
    `INSERT INTO photos (id, user_id, entity_type, entity_id, file_name, mime_type, file_size)
     VALUES ('photo-1', ?, 'vehicle', 'veh-1', 'receipt.bin', 'image/jpeg', ?)`,
    [ctx.user.id, RECEIPT.length]
  );
  await ctx.sql.run(
    `INSERT INTO photo_refs (id, photo_id, provider_id, storage_ref, status)
     VALUES ('ref-1', 'photo-1', ?, ?, 'active')`,
    [FAKE_PROVIDER_ID, ref.externalId]
  );
}, SETUP_TIMEOUT_MS);

afterEach(() => {
  backupStrategyRegistry.register(PROBE_TYPE, {
    async execute() {
      return { success: true, capabilities: {} };
    },
  });
  storage.restore();
  ctx.close();
});

describe('automatic backups with photos', () => {
  test('a provider set to include photos gets them, and one that is not gets data only', async () => {
    await addBackupProvider('with-photos', true);
    await addBackupProvider('data-only');
    const reads = spyOn(backupService, 'createBackup');
    try {
      const result = await backupOrchestrator.execute(ctx.user.id, 'U', true);

      expect(result.outcome).toBe('success');
      expect(reads).toHaveBeenCalledTimes(1);
    } finally {
      reads.mockRestore();
    }

    const withPhotos = sent.get('with-photos');
    expect([
      ...(readZipEntries(withPhotos ?? Buffer.alloc(0)).get('photos/photo-1.jpg') ?? []),
    ]).toEqual([...RECEIPT]);
    expect(metadataOf(withPhotos).photoFiles?.map((f) => f.photoId)).toEqual(['photo-1']);

    const dataOnly = sent.get('data-only');
    expect(
      [...readZipEntries(dataOnly ?? Buffer.alloc(0)).keys()].some((n) => n.startsWith('photos/'))
    ).toBe(false);
    expect(metadataOf(dataOnly).photoFiles).toBeUndefined();
  });

  test('photos sent to a provider stay within the provider photo limit', async () => {
    await addBackupProvider('with-photos', true);
    const limits = CONFIG.backup as { maxProviderPhotoBytes: number };
    const limit = limits.maxProviderPhotoBytes;
    limits.maxProviderPhotoBytes = RECEIPT.length - 1;
    try {
      await backupOrchestrator.execute(ctx.user.id, 'U', true);
    } finally {
      limits.maxProviderPhotoBytes = limit;
    }

    const metadata = metadataOf(sent.get('with-photos'));
    expect(metadata.photoFiles).toEqual([]);
    expect(metadata.photosLeftOut).toEqual({ overBudget: 1, unreadable: 0 });
  });

  test('with no provider set to include photos, no photo is read', async () => {
    await addBackupProvider('data-only', false);
    const download = spyOn(storage.provider, 'download');
    try {
      await backupOrchestrator.execute(ctx.user.id, 'U', true);
      expect(download).not.toHaveBeenCalled();
    } finally {
      download.mockRestore();
    }
    expect(metadataOf(sent.get('data-only')).photoFiles).toBeUndefined();
  });
});
