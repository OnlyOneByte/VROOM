import {
  and,
  count,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  max,
  ne,
  type SQL,
  type Table,
} from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { CONFIG, TABLE_SCHEMA_MAP } from '../../config';
import type { AsyncHandle } from '../../db/async-sqlite';
import { refreshPlannerStats } from '../../db/dialect';
import { firstRow } from '../../db/first-row';
import {
  expenses,
  insuranceClaims,
  insuranceCoverages,
  insurancePolicies,
  insurancePolicyDrivers,
  insuranceTermDiscounts,
  insuranceTerms,
  insuranceTermVehicles,
  odometerEntries,
  photoRefs,
  photos,
  reminderNotifications,
  reminders,
  reminderVehicles,
  syncState,
  tripCheckins,
  tripDrafts,
  trips,
  userPreferences,
  userProviders,
  users,
  vehicleDrivers,
  vehicleFinancing,
  vehicleShares,
  vehicles,
} from '../../db/schema';
import { DEFAULT_CHECKIN_SETTINGS, isVehicleKind } from '../../db/types';
import {
  AppError,
  ConflictError,
  isUniqueConstraintError,
  SyncError,
  ValidationError,
} from '../../errors';
import { changeShareRole, perPersonVehicleGrants, SHARE_LEVELS } from '../../permissions/grants';
import {
  type BackupConfig,
  DEFAULT_PROVIDER_CAPABILITIES,
  DEFAULT_STORAGE_CONFIG,
  type ParsedBackupData,
  type ProviderDefaults,
  type StorageConfig,
} from '../../types';
import { chunk, rowsPerInsert } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { minorUnitScale } from '../../utils/money';
import { ownedVehiclesScope } from '../../utils/vehicle-access';
import { catalogModelMatchesMake } from '../../utils/vehicle-catalog';
import { isReservedAccount } from '../auth/demo-account';
import { DRIVER_COLORS } from '../drivers/repository';
import { ENTRY_POINT_PAIRS, restoredLocation, TRIP_POINT_PAIRS } from '../location/point';
import { type HeldHandOvers, holdHandOvers, putBackHandOvers } from '../photos/hand-over-restore';
import { LOCAL_OCR_PROVIDER_ID } from '../providers/domains/vlm/registry';
import { CAPABILITY_DOMAIN } from '../providers/resolve';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { isKnownRegion } from '../settings/validation';
import { inviteExpiry, notExpired } from '../shares/repository';
import { DEFAULT_RETENTION_DAYS } from '../trips/retention';
import {
  backupService,
  coerceRow,
  normalizeStorageIdentity,
  storageProviderIdentity,
  upgradeBackupTables,
} from './backup';
import { type RegrantReport, reapplyVehicleGrants } from './restore-grants';
import {
  type HandedOverCar,
  handedOverCars,
  splitWithinLinks,
  withoutCars,
} from './restore-handed-over';
import { type PhotoRestoreStatus, stagePhotoRestore } from './restore-photos';

export interface ImportSummary {
  vehicles: number;
  expenses: number;
  financing: number;
  insurance: number;
  insuranceTerms: number;
  insuranceTermVehicles: number;
  insuranceClaims: number;
  insuranceCoverages: number;
  insurancePolicyDrivers: number;
  insuranceTermDiscounts: number;
  reminders: number;
  reminderVehicles: number;
  reminderNotifications: number;
  odometer: number;
  photos: number;
  photoRefs: number;
  userPreferences: number;
  syncState: number;
  trips: number;
  tripCheckins: number;
  vehicleShares: number;
  vehicleDrivers: number;
}

export interface MergeCounts {
  imported: ImportSummary;
  kept: ImportSummary;
}

export interface RestoreResponse {
  success: boolean;
  preview?: ImportSummary;
  merge?: MergeCounts;
  imported?: ImportSummary;
  kept?: ImportSummary;
  skipped?: { photos?: number; trips?: number; handedOverCars?: HandedOverCar[] };
  grants?: RegrantReport;
  photos?: PhotoRestoreStatus;
}

type SummaryKey = keyof ImportSummary;

class MergePreviewRollback extends Error {
  constructor(readonly counts: MergeCounts) {
    super('merge preview');
  }
}

const EXPENSE_SOURCES = new Set(['reminder', 'financing', 'insurance_term']);

const inviteEmail = z.string().email();

const inviteEmailOf = (share: Record<string, unknown>): string => {
  const email =
    typeof share.invitedEmail === 'string' ? share.invitedEmail.trim().toLowerCase() : '';
  return inviteEmail.safeParse(email).success ? email : '';
};

const shareSlotKey = (share: Record<string, unknown>): string =>
  `${share.vehicleId}\u0000${share.sharedWithId ? `id:${share.sharedWithId}` : `email:${share.invitedEmail}`}`;

const withinOpenInviteCap = (
  shares: Record<string, unknown>[],
  openByVehicle: Map<string, number>
): Record<string, unknown>[] =>
  shares.filter((share) => {
    if (share.status !== 'pending') return true;
    const vehicleId = String(share.vehicleId);
    const open = openByVehicle.get(vehicleId) ?? 0;
    if (open >= CONFIG.sharing.openInvitesPerVehicle) return false;
    openByVehicle.set(vehicleId, open + 1);
    return true;
  });

const oneSharePerPerson = (shares: Record<string, unknown>[]): Record<string, unknown>[] => {
  const kept = new Map<string, Record<string, unknown>>();
  const acceptedFirst = [...shares].sort(
    (a, b) => Number(b.status === 'accepted') - Number(a.status === 'accepted')
  );
  for (const share of acceptedFirst) {
    const key = shareSlotKey(share);
    if (!kept.has(key)) kept.set(key, share);
  }
  return [...kept.values()];
};

const shareConsentKey = (vehicleId: string, sharedWithId: string): string =>
  `${vehicleId}\u0000${sharedWithId}`;

const clampShareLevel = (level: unknown): string =>
  (SHARE_LEVELS as readonly unknown[]).includes(level) ? String(level) : 'viewer';

type RestoreMode = 'replace' | 'merge' | 'preview';

export type RestorePhase = 'downloading' | 'reading' | 'restoring' | 'photos';

type ProviderScopedPrefs = Pick<
  typeof userPreferences.$inferSelect,
  | 'backupConfig'
  | 'storageConfig'
  | 'providerDefaults'
  | 'locationEnabled'
  | 'locationConsentedAt'
  | 'locationPrecision'
  | 'locationAutoTag'
  | 'locationRetentionDays'
  | 'checkinSettings'
>;

const INSURANCE_DETAIL_KEYS = [
  'insuranceCoverages',
  'insurancePolicyDrivers',
  'insuranceTermDiscounts',
] as const;

