import type { Table } from 'drizzle-orm';
import { z } from 'zod';
import packageJson from '../package.json';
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
  trips,
  userPreferences,
  vehicleDrivers,
  vehicleFinancing,
  vehicleShares,
  vehicles,
} from './db/schema';
import SHARED_LIMITS from './shared-limits.json';
import type { Environment } from './types';

const COMMUNITY_STATS_MIN_GROUP_FLOOR = 20;
const COMMUNITY_STATS_MIN_GROUP_DEFAULT = 30;

const AUTH_ROUTE_WORDS = ['demo', 'link', 'provider'];

const OIDC_SETTINGS = [
  'ISSUER',
  'CLIENT_ID',
  'CLIENT_SECRET',
  'DISPLAY_NAME',
  'REDIRECT_URI',
  'LINK_REDIRECT_URI',
];

export function oidcEnvPrefix(id: string): string {
  return `OIDC_${id.toUpperCase().replace(/-/g, '_')}`;
}

function sharedOidcSetting(ids: string[]): string | null {
  const owners = new Map<string, string>();
  for (const id of ids) {
    for (const name of OIDC_SETTINGS) {
      const setting = `${oidcEnvPrefix(id)}_${name}`;
      const owner = owners.get(setting);
      if (owner && owner !== id) return `${owner} and ${id} would both read ${setting}`;
      owners.set(setting, id);
    }
  }
  return null;
}

export const oidcProviderIdsSchema = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean)
  )
  .pipe(
    z
      .array(
        z
          .string()
          .regex(
            /^[a-z][a-z0-9-]{0,30}$/,
            'OIDC_PROVIDERS ids are lowercase letters, digits and dashes, starting with a letter'
          )
          .refine((id) => !AUTH_ROUTE_WORDS.includes(id), {
            message: `OIDC_PROVIDERS can't use ${AUTH_ROUTE_WORDS.join(', ')}`,
          })
      )
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'OIDC_PROVIDERS lists an id twice',
      })
      .superRefine((ids, ctx) => {
        const shared = sharedOidcSetting(ids);
        if (shared) ctx.addIssue({ code: 'custom', message: `OIDC_PROVIDERS ids ${shared}` });
      })
  );

