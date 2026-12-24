import { and, eq, inArray } from 'drizzle-orm';
import { createInsertSchema } from 'drizzle-zod';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import { dbCapabilities } from '../../db/dialect/active';
import { firstRow } from '../../db/first-row';
import {
  type NewUserPreferences,
  type UserPreferences,
  userPreferences,
  userProviders,
} from '../../db/schema';
import { ValidationError } from '../../errors';
import { changeTracker, preferencesAtCheck, requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import SHARED_CURRENCIES from '../../shared-currencies.json';
import {
  type BackupConfig,
  DEFAULT_UNIT_PREFERENCES,
  type DefaultProviderCapability,
  parseUnitPreferences,
  type StorageConfig,
  type UnitPreferences,
} from '../../types';
import { readJsonBody } from '../../utils/request-body';
import { convertDistance } from '../../utils/unit-conversions';
import {
  mergeUnitPreferences,
  partialUnitPreferencesSchema,
} from '../../utils/unit-preferences-schema';
import { communityStatsMode } from '../admin/server-features';
import { LOCAL_OCR_PROVIDER_ID, localOcrEnabled } from '../providers/domains/vlm/registry';
import { CAPABILITY_DOMAIN } from '../providers/resolve';
import { saveStorageConfig } from '../providers/storage-config';
import { RETENTION_CHOICES } from '../trips/retention';
import {
  mergedJsonField,
  type PatchBeforeWrite,
  type PreferencesSet,
  updatePreferencesWithCurrency,
} from './repository';
import {
  type BackupConfigUpdate,
  backupConfigSchema,
  checkinSettingsSchema,
  communityRegionSchema,
  mergeCheckinSettings,
  providerDefaultsSchema,
  type StorageConfigUpdate,
  storageConfigSchema,
} from './validation';

export const UI_LANGUAGES = ['en', 'es'] as const;

async function assertProvidersOwned(providerIds: string[], userId: string): Promise<void> {
  if (providerIds.length === 0) return;

  const ownedProviders = await appContext()
    .asyncDb.select({ id: userProviders.id })
    .from(userProviders)
    .where(and(inArray(userProviders.id, providerIds), eq(userProviders.userId, userId)));

  const ownedIds = new Set(ownedProviders.map((p) => p.id));
  for (const providerId of providerIds) {
    if (!ownedIds.has(providerId)) {
      throw new ValidationError(
        `Provider '${providerId}' not found or does not belong to this user`
      );
    }
  }
}

async function assertDefaultsOwned(
  defaults: Partial<Record<DefaultProviderCapability, string | null>>,
  userId: string
): Promise<void> {
  for (const [capability, providerId] of Object.entries(defaults)) {
    if (providerId === null || providerId === undefined) continue;
    if (capability === 'ai.vision' && providerId === LOCAL_OCR_PROVIDER_ID) {
      if (localOcrEnabled()) continue;
      throw new ValidationError('The built-in text reader is turned off on this server');
    }
    const owned = await appContext()
      .asyncDb.select({ id: userProviders.id })
      .from(userProviders)
      .where(
        and(
          eq(userProviders.id, providerId),
          eq(userProviders.userId, userId),
          eq(userProviders.domain, CAPABILITY_DOMAIN[capability as DefaultProviderCapability])
        )
      )
      .then(firstRow);
    if (!owned) {
      throw new ValidationError(
        `Provider '${providerId}' not found or does not belong to this user`
      );
    }
  }
}

async function validateStorageConfig(storageConfig: StorageConfig, userId: string): Promise<void> {
  const defaultProviderIds = Object.values(storageConfig.defaults).filter(
    (id): id is string => id !== null
  );
  const categoryProviderIds = Object.keys(storageConfig.providerCategories);
  await assertProvidersOwned([...new Set([...defaultProviderIds, ...categoryProviderIds])], userId);

  for (const [category, providerId] of Object.entries(storageConfig.defaults)) {
    if (providerId === null) continue;
    const providerCategories = storageConfig.providerCategories[providerId];
    if (!providerCategories) {
      throw new ValidationError(
        `Provider '${providerId}' is set as default for '${category}' but has no category settings in providerCategories`
      );
    }
    const categorySetting = providerCategories[category as keyof typeof providerCategories];
    if (!categorySetting?.enabled) {
      throw new ValidationError(
        `Cannot disable '${category}' on this provider because it is set as the default. Remove it as the default first.`
      );
    }
  }
}

function mergeStorageConfig(
  existing: StorageConfig | null | undefined,
  incoming: StorageConfigUpdate
): StorageConfig {
  const existingConfig = (existing ?? {
    defaults: {
      vehicle_photos: null,
      expense_receipts: null,
      insurance_docs: null,
      odometer_readings: null,
    },
    providerCategories: {},
  }) as StorageConfig;

  return {
    defaults: { ...existingConfig.defaults, ...incoming.defaults },
    providerCategories: {
      ...existingConfig.providerCategories,
      ...incoming.providerCategories,
    },
  };
}

const SERVER_OWNED_BACKUP_FIELDS = new Set([
  'lastBackupAt',
  'backupWarning',
  'sheetsSpreadsheetId',
  'sheetsAutoPausedAt',
]);

function clientBackupConfigPatch(
  existing: BackupConfig | null | undefined,
  incoming: BackupConfigUpdate
): Record<string, Record<string, unknown>> {
  const providers: Record<string, Record<string, unknown>> = {};
  for (const [providerId, settings] of Object.entries(incoming.providers)) {
    const entry: Record<string, unknown> = {};
    for (const key of Object.keys(existing?.providers?.[providerId] ?? {})) {
      if (!SERVER_OWNED_BACKUP_FIELDS.has(key)) entry[key] = null;
    }
    for (const [key, value] of Object.entries(settings)) {
      if (!SERVER_OWNED_BACKUP_FIELDS.has(key)) entry[key] = value;
    }
    if (settings.enabled === false) entry.backupWarning = null;
    providers[providerId] = entry;
  }
  return providers;
}

function consentUpdate(
  existing: Pick<UserPreferences, 'communityStatsOptIn'>,
  optIn: boolean | undefined
): Pick<NewUserPreferences, 'communityStatsOptIn' | 'communityStatsConsentedAt'> {
  if (optIn === undefined || optIn === existing.communityStatsOptIn) return {};
  return { communityStatsOptIn: optIn, communityStatsConsentedAt: optIn ? new Date() : null };
}

function locationConsentUpdate(
  existing: Pick<UserPreferences, 'locationEnabled'>,
  enabled: boolean | undefined
): Pick<NewUserPreferences, 'locationEnabled' | 'locationConsentedAt'> {
  if (enabled === undefined || enabled === existing.locationEnabled) return {};
  return { locationEnabled: enabled, locationConsentedAt: enabled ? new Date() : null };
}

function withServerSettings<T extends object>(prefs: T) {
  return {
    ...prefs,
    communityStatsMode: communityStatsMode(),
    communityStatsMinGroup: CONFIG.communityStats.minGroup,
    backupPhotosAvailable: CONFIG.backup.maxPhotoBytes > 0,
  };
}

const routes = new Hono();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const SUPPORTED_CURRENCIES = new Set(SHARED_CURRENCIES.currencies);
const MAX_BUSINESS_MILEAGE_RATE = 1_000_000;

const baseSettingsSchema = createInsertSchema(userPreferences, {
  currencyUnit: z
    .string()
    .refine((code) => SUPPORTED_CURRENCIES.has(code), 'Unknown currency code')
    .optional(),
  syncInactivityMinutes: z
    .number()
    .min(1)
    .max(CONFIG.validation.settings.maxSyncInactivityMinutes)
    .optional(),
});

const updateSettingsSchema = baseSettingsSchema
  .omit({
    userId: true,
    createdAt: true,
    updatedAt: true,
    unitPreferences: true,
    storageConfig: true,
    backupConfig: true,
    providerDefaults: true,
    communityStatsConsentedAt: true,
    locationConsentedAt: true,
    checkinSettings: true,
  })
  .extend({
    checkinSettings: checkinSettingsSchema.optional(),
    unitPreferences: partialUnitPreferencesSchema.optional(),
    storageConfig: storageConfigSchema.optional(),
    backupConfig: backupConfigSchema.optional(),
    providerDefaults: providerDefaultsSchema.optional(),
    themePreference: z.string().min(1).max(64).optional(),
    language: z.enum(UI_LANGUAGES).nullable().optional(),
    businessMileageRate: z.number().min(0).max(MAX_BUSINESS_MILEAGE_RATE).optional(),
    communityStatsOptIn: z.boolean().optional(),
    communityRegion: communityRegionSchema.nullable().optional(),
    locationRetentionDays: z
      .union([...RETENTION_CHOICES.map((days) => z.literal(days)), z.null()] as const)
      .optional(),
  })
  .partial();

routes.get('/', authorize(ownAccount), async (c) => {
  const user = c.get('user');

  const prefs = preferencesAtCheck(c) ?? (await repos().preferences.getOrCreate(user.id));

  return c.json({
    success: true,
    data: withServerSettings(prefs),
  });
});

function rateInNewDistanceUnit(
  existing: { unitPreferences: unknown; businessMileageRate: number },
  merged: UnitPreferences | undefined,
  requestedRate: number | undefined
): { businessMileageRate?: number } {
  const to = merged?.distanceUnit;
  if (requestedRate !== undefined || !to || existing.businessMileageRate <= 0) return {};
  const from = (parseUnitPreferences(existing.unitPreferences) ?? DEFAULT_UNIT_PREFERENCES)
    .distanceUnit;
  if (to === from) return {};
  const perNewUnit = existing.businessMileageRate * convertDistance(1, to, from);
  const rounded =
    perNewUnit < 0.1 ? Number(perNewUnit.toPrecision(4)) : Math.round(perNewUnit * 10_000) / 10_000;
  return { businessMileageRate: Math.min(rounded, MAX_BUSINESS_MILEAGE_RATE) };
}

type SettingsUpdate = z.infer<typeof updateSettingsSchema>;

async function preferenceUpdatesFrom(
  existing: UserPreferences,
  updates: Omit<SettingsUpdate, 'storageConfig'>,
  userId: string
): Promise<Partial<NewUserPreferences>> {
  const {
    unitPreferences: partialUnitPrefs,
    backupConfig,
    providerDefaults,
    communityStatsOptIn,
    locationEnabled,
    checkinSettings,
    ...restUpdates
  } = updates;
  const mergedUnitPreferences = mergeUnitPreferences(existing.unitPreferences, partialUnitPrefs);

  if (backupConfig) {
    await assertProvidersOwned(Object.keys(backupConfig.providers), userId);
  }
  if (providerDefaults) {
    await assertDefaultsOwned(providerDefaults, userId);
  }

  return {
    ...restUpdates,
    ...rateInNewDistanceUnit(existing, mergedUnitPreferences, restUpdates.businessMileageRate),
    ...(mergedUnitPreferences && { unitPreferences: mergedUnitPreferences }),
    ...(checkinSettings && {
      checkinSettings: mergeCheckinSettings(existing.checkinSettings, checkinSettings),
    }),
    ...consentUpdate(existing, communityStatsOptIn),
    ...locationConsentUpdate(existing, locationEnabled),
  };
}

async function checkedLockedRowUpdate(
  locked: UserPreferences,
  updates: SettingsUpdate,
  userId: string
): Promise<PatchBeforeWrite> {
  const { storageConfig, ...settings } = updates;
  const { providerDefaults, backupConfig } = settings;
  const preferences = await preferenceUpdatesFrom(locked, settings, userId);
  const storage = storageConfig && (await lockedStorageMerge(locked, storageConfig, userId));
  return async () => ({
    ...preferences,
    ...(storage && { storageConfig: storage }),
    ...(providerDefaults && {
      providerDefaults: mergedJsonField('providerDefaults', providerDefaults),
    }),
    ...(backupConfig && (await liveBackupPatch(userId, locked, backupConfig))),
  });
}

async function lockedStorageMerge(
  locked: UserPreferences,
  storageConfig: StorageConfigUpdate,
  userId: string
): Promise<StorageConfig> {
  const merged = mergeStorageConfig(locked.storageConfig, storageConfig);
  await validateStorageConfig(merged, userId);
  return merged;
}

async function liveBackupPatch(
  userId: string,
  locked: UserPreferences,
  backupConfig: BackupConfigUpdate
): Promise<PreferencesSet> {
  const backupProviders = await repos().preferences.liveBackupProviders(
    userId,
    clientBackupConfigPatch(locked.backupConfig, backupConfig)
  );
  if (Object.keys(backupProviders).length === 0) return {};
  return { backupConfig: mergedJsonField('backupConfig', { providers: backupProviders }) };
}

async function saveCurrencyUnderAccountLock(
  c: Context,
  userId: string,
  updates: SettingsUpdate,
  currencyUnit: string
): Promise<UserPreferences> {
  if (!preferencesAtCheck(c)) await repos().preferences.getOrCreate(userId);
  return updatePreferencesWithCurrency(appContext().asyncDb, userId, { currencyUnit }, (locked) =>
    checkedLockedRowUpdate(locked, updates, userId)
  );
}

async function saveMergedFromRowBefore(
  userId: string,
  updates: SettingsUpdate
): Promise<UserPreferences> {
  const { storageConfig, ...settings } = updates;
  const { providerDefaults, backupConfig } = settings;
  const existingSettings = await repos().preferences.getOrCreate(userId);
  const preferenceUpdates = await preferenceUpdatesFrom(existingSettings, settings, userId);
  if (storageConfig) {
    await saveStorageConfig(
      userId,
      (current) => mergeStorageConfig(current, storageConfig),
      (merged) => validateStorageConfig(merged, userId)
    );
  }
  const { currencyUnit } = preferenceUpdates;
  let updatedSettings = currencyUnit
    ? await updatePreferencesWithCurrency(appContext().asyncDb, userId, {
        ...preferenceUpdates,
        currencyUnit,
      })
    : await repos().preferences.update(userId, preferenceUpdates);
  if (providerDefaults) {
    updatedSettings =
      (await repos().preferences.mergeJsonField(userId, 'providerDefaults', providerDefaults)) ??
      updatedSettings;
  }
  if (backupConfig) {
    updatedSettings =
      (await repos().preferences.mergeLiveBackupProviders(
        userId,
        clientBackupConfigPatch(existingSettings.backupConfig, backupConfig)
      )) ?? (await repos().preferences.getOrCreate(userId));
  }
  return updatedSettings;
}

routes.put('/', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const body = await readJsonBody(c);
  const updates = updateSettingsSchema.parse(body);

  const updatedSettings =
    updates.currencyUnit && dbCapabilities().rowLocks
      ? await saveCurrencyUnderAccountLock(c, user.id, updates, updates.currencyUnit)
      : await saveMergedFromRowBefore(user.id, updates);

  return c.json({
    success: true,
    data: withServerSettings(updatedSettings),
    message: 'Settings updated successfully',
  });
});

export { routes };