function insuranceDetailCounts(data: ParsedBackupData) {
  return Object.fromEntries(
    INSURANCE_DETAIL_KEYS.map((key) => [key, data[key]?.length ?? 0])
  ) as Record<(typeof INSURANCE_DETAIL_KEYS)[number], number>;
}

function summarizeBackup(data: ParsedBackupData): ImportSummary {
  return {
    vehicles: data.vehicles.length,
    expenses: data.expenses.length,
    financing: data.financing.length,
    insurance: data.insurance.length,
    insuranceTerms: data.insuranceTerms?.length ?? 0,
    insuranceTermVehicles: data.insuranceTermVehicles?.length ?? 0,
    insuranceClaims: data.insuranceClaims?.length ?? 0,
    ...insuranceDetailCounts(data),
    reminders: data.reminders?.length ?? 0,
    reminderVehicles: data.reminderVehicles?.length ?? 0,
    reminderNotifications: data.reminderNotifications?.length ?? 0,
    odometer: data.odometer?.length ?? 0,
    photos: data.photos?.length ?? 0,
    photoRefs: data.photoRefs?.length ?? 0,
    userPreferences: data.userPreferences?.length ?? 0,
    syncState: data.syncState?.length ?? 0,
    trips: data.trips?.length ?? 0,
    tripCheckins: data.tripCheckins?.length ?? 0,
    vehicleShares: data.vehicleShares?.length ?? 0,
    vehicleDrivers: data.vehicleDrivers?.length ?? 0,
  };
}

function mergeCounts(summary: ImportSummary, imported: ImportSummary): MergeCounts {
  const keys = Object.keys(summary) as SummaryKey[];
  return {
    imported,
    kept: Object.fromEntries(
      keys.map((key) => [key, summary[key] - imported[key]])
    ) as unknown as ImportSummary,
  };
}

function eitherSideNew(
  newParents: Set<string>,
  parentId: unknown,
  newCars: Set<string>,
  vehicleId: unknown
): boolean {
  return newParents.has(String(parentId)) || newCars.has(String(vehicleId));
}

function coverOnlyOnNew<T extends Record<string, unknown>>(
  row: T,
  merge: boolean,
  isNew: boolean
): T {
  if (!merge || isNew) return row;
  return { ...row, isCover: false };
}

function linksToOwnSource(
  row: Record<string, unknown>,
  sources: Record<string, Set<string>>,
  financingCar: Map<string, string>
): boolean {
  if (row.sourceId == null || row.sourceId === '') return true;
  const type = String(row.sourceType);
  const sourceId = String(row.sourceId);
  if (type === 'financing') return financingCar.get(sourceId) === String(row.vehicleId);
  return EXPENSE_SOURCES.has(type) && Boolean(sources[type]?.has(sourceId));
}

function coerceRows(rows: Record<string, unknown>[], table: Table): Record<string, unknown>[] {
  return rows.map((row) => coerceRow(row, table));
}

class RestoreService {
  private get db() {
    return appContext().asyncDb;
  }

  async restoreFromBackup(
    userId: string,
    file: Buffer,
    mode: RestoreMode,
    signal?: AbortSignal,
    onPhase?: (phase: RestorePhase) => void
  ): Promise<RestoreResponse> {
    onPhase?.('reading');
    const currency = await this.accountCurrency(userId);
    const { data: parsedBackup, skippedPhotos } = this.withoutOrphanPhotos(
      await this.parseOrReject(file, currency)
    );

    const validation = backupService.validateBackupData(parsedBackup);
    if (!validation.valid) {
      throw new ValidationError('Backup validation failed', validation.errors);
    }

    onPhase?.('restoring');
    const result = await this.applyRestore(
      userId,
      parsedBackup,
      mode,
      skippedPhotos,
      currency,
      signal
    );
    const files = parsedBackup.metadata.photoFiles;
    if (mode === 'preview' || !files?.length) return result;
    onPhase?.('photos');
    const photos = await stagePhotoRestore(userId, file, files).catch((error: unknown) => {
      logger.warn('The restored photos could not be staged for upload', { error });
      return undefined;
    });
    return photos ? { ...result, photos } : result;
  }

  private withoutOrphanPhotos(data: ParsedBackupData): {
    data: ParsedBackupData;
    skippedPhotos: number;
  } {
    const cleaned = backupService.dropOrphanPhotos(data);
    return {
      data: cleaned,
      skippedPhotos: (data.photos?.length ?? 0) - (cleaned.photos?.length ?? 0),
    };
  }

  private async applyRestore(
    userId: string,
    data: ParsedBackupData,
    mode: RestoreMode,
    skippedPhotos: number,
    parsedWithCurrency: string | undefined,
    signal?: AbortSignal
  ): Promise<RestoreResponse> {
    const summary = summarizeBackup(data);
    const skips = { photos: skippedPhotos, trips: 0 };
    const handedOver: HandedOverCar[] = [];
    const skippedRows = () => {
      const counts: NonNullable<RestoreResponse['skipped']> = Object.fromEntries(
        Object.entries(skips).filter(([, count]) => count > 0)
      );
      if (handedOver.length > 0) counts.handedOverCars = handedOver;
      return Object.keys(counts).length > 0 ? { skipped: counts } : {};
    };

    this.assertReplaceNotEmpty(summary, mode);

    signal?.throwIfAborted();
    let imported = summary;
    let grants: RegrantReport | undefined;
    try {
      await this.db.transaction(async (tx) => {
        signal?.throwIfAborted();
        if (
          minorUnitScale((await this.accountCurrency(userId, tx)) ?? DEFAULT_CURRENCY) !==
          minorUnitScale(parsedWithCurrency ?? DEFAULT_CURRENCY)
        ) {
          throw new ConflictError(
            'The currency changed while this backup was being read. Reload and try again.'
          );
        }
        const restorable = await this.withoutHandedOverCars(tx, userId, data, handedOver);
        // Read before the wipe: deleteUserData cascades vehicle_shares.
        const consented = await this.consentedShareKeys(tx, userId);
        const currentPrefs = await this.currentProviderPrefs(tx, userId);
        const live = mode === 'replace' ? await perPersonVehicleGrants(tx, userId) : undefined;
        const handOvers =
          mode === 'replace' ? await this.wipeForReplace(tx, userId, restorable) : undefined;
        const merge = mode !== 'replace';
        imported = await this.insertBackupData(
          tx,
          restorable,
          userId,
          consented,
          currentPrefs,
          merge,
          skips
        );
        if (mode === 'preview') {
          throw new MergePreviewRollback(mergeCounts(summary, imported));
        }
        if (handOvers) await putBackHandOvers(tx, userId, handOvers);
        if (live) grants = await reapplyVehicleGrants(tx, userId, live);
        signal?.throwIfAborted();
      });
    } catch (error) {
      if (error instanceof MergePreviewRollback) {
        return { success: true, preview: summary, merge: error.counts, ...skippedRows() };
      }
      if (mode === 'preview' && !signal?.aborted) {
        logger.warn('Merge preview failed; returning the plain preview', { error });
        return { success: true, preview: summary, ...skippedRows() };
      }
      if (!isUniqueConstraintError(error)) throw error;
      logger.warn('Restore rolled back on a record conflict', { error });
      throw new ConflictError(
        'This backup contains records that conflict with existing data, so nothing was restored.'
      );
    }

    await refreshPlannerStats(this.db).catch((error: unknown) => {
      logger.warn('Could not refresh database statistics after the restore', { error });
    });

    if (mode === 'merge') {
      return { success: true, ...mergeCounts(summary, imported), ...skippedRows() };
    }
    return { success: true, imported, ...skippedRows(), ...(grants && { grants }) };
  }