function wholeNumberSetting(
  name: string,
  raw: string | undefined,
  fallback: number,
  [min, max]: [number, number]
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}`);
  }
  return value;
}

export function parseSchedulerInterval(raw: string | undefined): number {
  return wholeNumberSetting('REMINDER_SCHEDULER_INTERVAL_MINUTES', raw, 60, [0, 60]);
}

export const BACKUP_MAX_PHOTO_MB_CEILING = 3072;

export function parseBackupPhotoBudgetMb(raw: string | undefined): number {
  return wholeNumberSetting('BACKUP_MAX_PHOTO_MB', raw, 1024, [0, BACKUP_MAX_PHOTO_MB_CEILING]);
}

export function parseSchedulerStartHour(raw: string | undefined): number {
  return wholeNumberSetting('REMINDER_SCHEDULER_START_HOUR', raw, 8, [0, 23]);
}

export function parseShareePhotoCap(raw: string | undefined): number {
  return wholeNumberSetting('SHAREE_PHOTO_CAP_MB', raw, 500, [0, 1_000_000]);
}

export function parseShareInvitesPerHour(raw: string | undefined): number {
  return wholeNumberSetting('SHARE_INVITES_PER_HOUR', raw, 20, [1, 10_000]);
}

export const DEFAULT_DATABASE_POOL_SIZE = 4;

export function parseDatabasePoolSize(raw: string | undefined): number {
  return wholeNumberSetting('DATABASE_POOL_SIZE', raw, DEFAULT_DATABASE_POOL_SIZE, [1, 64]);
}

export function parseShareOpenInvitesPerVehicle(raw: string | undefined): number {
  return wholeNumberSetting('SHARE_OPEN_INVITES_PER_VEHICLE', raw, 10, [1, 10_000]);
}

const OFF_VALUES = new Set(['', '0', 'false', 'no', 'off']);

export function parseBlockPrivateEndpoints(raw: string | undefined): boolean {
  return !OFF_VALUES.has((raw ?? '').trim().toLowerCase());
}

const LIMIT_STORE_SCHEMES = new Set(['redis:', 'rediss:', 'valkey:', 'valkeys:']);

export function isLimitStoreUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return LIMIT_STORE_SCHEMES.has(url.protocol) && url.hostname !== '';
  } catch {
    return false;
  }
}

export function isLimitStorePrefix(raw: string): boolean {
  return /^[A-Za-z0-9:._-]{1,64}$/.test(raw);
}

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z
    .string()
    .default('3001')
    .transform((val) => {
      const port = Number(val);
      if (Number.isNaN(port) || port < 1 || port > 65535)
        throw new Error('PORT must be valid (1-65535)');
      return port;
    }),
  // Unset HOST binds every interface, and 'localhost' can resolve to ::1 only, so keep the IPv4 literal.
  HOST: z.string().default('127.0.0.1'),
  DATABASE_URL: z.string().default('./data/vroom.db'),
  WAL_CHECKPOINTS: z.enum(['on', 'off']).default('on'),
  DATABASE_POOL_SIZE: z.string().optional().transform(parseDatabasePoolSize),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  GOOGLE_REDIRECT_URI: z.string().default('http://localhost:3001/api/v1/auth/callback/google'),
  GOOGLE_PROVIDER_REDIRECT_URI: z.string().optional(),
  GOOGLE_LINK_REDIRECT_URI: z.string().optional(),
  PROVIDER_ENCRYPTION_KEY: z.string().optional(),
  PROVIDER_ENCRYPTION_KEYS: z.string().optional(),
  OIDC_ISSUER: z.string().optional(),
  OIDC_CLIENT_ID: z.string().optional(),
  OIDC_CLIENT_SECRET: z.string().optional(),
  OIDC_REDIRECT_URI: z.string().default('http://localhost:3001/api/v1/auth/callback/oidc'),
  OIDC_LINK_REDIRECT_URI: z.string().optional(),
  OIDC_DISPLAY_NAME: z.string().default('Single sign-on'),
  OIDC_PROVIDERS: oidcProviderIdsSchema,
  FRONTEND_URL: z.string().optional(),
  CORS_ORIGINS: z
    .string()
    .optional()
    .transform((val) => val?.split(',').map((origin) => origin.trim()) || []),
  TRUSTED_PROXY_IPS: z
    .string()
    .optional()
    .transform((val) =>
      (val ?? '')
        .split(',')
        .map((ip) => ip.trim())
        .filter(Boolean)
    ),
  TRUSTED_CLIENT_IP_HEADER: z
    .string()
    .optional()
    .transform((val) => val?.trim().toLowerCase() || undefined)
    .refine((val) => val === undefined || /^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(val), {
      message: 'TRUSTED_CLIENT_IP_HEADER must be a header name, e.g. CF-Connecting-IP',
    }),
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
  ALLOW_FAKE_STORAGE: z
    .string()
    .optional()
    .transform((val) => val === '1' || val === 'true'),
  BLOCK_PRIVATE_PROVIDER_ENDPOINTS: z.string().optional().transform(parseBlockPrivateEndpoints),
  PRIVATE_PROVIDER_ENDPOINTS: z.string().optional(),
  ADMIN_EMAILS: z
    .string()
    .optional()
    .transform((val) =>
      (val ?? '')
        .split(',')
        .map((email) => email.trim().toLowerCase())
        .filter(Boolean)
    ),
  DISABLE_RATE_LIMIT: z
    .string()
    .optional()
    .transform((val) => val === '1' || val === 'true'),
  RATE_LIMIT_STORE_URL: z
    .string()
    .optional()
    .transform((val) => val?.trim() || undefined)
    .refine((val) => val === undefined || isLimitStoreUrl(val), {
      message:
        'RATE_LIMIT_STORE_URL must be a redis://, rediss://, valkey:// or valkeys:// URL with a host; percent-encode special characters in the password',
    }),
  RATE_LIMIT_STORE_PREFIX: z
    .string()
    .optional()
    .transform((val) => val?.trim() || 'vroom:')
    .refine(isLimitStorePrefix, {
      message:
        'RATE_LIMIT_STORE_PREFIX must be 1-64 letters, digits, colons, dots, dashes or underscores',
    }),
  DEMO_MODE: z
    .string()
    .optional()
    .transform((val) => val === '1' || val === 'true'),
  VAPID_PUBLIC_KEY: z.string().optional(),
  VAPID_PRIVATE_KEY: z.string().optional(),
  VAPID_SUBJECT: z.string().optional(),
  REMINDER_SCHEDULER_INTERVAL_MINUTES: z.string().optional().transform(parseSchedulerInterval),
  BACKUP_MAX_PHOTO_MB: z.string().optional().transform(parseBackupPhotoBudgetMb),
  REMINDER_SCHEDULER_START_HOUR: z.string().optional().transform(parseSchedulerStartHour),
  SHAREE_PHOTO_CAP_MB: z.string().optional().transform(parseShareePhotoCap),
  SHARE_INVITES_PER_HOUR: z.string().optional().transform(parseShareInvitesPerHour),
  SHARE_OPEN_INVITES_PER_VEHICLE: z.string().optional().transform(parseShareOpenInvitesPerVehicle),
  COMMUNITY_STATS: z.enum(['off', 'local']).default('local'),
  LOCAL_OCR: z.enum(['on', 'off']).default('on'),
  SERVER_AI: z.enum(['on', 'off']).default('on'),
  COMMUNITY_STATS_MIN_GROUP: z
    .string()
    .default(String(COMMUNITY_STATS_MIN_GROUP_DEFAULT))
    .transform((val) => {
      const minGroup = Number(val);
      if (!Number.isInteger(minGroup) || minGroup < COMMUNITY_STATS_MIN_GROUP_FLOOR)
        throw new Error(
          `COMMUNITY_STATS_MIN_GROUP must be a whole number of at least ${COMMUNITY_STATS_MIN_GROUP_FLOOR}`
        );
      return minGroup;
    }),
  SIGNUP_MODE: z.preprocess(
    (val) => (typeof val === 'string' && val.trim() === '' ? undefined : val),
    z.enum(['open', 'approval', 'invite', 'closed']).optional()
  ),
  SIGNUP_ALLOWED_DOMAINS: z
    .string()
    .optional()
    .transform((val) => (val?.trim() ? val : undefined)),
});

const parseEnv = () => {
  try {
    return envSchema.parse(process.env);
  } catch (error) {
    if (error instanceof z.ZodError) {
      console.error('❌ Environment validation failed:');
      for (const err of error.issues) {
        console.error(`  - ${err.path.join('.')}: ${err.message}`);
      }
      process.exit(1);
    }
    throw error;
  }
};

export function linkRedirectFrom(loginRedirectUri: string, provider: string): string {
  const base = loginRedirectUri.split(/[?#]/)[0].replace(/\/+$/, '');
  const loginSuffix = `/callback/${provider}`;
  if (base.endsWith(loginSuffix)) {
    return `${base.slice(0, -loginSuffix.length)}/callback/link/${provider}`;
  }
  const origin = /^https?:\/\/[^/]+/i.exec(base)?.[0];
  return origin ? `${origin}/api/v1/auth/callback/link/${provider}` : '';
}

const env = parseEnv();

export interface OAuthApp {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  linkRedirectUri: string;
  settings: string;
}

const oauthApps: Record<string, OAuthApp> = {};

export interface OidcProviderSettings {
  id: string;
  prefix: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  linkRedirectUri: string;
  displayName: string;
}

export function oidcProviderSettings(
  ids: readonly string[] = env.OIDC_PROVIDERS
): OidcProviderSettings[] {
  return ids.map((id) => {
    const prefix = oidcEnvPrefix(id);
    const read = (name: string) => process.env[`${prefix}_${name}`] || '';
    const redirectUri = read('REDIRECT_URI') || `http://localhost:3001/api/v1/auth/callback/${id}`;
    return {
      id,
      prefix,
      issuer: read('ISSUER'),
      clientId: read('CLIENT_ID'),
      clientSecret: read('CLIENT_SECRET'),
      redirectUri,
      linkRedirectUri: read('LINK_REDIRECT_URI') || linkRedirectFrom(redirectUri, id),
      displayName: read('DISPLAY_NAME') || id,
    };
  });
}

