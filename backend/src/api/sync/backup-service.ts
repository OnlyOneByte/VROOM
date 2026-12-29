import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { and, eq } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { CONFIG, getRequiredBackupFiles, TABLE_FILENAME_MAP, TABLE_SCHEMA_MAP } from '../../config';
import { firstRow } from '../../db/first-row';
import type { UserPreferences, UserProvider } from '../../db/schema';
import { userProviders } from '../../db/schema';
import { AppError, NotFoundError, ValidationError } from '../../errors';
import type {
  BackupConfig,
  BackupData,
  BackupFileInfo,
  BackupMetadata,
  ParsedBackupData,
  ProviderBackupList,
  ProviderBackupSettings,
} from '../../types';
import { logger } from '../../utils/logger';
import { joinStoragePath } from '../../utils/paths';
import { inspectZip, readZipEntries, writeZip, type ZipInput, zipToBuffer } from '../../utils/zip';
import { getStorageProviderRegistry } from '../providers/domains/storage/registry';
import {
  credentialCodeOf,
  isMissingBucket,
  isMissingObject,
} from '../providers/domains/storage/storage-provider';
import { healthFailure } from '../providers/provider-status';
import { backupColumns, coerceRow, upgradeBackupTables } from './backup-format';
import { type PhotoExportReport, photoEntries } from './backup-photos';
import { BackupSnapshotReader } from './backup-read';
import { hasZipBackup } from './backup-strategy';

export function resolveBackupFolderPath(
  providerRow: UserProvider,
  settings: ProviderBackupSettings
): string {
  const providerRootPath =
    ((providerRow.config as Record<string, unknown> | null)?.providerRootPath as string) ?? '';
  return joinStoragePath(providerRootPath, settings.folderPath);
}

export class RetentionIncompleteError extends Error {
  constructor(readonly deleted: number) {
    super('Some old backups could not be deleted');
    this.name = 'RetentionIncompleteError';
  }
}

export function backupFilePrefix(userId: string): string {
  const account = createHash('sha256').update(userId).digest('hex').slice(0, 12);
  return `vroom-backup-${account}-`;
}

function isOwnBackup(name: string, userId: string): boolean {
  return name.startsWith(backupFilePrefix(userId)) && name.endsWith('.zip');
}

function isBackupFile(name: string): boolean {
  return name.startsWith('vroom-backup-') && name.endsWith('.zip');
}

const PHOTO_ENTRY_ALLOWANCE = 16 * 1024 * 1024;

export function providerBackupDownloadLimit(): number {
  const photos = CONFIG.backup.maxPhotoBytes;
  return CONFIG.backup.maxFileSize + (photos > 0 ? photos + PHOTO_ENTRY_ALLOWANCE : 0);
}

function providerReadError(error: unknown, missing: string): unknown {
  if (isMissingObject(error)) return new NotFoundError(missing);
  const failure = isMissingBucket(error) ? 'config' : credentialCodeOf(error);
  if (!failure) return error;
  return new AppError(healthFailure(failure).message, 502);
}

class BackupService extends BackupSnapshotReader {
  async loadBackupConfig(userId: string, atCheck?: UserPreferences | null): Promise<BackupConfig> {
    const prefs = atCheck ?? (await repos().preferences.getOrCreate(userId));
    return prefs.backupConfig ?? { providers: {} };
  }

  async enforceRetention(userId: string, providerId: string): Promise<number> {
    const config = await this.loadBackupConfig(userId);
    const settings = config.providers[providerId];
    if (!settings) return 0;

    const provider = await getStorageProviderRegistry().getProvider(providerId, userId);

    const db = appContext().asyncDb;
    const providerRow = await db
      .select()
      .from(userProviders)
      .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
      .then(firstRow);

    if (!providerRow) return 0;

    const folderPath = resolveBackupFolderPath(providerRow, settings);
    const files = await provider.list(folderPath);

    const backupFiles = files
      .filter((f) => isOwnBackup(f.name, userId))
      .sort((a, b) => b.lastModified.localeCompare(a.lastModified));

    if (backupFiles.length <= settings.retentionCount) return 0;

    const toDelete = backupFiles.slice(settings.retentionCount);
    let deletedCount = 0;

    for (const file of toDelete) {
      try {
        await provider.delete({
          providerType: provider.type,
          externalId: file.key,
        });
        deletedCount++;
      } catch (error) {
        logger.warn('Failed to delete old backup', { key: file.key, error });
      }
    }

    if (deletedCount < toDelete.length) throw new RetentionIncompleteError(deletedCount);
    return deletedCount;
  }