  private async accountCurrency(
    userId: string,
    db: AsyncHandle = this.db
  ): Promise<string | undefined> {
    const row = await db
      .select({ currency: userPreferences.currencyUnit })
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .then(firstRow);
    return row?.currency;
  }

  private async parseOrReject(file: Buffer, accountCurrency?: string): Promise<ParsedBackupData> {
    try {
      return await backupService.parseZipBackup(file, accountCurrency);
    } catch (error) {
      if (error instanceof AppError || error instanceof SyncError) throw error;
      throw new ValidationError(
        'That file is not a readable VROOM backup ZIP — it may be the wrong file, truncated, or edited into a shape the parser cannot read.',
        { parserMessage: error instanceof Error ? error.message : String(error) }
      );
    }
  }

  private assertReplaceNotEmpty(
    summary: ImportSummary,
    mode: 'replace' | 'merge' | 'preview'
  ): void {
    if (mode !== 'replace') return;
    const totalRows = Object.values(summary).reduce((sum, n) => sum + n, 0);
    if (totalRows === 0) {
      throw new ValidationError(
        'Refusing to replace all data with an empty backup (0 rows): this would delete everything and restore nothing. The backup is likely truncated or corrupt.'
      );
    }
  }

  async restoreFromSheets(
    userId: string,
    providerId: string,
    mode: RestoreMode,
    signal?: AbortSignal
  ): Promise<RestoreResponse> {
    const prefs = await repos().preferences.getOrCreate(userId);
    const backupConfig = prefs?.backupConfig as BackupConfig | null;
    const providerConfig = backupConfig?.providers?.[providerId];
    const sheetsSpreadsheetId = providerConfig?.sheetsSpreadsheetId;

    if (!sheetsSpreadsheetId) {
      throw new ValidationError('No Google Sheets spreadsheet found for this provider');
    }

    try {
      return await this.readSheetsAndRestore(userId, providerId, sheetsSpreadsheetId, mode, signal);
    } catch (error) {
      await repos().preferences.mergeLiveBackupProviders(userId, {
        [providerId]: { sheetsAutoPausedAt: new Date().toISOString() },
      });
      throw error;
    }
  }

  private async readSheetsAndRestore(
    userId: string,
    providerId: string,
    sheetsSpreadsheetId: string,
    mode: RestoreMode,
    signal?: AbortSignal
  ): Promise<RestoreResponse> {
    const { createSheetsServiceForProvider } = await import(
      '../providers/services/google-sheets-service'
    );
    const sheetsService = await createSheetsServiceForProvider(providerId, userId);
    const { metadata, ...sheetTables } =
      await sheetsService.readSpreadsheetData(sheetsSpreadsheetId);
    const currency = await this.accountCurrency(userId);
    const sheet = upgradeBackupTables(
      metadata.version,
      sheetTables,
      currency
    ) as typeof sheetTables;

    const { data: sheetData, skippedPhotos } = this.withoutOrphanPhotos({
      metadata,
      vehicles: coerceRows(sheet.vehicles, TABLE_SCHEMA_MAP.vehicles),
      expenses: coerceRows(sheet.expenses, TABLE_SCHEMA_MAP.expenses),
      financing: coerceRows(sheet.financing, TABLE_SCHEMA_MAP.financing),
      insurance: coerceRows(sheet.insurance, TABLE_SCHEMA_MAP.insurance),
      insuranceTerms: coerceRows(sheet.insuranceTerms, TABLE_SCHEMA_MAP.insuranceTerms),
      insuranceTermVehicles: coerceRows(
        sheet.insuranceTermVehicles,
        TABLE_SCHEMA_MAP.insuranceTermVehicles
      ),
      insuranceClaims: coerceRows(sheet.insuranceClaims, TABLE_SCHEMA_MAP.insuranceClaims),
      insuranceCoverages: coerceRows(sheet.insuranceCoverages, TABLE_SCHEMA_MAP.insuranceCoverages),
      insurancePolicyDrivers: coerceRows(
        sheet.insurancePolicyDrivers,
        TABLE_SCHEMA_MAP.insurancePolicyDrivers
      ),
      insuranceTermDiscounts: coerceRows(
        sheet.insuranceTermDiscounts,
        TABLE_SCHEMA_MAP.insuranceTermDiscounts
      ),
      photos: coerceRows(sheet.photos, TABLE_SCHEMA_MAP.photos),
      odometer: coerceRows(sheet.odometer, TABLE_SCHEMA_MAP.odometer),
      photoRefs: coerceRows(sheet.photoRefs, TABLE_SCHEMA_MAP.photoRefs),
      userPreferences: coerceRows(sheet.userPreferences, TABLE_SCHEMA_MAP.userPreferences),
      syncState: coerceRows(sheet.syncState, TABLE_SCHEMA_MAP.syncState),
      reminders: coerceRows(sheet.reminders, TABLE_SCHEMA_MAP.reminders),
      reminderVehicles: coerceRows(sheet.reminderVehicles, TABLE_SCHEMA_MAP.reminderVehicles),
      reminderNotifications: coerceRows(
        sheet.reminderNotifications,
        TABLE_SCHEMA_MAP.reminderNotifications
      ),
      trips: coerceRows(sheet.trips, TABLE_SCHEMA_MAP.trips),
      tripCheckins: coerceRows(sheet.tripCheckins, TABLE_SCHEMA_MAP.tripCheckins),
      vehicleShares: coerceRows(sheet.vehicleShares, TABLE_SCHEMA_MAP.vehicleShares),
      vehicleDrivers: coerceRows(sheet.vehicleDrivers, TABLE_SCHEMA_MAP.vehicleDrivers),
    });

    const validation = backupService.validateBackupData(sheetData, 'sheets');
    if (!validation.valid) {
      throw new ValidationError('Sheet data validation failed', validation.errors);
    }

    return this.applyRestore(userId, sheetData, mode, skippedPhotos, currency, signal);
  }

  private async withoutHandedOverCars(
    tx: AsyncHandle,
    userId: string,
    data: ParsedBackupData,
    found: HandedOverCar[]
  ): Promise<ParsedBackupData> {
    found.push(...(await handedOverCars(tx, userId, data)));
    return withoutCars(data, new Set(found.map((car) => car.id)));
  }