export function oauthApp(prefix: string, providerId: string): OAuthApp {
  const read = (name: string) => process.env[`${prefix}_${name}`] || '';
  const redirectUri =
    read('REDIRECT_URI') || `http://localhost:3001/api/v1/auth/callback/${providerId}`;
  oauthApps[`${prefix}|${providerId}`] ??= {
    clientId: read('CLIENT_ID'),
    clientSecret: read('CLIENT_SECRET'),
    redirectUri,
    linkRedirectUri: read('LINK_REDIRECT_URI') || linkRedirectFrom(redirectUri, providerId),
    settings: `${prefix}_CLIENT_ID/SECRET`,
  };
  return oauthApps[`${prefix}|${providerId}`] as OAuthApp;
}

const getDefaultFrontendUrl = (environment: Environment): string => {
  if (environment === 'production') return 'https://your-domain.com';
  if (environment === 'test') return 'http://localhost:3000';
  return 'http://localhost:5173';
};

const getDefaultCorsOrigins = (environment: Environment): string[] => {
  if (environment === 'production') return ['https://your-domain.com'];
  if (environment === 'test') return ['http://localhost:3000'];
  return [
    'http://localhost:5173',
    'http://localhost:4173',
    'http://localhost:3000',
    'http://localhost:3001',
  ];
};

