import type { Column, Table } from 'drizzle-orm';
import { getTableColumns, getTableName } from 'drizzle-orm';
import { createInsertSchema } from 'drizzle-zod';
import type { z } from 'zod';
import { CONFIG, getBackupTableKeys, TABLE_SCHEMA_MAP } from '../../config';
import { UNRELEASED_COLUMNS } from '../../db/schema';
import { CHARGER_TYPES } from '../../db/types';
import type { ParsedBackupData, StorageConfig } from '../../types';
import { logger } from '../../utils/logger';
import { storagePathSchema } from '../../utils/paths';
import { unitPreferencesSchema } from '../../utils/unit-preferences-schema';
import { ALLOWED_MIME_TYPES } from '../photos/helpers';
import { structuredInsurance } from './insurance-upgrade';
import { centsToMinorUnits, dollarsToCents } from './money-rescale';

interface ValidationResult {
  valid: boolean;
  errors: string[];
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

function currentFormatVersion(): Version {
  return parseVersion(CONFIG.backup.currentVersion) as Version;
}

export function isNewerMajorVersion(version: string | undefined): boolean {
  const recorded = parseVersion(version);
  return recorded !== null && recorded[0] > currentFormatVersion()[0];
}

export function backupVersionError(version: string | undefined): string | null {
  const backup = parseVersion(version);
  if (!backup) return `Backup version "${String(version)}" is not a version number`;
  const current = currentFormatVersion();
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

const COLUMNS_OUTSIDE_THE_FORMAT: Readonly<Record<string, readonly string[]>> = UNRELEASED_COLUMNS;

function outsideTheFormat(table: Table): readonly string[] {
  return COLUMNS_OUTSIDE_THE_FORMAT[getTableName(table)] ?? [];
}

export function backupColumns(table: Table): string[] {
  const outside = outsideTheFormat(table);
  return Object.keys(getTableColumns(table)).filter((key) => !outside.includes(key));
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Column type coercion requires checking multiple column types
export function coerceRow(row: Record<string, unknown>, table: Table): Record<string, unknown> {
  const outside = outsideTheFormat(table);
  const columns = Object.entries(getTableColumns(table)).filter(([key]) => !outside.includes(key));
  const coerced: Record<string, unknown> = Object.fromEntries(
    Object.entries(row).filter(([key]) => !outside.includes(key))
  );

  const BOOLEAN_TYPES = new Set(['SQLiteBoolean', 'PgBoolean']);
  const TIMESTAMP_TYPES = new Set(['SQLiteTimestamp', 'PgTimestamp', 'PgTimestampString']);
  const JSON_TYPES = new Set(['SQLiteTextJson', 'PgJsonb', 'PgJson']);
  const INTEGER_TYPES = new Set(['SQLiteInteger', 'PgInteger', 'PgSerial', 'PgBigInt53']);
  const REAL_TYPES = new Set(['SQLiteReal', 'PgDoublePrecision', 'PgNumeric', 'PgReal']);
  const TEXT_TYPES = new Set(['SQLiteText', 'PgText', 'PgVarchar']);

  for (const [columnName, col] of columns) {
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

export class BackupFormatChecks {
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
        errors: [
          ...rowErrors,
          ...this.validateJsonColumnShapes(backup),
          ...this.validatePhotoTypes(backup),
        ],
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

  private validatePhotoTypes(backup: ParsedBackupData): string[] {
    return (backup.photos ?? [])
      .filter((row) => !ALLOWED_MIME_TYPES.includes(String(row.mimeType)))
      .map((row) => `photos[${row.id}]: mimeType "${row.mimeType}" is not an allowed photo type`);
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