  private async wipeForReplace(
    tx: AsyncHandle,
    userId: string,
    data: ParsedBackupData
  ): Promise<HeldHandOvers> {
    const held = await holdHandOvers(tx, userId);
    await this.deleteUserData(tx, userId, { keepPreferences: !data.userPreferences?.length });
    return held;
  }

  private async deleteUserData(
    tx: AsyncHandle,
    userId: string,
    { keepPreferences }: { keepPreferences: boolean }
  ): Promise<void> {
    const userVehicles = await tx
      .select({ id: vehicles.id })
      .from(vehicles)
      .where(ownedVehiclesScope(userId));
    const vehicleIds = userVehicles.map((v) => v.id);

    const keptPhotoIds = new Set(await this.photosOnOtherOwnersVehicles(tx, userId));
    const wipedPhotoIds = (
      await tx.select({ id: photos.id }).from(photos).where(eq(photos.userId, userId))
    )
      .map((p) => p.id)
      .filter((id) => !keptPhotoIds.has(id));
    for (const idBatch of chunk(wipedPhotoIds)) {
      await tx.delete(photos).where(inArray(photos.id, idBatch));
    }
    await tx.delete(expenses).where(eq(expenses.userId, userId));
    await tx.delete(trips).where(eq(trips.userId, userId));

    for (const idBatch of chunk(vehicleIds)) {
      await tx.delete(odometerEntries).where(inArray(odometerEntries.vehicleId, idBatch));
      await tx.delete(vehicleFinancing).where(inArray(vehicleFinancing.vehicleId, idBatch));
    }

    await tx.delete(insurancePolicies).where(eq(insurancePolicies.userId, userId));

    await tx.delete(reminders).where(eq(reminders.userId, userId));

    if (!keepPreferences) {
      await tx.delete(userPreferences).where(eq(userPreferences.userId, userId));
    }
    await tx.delete(syncState).where(eq(syncState.userId, userId));

    await tx.delete(vehicles).where(ownedVehiclesScope(userId));
  }

  private async photosOnOtherOwnersVehicles(tx: AsyncHandle, userId: string): Promise<string[]> {
    const onExpenses = await tx
      .select({ id: photos.id })
      .from(photos)
      .innerJoin(expenses, eq(expenses.id, photos.entityId))
      .innerJoin(vehicles, eq(vehicles.id, expenses.vehicleId))
      .where(
        and(
          eq(photos.userId, userId),
          eq(photos.entityType, 'expense'),
          ne(vehicles.userId, userId)
        )
      );
    const onOdometer = await tx
      .select({ id: photos.id })
      .from(photos)
      .innerJoin(odometerEntries, eq(odometerEntries.id, photos.entityId))
      .innerJoin(vehicles, eq(vehicles.id, odometerEntries.vehicleId))
      .where(
        and(
          eq(photos.userId, userId),
          eq(photos.entityType, 'odometer_entry'),
          ne(vehicles.userId, userId)
        )
      );
    const onCars = await tx
      .select({ id: photos.id })
      .from(photos)
      .innerJoin(vehicles, eq(vehicles.id, photos.entityId))
      .where(
        and(
          eq(photos.userId, userId),
          eq(photos.entityType, 'vehicle'),
          ne(vehicles.userId, userId)
        )
      );
    return [...onExpenses, ...onOdometer, ...onCars].map((p) => p.id);
  }

  // Backup files are untrusted; this is the chokepoint against cross-tenant writes.
  private stampUserId<T extends Record<string, unknown>>(
    rows: T[] | undefined,
    userId: string
  ): T[] {
    return (rows ?? []).map((row) => ({ ...row, userId }));
  }

  private keepMemberAuthors<T extends Record<string, unknown>>(
    rows: T[],
    consentedShares: Set<string>,
    vehiclesOf: (row: T) => string[]
  ): T[] {
    const isMember = (row: T): boolean =>
      vehiclesOf(row).every((vehicleId) =>
        consentedShares.has(shareConsentKey(vehicleId, String(row.createdBy)))
      );
    const cleared = rows.filter((row) => row.createdBy != null && !isMember(row)).length;
    if (cleared > 0) {
      logger.warn('Restore credited entries to the owner because their author is not a member', {
        rows: cleared,
      });
    }
    return rows.map((row) =>
      row.createdBy != null && !isMember(row) ? { ...row, createdBy: null } : row
    );
  }

  private memberOfCar(
    candidate: unknown,
    vehicleId: unknown,
    ownerId: string,
    consentedShares: Set<string>
  ): string | null {
    const userId = candidate == null || candidate === '' ? null : String(candidate);
    if (userId === null || userId === ownerId) return userId;
    return consentedShares.has(shareConsentKey(String(vehicleId), userId)) ? userId : null;
  }

  private async insertRows<TTable extends SQLiteTable>(
    tx: AsyncHandle,
    table: TTable,
    rows: Record<string, unknown>[],
    merge: boolean
  ): Promise<Record<string, unknown>[]> {
    if (rows.length === 0) return [];
    const columnCount = Object.keys(getTableColumns(table)).length;
    const added: Record<string, unknown>[] = [];
    for (const batch of chunk(rows, rowsPerInsert(columnCount))) {
      const values = batch as unknown as TTable['$inferInsert'][];
      if (merge) {
        const inserted = await tx.insert(table).values(values).onConflictDoNothing().returning();
        added.push(...(inserted as Record<string, unknown>[]));
      } else {
        await tx.insert(table).values(values);
        added.push(...batch);
      }
    }
    return added;
  }

  private expenseGroupsTaken(
    tx: AsyncHandle,
    rows: Record<string, unknown>[]
  ): Promise<Set<string>> {
    const groupIds = rows.flatMap((row) => (row.groupId ? [String(row.groupId)] : []));
    return this.mineAmong(tx, expenses, expenses.groupId, expenses.userId, groupIds, () => true);
  }

  private async lastTermVehiclePosition(tx: AsyncHandle, merge: boolean): Promise<number> {
    if (!merge) return 0;
    const row = await tx
      .select({ last: max(insuranceTermVehicles.position) })
      .from(insuranceTermVehicles)
      .then(firstRow);
    return Number(row?.last ?? 0);
  }

  private async termCarPairs(tx: AsyncHandle, termIds: Set<string>): Promise<Set<string>> {
    const pairs = new Set<string>();
    for (const batch of chunk([...termIds])) {
      const rows = await tx
        .select({
          termId: insuranceTermVehicles.termId,
          vehicleId: insuranceTermVehicles.vehicleId,
        })
        .from(insuranceTermVehicles)
        .where(inArray(insuranceTermVehicles.termId, batch));
      for (const row of rows) pairs.add(`${row.termId}:${row.vehicleId}`);
    }
    return pairs;
  }

