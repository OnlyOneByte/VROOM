import { eq, getTableColumns } from 'drizzle-orm';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppColumn, AppHandle } from '../../db/handle';
import { userPreferences } from '../../db/schema';
import { DEFAULT_CHECKIN_SETTINGS } from '../../db/types';
import { isKnownRegion } from '../settings/validation';
import { DEFAULT_RETENTION_DAYS } from '../trips/retention';

type Row = Record<string, unknown>;

export type ProviderScopedPrefs = Pick<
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

export function withCurrentLocationSettings<T extends Row>(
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

export function withoutCommunityConsent<T extends Row>(row: T): T {
  const region = row.communityRegion;
  return {
    ...row,
    communityStatsOptIn: false,
    communityStatsConsentedAt: null,
    communityRegion: typeof region === 'string' && isKnownRegion(region) ? region : null,
  };
}

export function keepsSettingsRow(
  lockedRow: boolean,
  { userPreferences: backupRows }: { userPreferences?: unknown[] }
): boolean {
  return lockedRow || dbCapabilities().rowLocks || !backupRows?.length;
}

function insertDefault(column: AppColumn): unknown {
  if (column.defaultFn) return column.defaultFn();
  return column.hasDefault ? column.default : null;
}

function everyColumnOf(row: Row): Row {
  const carried = Object.entries(row).filter(([, value]) => value !== undefined);
  const { userId: _owner, ...columns } = {
    ...Object.fromEntries(
      Object.entries(getTableColumns(userPreferences)).map(([key, column]) => [
        key,
        insertDefault(column),
      ])
    ),
    ...Object.fromEntries(carried),
  };
  return columns;
}

export async function importPreferences(
  tx: AppHandle,
  userId: string,
  ontoKeptRow: boolean,
  rows: Row[],
  insert: (rows: Row[]) => Promise<Row[]>
): Promise<number> {
  const [backupRow, ...extraRows] = rows;
  if (!ontoKeptRow || !backupRow) return (await insert(rows)).length;
  const updated = await tx
    .update(userPreferences)
    .set(everyColumnOf(backupRow) as Partial<typeof userPreferences.$inferInsert>)
    .where(eq(userPreferences.userId, userId))
    .returning({ userId: userPreferences.userId });
  return updated.length + (await insert(extraRows)).length;
}
