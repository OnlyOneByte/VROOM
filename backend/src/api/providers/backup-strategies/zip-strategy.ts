import { logger } from '../../../utils/logger';
import { AdminOnlyTargetError } from '../../../utils/outbound-url';
import {
  backupFilePrefix,
  backupService,
  RetentionIncompleteError,
  resolveBackupFolderPath,
} from '../../sync/backup';
import type {
  BackupCapabilityResult,
  BackupStrategy,
  BackupStrategyContext,
  BackupStrategyResult,
} from '../../sync/backup-strategy';
import { getStorageProviderRegistry } from '../domains/storage/registry';
import {
  credentialCodeOf,
  type StorageProvider,
  type StorageRef,
  type UploadParams,
} from '../domains/storage/storage-provider';
import { healthFailure } from '../provider-status';

export const RETENTION_WARNING =
  "Old backups couldn't be removed. VROOM needs permission to list and delete files there.";

async function sendZip(
  provider: StorageProvider,
  context: BackupStrategyContext,
  target: Omit<UploadParams, 'buffer'>
): Promise<StorageRef | null> {
  if (context.zipBuffer) return provider.upload({ ...target, buffer: context.zipBuffer });
  if (!context.zipFile || !provider.uploadFile) return null;
  return provider.uploadFile({
    ...target,
    filePath: context.zipFile.path,
    size: context.zipFile.size,
  });
}

export async function uploadZipBackup(
  context: BackupStrategyContext,
  createProvider: () => StorageProvider | Promise<StorageProvider>
): Promise<BackupCapabilityResult> {
  try {
    if (!context.zipBuffer && !context.zipFile) {
      return { success: false, message: 'ZIP generation failed or skipped' };
    }

    const provider = await createProvider();
    const folderPath = resolveBackupFolderPath(context.providerRow, context.providerConfig);
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const fileName = `${backupFilePrefix(context.userId)}${timestamp}.zip`;

    const ref = await sendZip(provider, context, {
      fileName,
      mimeType: 'application/zip',
      entityType: 'backup',
      entityId: context.userId,
      pathHint: '',
      rawPath: folderPath,
    });
    if (!ref) {
      return { success: false, message: "This storage can't take backups that include photos" };
    }

    let deletedOldBackups = 0;
    let warning: string | undefined;
    try {
      deletedOldBackups = await backupService.enforceRetention(context.userId, context.providerId);
    } catch (error) {
      logger.warn('Old backup cleanup failed for provider', {
        providerId: context.providerId,
        error: error instanceof Error ? error.message : String(error),
      });
      warning = RETENTION_WARNING;
      if (error instanceof RetentionIncompleteError) deletedOldBackups = error.deleted;
    }

    return {
      success: true,
      ...(warning && { warning }),
      metadata: {
        fileRef: ref.externalId,
        fileName,
        deletedOldBackups,
      },
    };
  } catch (error) {
    logger.warn('ZIP upload failed for provider', {
      providerId: context.providerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return capabilityFailure(error, 'ZIP upload failed');
  }
}

export function capabilityFailure(error: unknown, fallback: string): BackupCapabilityResult {
  if (error instanceof AdminOnlyTargetError) {
    return { success: false, failure: 'admin_only', message: healthFailure('admin_only').message };
  }
  const failure = credentialCodeOf(error);
  if (failure) return { success: false, failure, message: healthFailure(failure).message };
  return { success: false, message: error instanceof Error ? error.message : fallback };
}

export class ZipBackupStrategy implements BackupStrategy {
  async execute(context: BackupStrategyContext): Promise<BackupStrategyResult> {
    if (!context.providerConfig.enabled) {
      return {
        success: false,
        message: 'ZIP backup is off for this provider, and it has no other kind of backup',
        capabilities: {},
      };
    }
    const zip = await uploadZipBackup(context, () =>
      getStorageProviderRegistry().createProviderInstance(context.providerRow)
    );
    return { success: zip.success, message: zip.message, capabilities: { zip } };
  }
}