  private async ownersAmong(
    tx: AsyncHandle,
    table: SQLiteTable,
    idColumn: SQLiteColumn,
    ownerColumn: SQLiteColumn,
    ids: string[],
    isMine: (owner: string) => boolean
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    for (const batch of chunk([...new Set(ids)])) {
      const rows = await tx
        .select({ id: idColumn, owner: ownerColumn })
        .from(table)
        .where(inArray(idColumn, batch));
      for (const row of rows) {
        if (isMine(String(row.owner))) found.set(String(row.id), String(row.owner));
      }
    }
    return found;
  }

  private async withoutArchived(
    tx: AsyncHandle,
    cars: Set<string>,
    newCars: Set<string>,
    merge: boolean
  ): Promise<Set<string>> {
    if (!merge) return cars;
    const existing = [...cars].filter((id) => !newCars.has(id));
    for (const batch of chunk(existing)) {
      const rows = await tx
        .select({ id: vehicles.id })
        .from(vehicles)
        .where(and(inArray(vehicles.id, batch), isNotNull(vehicles.archivedAt)));
      for (const row of rows) cars.delete(row.id);
    }
    return cars;
  }

  private async mineAmong(
    ...args: Parameters<RestoreService['ownersAmong']>
  ): Promise<Set<string>> {
    return new Set((await this.ownersAmong(...args)).keys());
  }

  private async tripsInProgressAmong(
    tx: AsyncHandle,
    rows: Record<string, unknown>[] = [],
    skips: { trips: number }
  ): Promise<Set<string>> {
    const ids = await this.mineAmong(
      tx,
      tripDrafts,
      tripDrafts.id,
      tripDrafts.userId,
      rows.map((row) => String(row.id)),
      () => true
    );
    skips.trips = ids.size;
    if (ids.size > 0) {
      logger.debug('Restore skipped trips that share an id with a trip in progress', {
        count: ids.size,
      });
    }
    return ids;
  }

  private async insertInsuranceDetails(
    data: ParsedBackupData,
    kept: {
      policies: Set<string>;
      terms: Set<string>;
      cars: Set<string>;
      termCars: Set<string>;
    } | null,
    insert: (table: SQLiteTable, rows: Record<string, unknown>[]) => Promise<unknown[]>
  ): Promise<Record<(typeof INSURANCE_DETAIL_KEYS)[number], number>> {
    const within = (ids: Set<string> | undefined, value: unknown) => !ids || ids.has(String(value));
    const coverages = (data.insuranceCoverages ?? []).filter(
      (row) =>
        within(kept?.terms, row.termId) &&
        (row.vehicleId == null ||
          (within(kept?.cars, row.vehicleId) &&
            within(kept?.termCars, `${row.termId}:${row.vehicleId}`)))
    );
    const drivers = (data.insurancePolicyDrivers ?? []).filter((row) =>
      within(kept?.policies, row.policyId)
    );
    const discounts = (data.insuranceTermDiscounts ?? []).filter((row) =>
      within(kept?.terms, row.termId)
    );
    return {
      insuranceCoverages: (await insert(insuranceCoverages, coverages)).length,
      insurancePolicyDrivers: (await insert(insurancePolicyDrivers, drivers)).length,
      insuranceTermDiscounts: (await insert(insuranceTermDiscounts, discounts)).length,
    };
  }

