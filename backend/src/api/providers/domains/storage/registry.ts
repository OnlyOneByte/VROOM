import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { appContext } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import type { AppDb } from '../../../../db/handle';
import type { UserProvider } from '../../../../db/schema';
import { userPreferences, userProviders } from '../../../../db/schema';
import { NotFoundError, ValidationError } from '../../../../errors';
import type { PhotoCategory, StorageConfig } from '../../../../types';
import { DEFAULT_STORAGE_CONFIG } from '../../../../types';
import {
  ALLOW_PRIVATE,
  assertSafeOutboundUrl,
  type PrivateEndpointPolicy,
} from '../../../../utils/outbound-url';
import { joinStoragePath, storagePathSchema } from '../../../../utils/paths';
import { alwaysAvailable, type ProviderDescriptor } from '../../descriptor';
import {
  type InstantiationSpec,
  instantiateProvider,
  lookupDescriptor,
  type ProviderRow,
  readStoredCredentials,
  type StoredCredentials,
} from '../../instantiate';
import { FakeStorageProvider } from './fake-provider';
import { GoogleDriveProvider } from './google-drive-provider';
import { GooglePhotosProvider } from './google-photos-provider';
import { S3CompatProvider } from './s3-compat-provider';
import type { StorageProvider } from './storage-provider';
import { WebDavProvider } from './webdav-provider';

const fakeProviders = new Map<string, FakeStorageProvider>();

interface ResolvedProvider {
  provider: StorageProvider;
  providerId: string;
  folderPath: string;
}

export interface PreloadedStorage {
  storageConfig: StorageConfig | null;
  providers: readonly UserProvider[];
}

// Merge with defaults: older rows predate newer categories.
function withDefaultCategories(stored: StorageConfig | null | undefined): StorageConfig {
  if (!stored) return DEFAULT_STORAGE_CONFIG;
  return {
    defaults: { ...DEFAULT_STORAGE_CONFIG.defaults, ...stored.defaults },
    providerCategories: stored.providerCategories ?? {},
  };
}

const MISSING_REFRESH_TOKEN =
  'Provider has no refresh token. Please re-connect your Google account.';

function refreshTokenOf(credentials: Record<string, unknown>): string {
  const refreshToken = credentials.refreshToken;
  if (typeof refreshToken !== 'string' || refreshToken === '') {
    throw new ValidationError(MISSING_REFRESH_TOKEN);
  }
  return refreshToken;
}

export function decryptRefreshToken(row: ProviderRow): string {
  let credentials: StoredCredentials;
  try {
    credentials = readStoredCredentials(row);
  } catch {
    throw new ValidationError('Failed to decrypt provider credentials');
  }
  return refreshTokenOf(credentials);
}

function buildGoogleDriveProvider(credentials: Record<string, unknown>): StorageProvider {
  return new GoogleDriveProvider(refreshTokenOf(credentials));
}

function buildGooglePhotosProvider(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | null
): StorageProvider {
  const albumId = typeof config?.albumId === 'string' ? config.albumId : undefined;
  return new GooglePhotosProvider(refreshTokenOf(credentials), undefined, albumId);
}

function s3CredentialsOf(credentials: Record<string, unknown>): {
  accessKeyId: string;
  secretAccessKey: string;
} {
  const accessKeyId = credentials.accessKeyId;
  const secretAccessKey = credentials.secretAccessKey;
  if (typeof accessKeyId !== 'string' || typeof secretAccessKey !== 'string') {
    throw new ValidationError('Invalid S3 credentials: missing accessKeyId or secretAccessKey');
  }
  return { accessKeyId, secretAccessKey };
}

