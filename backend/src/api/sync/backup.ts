import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import type { Column, SQL, SQLWrapper, Table } from 'drizzle-orm';
import { and, eq, getTableColumns, getTableName, inArray, sql } from 'drizzle-orm';
import { createInsertSchema } from 'drizzle-zod';
import type { z } from 'zod';
import { appContext, repos } from '../../app-context';
import {
  CONFIG,
  getBackupTableKeys,
  getRequiredBackupFiles,
  TABLE_FILENAME_MAP,
  TABLE_SCHEMA_MAP,
} from '../../config';
import type { AsyncHandle } from '../../db/async-sqlite';
import { rawAll } from '../../db/dialect';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import type { UserProvider } from '../../db/schema';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicleSelectionOrder,
  insuranceTermVehicles,
  odometerEntries,
  photoRefs,
  photos,
  reminderNotifications,
  reminders,
  reminderVehicles,
  syncState,
  tripCheckins,
  trips,
  userPreferences,
  userProviders,
  users,
  vehicleDrivers,
  vehicleFinancing,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { CHARGER_TYPES, type SplitConfig } from '../../db/types';
import { AppError, NotFoundError, ValidationError } from '../../errors';
import type {
  BackupConfig,
  BackupData,
  BackupFileInfo,
  BackupMetadata,
  ParsedBackupData,
  ProviderBackupList,
  ProviderBackupSettings,
  StorageConfig,
} from '../../types';
import { chunk } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { minorUnitScale } from '../../utils/money';
import { joinStoragePath, storagePathSchema } from '../../utils/paths';
import { unitPreferencesSchema } from '../../utils/unit-preferences-schema';
import { ownedVehiclesScope } from '../../utils/vehicle-access';
import { inspectZip, readZipEntries, writeZip, type ZipInput, zipToBuffer } from '../../utils/zip';
import { storageProviderDescriptor } from '../providers/domains/storage/registry';
import {
  credentialCodeOf,
  isMissingBucket,
  isMissingObject,
} from '../providers/domains/storage/storage-provider';
import { type PhotoExportReport, photoEntries } from './backup-photos';
import { hasZipBackup } from './backup-strategy';
import { structuredInsurance } from './insurance-upgrade';

interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export const MONEY_CENTS_FIELDS = new Set<string>([
  'purchasePrice',
  'salePrice',
  'originalAmount',
  'paymentAmount',
  'residualValue',
  'excessMileageFee',
  'deductibleAmount',
  'coverageLimit',
  'totalCost',
  'monthlyCost',
  'premiumTotal',
  'feesTotal',
  'refundTotal',
  'premiumAmount',
  'limitPerPerson',
  'limitPerAccident',
  'limitAmount',
  'limitPerDay',
  'deductible',
  'amount',
  'payoutAmount',
  'expenseAmount',
  'groupTotal',
]);

function normalizeEndpoint(endpoint: string): string {
  const trimmed = endpoint.trim();
  try {
    const url = new URL(trimmed);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    const [host = '', ...path] = trimmed.split('/');
    return [host.toLowerCase(), ...path].join('/').replace(/\/+$/, '');
  }
}

export function normalizeStorageIdentity(identity: string): string {
  if (!identity.startsWith('s3:')) return identity;
  const endpointAndBucket = identity.slice('s3:'.length);
  const slash = endpointAndBucket.lastIndexOf('/');
  if (slash === -1) return identity;
  return `s3:${normalizeEndpoint(endpointAndBucket.slice(0, slash))}/${endpointAndBucket.slice(slash + 1)}`;
}

export function storageProviderIdentity(
  provider: Pick<UserProvider, 'providerType' | 'config'>
): string | null {
  const config = (provider.config ?? {}) as Record<string, unknown>;
  const identity = storageProviderDescriptor(provider.providerType)?.identity;
  if (identity) {
    const raw = identity(config);
    return raw ? normalizeStorageIdentity(raw) : null;
  }
  return config.accountEmail ? `${provider.providerType}:${String(config.accountEmail)}` : null;
}

export type BackupTables = Record<string, Record<string, unknown>[]>;

interface BackupUpgradeStep {
  to: string;
  upgrade: (tables: BackupTables, accountCurrency?: string) => BackupTables;
}

type Version = [major: number, minor: number, patch: number];

function parseVersion(version: string | undefined): Version | null {
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(version ?? '').trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function isOlderThan(version: Version, than: Version): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== than[i]) return version[i] < than[i];
  }
  return false;
}

function toNumberOrNull(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/,/g, '').trim();
  if (text === '' || text === 'null' || text === 'NULL' || text === 'undefined') return null;
  const num = Number(text);
  return Number.isNaN(num) ? null : num;
}

function dollarsToCents(tables: BackupTables): BackupTables {
  const upgraded: BackupTables = { ...tables };
  for (const [key, rows] of Object.entries(tables)) {
    const table = TABLE_SCHEMA_MAP[key];
    if (!table) continue;
    const moneyColumns = Object.keys(getTableColumns(table)).filter((name) =>
      MONEY_CENTS_FIELDS.has(name)
    );
    upgraded[key] = rows.map((row) => {
      const out = { ...row };
      for (const column of moneyColumns) {
        const dollars = toNumberOrNull(row[column]);
        if (dollars !== null) out[column] = dollars * 100;
      }
      return out;
    });
  }
  return upgraded;
}

function roundHalfAway(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value)) || 0;
}