  private async insertBackupData(
    tx: AsyncHandle,
    data: ParsedBackupData,
    userId: string,
    consentedShares: Set<string>,
    currentPrefs: ProviderScopedPrefs | undefined,
    merge: boolean,
    skips: { trips: number } = { trips: 0 }
  ): Promise<ImportSummary> {
    type Row = Record<string, unknown>;
    const gate = <T extends Row>(rows: T[], keep: (row: T) => boolean): T[] =>
      merge ? rows.filter(keep) : rows;
    const optional = (ids: Set<string>, value: unknown): boolean =>
      value == null || value === '' || ids.has(String(value));
    const mine = (
      table: SQLiteTable,
      idColumn: SQLiteColumn,
      ownerColumn: SQLiteColumn,
      rows: Row[],
      isMine: (owner: string) => boolean
    ): Promise<Set<string>> =>
      merge
        ? this.mineAmong(
            tx,
            table,
            idColumn,
            ownerColumn,
            rows.map((row) => String(row.id)),
            isMine
          )
        : Promise.resolve(new Set(rows.map((row) => String(row.id))));
    const isOwner = (owner: string): boolean => owner === userId;
    const insert = (table: SQLiteTable, rows: Row[]): Promise<Row[]> =>
      this.insertRows(tx, table, rows, merge);
    const idsOf = (rows: Row[]): Set<string> => new Set(rows.map((row) => String(row.id)));

    // SQLite checks foreign keys on insert, so parents must be inserted before children.
    const vehicleRows = this.stampUserId(data.vehicles, userId).map((row) => ({
      ...row,
      catalogModelId:
        typeof row.catalogModelId === 'string' &&
        catalogModelMatchesMake(row.catalogModelId, String(row.make))
          ? row.catalogModelId
          : null,
      vehicleKind: isVehicleKind(row.vehicleKind) ? row.vehicleKind : 'car',
    }));
    const addedVehicles = await insert(vehicles, vehicleRows);
    const newCars = idsOf(addedVehicles);
    const carOwned = await mine(vehicles, vehicles.id, vehicles.userId, vehicleRows, isOwner);
    const carOk = await this.withoutArchived(tx, new Set(carOwned), newCars, merge);
    const onCar = (row: Row): boolean => carOk.has(String(row.vehicleId));
    const ownCar = (owner: string): boolean => carOk.has(owner);

    const driverRows = gate(data.vehicleDrivers ?? [], onCar).map((driver) => ({
      ...driver,
      userId: this.memberOfCar(driver.userId, driver.vehicleId, userId, consentedShares),
      color: (DRIVER_COLORS as readonly unknown[]).includes(driver.color) ? driver.color : null,
      createdBy: this.memberOfCar(driver.createdBy, driver.vehicleId, userId, consentedShares),
    }));
    const addedDrivers = await insert(vehicleDrivers, driverRows);
    const driverOk = await mine(
      vehicleDrivers,
      vehicleDrivers.id,
      vehicleDrivers.vehicleId,
      driverRows,
      ownCar
    );

    const financingRows = gate(data.financing ?? [], onCar);
    const addedFinancing = await insert(vehicleFinancing, financingRows);
    const financingCar = merge
      ? await this.ownersAmong(
          tx,
          vehicleFinancing,
          vehicleFinancing.id,
          vehicleFinancing.vehicleId,
          financingRows.map((row) => String(row.id)),
          ownCar
        )
      : new Map(financingRows.map((row) => [String(row.id), String(row.vehicleId)]));

    const policyRows = this.stampUserId(data.insurance, userId);
    const addedPolicies = await insert(insurancePolicies, policyRows);
    const policyOk = await mine(
      insurancePolicies,
      insurancePolicies.id,
      insurancePolicies.userId,
      policyRows,
      isOwner
    );
    const onPolicy = (row: Row): boolean => policyOk.has(String(row.policyId));
    const termRows = gate(data.insuranceTerms ?? [], onPolicy);
    const addedTerms = await insert(insuranceTerms, termRows);
    const termOk = await mine(
      insuranceTerms,
      insuranceTerms.id,
      insuranceTerms.policyId,
      termRows,
      (owner) => policyOk.has(owner)
    );
    const newTerms = idsOf(addedTerms);
    const positionBase = await this.lastTermVehiclePosition(tx, merge);
    const addedTermVehicles = await insert(
      insuranceTermVehicles,
      gate(
        data.insuranceTermVehicles ?? [],
        (row) =>
          termOk.has(String(row.termId)) &&
          onCar(row) &&
          eitherSideNew(newTerms, row.termId, newCars, row.vehicleId)
      ).map((row, index) => ({ ...row, position: positionBase + index + 1 }))
    );
    const claimRows = gate(
      data.insuranceClaims ?? [],
      (row) => onPolicy(row) && optional(termOk, row.termId) && optional(carOk, row.vehicleId)
    );
    const addedClaims = await insert(insuranceClaims, claimRows);
    const claimOk = await mine(
      insuranceClaims,
      insuranceClaims.id,
      insuranceClaims.policyId,
      claimRows,
      (owner) => policyOk.has(owner)
    );
    const detailCounts = await this.insertInsuranceDetails(
      data,
      merge
        ? {
            policies: policyOk,
            terms: termOk,
            cars: carOk,
            termCars: await this.termCarPairs(tx, termOk),
          }
        : null,
      insert
    );

    const reminderVehicleIds = new Map<string, string[]>();
    for (const link of data.reminderVehicles ?? []) {
      const id = String(link.reminderId);
      reminderVehicleIds.set(id, [...(reminderVehicleIds.get(id) ?? []), String(link.vehicleId)]);
    }
    const reminderRows = this.keepMemberAuthors(
      gate(
        this.stampUserId(data.reminders, userId).map((row) =>
          splitWithinLinks(row, reminderVehicleIds.get(String(row.id)) ?? [])
        ),
        (row) => {
          const ids = reminderVehicleIds.get(String(row.id)) ?? [];
          return ids.every((id) => carOwned.has(id)) && (ids.length === 0 || ids.some(ownCar));
        }
      ),
      consentedShares,
      (row) => reminderVehicleIds.get(String(row.id)) ?? ['']
    );
    const addedReminders = await insert(reminders, reminderRows);
    const reminderOk = await mine(reminders, reminders.id, reminders.userId, reminderRows, isOwner);
    const onReminder = (row: Row): boolean => reminderOk.has(String(row.reminderId));
    const newReminders = idsOf(addedReminders);
    const addedReminderVehicles = await insert(
      reminderVehicles,
      gate(
        data.reminderVehicles ?? [],
        (row) =>
          onReminder(row) &&
          onCar(row) &&
          eitherSideNew(newReminders, row.reminderId, newCars, row.vehicleId)
      )
    );
    const addedNotifications = await insert(
      reminderNotifications,
      gate(this.stampUserId(data.reminderNotifications, userId), onReminder)
    );

    const sources: Record<string, Set<string>> = {
      reminder: reminderOk,
      insurance_term: termOk,
    };
    const precision = currentPrefs?.locationEnabled ? currentPrefs.locationPrecision : null;
    const located = <T extends Record<string, unknown>>(
      rows: T[],
      pairs: readonly (readonly [string, string])[]
    ) => rows.map((row) => restoredLocation(row, pairs, precision));
    const groupsTaken = await this.expenseGroupsTaken(tx, data.expenses ?? []);
    const expenseRows = this.keepMemberAuthors(
      gate(
        this.stampUserId(data.expenses, userId),
        (row) =>
          onCar(row) &&
          optional(driverOk, row.paidByDriverId) &&
          linksToOwnSource(row, sources, financingCar)
      ).filter((row) => !groupsTaken.has(String(row.groupId ?? ''))),
      consentedShares,
      (row) => [String(row.vehicleId)]
    );
    const addedExpenses = await insert(expenses, located(expenseRows, ENTRY_POINT_PAIRS));
    const expenseOk = await mine(expenses, expenses.id, expenses.userId, expenseRows, isOwner);
    const driven = (row: Row): boolean => onCar(row) && optional(driverOk, row.driverId);
    const tripRows = gate(this.stampUserId(data.trips, userId), driven);
    const draftIds = await this.tripsInProgressAmong(tx, tripRows, skips);
    const odometerRows = this.keepMemberAuthors(
      gate(this.stampUserId(data.odometer, userId), driven).filter(
        (row) => !draftIds.has(String(row.sourceTripId ?? ''))
      ),
      consentedShares,
      (row) => [String(row.vehicleId)]
    );
    const addedOdometer = await insert(odometerEntries, located(odometerRows, ENTRY_POINT_PAIRS));
    const odometerOk = await mine(
      odometerEntries,
      odometerEntries.id,
      odometerEntries.vehicleId,
      odometerRows,
      ownCar
    );
    const addedTrips = await insert(
      trips,
      located(
        this.keepMemberAuthors(
          tripRows.filter((row) => !draftIds.has(String(row.id))),
          consentedShares,
          (row) => [String(row.vehicleId)]
        ),
        TRIP_POINT_PAIRS
      )
    );
    const restoredTrips = idsOf(addedTrips);
    const addedCheckins = await insert(
      tripCheckins,
      located(
        this.keepMemberAuthors(
          gate(this.stampUserId(data.tripCheckins, userId), onCar).filter((row) =>
            restoredTrips.has(String(row.tripId))
          ),
          consentedShares,
          (row) => [String(row.vehicleId)]
        ),
        ENTRY_POINT_PAIRS
      ).filter((row) => row.latE6 != null)
    );
    const shareRows = gate(data.vehicleShares ?? [], onCar);
    const inviteeByEmail = await this.accountsByEmail(tx, shareRows.map(inviteEmailOf));
    const restorableShares = oneSharePerPerson(
      shareRows.flatMap((share) =>
        this.restoredShare(share, userId, consentedShares, inviteeByEmail)
      )
    );
    const openByVehicle = await this.openInvitesByVehicle(
      tx,
      restorableShares.map((share) => String(share.vehicleId))
    );
    const addedShares = await insert(
      vehicleShares,
      withinOpenInviteCap(restorableShares, openByVehicle)
    );
    if (!merge) await this.grantAcceptedShareRoles(tx, userId);
    const ownedProviders = await this.ownedProviderIds(tx, userId);
    const addedPreferences = await insert(
      userPreferences,
      this.stampUserId(data.userPreferences, userId).map((row) =>
        this.withCurrentLocationSettings(
          this.withoutCommunityConsent(
            this.keepOwnedProviderSettings(row, currentPrefs, ownedProviders)
          ),
          currentPrefs
        )
      )
    );
    const addedSyncState = await insert(syncState, this.stampUserId(data.syncState, userId));
    const { addedPhotos, addedPhotoRefs } = await this.insertPhotos(
      tx,
      data,
      userId,
      consentedShares,
      merge,
      {
        vehicle: carOk,
        expense: expenseOk,
        insurance_policy: policyOk,
        insurance_claim: claimOk,
        odometer_entry: odometerOk,
      },
      {
        vehicle: newCars,
        expense: idsOf(addedExpenses),
        insurance_policy: idsOf(addedPolicies),
        insurance_claim: idsOf(addedClaims),
        odometer_entry: idsOf(addedOdometer),
      }
    );
    return {
      vehicles: addedVehicles.length,
      expenses: addedExpenses.length,
      financing: addedFinancing.length,
      insurance: addedPolicies.length,
      insuranceTerms: addedTerms.length,
      insuranceTermVehicles: addedTermVehicles.length,
      insuranceClaims: addedClaims.length,
      ...detailCounts,
      reminders: addedReminders.length,
      reminderVehicles: addedReminderVehicles.length,
      reminderNotifications: addedNotifications.length,
      odometer: addedOdometer.length,
      photos: addedPhotos.length,
      photoRefs: addedPhotoRefs.length,
      userPreferences: addedPreferences.length,
      syncState: addedSyncState.length,
      trips: addedTrips.length,
      tripCheckins: addedCheckins.length,
      vehicleShares: addedShares.length,
      vehicleDrivers: addedDrivers.length,
    };
  }

