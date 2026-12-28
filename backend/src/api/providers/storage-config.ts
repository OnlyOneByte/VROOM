import { and, eq, ne, sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { lockRows } from '../../db/row-locks';
import {
  type UserPreferences,
  type UserProvider,
  userPreferences,
  userProviders,
} from '../../db/schema';
import type { CategorySetting, PhotoCategory, StorageConfig } from '../../types';
import { DEFAULT_STORAGE_CONFIG, PHOTO_CATEGORIES } from '../../types';
import {
  type StorageProviderDescriptor,
  storageProviderDescriptor,
} from './domains/storage/registry';

async function heldPreferences(userId: string): Promise<UserPreferences> {
  await repos().preferences.getOrCreate(userId);
  const own = eq(userPreferences.userId, userId);
  await lockRows(appContext().asyncDb, 'no key update', [
    sql`select 1 from ${userPreferences} where ${own}`,
  ]);
  return repos().preferences.getOrCreate(userId);
}

function defaultCategorySettings(
  descriptor: StorageProviderDescriptor
): Record<PhotoCategory, CategorySetting> {
  const paths = descriptor.features.defaultFolders;
  return Object.fromEntries(
    PHOTO_CATEGORIES.map((cat) => [cat, { enabled: true, folderPath: paths[cat] }])
  ) as Record<PhotoCategory, CategorySetting>;
}

export async function addStorageDefaults(created: UserProvider): Promise<void> {
  const prefs = await heldPreferences(created.userId);
  const storageConfig: StorageConfig = prefs.storageConfig
    ? { ...prefs.storageConfig }
    : { ...DEFAULT_STORAGE_CONFIG };
  storageConfig.providerCategories = { ...storageConfig.providerCategories };
  const descriptor = storageProviderDescriptor(created.providerType);
  if (descriptor) {
    storageConfig.providerCategories[created.id] = defaultCategorySettings(descriptor);
    storageConfig.defaults = { ...storageConfig.defaults };
    for (const cat of PHOTO_CATEGORIES) {
      storageConfig.defaults[cat] ??= created.id;
    }
  }
  await repos().preferences.update(created.userId, { storageConfig });
}

export function saveStorageConfig(
  userId: string,
  merge: (current: StorageConfig | null) => StorageConfig,
  validate: (merged: StorageConfig) => Promise<void>
): Promise<void> {
  return appContext().asyncDb.transaction(async () => {
    const prefs = await heldPreferences(userId);
    const merged = merge(prefs.storageConfig ?? null);
    await validate(merged);
    await repos().preferences.update(userId, { storageConfig: merged });
  });
}

export function cleanupStorageConfig(userId: string, providerId: string): Promise<void> {
  return appContext().asyncDb.transaction(() => dropStorageProvider(userId, providerId));
}

async function dropStorageProvider(userId: string, providerId: string): Promise<void> {
  const prefs = await heldPreferences(userId);

  if (!prefs.storageConfig) return;

  const storageConfig: StorageConfig = { ...prefs.storageConfig };

  storageConfig.providerCategories = { ...storageConfig.providerCategories };
  delete storageConfig.providerCategories[providerId];

  storageConfig.defaults = { ...storageConfig.defaults };
  const replaced = PHOTO_CATEGORIES.filter((cat) => storageConfig.defaults[cat] === providerId);
  const usable = replaced.length > 0 ? await usableStorageIds(userId) : new Set<string>();
  for (const cat of replaced) {
    const next = Object.entries(storageConfig.providerCategories).find(
      ([id, categories]) => usable.has(id) && categories[cat]?.enabled
    );
    storageConfig.defaults[cat] = next?.[0] ?? null;
  }

  await repos().preferences.update(userId, { storageConfig });
}

async function usableStorageIds(userId: string): Promise<Set<string>> {
  const rows = await appContext()
    .asyncDb.select({ id: userProviders.id })
    .from(userProviders)
    .where(
      and(
        eq(userProviders.userId, userId),
        eq(userProviders.domain, 'storage'),
        ne(userProviders.status, 'disabled')
      )
    );
  return new Set(rows.map((row) => row.id));
}