export function rescaleParts(total: number, parts: number[], from: number, to: number) {
  const rescaledTotal = roundHalfAway((total * to) / from);
  const scaled = parts.map((part) => Math.round(part) * to);
  const floored = scaled.map((value) => Math.floor(value / from));
  const byRemainder = scaled
    .map((value, index) => ({ index, remainder: value - (floored[index] ?? 0) * from }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  let left = rescaledTotal - floored.reduce((sum, part) => sum + part, 0);
  for (const { index } of byRemainder) {
    if (left <= 0) break;
    floored[index] = (floored[index] ?? 0) + 1;
    left--;
  }
  return { total: rescaledTotal, parts: floored };
}

function parseSplitConfig(value: unknown): unknown {
  if (typeof value !== 'string' || value === '') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function rescaleReminder(
  row: Record<string, unknown>,
  total: number | null,
  from: number,
  to: number
): Record<string, unknown> {
  const parsed = parseSplitConfig(row.expenseSplitConfig);
  if (!parsed || typeof parsed !== 'object' || (parsed as SplitConfig).method !== 'absolute') {
    return row;
  }
  const split = parsed as Extract<SplitConfig, { method: 'absolute' }>;
  if (!Array.isArray(split.allocations)) return row;
  const amounts = split.allocations.map((a) => Number(a.amount));
  const rescaled = rescaleParts(total ?? amounts.reduce((a, b) => a + b, 0), amounts, from, to);
  const out = {
    ...split,
    allocations: split.allocations.map((a, i) => ({ ...a, amount: rescaled.parts[i] })),
  };
  return {
    ...row,
    expenseSplitConfig: typeof row.expenseSplitConfig === 'string' ? JSON.stringify(out) : out,
  };
}

function rescaleSplitGroups(
  rows: Record<string, unknown>[],
  sourceRows: Record<string, unknown>[],
  from: number,
  to: number
) {
  const legsByGroup = new Map<string, number[]>();
  sourceRows.forEach((row, index) => {
    if (row.groupId) {
      const group = String(row.groupId);
      legsByGroup.set(group, [...(legsByGroup.get(group) ?? []), index]);
    }
  });
  for (const indexes of legsByGroup.values()) {
    const total = toNumberOrNull(sourceRows[indexes[0] ?? -1]?.groupTotal);
    if (total === null) continue;
    const ordered = [...indexes].sort((a, b) =>
      String(sourceRows[a]?.id).localeCompare(String(sourceRows[b]?.id))
    );
    const { parts } = rescaleParts(
      total,
      ordered.map((i) => toNumberOrNull(sourceRows[i]?.expenseAmount) ?? 0),
      from,
      to
    );
    ordered.forEach((rowIndex, i) => {
      const row = rows[rowIndex];
      if (row) row.expenseAmount = parts[i];
    });
  }
  return rows;
}

export function centsToMinorUnits(tables: BackupTables, accountCurrency = 'USD'): BackupTables {
  const currency = tables.userPreferences?.[0]?.currencyUnit ?? accountCurrency;
  const scale = minorUnitScale(String(currency));
  return scale === 100 ? tables : rescaleMoneyTables(tables, 100, scale);
}

export function rescaleMoneyTables(
  tables: BackupTables,
  from: number,
  to: number,
  schemas: Record<string, Table> = TABLE_SCHEMA_MAP
): BackupTables {
  const rescale = (amount: number) => roundHalfAway((amount * to) / from);
  const upgraded: BackupTables = { ...tables };
  for (const [key, rows] of Object.entries(tables)) {
    const table = schemas[key];
    if (!table) continue;
    const columns = Object.keys(getTableColumns(table));
    const moneyColumns = columns.filter((name) => MONEY_CENTS_FIELDS.has(name));
    const rescaled = rows.map((row) => {
      const out = { ...row };
      for (const column of moneyColumns) {
        const amount = toNumberOrNull(row[column]);
        if (amount !== null) out[column] = rescale(amount);
      }
      return columns.includes('expenseSplitConfig')
        ? rescaleReminder(out, toNumberOrNull(row.expenseAmount), from, to)
        : out;
    });
    upgraded[key] =
      key === 'expenses'
        ? rescaleSplitGroups(rescaled, rows, from, to)
        : key === 'insuranceTermVehicles'
          ? rescalePremiumShares(rescaled, rows, from, to)
          : rescaled;
  }
  return upgraded;
}

function rescalePremiumShares(
  rows: Record<string, unknown>[],
  sourceRows: Record<string, unknown>[],
  from: number,
  to: number
) {
  const byTerm = new Map<string, number[]>();
  sourceRows.forEach((row, index) => {
    if (toNumberOrNull(row.premiumAmount) === null) return;
    const term = String(row.termId);
    byTerm.set(term, [...(byTerm.get(term) ?? []), index]);
  });
  for (const unsorted of byTerm.values()) {
    const indexes = [...unsorted].sort((a, b) =>
      String(sourceRows[a]?.vehicleId).localeCompare(String(sourceRows[b]?.vehicleId))
    );
    const amounts = indexes.map((i) => toNumberOrNull(sourceRows[i]?.premiumAmount) ?? 0);
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    const { parts } = rescaleParts(total, amounts, from, to);
    indexes.forEach((rowIndex, i) => {
      const row = rows[rowIndex];
      if (row) row.premiumAmount = parts[i];
    });
  }
  return rows;
}

const BACKUP_UPGRADE_STEPS: BackupUpgradeStep[] = [
  { to: '2.0.0', upgrade: dollarsToCents },
  { to: '3.1.0', upgrade: centsToMinorUnits },
  { to: '4.0.0', upgrade: structuredInsurance },
];

export function upgradeBackupTables(
  version: string | undefined,
  tables: BackupTables,
  accountCurrency?: string
): BackupTables {
  const from = parseVersion(version);
  if (!from) return tables;
  const upgraded = BACKUP_UPGRADE_STEPS.filter((step) => {
    const to = parseVersion(step.to);
    return to !== null && isOlderThan(from, to);
  }).reduce((current, step) => step.upgrade(current, accountCurrency), tables);
  return withKnownChargerTypes(upgraded);
}

function withKnownChargerTypes(tables: BackupTables): BackupTables {
  if (!tables.expenses) return tables;
  const known = new Set<unknown>(CHARGER_TYPES);
  const expenses = tables.expenses.map((row) =>
    row.chargerType == null || known.has(row.chargerType) ? row : { ...row, chargerType: null }
  );
  return { ...tables, expenses };
}

const RESTORABLE = 'Only a backup that VROOM made, without edits, can be restored.';

const reasonsFor = (keepIt: string) => ({
  metadata: `This backup is missing details VROOM needs to restore it. ${RESTORABLE} ${keepIt}`,
  rows: `Some entries in this backup can't be read, so it can't be restored. ${RESTORABLE} ${keepIt}`,
  references: `Some entries in this backup refer to vehicles or other items that aren't in it, so it can't be restored. ${RESTORABLE} ${keepIt}`,
  duplicates: `Some entries appear twice in this backup, so it can't be restored. ${RESTORABLE} ${keepIt}`,
});

export const BACKUP_CHECK_REASONS = {
  zip: reasonsFor(
    'If this is the only one you have, keep it as it is and select Cancel. VROOM keeps working without a restore.'
  ),
  sheets: reasonsFor(
    'If this spreadsheet is the only copy you have, open it in Google Drive and use File\u00a0>\u00a0Make a copy. VROOM has paused its automatic backups to this spreadsheet, and the next backup you start writes over it.'
  ),
};

export type BackupSource = keyof typeof BACKUP_CHECK_REASONS;

export function backupVersionError(version: string | undefined): string | null {
  const backup = parseVersion(version);
  if (!backup) return `Backup version "${String(version)}" is not a version number`;
  const current = parseVersion(CONFIG.backup.currentVersion) as Version;
  const newer = backup[0] > current[0] || (backup[0] === current[0] && backup[1] > current[1]);
  if (!newer) return null;
  return (
    `This backup was made by a newer version of VROOM (backup format ${version}; this server ` +
    `reads formats up to ${current[0]}.${current[1]}.x). Update VROOM, then restore it again.`
  );
}

const TABLE_SCHEMAS: Record<string, z.ZodObject> = {};
for (const [key, table] of Object.entries(TABLE_SCHEMA_MAP)) {
  TABLE_SCHEMAS[key] = createInsertSchema(table);
}

function isEpochSecondsColumn(col: Column): boolean {
  return col.columnType === 'PgCustomColumn' && col.getSQLType() === 'bigint';
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Column type coercion requires checking multiple column types
export function coerceRow(row: Record<string, unknown>, table: Table): Record<string, unknown> {
  const columns = getTableColumns(table);
  const coerced: Record<string, unknown> = { ...row };

  const BOOLEAN_TYPES = new Set(['SQLiteBoolean', 'PgBoolean']);
  const TIMESTAMP_TYPES = new Set(['SQLiteTimestamp', 'PgTimestamp', 'PgTimestampString']);
  const JSON_TYPES = new Set(['SQLiteTextJson', 'PgJsonb', 'PgJson']);
  const INTEGER_TYPES = new Set(['SQLiteInteger', 'PgInteger', 'PgSerial', 'PgBigInt53']);
  const REAL_TYPES = new Set(['SQLiteReal', 'PgDoublePrecision', 'PgNumeric', 'PgReal']);
  const TEXT_TYPES = new Set(['SQLiteText', 'PgText', 'PgVarchar']);

  for (const [columnName, col] of Object.entries(columns)) {
    const val = coerced[columnName];

    const hasStaticDefault = col.notNull && col.hasDefault && col.default !== undefined;

    if (val === undefined || val === null) {
      if (BOOLEAN_TYPES.has(col.columnType)) {
        coerced[columnName] = val === undefined ? (col.default ?? false) : false;
      } else if (hasStaticDefault) {
        coerced[columnName] = col.default;
      }
      continue;
    }
    const strVal = String(val);
    // A null in a NOT NULL column aborts the restore, so blanks take the static default.
    if (strVal === '' || strVal === 'null' || strVal === 'NULL' || strVal === 'undefined') {
      coerced[columnName] = BOOLEAN_TYPES.has(col.columnType)
        ? false
        : hasStaticDefault
          ? col.default
          : null;
      continue;
    }

    if (TIMESTAMP_TYPES.has(col.columnType) || isEpochSecondsColumn(col)) {
      const date = new Date(strVal);
      coerced[columnName] = Number.isNaN(date.getTime()) ? null : date;
    } else if (BOOLEAN_TYPES.has(col.columnType)) {
      // CSV round-trips present booleans as true, 1, '1' or 'true'.
      coerced[columnName] = strVal === 'true' || strVal === '1' || strVal === 'TRUE';
    } else if (JSON_TYPES.has(col.columnType)) {
      try {
        coerced[columnName] = JSON.parse(strVal);
      } catch {
        logger.warn('Backup cell is not valid JSON; substituted the column default', {
          table: getTableName(table),
          column: columnName,
          row: row.id ?? row.userId,
        });
        coerced[columnName] = hasStaticDefault ? col.default : null;
      }
    } else if (INTEGER_TYPES.has(col.columnType)) {
      // Sheets exports grouped numbers such as "12,345"; parseInt would read them as 12.
      const num = Number(strVal.replace(/,/g, ''));
      coerced[columnName] = Number.isNaN(num) ? null : Math.round(num);
    } else if (REAL_TYPES.has(col.columnType)) {
      const num = Number(strVal.replace(/,/g, ''));
      coerced[columnName] = Number.isNaN(num) ? null : num;
    } else if (TEXT_TYPES.has(col.columnType)) {
      // Sheets returns numeric-looking text such as license plates as numbers.
      coerced[columnName] = strVal;
    }
  }

  return coerced;
}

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

function savedTripCheckins(userId: string): SQL {
  return and(
    eq(tripCheckins.userId, userId),
    sql`exists (select 1 from ${trips} where ${trips.id} = ${tripCheckins.tripId} and ${trips.vehicleId} = ${tripCheckins.vehicleId} and ${eq(trips.userId, userId)})`
  ) as SQL;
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

async function providerReadError(error: unknown, missing: string): Promise<unknown> {
  if (isMissingObject(error)) return new NotFoundError(missing);
  const failure = isMissingBucket(error) ? 'config' : credentialCodeOf(error);
  if (!failure) return error;
  const { healthFailure } = await import('../providers/provider-status');
  return new AppError(healthFailure(failure).message, 502);
}

function jsonRows(value: unknown): Record<string, unknown>[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? (parsed as Record<string, unknown>[]) : [];
}

function decodeJsonRows<T>(table: Table, value: unknown): T[] {
  const columns = Object.entries(getTableColumns(table));
  return jsonRows(value).map((raw) => {
    const row: Record<string, unknown> = {};
    for (const [key, column] of columns) {
      const cell = raw[column.name];
      row[key] = cell === null || cell === undefined ? null : column.mapFromDriverValue(cell);
    }
    return row as T;
  });
}

class BackupService {
  async loadBackupConfig(userId: string): Promise<BackupConfig> {
    const prefs = await repos().preferences.getOrCreate(userId);
    return prefs.backupConfig ?? { providers: {} };
  }

  async enforceRetention(userId: string, providerId: string): Promise<number> {
    const config = await this.loadBackupConfig(userId);
    const settings = config.providers[providerId];
    if (!settings) return 0;

    const { storageProviderRegistry } = await import('../providers/domains/storage/registry');
    const provider = await storageProviderRegistry.getProvider(providerId, userId);

    const db = appContext().asyncDb;
    const { userProviders } = await import('../../db/schema');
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

  async listBackups(userId: string, providerId: string): Promise<BackupFileInfo[]> {
    const { storageProviderRegistry } = await import('../providers/domains/storage/registry');
    const provider = await storageProviderRegistry.getProvider(providerId, userId);

    const db = appContext().asyncDb;
    const { userProviders } = await import('../../db/schema');
    const providerRow = await db
      .select()
      .from(userProviders)
      .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
      .then(firstRow);
    if (!providerRow) return [];

    const config = await this.loadBackupConfig(userId);
    const settings = config.providers[providerId];
    if (!settings) return [];

    const folderPath = resolveBackupFolderPath(providerRow, settings);
    const files = await provider.list(folderPath).catch(async (error: unknown) => {
      throw await providerReadError(error, 'Backup folder');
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

  async listAllBackups(userId: string): Promise<ProviderBackupList[]> {
    const config = await this.loadBackupConfig(userId);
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
        const backups = await this.listBackups(userId, providerId);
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
    const { storageProviderRegistry } = await import('../providers/domains/storage/registry');
    const provider = await storageProviderRegistry.getProvider(providerId, userId);
    return provider
      .download(
        { providerType: provider.type, externalId: fileRef },
        { maxBytes: providerBackupDownloadLimit() }
      )
      .catch(async (error: unknown) => {
        throw await providerReadError(error, 'Backup file');
      });
  }

  createBackup(userId: string): Promise<BackupData> {
    if (ACTIVE_DIALECT === 'pg') return this.readBackupInOneStatement(appContext().asyncDb, userId);
    return appContext().asyncDb.transaction((tx) => this.readBackup(tx, userId), {
      behavior: 'deferred',
    });
  }

  private async readBackupInOneStatement(db: AsyncHandle, userId: string): Promise<BackupData> {
    const owned = (_table: Table, query: SQLWrapper, order?: SQL) =>
      sql`(select coalesce(json_agg(t${order ? sql` order by ${order}` : sql``}), '[]') from (${query}) t)`;
    const ownedCar = (column: Column) =>
      sql`${column} in (select ${vehicles.id} from ${vehicles} where ${ownedVehiclesScope(userId)})`;
    const policyIds = sql`select ${insurancePolicies.id} from ${insurancePolicies} where ${eq(insurancePolicies.userId, userId)}`;
    const termIds = sql`select ${insuranceTerms.id} from ${insuranceTerms} where ${insuranceTerms.policyId} in (${policyIds})`;
    const photoIds = sql`select ${photos.id} from ${photos} where ${eq(photos.userId, userId)}`;
    const reminderIds = sql`select ${reminders.id} from ${reminders} where ${eq(reminders.userId, userId)}`;
    const providerIds = sql`select ${photoRefs.providerId} from ${photoRefs} where ${photoRefs.photoId} in (${photoIds})`;
    const parts: Record<string, SQL> = {
      vehicles: owned(vehicles, db.select().from(vehicles).where(ownedVehiclesScope(userId))),
      expenses: owned(expenses, db.select().from(expenses).where(eq(expenses.userId, userId))),
      financing: owned(
        vehicleFinancing,
        db.select().from(vehicleFinancing).where(ownedCar(vehicleFinancing.vehicleId))
      ),
      insurance: owned(
        insurancePolicies,
        db.select().from(insurancePolicies).where(eq(insurancePolicies.userId, userId))
      ),
      odometer: owned(
        odometerEntries,
        db.select().from(odometerEntries).where(ownedCar(odometerEntries.vehicleId))
      ),
      trips: owned(trips, db.select().from(trips).where(eq(trips.userId, userId))),
      tripCheckins: owned(
        tripCheckins,
        db.select().from(tripCheckins).where(savedTripCheckins(userId))
      ),
      vehicleDrivers: owned(
        vehicleDrivers,
        db.select().from(vehicleDrivers).where(ownedCar(vehicleDrivers.vehicleId))
      ),
      insuranceTerms: owned(
        insuranceTerms,
        db.select().from(insuranceTerms).where(sql`${insuranceTerms.policyId} in (${policyIds})`)
      ),
      insuranceTermVehicles: owned(
        insuranceTermVehicles,
        db
          .select()
          .from(insuranceTermVehicles)
          .where(sql`${insuranceTermVehicles.termId} in (${termIds})`),
        sql`t.position`
      ),
      insuranceClaims: owned(
        insuranceClaims,
        db.select().from(insuranceClaims).where(sql`${insuranceClaims.policyId} in (${policyIds})`)
      ),
      insuranceCoverages: owned(
        insuranceCoverages,
        db
          .select()
          .from(insuranceCoverages)
          .where(sql`${insuranceCoverages.termId} in (${termIds})`)
      ),
      insurancePolicyDrivers: owned(
        insurancePolicyDrivers,
        db
          .select()
          .from(insurancePolicyDrivers)
          .where(sql`${insurancePolicyDrivers.policyId} in (${policyIds})`),
        sql`t.position`
      ),
      insuranceTermDiscounts: owned(
        insuranceTermDiscounts,
        db
          .select()
          .from(insuranceTermDiscounts)
          .where(sql`${insuranceTermDiscounts.termId} in (${termIds})`)
      ),
      photos: owned(photos, db.select().from(photos).where(eq(photos.userId, userId))),
      photoRefs: owned(
        photoRefs,
        db.select().from(photoRefs).where(sql`${photoRefs.photoId} in (${photoIds})`)
      ),
      providers: owned(
        userProviders,
        db
          .select()
          .from(userProviders)
          .where(
            and(eq(userProviders.userId, userId), sql`${userProviders.id} in (${providerIds})`)
          )
      ),
      userPreferences: owned(
        userPreferences,
        db.select().from(userPreferences).where(eq(userPreferences.userId, userId))
      ),
      syncState: owned(syncState, db.select().from(syncState).where(eq(syncState.userId, userId))),
      reminders: owned(reminders, db.select().from(reminders).where(eq(reminders.userId, userId))),
      reminderVehicles: owned(
        reminderVehicles,
        db
          .select()
          .from(reminderVehicles)
          .where(sql`${reminderVehicles.reminderId} in (${reminderIds})`)
      ),
      reminderNotifications: owned(
        reminderNotifications,
        db
          .select()
          .from(reminderNotifications)
          .where(
            and(
              eq(reminderNotifications.userId, userId),
              sql`${reminderNotifications.reminderId} in (${reminderIds})`
            )
          )
      ),
      vehicleShares: owned(
        vehicleShares,
        db
          .select({
            ...getTableColumns(vehicleShares),
            inviteeEmail:
              sql`(select ${users.email} from ${users} where ${users.id} = ${vehicleShares.sharedWithId})`.as(
                'invitee_email'
              ),
          })
          .from(vehicleShares)
          .where(and(ownedCar(vehicleShares.vehicleId), eq(vehicleShares.status, 'accepted')))
      ),
    };
    const columns = Object.entries(parts).map(
      ([name, part]) => sql`${part} as ${sql.identifier(name)}`
    );
    const [row] = await rawAll<Record<string, unknown>>(
      db,
      sql`select ${sql.join(columns, sql`, `)}`
    );
    const take = <T>(table: Table, name: string) => decodeJsonRows<T>(table, row?.[name]);
    const shares = take<typeof vehicleShares.$inferSelect>(vehicleShares, 'vehicleShares');
    const inviteeEmails = jsonRows(row?.vehicleShares).map(
      (share) => (share.invitee_email as string | null) ?? null
    );
    const storageProviders: Record<string, string> = {};
    for (const provider of take<UserProvider>(userProviders, 'providers')) {
      const identity = storageProviderIdentity(provider);
      if (identity) storageProviders[provider.id] = identity;
    }
    return {
      metadata: {
        version: CONFIG.backup.currentVersion,
        timestamp: new Date().toISOString(),
        userId,
        storageProviders,
      },
      vehicles: take(vehicles, 'vehicles'),
      expenses: take(expenses, 'expenses'),
      financing: take(vehicleFinancing, 'financing'),
      insurance: take(insurancePolicies, 'insurance'),
      insuranceTerms: take(insuranceTerms, 'insuranceTerms'),
      insuranceTermVehicles: take(insuranceTermVehicles, 'insuranceTermVehicles'),
      insuranceClaims: take(insuranceClaims, 'insuranceClaims'),
      insuranceCoverages: take(insuranceCoverages, 'insuranceCoverages'),
      insurancePolicyDrivers: take(insurancePolicyDrivers, 'insurancePolicyDrivers'),
      insuranceTermDiscounts: take(insuranceTermDiscounts, 'insuranceTermDiscounts'),
      odometer: take(odometerEntries, 'odometer'),
      photos: take(photos, 'photos'),
      photoRefs: take(photoRefs, 'photoRefs'),
      userPreferences: take(userPreferences, 'userPreferences'),
      syncState: take(syncState, 'syncState'),
      reminders: take(reminders, 'reminders'),
      reminderVehicles: take(reminderVehicles, 'reminderVehicles'),
      reminderNotifications: take(reminderNotifications, 'reminderNotifications'),
      trips: take(trips, 'trips'),
      tripCheckins: take(tripCheckins, 'tripCheckins'),
      vehicleShares: shares.map((share, i) => ({
        ...share,
        ownerId: userId,
        invitedEmail: share.invitedEmail ?? inviteeEmails[i] ?? null,
      })),
      vehicleDrivers: take(vehicleDrivers, 'vehicleDrivers'),
    } as BackupData;
  }

  private async readBackup(db: AsyncHandle, userId: string): Promise<BackupData> {
    const [
      userVehicles,
      userExpenses,
      userFinancing,
      userInsurance,
      userOdometer,
      userTrips,
      userCheckins,
      userDrivers,
    ] = await Promise.all([
      db.select().from(vehicles).where(ownedVehiclesScope(userId)),
      db.select().from(expenses).where(eq(expenses.userId, userId)),
      db
        .select()
        .from(vehicleFinancing)
        .innerJoin(vehicles, eq(vehicleFinancing.vehicleId, vehicles.id))
        .where(ownedVehiclesScope(userId))
        .then((r) => r.map((x) => x.vehicle_financing)),
      db.select().from(insurancePolicies).where(eq(insurancePolicies.userId, userId)),
      db
        .select()
        .from(odometerEntries)
        .innerJoin(vehicles, eq(odometerEntries.vehicleId, vehicles.id))
        .where(ownedVehiclesScope(userId))
        .then((r) => r.map((x) => x.odometer_entries)),
      db.select().from(trips).where(eq(trips.userId, userId)),
      db.select().from(tripCheckins).where(savedTripCheckins(userId)),
      db
        .select()
        .from(vehicleDrivers)
        .innerJoin(vehicles, eq(vehicleDrivers.vehicleId, vehicles.id))
        .where(ownedVehiclesScope(userId))
        .then((r) => r.map((x) => x.vehicle_drivers)),
    ]);

    const policyIds = userInsurance.map((p) => p.id);
    const userInsuranceTerms =
      policyIds.length > 0
        ? await db.select().from(insuranceTerms).where(inArray(insuranceTerms.policyId, policyIds))
        : [];

    const termIds = userInsuranceTerms.map((t) => t.id);
    const userInsuranceTermVehicles =
      termIds.length > 0
        ? await db
            .select()
            .from(insuranceTermVehicles)
            .where(inArray(insuranceTermVehicles.termId, termIds))
            .orderBy(insuranceTermVehicleSelectionOrder)
        : [];

    const userInsuranceClaims =
      policyIds.length > 0
        ? await db
            .select()
            .from(insuranceClaims)
            .where(inArray(insuranceClaims.policyId, policyIds))
        : [];
    const userPolicyDrivers =
      policyIds.length > 0
        ? await db
            .select()
            .from(insurancePolicyDrivers)
            .where(inArray(insurancePolicyDrivers.policyId, policyIds))
            .orderBy(insurancePolicyDrivers.position)
        : [];
    const [userCoverages, userDiscounts] =
      termIds.length > 0
        ? await Promise.all([
            db.select().from(insuranceCoverages).where(inArray(insuranceCoverages.termId, termIds)),
            db
              .select()
              .from(insuranceTermDiscounts)
              .where(inArray(insuranceTermDiscounts.termId, termIds)),
          ])
        : [[], []];

    const userPhotos = await db.select().from(photos).where(eq(photos.userId, userId));

    const photoIds = userPhotos.map((p) => p.id);
    const userPhotoRefs: (typeof photoRefs.$inferSelect)[] = [];
    for (const batch of chunk(photoIds)) {
      const rows = await db.select().from(photoRefs).where(inArray(photoRefs.photoId, batch));
      userPhotoRefs.push(...rows);
    }
    const storageProviders = await this.storageProviderIdentities(
      db,
      userId,
      userPhotoRefs.map((ref) => ref.providerId)
    );

    const userPreferencesRows = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId));
    const syncStateRows = await db.select().from(syncState).where(eq(syncState.userId, userId));

    const userReminders = await db.select().from(reminders).where(eq(reminders.userId, userId));

    const reminderIds = userReminders.map((r) => r.id);
    const userReminderVehicles =
      reminderIds.length > 0
        ? await db
            .select()
            .from(reminderVehicles)
            .where(inArray(reminderVehicles.reminderId, reminderIds))
        : [];

    const userReminderNotifications =
      reminderIds.length > 0
        ? await db
            .select()
            .from(reminderNotifications)
            .where(
              and(
                eq(reminderNotifications.userId, userId),
                inArray(reminderNotifications.reminderId, reminderIds)
              )
            )
        : [];

    const userVehicleShares = (
      await db
        .select({ share: vehicleShares, inviteeEmail: users.email })
        .from(vehicleShares)
        .innerJoin(vehicles, eq(vehicles.id, vehicleShares.vehicleId))
        .leftJoin(users, eq(users.id, vehicleShares.sharedWithId))
        .where(and(ownedVehiclesScope(userId), eq(vehicleShares.status, 'accepted')))
    ).map(({ share, inviteeEmail }) => ({
      ...share,
      ownerId: userId,
      invitedEmail: share.invitedEmail ?? inviteeEmail ?? null,
    }));

    return {
      metadata: {
        version: CONFIG.backup.currentVersion,
        timestamp: new Date().toISOString(),
        userId,
        storageProviders,
      },
      vehicles: userVehicles,
      expenses: userExpenses,
      financing: userFinancing,
      insurance: userInsurance,
      insuranceTerms: userInsuranceTerms,
      insuranceTermVehicles: userInsuranceTermVehicles,
      insuranceClaims: userInsuranceClaims,
      insuranceCoverages: userCoverages,
      insurancePolicyDrivers: userPolicyDrivers,
      insuranceTermDiscounts: userDiscounts,
      odometer: userOdometer,
      photos: userPhotos,
      photoRefs: userPhotoRefs,
      userPreferences: userPreferencesRows,
      syncState: syncStateRows,
      reminders: userReminders,
      reminderVehicles: userReminderVehicles,
      reminderNotifications: userReminderNotifications,
      trips: userTrips,
      tripCheckins: userCheckins,
      vehicleShares: userVehicleShares,
      vehicleDrivers: userDrivers,
    };
  }

  private async storageProviderIdentities(
    db: AsyncHandle,
    userId: string,
    providerIds: string[]
  ): Promise<Record<string, string>> {
    const identities: Record<string, string> = {};
    for (const batch of chunk([...new Set(providerIds)])) {
      const rows = await db
        .select()
        .from(userProviders)
        .where(and(inArray(userProviders.id, batch), eq(userProviders.userId, userId)));
      for (const row of rows) {
        const identity = storageProviderIdentity(row);
        if (identity) identities[row.id] = identity;
      }
    }
    return identities;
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
        const csv = this.convertToCSV(data, Object.keys(getTableColumns(table)));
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
  validateBackupData(backup: ParsedBackupData, source: BackupSource = 'zip'): ValidationResult {
    const reasons = BACKUP_CHECK_REASONS[source];
    const rowErrors: string[] = [];
    for (const key of getBackupTableKeys()) {
      const schema = TABLE_SCHEMAS[key];
      const data = backup[key as keyof ParsedBackupData] as Record<string, unknown>[] | undefined;
      if (schema && data) {
        rowErrors.push(...this.validateArray(data, schema, key));
      }
    }
    const versionError = backupVersionError(backup.metadata?.version);

    const checks: Array<{ reason: string | null; errors: string[] }> = [
      {
        reason: reasons.metadata,
        errors: backup.metadata?.userId && backup.metadata?.version ? [] : ['Invalid metadata'],
      },
      {
        reason: parseVersion(backup.metadata?.version) ? null : reasons.metadata,
        errors: versionError ? [versionError] : [],
      },
      {
        reason: reasons.rows,
        errors: [...rowErrors, ...this.validateJsonColumnShapes(backup)],
      },
      {
        reason: reasons.references,
        errors: this.validateReferentialIntegrity(backup),
      },
      { reason: reasons.duplicates, errors: this.validateUniqueConstraints(backup) },
    ];
    const errors = checks.flatMap((check) => check.errors);
    const reason = checks.find((check) => check.errors.length > 0)?.reason;
    return { valid: errors.length === 0, errors: reason ? [reason, ...errors] : errors };
  }

  private validateJsonColumnShapes(backup: ParsedBackupData): string[] {
    const errors: string[] = [];
    const checkUnitPreferences = (
      rows: Record<string, unknown>[] | undefined,
      tableName: string,
      idField: string
    ): void => {
      for (const row of rows ?? []) {
        if (row.unitPreferences == null) continue;
        const result = unitPreferencesSchema.safeParse(row.unitPreferences);
        if (!result.success) {
          const issues = result.error.issues.map((e) => e.message).join(', ');
          errors.push(`${tableName}[${row[idField]}]: unitPreferences is invalid — ${issues}`);
        }
      }
    };
    checkUnitPreferences(backup.vehicles, 'vehicles', 'id');
    checkUnitPreferences(backup.userPreferences, 'user_preferences', 'userId');
    for (const row of backup.userPreferences ?? []) {
      const storageConfig = row.storageConfig as StorageConfig | null | undefined;
      for (const categories of Object.values(storageConfig?.providerCategories ?? {})) {
        for (const [category, setting] of Object.entries(categories ?? {})) {
          const result = storagePathSchema.safeParse(setting?.folderPath ?? '');
          if (!result.success) {
            errors.push(
              `user_preferences[${row.userId}]: storageConfig ${category} folder path is invalid — ${result.error.issues[0]?.message}`
            );
          }
        }
      }
    }
    return errors;
  }

  private validateArray(
    records: Record<string, unknown>[],
    schema: z.ZodObject,
    tableName: string
  ): string[] {
    const errors: string[] = [];
    for (let i = 0; i < records.length; i++) {
      const result = schema.safeParse(records[i]);
      if (!result.success) {
        const fieldErrors = result.error.issues.map((e) => `${e.path.join('.')}: ${e.message}`);
        errors.push(`${tableName}[${i}]: ${fieldErrors.join(', ')}`);
      }
    }
    return errors;
  }

  private validateReferentialIntegrity(backup: ParsedBackupData): string[] {
    const userIds = new Set([backup.metadata.userId]);
    const vehicleIds = new Set(backup.vehicles.map((v) => String(v.id)));
    const policyIds = new Set(backup.insurance.map((i) => String(i.id)));
    const termIds = new Set((backup.insuranceTerms ?? []).map((t) => String(t.id)));
    const photoIds = new Set((backup.photos ?? []).map((p) => String(p.id)));
    const reminderIds = new Set((backup.reminders ?? []).map((r) => String(r.id)));

    return [
      ...this.validateExpenseRefs(backup.expenses, vehicleIds, userIds),
      ...this.validateExpenseSourceRefs(backup.expenses, reminderIds),
      ...this.validateLoanPaymentCars(backup.expenses, backup.financing),
      ...this.validateVehicleFkRefs(backup.financing, vehicleIds, 'Financing'),
      ...this.validateInsuranceRefs(backup.insurance),
      ...this.validateInsuranceTermRefs(backup.insuranceTerms ?? [], policyIds),
      ...this.validateTermVehicleJunctionRefs(
        backup.insuranceTermVehicles ?? [],
        termIds,
        vehicleIds
      ),
      ...this.validateClaimRefs(backup.insuranceClaims ?? [], policyIds, termIds, vehicleIds),
      ...this.validateCoverageRefs(
        backup.insuranceCoverages,
        termIds,
        backup.insuranceTermVehicles
      ),
      ...this.validateParentRefs(backup.insurancePolicyDrivers, 'policyId', policyIds, 'driver'),
      ...this.validateParentRefs(backup.insuranceTermDiscounts, 'termId', termIds, 'discount'),
      ...this.validateVehicleFkRefs(backup.odometer ?? [], vehicleIds, 'Odometer entry'),
      ...this.validateVehicleFkRefs(backup.trips ?? [], vehicleIds, 'Trip'),
      ...this.validateCheckinRefs(backup.tripCheckins, backup.trips),
      ...this.validateShareRefs(backup.vehicleShares ?? [], vehicleIds, userIds),
      ...this.validateVehicleFkRefs(backup.vehicleDrivers ?? [], vehicleIds, 'Driver'),
      ...this.validateDriverRefs(backup),
      ...this.validatePhotoRefs(backup.photos ?? [], this.photoEntityIdsByType(backup)),
      ...this.validatePhotoRefEntries(backup.photoRefs ?? [], photoIds),
      ...this.validateReminderRefs(backup.reminders ?? [], userIds),
      ...this.validateReminderVehicleJunctionRefs(
        backup.reminderVehicles ?? [],
        reminderIds,
        vehicleIds
      ),
      ...this.validateReminderNotificationRefs(
        backup.reminderNotifications ?? [],
        reminderIds,
        userIds
      ),
    ];
  }

  private validateUniqueConstraints(backup: ParsedBackupData): string[] {
    const errors: string[] = [];
    const dupCheck = (
      rows: Record<string, unknown>[] | undefined,
      fields: string[],
      label: string,
      inIndex?: (row: Record<string, unknown>) => boolean
    ): void => {
      const seen = new Set<string>();
      for (const row of rows ?? []) {
        if (inIndex && !inIndex(row)) continue;
        const values = fields.map((f) => row[f]);
        // SQLite treats NULLs as distinct in UNIQUE indexes, so null-keyed rows cannot collide.
        if (values.some((v) => v == null)) continue;
        const key = values.map((v) => String(v)).join('\u0000');
        if (seen.has(key)) {
          errors.push(`Duplicate ${label} "${key}" — backup violates a unique constraint`);
        }
        seen.add(key);
      }
    };
    const isTruthyFlag = (value: unknown): boolean =>
      value === true || value === 1 || value === '1' || value === 'true';
    dupCheck(backup.expenses, ['clientId'], 'expense clientId');
    dupCheck(backup.odometer, ['clientId'], 'odometer clientId');
    dupCheck(backup.reminders, ['clientId'], 'reminder clientId');
    dupCheck(backup.vehicles, ['licensePlate'], 'vehicle licensePlate');
    dupCheck(backup.photoRefs, ['photoId', 'providerId'], 'photoRef photo+provider');
    dupCheck(
      backup.reminderNotifications,
      ['reminderId', 'dueDate'],
      'reminderNotification reminder+dueDate'
    );
    dupCheck(
      backup.reminderNotifications,
      ['reminderId', 'dueOdometer'],
      'reminderNotification reminder+dueOdometer'
    );
    dupCheck(backup.vehicleShares, ['vehicleId', 'sharedWithId'], 'vehicleShare vehicle+invitee');
    dupCheck(backup.vehicleDrivers, ['vehicleId', 'userId'], 'driver vehicle+user');
    dupCheck(backup.tripCheckins, ['tripId', 'clientId'], 'trip check-in trip+clientId');
    dupCheck(
      backup.vehicleShares,
      ['vehicleId', 'invitedEmail'],
      'pending vehicleShare vehicle+invitedEmail',
      (row) => row.sharedWithId == null && row.status === 'pending'
    );
    dupCheck(backup.financing, ['vehicleId'], 'active financing vehicleId', (row) =>
      isTruthyFlag(row.isActive)
    );
    dupCheck(
      backup.insuranceCoverages,
      ['termId', 'code'],
      'term-wide coverage term+code',
      (row) => row.vehicleId == null && row.code !== 'other'
    );
    dupCheck(
      backup.insuranceCoverages,
      ['termId', 'vehicleId', 'code'],
      'car coverage term+car+code',
      (row) => row.code !== 'other'
    );
    return errors;
  }

  private validateExpenseRefs(
    expenseList: Record<string, unknown>[],
    vehicleIds: Set<string>,
    userIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const expense of expenseList) {
      if (!vehicleIds.has(String(expense.vehicleId))) {
        errors.push(`Expense ${expense.id} references non-existent vehicle`);
      }
      if (expense.userId && !userIds.has(String(expense.userId))) {
        errors.push(`Expense ${expense.id} references non-existent user`);
      }
    }
    return errors;
  }

  private validateParentRefs(
    rows: Record<string, unknown>[] = [],
    parentKey: 'policyId' | 'termId',
    parentIds: Set<string>,
    label: string
  ): string[] {
    const parent = parentKey === 'policyId' ? 'policy' : 'term';
    return rows
      .filter((row) => !parentIds.has(String(row[parentKey])))
      .map(
        (row) => `Insurance ${label} ${row.id} references non-existent ${parent} ${row[parentKey]}`
      );
  }

  private validateCoverageRefs(
    coverages: Record<string, unknown>[] = [],
    termIds: Set<string>,
    termVehicles: Record<string, unknown>[] = []
  ): string[] {
    const termCars = new Set(termVehicles.map((row) => `${row.termId}\u0000${row.vehicleId}`));
    return coverages.flatMap((row) => {
      if (!termIds.has(String(row.termId))) {
        return [`Insurance coverage ${row.id} references non-existent term ${row.termId}`];
      }
      if (row.vehicleId != null && !termCars.has(`${row.termId}\u0000${row.vehicleId}`)) {
        return [`Insurance coverage ${row.id} references a car its term doesn't cover`];
      }
      return [];
    });
  }

  private validateCheckinRefs(
    checkins: Record<string, unknown>[] = [],
    tripRows: Record<string, unknown>[] = []
  ): string[] {
    const tripVehicle = new Map(tripRows.map((trip) => [String(trip.id), String(trip.vehicleId)]));
    return checkins
      .filter((row) => tripVehicle.get(String(row.tripId)) !== String(row.vehicleId))
      .map((row) => `Trip check-in ${row.id} references a trip that isn't in the backup`);
  }

  private validateDriverRefs(backup: ParsedBackupData): string[] {
    const driverVehicle = new Map(
      (backup.vehicleDrivers ?? []).map((d) => [String(d.id), String(d.vehicleId)])
    );
    const check = (rows: Record<string, unknown>[] | undefined, field: string, label: string) =>
      (rows ?? [])
        .filter(
          (row) =>
            Boolean(row[field]) && driverVehicle.get(String(row[field])) !== String(row.vehicleId)
        )
        .map((row) => `${label} ${row.id} names a driver who doesn't drive its vehicle`);
    return [
      ...check(backup.trips, 'driverId', 'Trip'),
      ...check(backup.odometer, 'driverId', 'Odometer entry'),
      ...check(backup.expenses, 'paidByDriverId', 'Expense'),
    ];
  }

  private validateVehicleFkRefs(
    rows: Record<string, unknown>[],
    vehicleIds: Set<string>,
    label: string
  ): string[] {
    const errors: string[] = [];
    for (const row of rows) {
      if (!vehicleIds.has(String(row.vehicleId))) {
        errors.push(`${label} ${row.id} references non-existent vehicle`);
      }
    }
    return errors;
  }

  private validateShareRefs(
    shareList: Record<string, unknown>[],
    vehicleIds: Set<string>,
    userIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const share of shareList) {
      if (!vehicleIds.has(String(share.vehicleId))) {
        errors.push(`Vehicle share ${share.id} references non-existent vehicle`);
      }
      if (!userIds.has(String(share.ownerId))) {
        errors.push(`Vehicle share ${share.id} references a non-owner`);
      }
    }
    return errors;
  }

  private validateInsuranceRefs(insuranceList: Record<string, unknown>[]): string[] {
    const errors: string[] = [];
    for (const insurance of insuranceList) {
      if (!insurance.id) {
        errors.push('Insurance policy missing id');
      }
    }
    return errors;
  }

  private validateInsuranceTermRefs(
    termList: Record<string, unknown>[],
    policyIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const term of termList) {
      if (!policyIds.has(String(term.policyId))) {
        errors.push(`Insurance term ${term.id} references non-existent policy ${term.policyId}`);
      }
    }
    return errors;
  }

  private validateClaimRefs(
    claimList: Record<string, unknown>[],
    policyIds: Set<string>,
    termIds: Set<string>,
    vehicleIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const claim of claimList) {
      if (!policyIds.has(String(claim.policyId))) {
        errors.push(`Insurance claim ${claim.id} references non-existent policy ${claim.policyId}`);
      }
      if (claim.termId != null && claim.termId !== '' && !termIds.has(String(claim.termId))) {
        errors.push(`Insurance claim ${claim.id} references non-existent term ${claim.termId}`);
      }
      if (
        claim.vehicleId != null &&
        claim.vehicleId !== '' &&
        !vehicleIds.has(String(claim.vehicleId))
      ) {
        errors.push(
          `Insurance claim ${claim.id} references non-existent vehicle ${claim.vehicleId}`
        );
      }
    }
    return errors;
  }

  private validateTermVehicleJunctionRefs(
    junctionList: Record<string, unknown>[],
    termIds: Set<string>,
    vehicleIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const junction of junctionList) {
      if (!termIds.has(String(junction.termId))) {
        errors.push(`Insurance junction references non-existent term ${junction.termId}`);
      }
      if (!vehicleIds.has(String(junction.vehicleId))) {
        errors.push(`Insurance junction references non-existent vehicle ${junction.vehicleId}`);
      }
    }
    return errors;
  }

  private photoEntityIdsByType(backup: ParsedBackupData): Record<string, Set<string>> {
    const idsOf = (rows: Record<string, unknown>[] | undefined): Set<string> =>
      new Set((rows ?? []).map((row) => String(row.id)));
    return {
      vehicle: idsOf(backup.vehicles),
      expense: idsOf(backup.expenses),
      insurance_policy: idsOf(backup.insurance),
      insurance_claim: idsOf(backup.insuranceClaims),
      odometer_entry: idsOf(backup.odometer),
    };
  }

  dropOrphanPhotos(backup: ParsedBackupData): ParsedBackupData {
    const entityIdsByType = this.photoEntityIdsByType(backup);
    const orphanIds = new Set(
      (backup.photos ?? [])
        .filter((photo) => {
          const ids = entityIdsByType[String(photo.entityType)];
          return ids !== undefined && !ids.has(String(photo.entityId));
        })
        .map((photo) => String(photo.id))
    );
    if (orphanIds.size === 0) return backup;
    logger.warn('Restore skipped photos whose entity is not in the backup', {
      photos: orphanIds.size,
    });
    return {
      ...backup,
      photos: (backup.photos ?? []).filter((photo) => !orphanIds.has(String(photo.id))),
      photoRefs: (backup.photoRefs ?? []).filter((ref) => !orphanIds.has(String(ref.photoId))),
    };
  }

  private validatePhotoRefs(
    photoList: Record<string, unknown>[],
    entityTypeToIds: Record<string, Set<string>>
  ): string[] {
    const errors: string[] = [];
    for (const photo of photoList) {
      const entityType = String(photo.entityType);
      const entityId = String(photo.entityId);
      const idSet = entityTypeToIds[entityType];

      if (!idSet) {
        errors.push(`Photo ${photo.id} has unknown entity type: ${entityType}`);
      } else if (!idSet.has(entityId)) {
        errors.push(`Photo ${photo.id} references non-existent ${entityType} ${entityId}`);
      }
    }
    return errors;
  }

  private validatePhotoRefEntries(
    photoRefList: Record<string, unknown>[],
    photoIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const ref of photoRefList) {
      if (!photoIds.has(String(ref.photoId))) {
        errors.push(`PhotoRef ${ref.id} references non-existent photo ${ref.photoId}`);
      }
    }
    return errors;
  }

  private validateExpenseSourceRefs(
    expenseList: Record<string, unknown>[],
    reminderIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const expense of expenseList) {
      if (expense.sourceType === 'reminder' && expense.sourceId) {
        if (!reminderIds.has(String(expense.sourceId))) {
          errors.push(
            `Expense ${expense.id} references non-existent reminder source ${expense.sourceId}`
          );
        }
      }
    }
    return errors;
  }

  private validateLoanPaymentCars(
    expenseList: Record<string, unknown>[],
    financingList: Record<string, unknown>[]
  ): string[] {
    const loanCar = new Map(financingList.map((f) => [String(f.id), String(f.vehicleId)]));
    const loanPayments = expenseList.filter(
      (expense) => expense.sourceType === 'financing' && expense.sourceId
    );
    const errors = loanPayments
      .filter((expense) => {
        const car = loanCar.get(String(expense.sourceId));
        return car !== undefined && car !== String(expense.vehicleId);
      })
      .map((expense) => `Expense ${expense.id} links a loan on another vehicle`);
    return [...errors, ...this.loanSplitsAcrossCars(expenseList, loanPayments)];
  }

  private loanSplitsAcrossCars(
    expenseList: Record<string, unknown>[],
    loanPayments: Record<string, unknown>[]
  ): string[] {
    const groupCars = new Map<string, Set<string>>();
    for (const expense of expenseList) {
      if (!expense.groupId) continue;
      const groupId = String(expense.groupId);
      groupCars.set(groupId, (groupCars.get(groupId) ?? new Set()).add(String(expense.vehicleId)));
    }
    const groups = new Set(loanPayments.map((expense) => String(expense.groupId ?? '')));
    return [...groups]
      .filter((groupId) => (groupCars.get(groupId)?.size ?? 0) > 1)
      .map((groupId) => `Split ${groupId} is a loan payment split across vehicles`);
  }

  private validateReminderRefs(
    reminderList: Record<string, unknown>[],
    userIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const reminder of reminderList) {
      if (reminder.userId && !userIds.has(String(reminder.userId))) {
        errors.push(`Reminder ${reminder.id} references non-existent user ${reminder.userId}`);
      }
    }
    return errors;
  }

  private validateReminderVehicleJunctionRefs(
    junctionList: Record<string, unknown>[],
    reminderIds: Set<string>,
    vehicleIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const junction of junctionList) {
      if (!reminderIds.has(String(junction.reminderId))) {
        errors.push(
          `Reminder vehicle junction references non-existent reminder ${junction.reminderId}`
        );
      }
      if (!vehicleIds.has(String(junction.vehicleId))) {
        errors.push(
          `Reminder vehicle junction references non-existent vehicle ${junction.vehicleId}`
        );
      }
    }
    return errors;
  }

  private validateReminderNotificationRefs(
    notificationList: Record<string, unknown>[],
    reminderIds: Set<string>,
    userIds: Set<string>
  ): string[] {
    const errors: string[] = [];
    for (const notification of notificationList) {
      if (!reminderIds.has(String(notification.reminderId))) {
        errors.push(
          `Reminder notification ${notification.id} references non-existent reminder ${notification.reminderId}`
        );
      }
      if (notification.userId && !userIds.has(String(notification.userId))) {
        errors.push(
          `Reminder notification ${notification.id} references non-existent user ${notification.userId}`
        );
      }
    }
    return errors;
  }

  validateFileSize(size: number): ValidationResult {
    return size > CONFIG.backup.maxUploadSize
      ? {
          valid: false,
          errors: [`File size exceeds maximum of ${CONFIG.backup.maxUploadSize} bytes`],
        }
      : { valid: true, errors: [] };
  }
}

export const backupService = new BackupService();