  private async insertPhotos(
    tx: AsyncHandle,
    data: ParsedBackupData,
    userId: string,
    consentedShares: Set<string>,
    merge: boolean,
    entities: Record<string, Set<string>>,
    newEntities: Record<string, Set<string>>
  ): Promise<{
    addedPhotos: Record<string, unknown>[];
    addedPhotoRefs: Record<string, unknown>[];
  }> {
    type Row = Record<string, unknown>;
    const entryVehicle = new Map<string, string>(
      [...(data.expenses ?? []), ...(data.odometer ?? [])].map((row) => [
        String(row.id),
        String(row.vehicleId),
      ])
    );
    const photoVehicle = (row: Row): string =>
      row.entityType === 'vehicle'
        ? String(row.entityId)
        : (entryVehicle.get(String(row.entityId)) ?? '');
    const onEntity = (row: Row, sets: Record<string, Set<string>>): boolean =>
      Boolean(sets[String(row.entityType)]?.has(String(row.entityId)));
    const stamped = this.stampUserId(data.photos, userId);
    const photoRows = this.keepMemberAuthors(
      stamped
        .filter((row) => onEntity(row, entities))
        .map((row) => coverOnlyOnNew(row, merge, onEntity(row, newEntities))),
      consentedShares,
      (row) => [photoVehicle(row)]
    );
    const addedPhotos = await this.insertRows(tx, photos, photoRows, merge);
    const photoOk = merge
      ? await this.mineAmong(
          tx,
          photos,
          photos.id,
          photos.userId,
          photoRows.map((row) => String(row.id)),
          (owner) => owner === userId
        )
      : new Set(photoRows.map((row) => String(row.id)));
    const refs = (data.photoRefs ?? []) as Row[];
    const refRows = await this.relinkPhotoRefs(
      tx,
      refs.filter((ref) => photoOk.has(String(ref.photoId))),
      data.metadata.storageProviders ?? {},
      userId
    );
    const knownProviders = await this.knownProviderIds(tx, refRows, userId);
    const addedPhotoRefs = await this.insertRows(
      tx,
      photoRefs,
      refRows.filter((ref) => knownProviders.has(String(ref.providerId))),
      merge
    );
    return { addedPhotos, addedPhotoRefs };
  }

  private withCurrentLocationSettings<T extends Record<string, unknown>>(
    row: T,
    current: ProviderScopedPrefs | undefined
  ): T {
    return {
      ...row,
      locationEnabled: current?.locationEnabled ?? false,
      locationConsentedAt: current?.locationConsentedAt ?? null,
      locationPrecision: current?.locationPrecision ?? 'exact',
      locationAutoTag: current?.locationAutoTag ?? false,
      locationRetentionDays: current ? current.locationRetentionDays : DEFAULT_RETENTION_DAYS,
      checkinSettings: current?.checkinSettings ?? DEFAULT_CHECKIN_SETTINGS,
    };
  }

  private withoutCommunityConsent<T extends Record<string, unknown>>(row: T): T {
    const region = row.communityRegion;
    return {
      ...row,
      communityStatsOptIn: false,
      communityStatsConsentedAt: null,
      communityRegion: typeof region === 'string' && isKnownRegion(region) ? region : null,
    };
  }

  private currentProviderPrefs(
    tx: AsyncHandle,
    userId: string
  ): Promise<ProviderScopedPrefs | undefined> {
    return tx
      .select({
        backupConfig: userPreferences.backupConfig,
        storageConfig: userPreferences.storageConfig,
        providerDefaults: userPreferences.providerDefaults,
        locationEnabled: userPreferences.locationEnabled,
        locationConsentedAt: userPreferences.locationConsentedAt,
        locationPrecision: userPreferences.locationPrecision,
        locationAutoTag: userPreferences.locationAutoTag,
        locationRetentionDays: userPreferences.locationRetentionDays,
        checkinSettings: userPreferences.checkinSettings,
      })
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .then(firstRow);
  }

  private async ownedProviderIds(tx: AsyncHandle, userId: string): Promise<Map<string, string>> {
    const rows = await tx
      .select({ id: userProviders.id, domain: userProviders.domain })
      .from(userProviders)
      .where(eq(userProviders.userId, userId));
    return new Map(rows.map((row) => [row.id, row.domain]));
  }