function buildS3Provider(
  credentials: Record<string, unknown>,
  config: unknown,
  outbound: PrivateEndpointPolicy
): StorageProvider {
  const { accessKeyId, secretAccessKey } = s3CredentialsOf(credentials);
  const s3Config = config as { endpoint: string; bucket: string; region: string };
  if (!s3Config?.endpoint || !s3Config?.bucket || !s3Config?.region) {
    throw new ValidationError('Invalid S3 config: missing endpoint, bucket, or region');
  }
  return new S3CompatProvider(
    { accessKeyId, secretAccessKey },
    { endpoint: s3Config.endpoint, bucket: s3Config.bucket, region: s3Config.region },
    outbound
  );
}

const S3_CONFIG_MESSAGE = 'S3 config must include endpoint, bucket, and region';
const requiredS3Text = z.string({ error: S3_CONFIG_MESSAGE }).min(1, S3_CONFIG_MESSAGE);

const storageRoots = {
  providerRootPath: storagePathSchema.optional(),
  photoRootPath: storagePathSchema.optional(),
};
const googleAccount = { accountEmail: z.string().optional() };

const s3ConfigSchema = z
  .strictObject({
    ...storageRoots,
    endpoint: requiredS3Text,
    bucket: requiredS3Text,
    region: requiredS3Text,
  })
  .superRefine((config, ctx) => {
    try {
      assertSafeOutboundUrl(config.endpoint, 'S3 endpoint', ALLOW_PRIVATE);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message, path: ['endpoint'] });
    }
  });

const WEBDAV_CONFIG_MESSAGE = 'WebDAV config must include url and username';
const requiredWebDavText = z.string({ error: WEBDAV_CONFIG_MESSAGE }).min(1, WEBDAV_CONFIG_MESSAGE);

const webDavConfigSchema = z
  .strictObject({ ...storageRoots, url: requiredWebDavText, username: requiredWebDavText })
  .superRefine((config, ctx) => {
    try {
      assertSafeOutboundUrl(config.url, 'WebDAV URL', ALLOW_PRIVATE);
    } catch (error) {
      ctx.addIssue({ code: 'custom', message: (error as Error).message, path: ['url'] });
    }
  });

function webDavPasswordOf(credentials: Record<string, unknown>): string {
  const password = credentials.password;
  if (typeof password !== 'string' || password === '') {
    throw new ValidationError('Invalid WebDAV credentials: missing password');
  }
  return password;
}

function buildWebDavProvider(
  credentials: Record<string, unknown>,
  config: Record<string, unknown> | null,
  outbound: PrivateEndpointPolicy
): StorageProvider {
  const password = webDavPasswordOf(credentials);
  const url = config?.url;
  const username = config?.username;
  if (typeof url !== 'string' || typeof username !== 'string' || !url || !username) {
    throw new ValidationError(WEBDAV_CONFIG_MESSAGE);
  }
  return new WebDavProvider({ url, username }, password, outbound);
}

function getFakeProvider(providerId: string): StorageProvider {
  // Fakes are double-gated: only outside production and only when explicitly opted in.
  if (!CONFIG.allowFakeStorageProvider) {
    throw new ValidationError('Fake storage provider is not enabled in this environment');
  }
  let fake = fakeProviders.get(providerId);
  if (!fake) {
    fake = new FakeStorageProvider();
    fakeProviders.set(providerId, fake);
  }
  return fake;
}

export interface StorageProviderInput {
  id: string;
  ownerId: string;
  credentials: Record<string, unknown>;
  config: Record<string, unknown> | null;
  outbound: PrivateEndpointPolicy;
}

export interface StorageFeatures {
  photoOnly: boolean;
  backupSheets: boolean;
  defaultFolders: Record<PhotoCategory, string>;
  defaultPhotoRootPath: string;
}

export type StorageProviderDescriptor = ProviderDescriptor<
  'storage',
  StorageProviderInput,
  StorageProvider,
  StorageFeatures
>;

const GENERIC_FOLDERS: Record<PhotoCategory, string> = {
  vehicle_photos: 'vehicle-photos',
  expense_receipts: 'receipts',
  insurance_docs: 'insurance',
  odometer_readings: 'odometer',
};