function isPresent(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== '';
}

export function privateListLockedBy(
  vars: Record<string, string | undefined>
): 'BLOCK_PRIVATE_PROVIDER_ENDPOINTS' | 'PRIVATE_PROVIDER_ENDPOINTS' | null {
  if (isPresent(vars.BLOCK_PRIVATE_PROVIDER_ENDPOINTS)) return 'BLOCK_PRIVATE_PROVIDER_ENDPOINTS';
  if (isPresent(vars.PRIVATE_PROVIDER_ENDPOINTS)) return 'PRIVATE_PROVIDER_ENDPOINTS';
  return null;
}

export const CONFIG = {
  env: env.NODE_ENV as Environment,
  version: packageJson.version,
  allowFakeStorageProvider:
    env.ALLOW_FAKE_STORAGE && (env.NODE_ENV as Environment) !== 'production',
  privateProviderEndpoints: {
    block: env.BLOCK_PRIVATE_PROVIDER_ENDPOINTS,
    allow: env.PRIVATE_PROVIDER_ENDPOINTS ?? '',
    lockedBy: privateListLockedBy(process.env),
  },
  adminEmails: env.ADMIN_EMAILS,
  disableRateLimit: env.DISABLE_RATE_LIMIT && (env.NODE_ENV as Environment) !== 'production',
  demo: {
    enabled: env.DEMO_MODE,
    locked: isPresent(process.env.DEMO_MODE),
    sessionDuration: 60 * 60 * 1000,
  },
  server: { port: env.PORT, host: env.HOST },
  encryption: {
    providerKey: env.PROVIDER_ENCRYPTION_KEY,
    providerKeys: env.PROVIDER_ENCRYPTION_KEYS,
  },
  database: {
    url: env.DATABASE_URL,
    appCheckpoints: env.WAL_CHECKPOINTS === 'on',
    cacheSize: 1_000_000,
    walCheckpointPages: 1000,
    checkpointIntervalDev: 5 * 60 * 1000,
    checkpointIntervalProd: 15 * 60 * 1000,
    queryTimeout: 30_000,
    poolSize: env.DATABASE_POOL_SIZE,
  },
  auth: {
    googleClientId: env.GOOGLE_CLIENT_ID,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET,
    googleLoginRedirectUri: env.GOOGLE_REDIRECT_URI,
    googleStorageRedirectUri:
      env.GOOGLE_PROVIDER_REDIRECT_URI ||
      env.GOOGLE_REDIRECT_URI.replace('/callback/google', '/callback/provider/google'),
    googleLinkRedirectUri:
      env.GOOGLE_LINK_REDIRECT_URI || linkRedirectFrom(env.GOOGLE_REDIRECT_URI, 'google'),
    oidc: {
      issuer: env.OIDC_ISSUER ?? '',
      clientId: env.OIDC_CLIENT_ID ?? '',
      clientSecret: env.OIDC_CLIENT_SECRET ?? '',
      redirectUri: env.OIDC_REDIRECT_URI,
      linkRedirectUri:
        env.OIDC_LINK_REDIRECT_URI || linkRedirectFrom(env.OIDC_REDIRECT_URI, 'oidc'),
      displayName: env.OIDC_DISPLAY_NAME,
    },
    cookieMaxAge: 30 * 24 * 60 * 60,
    sessionDuration: 30 * 24 * 60 * 60 * 1000,
    oauthStateExpiry: 10 * 60 * 1000,
  },
  frontend: { url: env.FRONTEND_URL || getDefaultFrontendUrl(env.NODE_ENV as Environment) },
  cors: {
    origins:
      env.CORS_ORIGINS.length > 0
        ? env.CORS_ORIGINS
        : getDefaultCorsOrigins(env.NODE_ENV as Environment),
  },
  logging: { level: env.LOG_LEVEL },
  // Only vapidPublicKey and vapidSubject may reach a response. The private key must never be exposed.
  push: {
    vapidPublicKey: env.VAPID_PUBLIC_KEY,
    vapidPrivateKey: env.VAPID_PRIVATE_KEY,
    vapidSubject: env.VAPID_SUBJECT,
    enabled: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY && env.VAPID_SUBJECT),
  },
  pagination: { defaultPageSize: 20, maxPageSize: 100, minPageSize: 1 },
  signup: {
    mode: env.SIGNUP_MODE,
    allowedDomains: env.SIGNUP_ALLOWED_DOMAINS,
    inviteTtlDays: 7,
    maxInviteTtlDays: 90,
  },
  localOcr: { enabled: env.LOCAL_OCR === 'on' },
  serverAi: { allowed: env.SERVER_AI === 'on' },
  communityStats: {
    mode: env.COMMUNITY_STATS,
    modeLocked: isPresent(process.env.COMMUNITY_STATS),
    minGroup: env.COMMUNITY_STATS_MIN_GROUP,
    refreshIntervalMs: 24 * 60 * 60 * 1000,
    releasePeriodMs: 30 * 24 * 60 * 60 * 1000,
    maxJitterMs: 60 * 60 * 1000,
    slowRunWarnMs: 30_000,
    collector: {
      urlMaxLength: 300,
      requestTimeoutMs: 20_000,
      registerTimeoutMs: 10 * 60 * 1000,
      maxResponseBytes: 4 * 1_048_576,
      uploadIntervalMs: 7 * 24 * 60 * 60 * 1000,
      uploadJitterMs: 24 * 60 * 60 * 1000,
      retryAfterMs: 6 * 60 * 60 * 1000,
      maxBackoffMs: 3 * 24 * 60 * 60 * 1000,
      statsIntervalMs: 24 * 60 * 60 * 1000,
      checkIntervalMs: 60 * 60 * 1000,
      firstCheckDelayMs: 5 * 60 * 1000,
    },
  },
  shareePhotoCapBytes: env.SHAREE_PHOTO_CAP_MB * 1_048_576,
  sharing: {
    invitesPerHour: env.SHARE_INVITES_PER_HOUR,
    openInvitesPerVehicle: env.SHARE_OPEN_INVITES_PER_VEHICLE,
  },
  reminderScheduler: {
    enabled: env.REMINDER_SCHEDULER_INTERVAL_MINUTES > 0 && env.NODE_ENV !== 'test',
    intervalMs: env.REMINDER_SCHEDULER_INTERVAL_MINUTES * 60_000,
    startHour: env.REMINDER_SCHEDULER_START_HOUR,
    firstRunDelayMs: 60_000,
  },
  syncWorker: {
    enabled: env.NODE_ENV !== 'test',
    pollIntervalMs: 30_000,
    batchSize: 10,
  },
  rateLimit: {
    cleanupInterval: 60_000,
    storeUrl: env.RATE_LIMIT_STORE_URL,
    storePrefix: env.RATE_LIMIT_STORE_PREFIX,
    storeTimeoutMs: 500,
    trustedProxyIps: env.TRUSTED_PROXY_IPS,
    trustedClientIpHeader: env.TRUSTED_CLIENT_IP_HEADER,
    maxTrackedKeys: 100_000,
    global: { windowMs: 15 * 60 * 1000, limit: 1000, message: 'Too many requests' },
    auth: { windowMs: 15 * 60 * 1000, limit: 30 },
    calendar: { windowMs: 15 * 60 * 1000, limit: 120, message: 'Too many calendar requests' },
    sync: { windowMs: 15 * 60 * 1000, limit: 50, message: 'Too many sync requests' },
    backup: { windowMs: 5 * 60 * 1000, limit: 20, message: 'Too many backup requests' },
    restore: { windowMs: 10 * 60 * 1000, limit: 10, message: 'Too many restore requests' },
    trigger: { windowMs: 15 * 60 * 1000, limit: 10, message: 'Too many trigger requests' },
    receiptScan: { windowMs: 15 * 60 * 1000, limit: 30, message: 'Too many receipt scans' },
    receiptDrafts: {
      windowMs: 15 * 60 * 1000,
      limit: 10,
      message: 'Too many receipt imports from photos',
    },
    assistant: { windowMs: 15 * 60 * 1000, limit: 60, message: 'Too many assistant messages' },
    expenseImport: { windowMs: 15 * 60 * 1000, limit: 20, message: 'Too many imports' },
    importPreview: { windowMs: 15 * 60 * 1000, limit: 300, message: 'Too many import previews' },
    photoUpload: { windowMs: 15 * 60 * 1000, limit: 120, message: 'Too many photo uploads' },
    providerTest: { windowMs: 15 * 60 * 1000, limit: 30, message: 'Too many provider tests' },
    placeLookup: { windowMs: 15 * 60 * 1000, limit: 120, message: 'Too many place lookups' },
    receiptScansAtOnce: 2,
    heavyJobsAtOnce: 2,
    importPreviewsAtOnce: 4,
  },
  backup: {
    maxFileSize: 50 * 1024 * 1024,
    maxUncompressedSize: 200 * 1024 * 1024,
    // Measured from the real compressed size: the ZIP directory's declared size is attacker-controlled.
    maxCompressionRatio: 1000,
    currentVersion: '4.0.0',
    maxPhotoBytes: env.BACKUP_MAX_PHOTO_MB * 1024 * 1024,
    maxUploadSize: 50 * 1024 * 1024 + env.BACKUP_MAX_PHOTO_MB * 1024 * 1024,
    supportedModes: ['preview', 'replace', 'merge'] as const,
    defaultRetentionCount: 10,
    maxRetentionCount: 50,
    minRetentionCount: 1,
  },
  validation: {
    vehicle: {
      makeMaxLength: 50,
      modelMaxLength: 50,
      nicknameMaxLength: 50,
      licensePlateMaxLength: 20,
      minYear: SHARED_LIMITS.vehicle.minYear,
      maxYearsAhead: SHARED_LIMITS.vehicle.maxYearsAhead,
      vinMinLength: SHARED_LIMITS.vehicle.vinMinLength,
      vinMaxLength: SHARED_LIMITS.vehicle.vinMaxLength,
      maxOdometerReading: 10_000_000,
      maxPurchasePrice: 10_000_000,
      archiveNoteMaxLength: 500,
    },
    expense: {
      descriptionMaxLength: 500,
      locationMaxLength: 200,
      maxAmount: SHARED_LIMITS.expense.maxAmount,
      maxVolume: 1_000,
      maxTags: 10,
      tagMaxLength: 50,
      fuelTypeMaxLength: 50,
      maxImportRows: 5000,
    },
    insurance: {
      companyMaxLength: 100,
      policyNumberMaxLength: 50,
      maxTermMonths: 24,
      maxTerms: 50,
      notesMaxLength: 2000,
      coverageDescriptionMaxLength: 500,
      agentNameMaxLength: 100,
      agentPhoneMaxLength: 30,
      agentEmailMaxLength: 100,
      premiumFrequencyMaxLength: 50,
      maxDeductible: 1_000_000,
      maxCoverageLimit: 100_000_000,
      maxClaimPayout: 10_000_000,
    },
    financing: {
      providerMaxLength: 100,
      maxOriginalAmount: 10_000_000,
      maxResidualValue: 10_000_000,
      maxExcessMileageFee: 1_000,
      maxApr: 50,
      maxTermMonths: 600,
      minDayOfMonth: 1,
      maxDayOfMonth: 31,
      minDayOfWeek: 0,
      maxDayOfWeek: 6,
    },
    reminder: {
      nameMaxLength: 100,
      descriptionMaxLength: 500,
      maxExpenseAmount: 1_000_000,
      maxCatchUpOccurrences: 12,
      maxTags: 10,
      tagMaxLength: 50,
      maxIntervalMileage: 1_000_000,
      maxIntervalYears: 100,
      notificationsHistoryLimit: 100,
    },
    trip: { noteMaxLength: SHARED_LIMITS.trip.noteMaxLength },
    settings: { maxBackupRetention: 100, maxSyncInactivityMinutes: 30 },
    push: {
      maxConsecutiveFailures: 5,
      maxSubscriptionsPerUser: 20,
      sendTimeoutMs: 5000,
      maxConcurrentSends: 10,
    },
  },
} as const;

