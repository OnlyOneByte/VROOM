import { z } from 'zod';
import { CHECKIN_LIMITS, type CheckinSettings, DEFAULT_CHECKIN_SETTINGS } from '../../db/types';
import SHARED_REGIONS from '../../shared-regions.json';
import { storagePathSchema } from '../../utils/paths';
import { DEFAULT_PROVIDER_CAPABILITIES, type DefaultProviderCapability } from '../providers/kinds';

const photoCategoryEnum = z.enum([
  'vehicle_photos',
  'expense_receipts',
  'insurance_docs',
  'odometer_readings',
]);

const categorySettingSchema = z.object({
  enabled: z.boolean(),
  folderPath: storagePathSchema,
});

const MAX_PROVIDER_ENTRIES = 20;

const providerEntryLimit = (obj: object) => Object.keys(obj).length <= MAX_PROVIDER_ENTRIES;
const providerEntryLimitMessage = {
  message: `Too many provider entries (max ${MAX_PROVIDER_ENTRIES})`,
};

export const storageConfigSchema = z.object({
  // Zod 4: z.record over an enum is exhaustive, so partialRecord is needed to allow omitted keys.
  defaults: z.partialRecord(photoCategoryEnum, z.string().nullable()).default({}),
  providerCategories: z
    .record(z.string().max(64), z.record(photoCategoryEnum, categorySettingSchema))
    .refine(providerEntryLimit, providerEntryLimitMessage),
});

const providerBackupSettingsSchema = z.object({
  enabled: z.boolean(),
  folderPath: storagePathSchema.min(1),
  retentionCount: z.number().int().min(1).max(100),
  lastBackupAt: z.string().datetime().optional(),
  includePhotos: z.boolean().optional(),
  sheetsSyncEnabled: z.boolean().optional(),
  sheetsSpreadsheetId: z.string().optional(),
});

export const backupConfigSchema = z.object({
  providers: z
    .record(z.string().max(64), providerBackupSettingsSchema)
    .refine(providerEntryLimit, providerEntryLimitMessage),
});

export const providerDefaultsSchema = z
  .object(
    Object.fromEntries(
      DEFAULT_PROVIDER_CAPABILITIES.map((capability) => [capability, z.string().max(64).nullable()])
    ) as Record<DefaultProviderCapability, z.ZodNullable<z.ZodString>>
  )
  .partial()
  .strict();

const KNOWN_REGIONS = new Set([
  ...SHARED_REGIONS.countries,
  ...Object.keys(SHARED_REGIONS.subdivisions),
]);

export function isKnownRegion(code: string): boolean {
  return KNOWN_REGIONS.has(code);
}

export const communityRegionSchema = z.string().refine(isKnownRegion, 'Unknown region code');

export const checkinSettingsSchema = z
  .object({
    intervalMin: z
      .number()
      .int()
      .min(CHECKIN_LIMITS.intervalMin.min)
      .max(CHECKIN_LIMITS.intervalMin.max),
    distanceM: z.number().int().min(CHECKIN_LIMITS.distanceM.min).max(CHECKIN_LIMITS.distanceM.max),
    wakeLock: z.boolean(),
  })
  .partial()
  .strict();

export function mergeCheckinSettings(
  existing: Partial<CheckinSettings> | null | undefined,
  incoming: z.infer<typeof checkinSettingsSchema>
): CheckinSettings {
  return { ...DEFAULT_CHECKIN_SETTINGS, ...existing, ...incoming };
}

export type StorageConfigUpdate = z.infer<typeof storageConfigSchema>;
export type BackupConfigUpdate = z.infer<typeof backupConfigSchema>;