  private keepOwnedProviderSettings<T extends Record<string, unknown>>(
    row: T,
    current: ProviderScopedPrefs | undefined,
    owned: Map<string, string>
  ): T {
    const ownedEntries = <V>(entries: Record<string, V> | undefined): Record<string, V> =>
      Object.fromEntries(Object.entries(entries ?? {}).filter(([id]) => owned.has(id)));
    const restoredBackup = row.backupConfig as BackupConfig | null | undefined;
    const restoredStorage = row.storageConfig as StorageConfig | null | undefined;
    const currentStorage = current?.storageConfig;
    const categories = Object.keys(
      DEFAULT_STORAGE_CONFIG.defaults
    ) as (keyof StorageConfig['defaults'])[];
    const defaults = Object.fromEntries(
      categories.map((category) => [
        category,
        [currentStorage?.defaults?.[category], restoredStorage?.defaults?.[category]].find(
          (id) => id != null && owned.has(id)
        ) ?? null,
      ])
    ) as StorageConfig['defaults'];
    const restoredDefaults = row.providerDefaults as ProviderDefaults | null | undefined;
    const providerDefaults = Object.fromEntries(
      DEFAULT_PROVIDER_CAPABILITIES.map((capability) => [
        capability,
        [current?.providerDefaults?.[capability], restoredDefaults?.[capability]].find(
          (id) =>
            id != null &&
            (owned.get(id) === CAPABILITY_DOMAIN[capability] ||
              (capability === 'ai.vision' && id === LOCAL_OCR_PROVIDER_ID))
        ) ?? null,
      ])
    ) as ProviderDefaults;
    return {
      ...row,
      providerDefaults,
      backupConfig: {
        providers: {
          ...ownedEntries(restoredBackup?.providers),
          ...ownedEntries(current?.backupConfig?.providers),
        },
      },
      storageConfig: {
        defaults,
        providerCategories: {
          ...ownedEntries(restoredStorage?.providerCategories),
          ...ownedEntries(currentStorage?.providerCategories),
        },
      },
    };
  }

  private ownedAcceptedShares(tx: AsyncHandle, userId: string): SQL | undefined {
    const owned = tx.select({ id: vehicles.id }).from(vehicles).where(ownedVehiclesScope(userId));
    return and(inArray(vehicleShares.vehicleId, owned), eq(vehicleShares.status, 'accepted'));
  }

  private async grantAcceptedShareRoles(tx: AsyncHandle, userId: string): Promise<void> {
    const accepted = await tx
      .select()
      .from(vehicleShares)
      .where(this.ownedAcceptedShares(tx, userId));
    for (const share of accepted) {
      if (!share.sharedWithId) continue;
      await changeShareRole(tx, {
        vehicleId: share.vehicleId,
        sharedWithId: share.sharedWithId,
        level: share.level,
        grantedBy: userId,
      });
    }
  }

  private async consentedShareKeys(tx: AsyncHandle, userId: string): Promise<Set<string>> {
    const rows = await tx
      .select({ vehicleId: vehicleShares.vehicleId, sharedWithId: vehicleShares.sharedWithId })
      .from(vehicleShares)
      .where(this.ownedAcceptedShares(tx, userId));
    return new Set(
      rows.flatMap((row) =>
        row.sharedWithId ? [shareConsentKey(row.vehicleId, row.sharedWithId)] : []
      )
    );
  }

  private restoredShare(
    share: Record<string, unknown>,
    ownerId: string,
    consented: Set<string>,
    inviteeByEmail: Map<string, string>
  ): Record<string, unknown>[] {
    const base = {
      ...share,
      ownerId,
      level: clampShareLevel(share.level),
      financialsShownBy: null,
    };
    const email = inviteEmailOf(share);
    const inviteeId = email ? (inviteeByEmail.get(email) ?? null) : null;
    if (isReservedAccount(email, inviteeId, share.sharedWithId)) return [];
    if (consented.has(shareConsentKey(String(share.vehicleId), String(share.sharedWithId)))) {
      const ownEmail = inviteeId !== null && inviteeId === share.sharedWithId;
      return [
        { ...base, invitedEmail: ownEmail ? email : null, expiresAt: null, status: 'accepted' },
      ];
    }
    if (!email || inviteeId === ownerId) return [];
    return [
      {
        ...base,
        invitedEmail: email,
        sharedWithId: inviteeId,
        status: 'pending',
        expiresAt: inviteExpiry(),
      },
    ];
  }

  private async openInvitesByVehicle(
    tx: AsyncHandle,
    vehicleIds: string[]
  ): Promise<Map<string, number>> {
    const open = new Map<string, number>();
    for (const batch of chunk([...new Set(vehicleIds)])) {
      const rows = await tx
        .select({ vehicleId: vehicleShares.vehicleId, open: count() })
        .from(vehicleShares)
        .where(
          and(
            inArray(vehicleShares.vehicleId, batch),
            eq(vehicleShares.status, 'pending'),
            notExpired()
          )
        )
        .groupBy(vehicleShares.vehicleId);
      for (const row of rows) open.set(row.vehicleId, Number(row.open));
    }
    return open;
  }

  private async accountsByEmail(tx: AsyncHandle, emails: string[]): Promise<Map<string, string>> {
    const wanted = [...new Set(emails.filter(Boolean))];
    const found = new Map<string, string>();
    for (const batch of chunk(wanted)) {
      const rows = await tx
        .select({ id: users.id, email: users.email })
        .from(users)
        .where(inArray(users.email, batch));
      for (const row of rows) found.set(row.email.toLowerCase(), row.id);
    }
    return found;
  }

  private async relinkPhotoRefs(
    tx: AsyncHandle,
    refRows: Record<string, unknown>[],
    backupProviders: Record<string, string>,
    userId: string
  ): Promise<Record<string, unknown>[]> {
    const ownedByIdentity = new Map<string, string | null>();
    const ownedIds = new Set<string>();
    for (const provider of await tx
      .select()
      .from(userProviders)
      .where(and(eq(userProviders.userId, userId), eq(userProviders.domain, 'storage')))) {
      ownedIds.add(provider.id);
      const identity = storageProviderIdentity(provider);
      if (identity) {
        ownedByIdentity.set(identity, ownedByIdentity.has(identity) ? null : provider.id);
      }
    }
    const targetOf = (providerId: string): string | null | undefined => {
      if (ownedIds.has(providerId)) return providerId;
      const identity = backupProviders[providerId];
      return typeof identity === 'string'
        ? ownedByIdentity.get(normalizeStorageIdentity(identity))
        : undefined;
    };
    const seen = new Set<string>();
    const relinked: Record<string, unknown>[] = [];
    for (const ref of refRows) {
      const target = targetOf(String(ref.providerId));
      if (!target) {
        relinked.push(ref);
        continue;
      }
      const key = `${String(ref.photoId)}\u0000${target}`;
      if (seen.has(key)) continue;
      seen.add(key);
      relinked.push({ ...ref, providerId: target });
    }
    return relinked;
  }

  private async knownProviderIds(
    tx: AsyncHandle,
    refRows: Record<string, unknown>[],
    userId: string
  ): Promise<Set<string>> {
    // Ownership matters: the sync worker resolves a ref's provider by id alone.
    const providerIds = [...new Set(refRows.map((ref) => String(ref.providerId)))];
    const known = new Set<string>();
    for (const batch of chunk(providerIds)) {
      for (const row of await tx
        .select({ id: userProviders.id })
        .from(userProviders)
        .where(and(inArray(userProviders.id, batch), eq(userProviders.userId, userId)))) {
        known.add(row.id);
      }
    }
    return known;
  }
}

export const restoreService = new RestoreService();
