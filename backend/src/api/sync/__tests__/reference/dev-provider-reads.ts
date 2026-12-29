import { and, eq, inArray, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import { appContext, repos } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import { countNum } from '../../../../db/dialect';
import { firstRow } from '../../../../db/first-row';
import { photoRefs, photos, type UserProvider, userProviders } from '../../../../db/schema';
import { AppError, createSuccessResponse, NotFoundError } from '../../../../errors';
import { changeTracker, rateLimiter, requireAuth } from '../../../../middleware';
import { authorize, ownAccount } from '../../../../permissions/authorize';
import {
  type BackupConfig,
  type BackupFileInfo,
  PHOTO_CATEGORIES,
  type PhotoCategory,
  type ProviderBackupList,
  type ProviderBackupSettings,
} from '../../../../types';
import { commonSchemas, zValidator } from '../../../../utils/validation';
import { getStorageProviderRegistry } from '../../../providers/domains/storage/registry';
import {
  credentialCodeOf,
  ENTITY_TO_CATEGORY,
  isMissingBucket,
  isMissingObject,
} from '../../../providers/domains/storage/storage-provider';
import { healthFailure } from '../../../providers/provider-status';
import { resolveBackupFolderPath } from '../../backup-service';
import { hasSheetsSync, hasZipBackup } from '../../backup-strategy';
import type { RestoreProviderInfo } from '../../routes';

export const DEV_REFERENCE_SHA = '482a6a5173b2fd8bc2e3743b5d8638ed68801a29';

function isBackupFile(name: string): boolean {
  return name.startsWith('vroom-backup-') && name.endsWith('.zip');
}

function providerReadError(error: unknown, missing: string): unknown {
  if (isMissingObject(error)) return new NotFoundError(missing);
  const failure = isMissingBucket(error) ? 'config' : credentialCodeOf(error);
  if (!failure) return error;
  return new AppError(healthFailure(failure).message, 502);
}

async function loadBackupConfig(userId: string): Promise<BackupConfig> {
  const prefs = await repos().preferences.getOrCreate(userId);
  return prefs.backupConfig ?? { providers: {} };
}

async function listBackups(userId: string, providerId: string): Promise<BackupFileInfo[]> {
  const provider = await getStorageProviderRegistry().getProvider(providerId, userId);

  const db = appContext().asyncDb;
  const providerRow = await db
    .select()
    .from(userProviders)
    .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
    .then(firstRow);
  if (!providerRow) return [];

  const config = await loadBackupConfig(userId);
  const settings = config.providers[providerId];
  if (!settings) return [];

  const folderPath = resolveBackupFolderPath(providerRow, settings);
  const files = await provider.list(folderPath).catch((error: unknown) => {
    throw providerReadError(error, 'Backup folder');
  });

  return files
    .filter((f) => isBackupFile(f.name))
    .sort((a, b) => b.lastModified.localeCompare(a.lastModified))
    .map((f, i) => ({
      providerId,
      providerName: providerRow.displayName,
      providerType: providerRow.providerType,
      fileRef: f.key,
      fileName: f.name,
      size: f.size,
      createdTime: f.createdTime,
      isLatest: i === 0,
    }));
}

async function listAllBackups(userId: string): Promise<ProviderBackupList[]> {
  const config = await loadBackupConfig(userId);
  const results: ProviderBackupList[] = [];
  if (Object.keys(config.providers).length === 0) return results;

  const providerRows = await appContext()
    .asyncDb.select()
    .from(userProviders)
    .where(eq(userProviders.userId, userId));
  const providersById = new Map(providerRows.map((row) => [row.id, row]));
  const zipProviderIds = Object.entries(config.providers)
    .filter(([providerId, settings]) =>
      hasZipBackup(settings, providersById.get(providerId)?.providerType)
    )
    .map(([providerId]) => providerId);

  for (const providerId of zipProviderIds) {
    try {
      const backups = await listBackups(userId, providerId);
      const providerRow = providersById.get(providerId);

      results.push({
        providerId,
        providerName: providerRow?.displayName ?? 'Unknown',
        providerType: providerRow?.providerType ?? 'unknown',
        backups,
      });
    } catch (error) {
      results.push({
        providerId,
        providerName: 'Unknown',
        providerType: 'unknown',
        backups: [],
        error: error instanceof Error ? error.message : 'Failed to list backups',
      });
    }
  }

  return results;
}

export const devSyncRoutes = new Hono();

devSyncRoutes.use('*', requireAuth);

const syncRateLimiter = rateLimiter({
  ...CONFIG.rateLimit.sync,
  keyGenerator: (c) => `sync:${c.get('user').id}`,
});

devSyncRoutes.get('/backups/providers', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const providerId = c.req.query('providerId');

  if (providerId) {
    const backups = await listBackups(user.id, providerId);
    return c.json(createSuccessResponse(backups));
  }

  const allBackups = await listAllBackups(user.id);
  return c.json(createSuccessResponse(allBackups));
});