export const TABLE_SCHEMA_MAP: Record<string, Table> = {
  vehicles,
  expenses,
  financing: vehicleFinancing,
  insurance: insurancePolicies,
  insuranceTerms: insuranceTerms,
  insuranceTermVehicles: insuranceTermVehicles,
  insuranceClaims: insuranceClaims,
  insuranceCoverages: insuranceCoverages,
  insurancePolicyDrivers: insurancePolicyDrivers,
  insuranceTermDiscounts: insuranceTermDiscounts,
  photos: photos,
  odometer: odometerEntries,
  photoRefs: photoRefs,
  userPreferences: userPreferences,
  syncState: syncState,
  reminders: reminders,
  reminderVehicles: reminderVehicles,
  reminderNotifications: reminderNotifications,
  trips: trips,
  tripCheckins: tripCheckins,
  vehicleShares: vehicleShares,
  vehicleDrivers: vehicleDrivers,
};

export const TABLE_FILENAME_MAP: Record<string, string> = {
  vehicles: 'vehicles.csv',
  expenses: 'expenses.csv',
  financing: 'vehicle_financing.csv',
  insurance: 'insurance_policies.csv',
  insuranceTerms: 'insurance_terms.csv',
  insuranceTermVehicles: 'insurance_term_vehicles.csv',
  insuranceClaims: 'insurance_claims.csv',
  insuranceCoverages: 'insurance_coverages.csv',
  insurancePolicyDrivers: 'insurance_policy_drivers.csv',
  insuranceTermDiscounts: 'insurance_term_discounts.csv',
  photos: 'photos.csv',
  odometer: 'odometer_entries.csv',
  photoRefs: 'photo_refs.csv',
  userPreferences: 'user_preferences.csv',
  syncState: 'sync_state.csv',
  reminders: 'reminders.csv',
  reminderVehicles: 'reminder_vehicles.csv',
  reminderNotifications: 'reminder_notifications.csv',
  trips: 'trips.csv',
  tripCheckins: 'trip_checkins.csv',
  vehicleShares: 'vehicle_shares.csv',
  vehicleDrivers: 'vehicle_drivers.csv',
};