  async listBackups(
    userId: string,
    providerId: string,
    loadConfig: () => Promise<BackupConfig> = () => this.loadBackupConfig(userId)
  ): Promise<BackupFileInfo[]> {
    const provider = await getStorageProviderRegistry().getProvider(providerId, userId);

    const db = appContext().asyncDb;
    const providerRow = await db
      .select()
      .from(userProviders)
      .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
      .then(firstRow);
    if (!providerRow) return [];

    const config = await loadConfig();
    const settings = config.providers[providerId];
    if (!settings) return [];

    const folderPath = resolveBackupFolderPath(providerRow, settings);
    const files = await provider.list(folderPath).catch((error: unknown) => {
      throw providerReadError(error, 'Backup folder');
    });

    const backups = files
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

    return backups;
  }

  async listAllBackups(
    userId: string,
    atCheck?: UserPreferences | null
  ): Promise<ProviderBackupList[]> {
    const config = await this.loadBackupConfig(userId, atCheck);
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
        const backups = await this.listBackups(userId, providerId, async () => config);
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

  async downloadBackup(userId: string, providerId: string, fileRef: string): Promise<Buffer> {
    const provider = await getStorageProviderRegistry().getProvider(providerId, userId);
    return provider
      .download(
        { providerType: provider.type, externalId: fileRef },
        { maxBytes: providerBackupDownloadLimit() }
      )
      .catch((error: unknown) => {
        throw providerReadError(error, 'Backup file');
      });
  }

  async exportAsZip(userId: string): Promise<Buffer> {
    return zipToBuffer(this.backupEntries(await this.createBackup(userId), false));
  }

  async exportForProviders(
    userId: string,
    wanted: { data: boolean; photosPath?: string }
  ): Promise<{ data?: Buffer; withPhotos?: { path: string; size: number } }> {
    const backup = await this.createBackup(userId);
    const data = wanted.data ? await zipToBuffer(this.backupEntries(backup, false)) : undefined;
    if (!wanted.photosPath) return { data };
    try {
      const path = wanted.photosPath;
      const size = await this.writeBackupFile(backup, path, CONFIG.backup.maxPhotoBytes);
      return { data, withPhotos: { path, size } };
    } catch (error) {
      logger.warn('Backup with photos could not be built; data-only backups still go out', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { data };
    }
  }

  async exportZipToFile(
    userId: string,
    path: string,
    options: { photos: boolean; signal?: AbortSignal }
  ): Promise<void> {
    const { signal } = options;
    const backup = await this.createBackup(userId);
    signal?.throwIfAborted();
    await this.writeBackupFile(backup, path, options.photos && CONFIG.backup.maxPhotoBytes, signal);
  }

  private async writeBackupFile(
    backup: BackupData,
    path: string,
    photoBudget: number | false,
    signal?: AbortSignal
  ): Promise<number> {
    const file = await open(path, 'wx');
    let size = 0;
    try {
      await writeZip(this.backupEntries(backup, photoBudget, signal), async (chunk) => {
        signal?.throwIfAborted();
        await file.write(chunk);
        size += chunk.length;
      });
    } finally {
      await file.close();
    }
    return size;
  }

  private async *backupEntries(
    backup: BackupData,
    photoBudget: number | false,
    signal?: AbortSignal
  ): AsyncGenerator<ZipInput> {
    for (const key of Object.keys(backup)) {
      if (key === 'metadata') continue;
      const table = TABLE_SCHEMA_MAP[key];
      const filename = TABLE_FILENAME_MAP[key];
      if (table && filename) {
        const data = backup[key as keyof BackupData] as Record<string, unknown>[];
        const csv = this.convertToCSV(data, backupColumns(table));
        yield { name: filename, data: Buffer.from(csv, 'utf-8') };
      }
    }

    let metadata: BackupMetadata = backup.metadata;
    if (photoBudget !== false) {
      const report: PhotoExportReport = { files: [], leftOut: { overBudget: 0, unreadable: 0 } };
      yield* photoEntries(backup.photos, photoBudget, report, undefined, signal);
      metadata = { ...metadata, photoFiles: report.files, photosLeftOut: report.leftOut };
    }
    yield { name: 'metadata.json', data: Buffer.from(JSON.stringify(metadata, null, 2), 'utf-8') };
  }

  private convertToCSV(data: Record<string, unknown>[], columns: string[]): string {
    if (data.length === 0) return `${columns.join(',')}\n`;

    const formattedData = data.map((item) => {
      const row: Record<string, unknown> = {};
      for (const col of columns) {
        const value = item[col];
        if (value === null || value === undefined) {
          row[col] = '';
        } else if (value instanceof Date) {
          row[col] = value.toISOString();
        } else if (typeof value === 'object') {
          // Sheets renders a raw object as [object Object].
          row[col] = JSON.stringify(value);
        } else {
          row[col] = value;
        }
      }
      return row;
    });

    return stringify(formattedData, { header: true, columns, quoted: true, quoted_empty: false });
  }

  async parseZipBackup(file: Buffer, accountCurrency?: string): Promise<ParsedBackupData> {
    const readable = new Set(['metadata.json', ...Object.values(TABLE_FILENAME_MAP)]);
    const zipEntries = inspectZip(file);
    const readEntries = zipEntries.filter((e) => readable.has(e.name));

    for (const e of readEntries) {
      // Entry sizes are attacker-declared: check the compression ratio before inflating.
      const compressed = e.compressedSize;
      const uncompressed = e.size;
      if (compressed > 0 && uncompressed / compressed > CONFIG.backup.maxCompressionRatio) {
        throw new ValidationError(
          `Backup archive entry "${e.name}" has a suspicious compression ratio ` +
            `(${Math.round(uncompressed / compressed)}x exceeds the ${CONFIG.backup.maxCompressionRatio}x limit) — possible zip bomb`
        );
      }
    }

    const totalUncompressed = readEntries.reduce((sum, e) => sum + e.size, 0);
    if (totalUncompressed > CONFIG.backup.maxUncompressedSize) {
      throw new ValidationError(
        `Backup archive is too large when decompressed (${totalUncompressed} bytes exceeds the ${CONFIG.backup.maxUncompressedSize}-byte limit)`
      );
    }

    const fileNames = zipEntries.map((entry) => entry.name);
    const missingFiles = getRequiredBackupFiles().filter((file) => !fileNames.includes(file));

    if (missingFiles.length > 0) {
      throw new ValidationError(`Missing required files: ${missingFiles.join(', ')}`);
    }

    const contents = readZipEntries(file, readable);
    const metadataEntry = contents.get('metadata.json');
    if (!metadataEntry) {
      throw new ValidationError('metadata.json not found in backup archive');
    }

    const metadata = JSON.parse(Buffer.from(metadataEntry).toString('utf-8')) as BackupMetadata;

    const getCSVData = (fileName: string): Record<string, unknown>[] => {
      const entry = contents.get(fileName);
      if (!entry) return [];
      return this.parseCSV(Buffer.from(entry).toString('utf-8'));
    };

    const rawTables = upgradeBackupTables(
      metadata.version,
      Object.fromEntries(
        Object.entries(TABLE_FILENAME_MAP).map(([key, filename]) => [key, getCSVData(filename)])
      ),
      accountCurrency
    );

    const parsedData: ParsedBackupData = { metadata } as ParsedBackupData;
    for (const [key, rawRows] of Object.entries(rawTables)) {
      const table = TABLE_SCHEMA_MAP[key];
      const coercedRows = table ? rawRows.map((row) => coerceRow(row, table)) : rawRows;
      parsedData[key as Exclude<keyof ParsedBackupData, 'metadata'>] = coercedRows;
    }

    return parsedData;
  }

  private parseCSV(csvContent: string): Record<string, unknown>[] {
    if (!csvContent.trim()) return [];
    return parse(csvContent, {
      columns: true,
      skip_empty_lines: true,
      trim: true,
      relax_quotes: true,
      escape: '"',
      quote: '"',
    }) as Record<string, string>[];
  }
}

export const backupService = new BackupService();