devSyncRoutes.get('/restore/providers', syncRateLimiter, authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const db = appContext().asyncDb;
  const providers = await db
    .select()
    .from(userProviders)
    .where(
      and(
        eq(userProviders.userId, user.id),
        eq(userProviders.domain, 'storage'),
        ne(userProviders.status, 'disabled')
      )
    );

  const settings = await repos().preferences.getOrCreate(user.id);
  const config: BackupConfig = (settings.backupConfig as BackupConfig | null) ?? {
    providers: {},
  };

  const restoreProviders: RestoreProviderInfo[] = [];

  for (const provider of providers) {
    const providerConfig: ProviderBackupSettings | undefined = config.providers[provider.id];
    if (!providerConfig) continue;

    const sourceTypes: ('zip' | 'sheets')[] = [];

    if (hasZipBackup(providerConfig, provider.providerType) && providerConfig.lastBackupAt) {
      sourceTypes.push('zip');
    }
    if (hasSheetsSync(providerConfig) && providerConfig.sheetsSpreadsheetId) {
      sourceTypes.push('sheets');
    }

    if (sourceTypes.length === 0) continue;

    const providerConfigJson = provider.config as Record<string, unknown> | null;

    restoreProviders.push({
      providerId: provider.id,
      providerType: provider.providerType,
      displayName: provider.displayName,
      accountEmail: (providerConfigJson?.accountEmail as string) ?? '',
      sourceTypes,
    });
  }

  return c.json(createSuccessResponse(restoreProviders));
});

async function findOwnedProviderOrThrow(id: string, userId: string): Promise<UserProvider> {
  const existing = await appContext()
    .asyncDb.select()
    .from(userProviders)
    .where(and(eq(userProviders.id, id), eq(userProviders.userId, userId)))
    .limit(1);
  if (!existing[0]) {
    throw new NotFoundError('Provider');
  }
  return existing[0];
}

export const devProviderRoutes = new Hono();
devProviderRoutes.use('*', requireAuth);
devProviderRoutes.use('*', changeTracker);

devProviderRoutes.get(
  '/:id/sync-status',
  zValidator('param', commonSchemas.idParam),
  authorize(ownAccount),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');
    const db = appContext().asyncDb;

    await findOwnedProviderOrThrow(id, user.id);

    const result = Object.fromEntries(
      PHOTO_CATEGORIES.map((category) => [category, { total: 0, synced: 0, failed: 0 }])
    ) as Record<PhotoCategory, { total: number; synced: number; failed: number }>;

    const photoTotals = await db
      .select({ entityType: photos.entityType, count: countNum() })
      .from(photos)
      .where(eq(photos.userId, user.id))
      .groupBy(photos.entityType);
    for (const row of photoTotals) {
      const category = ENTITY_TO_CATEGORY[row.entityType];
      if (category) result[category].total += row.count;
    }

    const refCounts = await db
      .select({ entityType: photos.entityType, status: photoRefs.status, count: countNum() })
      .from(photoRefs)
      .innerJoin(photos, eq(photoRefs.photoId, photos.id))
      .where(and(eq(photoRefs.providerId, id), inArray(photoRefs.status, ['active', 'failed'])))
      .groupBy(photos.entityType, photoRefs.status);
    for (const row of refCounts) {
      const category = ENTITY_TO_CATEGORY[row.entityType];
      if (!category) continue;
      if (row.status === 'active') result[category].synced += row.count;
      else result[category].failed += row.count;
    }

    return c.json({ success: true, data: result });
  }
);