export const STORAGE_PROVIDERS = {
  'google-drive': {
    capability: 'storage',
    label: 'Google Drive',
    description: 'Store photos in Google Drive',
    scope: 'user',
    availability: alwaysAvailable,
    config: { schema: z.strictObject({ ...storageRoots, ...googleAccount }), fields: [] },
    secrets: [],
    connect: 'oauth',
    serverState: ['accountEmail'],
    create: ({ credentials }) => buildGoogleDriveProvider(credentials),
    features: {
      photoOnly: false,
      backupSheets: true,
      defaultPhotoRootPath: 'Photos',
      defaultFolders: {
        vehicle_photos: 'Vehicle',
        expense_receipts: 'Receipts',
        insurance_docs: 'Insurance',
        odometer_readings: 'Odometer',
      },
    },
  },
  'google-photos': {
    capability: 'storage',
    label: 'Google Photos',
    description: 'Store photos in Google Photos',
    scope: 'user',
    availability: alwaysAvailable,
    config: {
      schema: z.strictObject({ ...storageRoots, ...googleAccount, albumId: z.string().optional() }),
      fields: [],
    },
    secrets: [],
    connect: 'oauth',
    serverState: ['accountEmail', 'albumId'],
    create: ({ credentials, config }) => buildGooglePhotosProvider(credentials, config),
    features: {
      photoOnly: true,
      backupSheets: false,
      defaultPhotoRootPath: 'photos',
      defaultFolders: GENERIC_FOLDERS,
    },
  },
  s3: {
    capability: 'storage',
    label: 'S3 Compatible',
    shortLabel: 'S3 / B2 / R2',
    description: 'S3-compatible storage',
    scope: 'user',
    availability: alwaysAvailable,
    config: {
      schema: s3ConfigSchema,
      fields: [
        {
          key: 'endpoint',
          label: 'Endpoint',
          kind: 'url',
          required: true,
          placeholder: 's3.us-west-002.backblazeb2.com',
        },
        {
          key: 'bucket',
          label: 'Bucket',
          kind: 'text',
          required: true,
          placeholder: 'vroom-photos',
        },
        {
          key: 'region',
          label: 'Region',
          kind: 'text',
          required: true,
          placeholder: 'us-west-002',
        },
      ],
    },
    secrets: [
      {
        key: 'accessKeyId',
        label: 'Access Key ID',
        required: true,
        reenterWhenChanged: ['endpoint'],
      },
      {
        key: 'secretAccessKey',
        label: 'Secret Access Key',
        required: true,
        reenterWhenChanged: ['endpoint'],
      },
    ],
    connect: 'form',
    create: ({ credentials, config, outbound }) => buildS3Provider(credentials, config, outbound),
    features: {
      photoOnly: false,
      backupSheets: false,
      defaultPhotoRootPath: 'vroom/photos',
      defaultFolders: {
        vehicle_photos: 'vehicles',
        expense_receipts: 'receipts',
        insurance_docs: 'insurance',
        odometer_readings: 'odometer',
      },
    },
    identity: (config) =>
      config.endpoint && config.bucket
        ? `s3:${String(config.endpoint)}/${String(config.bucket)}`
        : null,
  },
  webdav: {
    capability: 'storage',
    label: 'WebDAV',
    shortLabel: 'WebDAV / Nextcloud',
    description: 'A WebDAV folder: Nextcloud, ownCloud, or a NAS',
    scope: 'user',
    availability: alwaysAvailable,
    config: {
      schema: webDavConfigSchema,
      fields: [
        {
          key: 'url',
          label: 'Folder URL',
          kind: 'url',
          required: true,
          placeholder: 'https://cloud.example.com/remote.php/dav/files/me/vroom',
          help: 'The WebDAV address of the folder VROOM should use',
        },
        {
          key: 'username',
          label: 'Username',
          kind: 'text',
          required: true,
          placeholder: 'me',
        },
      ],
    },
    secrets: [
      {
        key: 'password',
        label: 'Password or app password',
        required: true,
        reenterWhenChanged: ['url', 'username'],
      },
    ],
    connect: 'form',
    create: ({ credentials, config, outbound }) =>
      buildWebDavProvider(credentials, config, outbound),
    features: {
      photoOnly: false,
      backupSheets: false,
      defaultPhotoRootPath: 'photos',
      defaultFolders: GENERIC_FOLDERS,
    },
    identity: (config) =>
      config.url && config.username
        ? `webdav:${String(config.username)}@${String(config.url)}`
        : null,
  },
  fake: {
    capability: 'storage',
    label: 'Fake (testing)',
    description: 'In-memory storage for tests',
    scope: 'user',
    availability: () => (CONFIG.allowFakeStorageProvider ? 'available' : 'hidden'),
    config: { schema: z.strictObject(storageRoots), fields: [] },
    secrets: [],
    connect: 'none',
    create: ({ id }) => getFakeProvider(id),
    features: {
      photoOnly: false,
      backupSheets: false,
      defaultPhotoRootPath: 'photos',
      defaultFolders: GENERIC_FOLDERS,
    },
  },
} satisfies Record<string, StorageProviderDescriptor>;

