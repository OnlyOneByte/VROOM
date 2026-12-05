import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import { type UserPreferences, userProviders } from '../../db/schema';
import type { BackupConfig, ProviderBackupSettings } from '../../types';
import { decrypt, secretContextOf } from '../../utils/encryption';
import { logger } from '../../utils/logger';
import { OPERATION_TIMEOUTS, withTimeout } from '../../utils/timeout';
import { healthFailure, recordProviderHealth } from '../providers/provider-status';
import {
  type BackupOrchestratorResult,
  type BackupOutcome,
  type BackupStrategy,
  type BackupStrategyContext,
  type BackupStrategyResult,
  hasZipBackup,
  isPhotoOnlyProviderType,
  isSyncEnabled,
} from './backup-strategy';
import { backupStrategyRegistry } from './backup-strategy-registry';
import { EXPORT_FOLDER_PREFIX } from './temp-folders';

const MUTEX_TTL_MS = 2 * OPERATION_TIMEOUTS.BACKUP;
const MUTEX_MAX_SIZE = 500;
const backupMutex = new Map<string, { token: symbol; acquiredAt: number }>();

export type ProviderTypes = ReadonlyMap<string, string>;

export async function loadProviderTypes(userId: string): Promise<Map<string, string>> {
  const rows = await appContext()
    .asyncDb.select({ id: userProviders.id, providerType: userProviders.providerType })
    .from(userProviders)
    .where(eq(userProviders.userId, userId));
  return new Map(rows.map((row) => [row.id, row.providerType]));
}

export function filterEnabledProviders(
  config: BackupConfig,
  providerTypes: ProviderTypes
): [string, ProviderBackupSettings][] {
  return Object.entries(config.providers).filter(([id, s]) =>
    isSyncEnabled(s, providerTypes.get(id))
  );
}

export const NEW_PROVIDER_BACKUP_SETTINGS = {
  folderPath: 'Backups',
  retentionCount: 10,
} as const;

export function chosenProviders(
  config: BackupConfig,
  providerIds: readonly string[]
): [string, ProviderBackupSettings][] {
  return providerIds.map((id) => {
    const saved = config.providers[id];
    const sheetsOnly = saved?.enabled !== true && saved?.sheetsSyncEnabled === true;
    return [id, { ...NEW_PROVIDER_BACKUP_SETTINGS, ...saved, enabled: !sheetsOnly }] as [
      string,
      ProviderBackupSettings,
    ];
  });
}

type ConfigPatch = Record<string, Record<string, string | number | boolean | null>>;

export function needsZipGeneration(
  enabledProviders: [string, ProviderBackupSettings][],
  providerTypes: ProviderTypes
): boolean {
  return enabledProviders.some(([id, s]) => hasZipBackup(s, providerTypes.get(id)));
}

function wantsPhotos(settings: ProviderBackupSettings): boolean {
  return settings.includePhotos === true && CONFIG.backup.maxPhotoBytes > 0;
}

export function zipsWanted(
  enabledProviders: [string, ProviderBackupSettings][],
  providerTypes: ProviderTypes
): { data: boolean; photos: boolean } {
  const zipProviders = enabledProviders.filter(([id, s]) => hasZipBackup(s, providerTypes.get(id)));
  return {
    data: zipProviders.some(([, s]) => !wantsPhotos(s)),
    photos: zipProviders.some(([, s]) => wantsPhotos(s)),
  };
}

type ProviderZips = { data?: Buffer; withPhotos?: { path: string; size: number } };

function zipFor(
  settings: ProviderBackupSettings,
  zips: ProviderZips
): Pick<BackupStrategyContext, 'zipBuffer' | 'zipFile'> {
  return wantsPhotos(settings)
    ? { zipBuffer: null, zipFile: zips.withPhotos ?? null }
    : { zipBuffer: zips.data ?? null, zipFile: null };
}