export function getBackupTableKeys(): string[] {
  return Object.keys(TABLE_SCHEMA_MAP);
}

export const OPTIONAL_BACKUP_FILES = new Set([
  'insurance_terms.csv',
  'insurance_term_vehicles.csv',
  'insurance_claims.csv',
  'insurance_coverages.csv',
  'insurance_policy_drivers.csv',
  'insurance_term_discounts.csv',
  'photos.csv',
  'odometer_entries.csv',
  'photo_refs.csv',
  'user_preferences.csv',
  'sync_state.csv',
  'reminders.csv',
  'reminder_vehicles.csv',
  'reminder_notifications.csv',
  'trips.csv',
  'trip_checkins.csv',
  'vehicle_shares.csv',
  'vehicle_drivers.csv',
]);

export function getRequiredBackupFiles(): string[] {
  return [
    'metadata.json',
    ...Object.values(TABLE_FILENAME_MAP).filter((f) => !OPTIONAL_BACKUP_FILES.has(f)),
  ];
}

const ENCRYPTION_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const ENCRYPTION_KEY_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const LEGACY_ENCRYPTION_KEY_ID = 'default';

export interface EncryptionKeyring {
  currentId: string;
  keys: Map<string, Buffer>;
}

function parseKeyEntry(entry: string): [string, Buffer] {
  const sep = entry.indexOf('=');
  const id = entry.slice(0, sep);
  const hex = entry.slice(sep + 1);
  if (sep < 1 || !ENCRYPTION_KEY_ID_PATTERN.test(id)) {
    throw new Error(
      'PROVIDER_ENCRYPTION_KEYS entries must look like id=hex, with an id of letters, digits, - or _'
    );
  }
  if (!ENCRYPTION_KEY_PATTERN.test(hex)) {
    throw new Error(
      `PROVIDER_ENCRYPTION_KEYS key "${id}" must be a 32-byte hex string (64 hex chars)`
    );
  }
  return [id, Buffer.from(hex, 'hex')];
}