export type StorageProviderType = keyof typeof STORAGE_PROVIDERS;

export const STORAGE_PROVIDER_TYPES = Object.keys(STORAGE_PROVIDERS) as [
  StorageProviderType,
  ...StorageProviderType[],
];

export function storageProviderDescriptor(
  providerType: string
): StorageProviderDescriptor | undefined {
  return lookupDescriptor<StorageProviderDescriptor>(STORAGE_PROVIDERS, providerType);
}

const STORAGE_OUTBOUND_TARGETS: Record<string, [key: string, label: string][]> = {
  s3: [['endpoint', 'S3 endpoint']],
  webdav: [['url', 'WebDAV URL']],
};

const STORAGE_CREDENTIAL_CHECKS: Record<string, (credentials: Record<string, unknown>) => unknown> =
  {
    s3: s3CredentialsOf,
    webdav: webDavPasswordOf,
  };

const STORAGE_INSTANTIATION: InstantiationSpec<
  'storage',
  StorageProviderInput,
  StorageProvider,
  StorageFeatures
> = {
  descriptorOf: (row) => storageProviderDescriptor(row.providerType),
  unsupported: (providerType) => `Unsupported provider type: ${providerType}`,
  checkCredentials: ({ row, credentials }) => {
    lookupDescriptor(STORAGE_CREDENTIAL_CHECKS, row.providerType)?.(credentials);
  },
  outboundTargets: ({ row, config }) =>
    lookupDescriptor(STORAGE_OUTBOUND_TARGETS, row.providerType)?.map(([key, label]) => ({
      url: config[key],
      label,
    })) ?? [],
  input: ({ row, credentials, config, outbound }) => ({
    id: row.id,
    ownerId: row.userId,
    credentials,
    config,
    outbound,
  }),
};

export class StorageProviderRegistry {
  constructor(private db: AppDb) {}

  private async findOwnedProvider(
    providerId: string,
    userId: string
  ): Promise<UserProvider | null> {
    const row = await this.db
      .select()
      .from(userProviders)
      .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
      .limit(1);
    return row[0] ?? null;
  }

  async getDefaultProvider(
    userId: string,
    category: PhotoCategory,
    preloaded?: PreloadedStorage
  ): Promise<ResolvedProvider> {
    const storageConfig = preloaded
      ? withDefaultCategories(preloaded.storageConfig)
      : await this.loadStorageConfig(userId);

    const providerId = storageConfig.defaults[category];
    if (!providerId) {
      throw new ValidationError('No storage provider configured for this photo category');
    }

    const providerRow =
      preloaded?.providers.find((row) => row.id === providerId && row.userId === userId) ??
      (await this.findOwnedProvider(providerId, userId));
    if (!providerRow) {
      throw new NotFoundError('Storage provider');
    }

    if (providerRow.status === 'disabled') {
      throw new ValidationError('Storage provider is turned off');
    }

    const provider = await this.createProviderInstance(providerRow);
    const folderPath = this.resolveFolderPath(providerRow, storageConfig, providerId, category);

    return { provider, providerId, folderPath };
  }