async function makeExportFolder(userId: string): Promise<string | undefined> {
  try {
    return await mkdtemp(join(tmpdir(), EXPORT_FOLDER_PREFIX));
  } catch (error) {
    logger.warn('No temp folder for the backup with photos; data-only backups still go out', {
      userId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function removeExportFolder(dir: string | undefined): Promise<void> {
  if (!dir) return;
  await rm(dir, { recursive: true, force: true }).catch((error: unknown) =>
    logger.warn('Backup export files not removed', { error })
  );
}

export function withPausedSheetsOff(config: BackupConfig): BackupConfig {
  return {
    providers: Object.fromEntries(
      Object.entries(config.providers).map(([id, settings]) => [
        id,
        settings.sheetsAutoPausedAt ? { ...settings, sheetsSyncEnabled: false } : settings,
      ])
    ),
  };
}

function acquireMutex(userId: string): symbol | null {
  const now = Date.now();
  const existing = backupMutex.get(userId);
  if (existing && now - existing.acquiredAt < MUTEX_TTL_MS) {
    return null;
  }
  if (backupMutex.size >= MUTEX_MAX_SIZE) {
    for (const [key, entry] of backupMutex) {
      if (now - entry.acquiredAt >= MUTEX_TTL_MS) {
        backupMutex.delete(key);
      }
    }
  }
  const token = Symbol(userId);
  backupMutex.set(userId, { token, acquiredAt: now });
  return token;
}

function releaseMutex(userId: string, token: symbol): void {
  if (backupMutex.get(userId)?.token === token) {
    backupMutex.delete(userId);
  }
}

function failedAttempt(message: string): BackupStrategyResult {
  return { success: false, message, capabilities: {} };
}

function lookupStrategy(
  providerId: string,
  providerType: string
): { strategy: BackupStrategy } | { result: BackupStrategyResult | null } {
  if (isPhotoOnlyProviderType(providerType)) {
    logger.debug('Photo-only provider has no backups, ignoring its backup settings', {
      providerId,
    });
    return { result: null };
  }
  const strategy = backupStrategyRegistry.get(providerType);
  if (strategy) return { strategy };
  logger.warn('No backup strategy registered for provider type', { providerId, providerType });
  return { result: failedAttempt(`Backups are not supported for ${providerType}`) };
}

export class BackupOrchestrator {
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Orchestrator fan-out logic requires sequential steps with error handling per provider
  async execute(
    userId: string,
    displayName: string,
    force = false,
    providerIds?: readonly string[],
    knownSettings?: UserPreferences | null
  ): Promise<BackupOrchestratorResult> {
    const timestamp = new Date().toISOString();

    const lockToken = acquireMutex(userId);
    if (!lockToken) {
      return {
        timestamp,
        status: 'in_progress',
        outcome: 'noop',
        failedProviders: [],
        results: {},
      };
    }

    const pendingWork = new Set<Promise<unknown>>();
    let exportDir: string | undefined;
    try {
      if (!force) {
        const { activityTracker } = await import('./activity-tracker');
        const hasChanges = await activityTracker.hasChangesSinceLastSync(userId);
        if (!hasChanges) {
          return { timestamp, skipped: true, outcome: 'noop', failedProviders: [], results: {} };
        }
      }

      const settings = knownSettings ?? (await repos().preferences.getOrCreate(userId));
      const config: BackupConfig = (settings.backupConfig as BackupConfig | null) ?? {
        providers: {},
      };

      const db = appContext().asyncDb;
      const providerRows = await db
        .select()
        .from(userProviders)
        .where(and(eq(userProviders.userId, userId)));

      const providerRowMap = new Map(providerRows.map((r) => [r.id, r]));
      const providerTypes = new Map(providerRows.map((r) => [r.id, r.providerType]));

      const runConfig = force ? config : withPausedSheetsOff(config);
      const enabledProviders = providerIds
        ? chosenProviders(runConfig, providerIds)
        : filterEnabledProviders(runConfig, providerTypes);

      if (enabledProviders.length === 0) {
        return { timestamp, outcome: 'noop', failedProviders: [], results: {} };
      }

      let zips: ProviderZips = {};
      if (needsZipGeneration(enabledProviders, providerTypes)) {
        try {
          const wanted = zipsWanted(enabledProviders, providerTypes);
          if (wanted.photos) exportDir = await makeExportFolder(userId);
          const { backupService } = await import('./backup');
          zips = await backupService.exportForProviders(userId, {
            data: wanted.data,
            photosPath: exportDir && join(exportDir, 'backup.zip'),
          });
        } catch (error) {
          logger.warn('ZIP generation failed, continuing with Sheets-only', {
            userId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const strategyPromises = enabledProviders.map(async ([providerId, providerConfig]) => {
        const providerRow = providerRowMap.get(providerId);
        if (!providerRow) {
          logger.warn('Provider row not found, skipping', { providerId });
          return { providerId, result: null };
        }

        const lookup = lookupStrategy(providerId, providerRow.providerType);
        if (!('strategy' in lookup)) {
          return { providerId, result: lookup.result };
        }
        const { strategy } = lookup;

        let decryptedCredentials: Record<string, unknown>;
        try {
          decryptedCredentials = JSON.parse(
            decrypt(providerRow.credentials, secretContextOf(providerRow))
          ) as Record<string, unknown>;
        } catch (error) {
          logger.warn('Failed to decrypt provider credentials, marking provider unusable', {
            providerId,
            error: error instanceof Error ? error.message : String(error),
          });
          return {
            providerId,
            result: { ...failedAttempt("Stored credentials can't be read"), unusable: true },
          };
        }

        try {
          const work = strategy.execute({
            userId,
            displayName,
            providerId,
            providerRow,
            decryptedCredentials,
            providerConfig,
            ...zipFor(providerConfig, zips),
          });
          pendingWork.add(work);
          const settle = (): void => {
            pendingWork.delete(work);
          };
          work.then(settle, settle);
          const result = await withTimeout(
            work,
            OPERATION_TIMEOUTS.BACKUP,
            `Backup strategy for ${providerId}`
          );
          return { providerId, result };
        } catch (error) {
          const message = error instanceof Error ? error.message : 'Backup strategy failed';
          logger.warn('Backup strategy threw, marking provider failed', {
            providerId,
            error: message,
          });
          return { providerId, result: failedAttempt(message) };
        }
      });

      const settled = await Promise.allSettled(strategyPromises);

      const results: Record<string, BackupStrategyResult> = {};
      const configPatch: ConfigPatch = {};
      let anySuccess = false;
      const failedProviders: string[] = [];

      for (const [index, outcome] of settled.entries()) {
        if (outcome.status === 'rejected') {
          const [providerId] = enabledProviders[index];
          const reason = outcome.reason;
          const message = reason instanceof Error ? reason.message : 'Backup strategy failed';
          logger.warn('Backup strategy rejected, marking provider failed', {
            providerId,
            error: message,
          });
          results[providerId] = failedAttempt(message);
          failedProviders.push(providerId);
          continue;
        }

        if (!outcome.value.result) continue;

        const { providerId, result } = outcome.value;
        results[providerId] = result;
        const failure = Object.values(result.capabilities).find((c) => c.failure)?.failure;
        if (result.success || result.unusable || failure) {
          await recordProviderHealth(
            providerId,
            result.success ? { ok: true, message: 'Connected' } : healthFailure(failure ?? 'auth'),
            { synced: result.success }
          ).catch((error) => {
            logger.warn('Could not record provider health after a backup', {
              providerId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }

        if (result.success) {
          anySuccess = true;
          const warning = Object.values(result.capabilities).find((c) => c.warning)?.warning;
          configPatch[providerId] = { lastBackupAt: timestamp, backupWarning: warning ?? null };
        } else {
          failedProviders.push(providerId);
        }

        const sheetsId = result.capabilities.sheets?.success
          ? (result.capabilities.sheets.metadata?.spreadsheetId as string | undefined)
          : undefined;
        if (sheetsId) {
          configPatch[providerId] = {
            ...configPatch[providerId],
            sheetsSpreadsheetId: sheetsId,
            ...(config.providers[providerId]?.sheetsAutoPausedAt && { sheetsAutoPausedAt: null }),
          };
        }
      }

      const attemptedCount = Object.keys(results).length;
      let runOutcome: BackupOutcome;
      if (attemptedCount === 0) {
        runOutcome = 'noop';
      } else if (failedProviders.length === 0) {
        runOutcome = 'success';
      } else if (anySuccess) {
        runOutcome = 'partial';
      } else {
        runOutcome = 'failed';
      }

      if (Object.keys(configPatch).length > 0) {
        await repos().preferences.mergeLiveBackupProviders(userId, configPatch, {
          ...NEW_PROVIDER_BACKUP_SETTINGS,
          enabled: false,
        });
      }
      const coveredEveryEnabled =
        !providerIds ||
        filterEnabledProviders(runConfig, providerTypes).every(([id]) => providerIds.includes(id));
      if (runOutcome === 'success' && coveredEveryEnabled) {
        await repos().syncState.updateSyncDate(userId, new Date(timestamp));
        await repos().syncState.updateBackupDate(userId);
      }

      return { timestamp, outcome: runOutcome, failedProviders, results };
    } finally {
      if (pendingWork.size === 0) {
        await removeExportFolder(exportDir);
        releaseMutex(userId, lockToken);
      } else {
        void Promise.allSettled([...pendingWork])
          .then(() => removeExportFolder(exportDir))
          .then(() => releaseMutex(userId, lockToken));
      }
    }
  }
}

export const backupOrchestrator = new BackupOrchestrator();