export function parseEncryptionKeys(
  list: string | undefined,
  legacyKey: string | undefined
): EncryptionKeyring {
  const keys = new Map<string, Buffer>();
  for (const entry of (list ?? '').split(',').map((part) => part.trim())) {
    if (entry === '') continue;
    const [id, key] = parseKeyEntry(entry);
    if (keys.has(id)) {
      throw new Error(`PROVIDER_ENCRYPTION_KEYS lists the key id "${id}" twice`);
    }
    keys.set(id, key);
  }
  if (legacyKey && !keys.has(LEGACY_ENCRYPTION_KEY_ID)) {
    if (!ENCRYPTION_KEY_PATTERN.test(legacyKey)) {
      throw new Error('PROVIDER_ENCRYPTION_KEY must be a 32-byte hex string (64 hex chars)');
    }
    keys.set(LEGACY_ENCRYPTION_KEY_ID, Buffer.from(legacyKey, 'hex'));
  }
  const currentId = keys.keys().next().value;
  if (currentId === undefined) {
    throw new Error('PROVIDER_ENCRYPTION_KEY environment variable is not set');
  }
  return { currentId, keys };
}

function encryptionKeyListError(): string | null {
  const { providerKeys } = CONFIG.encryption;
  if (!providerKeys) return null;
  try {
    parseEncryptionKeys(providerKeys, undefined);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export const validateProductionConfig = () => {
  if (CONFIG.env === 'production') {
    requireProductionConfig();
  } else {
    warnAboutEncryptionKey();
  }
};

function requireProductionConfig(): void {
  const { providerKey, providerKeys } = CONFIG.encryption;
  const requiredFields = [{ field: 'PROVIDER_ENCRYPTION_KEY', value: providerKey || providerKeys }];

  const missing = requiredFields.filter(({ value }) => !value);

  if (missing.length > 0) {
    console.error('❌ Missing required production configuration:');
    for (const { field } of missing) {
      console.error(`  - ${field}`);
    }
    process.exit(1);
  }

  const keyListError = encryptionKeyListError();
  if (keyListError) {
    console.error(`❌ ${keyListError}`);
    process.exit(1);
  }

  if (providerKey && !ENCRYPTION_KEY_PATTERN.test(providerKey)) {
    console.error('❌ PROVIDER_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)');
    process.exit(1);
  }
}

function warnAboutEncryptionKey(): void {
  const { providerKey, providerKeys } = CONFIG.encryption;
  const keyListError = encryptionKeyListError();
  if (keyListError) {
    console.warn(`⚠️  ${keyListError}. Provider encryption will fail until it is fixed.`);
  } else if (!providerKey && !providerKeys) {
    console.warn(
      '⚠️  PROVIDER_ENCRYPTION_KEY is not set. Provider encryption will fail until configured.'
    );
  } else if (providerKey && !ENCRYPTION_KEY_PATTERN.test(providerKey)) {
    console.warn(
      '⚠️  PROVIDER_ENCRYPTION_KEY is not a 64-character hex string. Provider encryption will fail until it is. Generate one with: openssl rand -hex 32'
    );
  }
}

validateProductionConfig();