  async getBackupProviders(userId: string, category: PhotoCategory): Promise<ResolvedProvider[]> {
    const storageConfig = await this.loadStorageConfig(userId);
    const defaultProviderId = storageConfig.defaults[category];

    const results: ResolvedProvider[] = [];

    for (const [providerId, categories] of Object.entries(storageConfig.providerCategories)) {
      if (providerId === defaultProviderId) continue;

      const categorySetting = categories[category];
      if (!categorySetting?.enabled) continue;

      const providerRow = await this.findOwnedProvider(providerId, userId);
      if (!providerRow || providerRow.status === 'disabled') continue;

      const provider = await this.createProviderInstance(providerRow);
      const folderPath = this.resolveFolderPath(providerRow, storageConfig, providerId, category);

      results.push({ provider, providerId, folderPath });
    }

    return results;
  }

  async getProvider(
    providerId: string,
    userId: string,
    loaded?: UserProvider[]
  ): Promise<StorageProvider> {
    const providerRow = loaded
      ? (loaded.find((row) => row.id === providerId && row.userId === userId) ?? null)
      : await this.findOwnedProvider(providerId, userId);
    if (!providerRow) {
      throw new NotFoundError('Storage provider');
    }

    return this.createProviderInstance(providerRow);
  }

  async getProviderWithRow(
    providerId: string,
    userId: string
  ): Promise<{ provider: StorageProvider; row: UserProvider }> {
    const row = await this.findOwnedProvider(providerId, userId);
    if (!row) {
      throw new NotFoundError('Storage provider');
    }

    return { provider: await this.getProvider(providerId, userId, [row]), row };
  }

  async getProvidersByDomain(userId: string, domain: string): Promise<UserProvider[]> {
    return this.db
      .select()
      .from(userProviders)
      .where(and(eq(userProviders.userId, userId), eq(userProviders.domain, domain)));
  }

  async resolveProviderFolderPath(
    providerId: string,
    userId: string,
    category: PhotoCategory
  ): Promise<string> {
    const providerRow = await this.findOwnedProvider(providerId, userId);
    if (!providerRow) return '';

    const storageConfig = await this.loadStorageConfig(userId);
    return this.resolveFolderPath(providerRow, storageConfig, providerId, category);
  }

  async createProviderInstance(row: ProviderRow): Promise<StorageProvider> {
    return (await instantiateProvider(STORAGE_INSTANTIATION, row)).instance;
  }

  private async loadStorageConfig(userId: string): Promise<StorageConfig> {
    const row = await this.db
      .select({ storageConfig: userPreferences.storageConfig })
      .from(userPreferences)
      .where(eq(userPreferences.userId, userId))
      .limit(1);
    return withDefaultCategories(row[0]?.storageConfig);
  }

  private resolveFolderPath(
    providerRow: UserProvider,
    storageConfig: StorageConfig,
    providerId: string,
    category: PhotoCategory
  ): string {
    const config = providerRow.config as Record<string, unknown> | null;
    const providerRootPath = (config?.providerRootPath as string) ?? '';
    const photoRootPath = (config?.photoRootPath as string) ?? '';

    const categorySettings = storageConfig.providerCategories[providerId];
    const categorySetting = categorySettings?.[category];
    const folderPath = categorySetting?.folderPath ?? '';

    return joinStoragePath(providerRootPath, photoRootPath, folderPath);
  }
}

let _registryInstance: StorageProviderRegistry | null = null;
export function getStorageProviderRegistry(): StorageProviderRegistry {
  if (!_registryInstance) {
    _registryInstance = new StorageProviderRegistry(appContext().asyncDb);
  }
  return _registryInstance;
}
