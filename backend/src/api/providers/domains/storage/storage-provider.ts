import { open } from 'node:fs/promises';
import { isSyncError, PayloadTooLargeError, SyncError, SyncErrorCode } from '../../../../errors';
import { PHOTO_CATEGORIES, type PhotoCategory } from '../../../../types';
import { OPERATION_TIMEOUTS } from '../../../../utils/timeout';

export type { PhotoCategory };

export interface StorageRef {
  providerType: string;
  externalId: string;
  externalUrl?: string;
}

export interface UploadParams {
  fileName: string;
  buffer: Buffer;
  mimeType: string;
  entityType: string;
  entityId: string;
  pathHint: string;
  rawPath?: string;
}

export interface FileUploadParams extends Omit<UploadParams, 'buffer'> {
  filePath: string;
  size: number;
}

export const UPLOAD_PART_BYTES = 8 * 1024 * 1024;

const SLOWEST_UPLOAD_BYTES_PER_MS = 100;

export function transferTimeoutMs(bodyBytes: number): number {
  return Math.max(OPERATION_TIMEOUTS.DOWNLOAD, 60_000 + bodyBytes / SLOWEST_UPLOAD_BYTES_PER_MS);
}

export async function* fileParts(
  filePath: string,
  size: number,
  partBytes = UPLOAD_PART_BYTES
): AsyncGenerator<{ offset: number; data: Buffer }> {
  const file = await open(filePath, 'r');
  try {
    for (let offset = 0; offset < size; offset += partBytes) {
      const length = Math.min(partBytes, size - offset);
      const data = Buffer.alloc(length);
      const { bytesRead } = await file.read(data, 0, length, offset);
      if (bytesRead !== length) throw new Error('The file changed while it was being uploaded');
      yield { offset, data };
    }
  } finally {
    await file.close();
  }
}

export class UploadHttpError extends Error {
  readonly response: { status: number; data?: unknown };

  constructor(step: string, status: number, data?: unknown) {
    super(`${step} failed with HTTP ${status}`);
    this.name = 'UploadHttpError';
    this.response = { status, data };
  }
}

export interface StorageFileInfo {
  key: string;
  name: string;
  size: number;
  createdTime: string;
  lastModified: string;
}

export interface StorageCapabilities {
  delete: boolean;
  list: boolean;
  arbitraryFiles: boolean;
}

export interface DownloadOptions {
  maxBytes?: number;
}

export function assertWithinSize(bytes: number, options: DownloadOptions | undefined): void {
  if (options?.maxBytes === undefined || bytes <= options.maxBytes) return;
  const limitMb = Math.round(options.maxBytes / 1024 / 1024);
  throw new PayloadTooLargeError(`The file is larger than the ${limitMb} MB limit`);
}

export async function readWithinSize(
  body: AsyncIterable<Uint8Array>,
  declaredBytes: number | undefined,
  options: DownloadOptions,
  stop: () => void
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    assertWithinSize(declaredBytes ?? 0, options);
    for await (const chunk of body) {
      total += chunk.length;
      assertWithinSize(total, options);
      chunks.push(Buffer.from(chunk));
    }
  } catch (error) {
    stop();
    throw error;
  }
  return Buffer.concat(chunks);
}

export function storedFileName(name: string): string {
  const flat = name.replace(/[\\/]/g, '_').replace(/\.{2,}/g, '_');
  return flat === '.' || flat === '' ? '_' : flat;
}

export interface StorageProvider {
  readonly type: string;
  readonly capabilities?: StorageCapabilities;

  upload(params: UploadParams): Promise<StorageRef>;
  uploadFile?(params: FileUploadParams): Promise<StorageRef>;
  download(ref: StorageRef, options?: DownloadOptions): Promise<Buffer>;
  delete(ref: StorageRef): Promise<void>;
  getExternalUrl(ref: StorageRef): Promise<string | null>;
  healthCheck(): Promise<boolean>;
  list(folderPath: string): Promise<StorageFileInfo[]>;
}

export const FULL_CRUD: StorageCapabilities = { delete: true, list: true, arbitraryFiles: true };

export function capabilitiesOf(provider: StorageProvider): StorageCapabilities {
  return provider.capabilities ?? FULL_CRUD;
}

export function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith('image/');
}

export const ENTITY_TO_CATEGORY: Record<string, PhotoCategory> = {
  vehicle: 'vehicle_photos',
  expense: 'expense_receipts',
  insurance_policy: 'insurance_docs',
  insurance_claim: 'insurance_docs',
  odometer_entry: 'odometer_readings',
};

export const CATEGORY_TO_ENTITY_TYPES: Record<PhotoCategory, string[]> = Object.fromEntries(
  PHOTO_CATEGORIES.map((category) => [
    category,
    Object.keys(ENTITY_TO_CATEGORY).filter(
      (entityType) => ENTITY_TO_CATEGORY[entityType] === category
    ),
  ])
) as Record<PhotoCategory, string[]>;

const AUTH_ERROR_NAMES = new Set([
  'InvalidAccessKeyId',
  'SignatureDoesNotMatch',
  'ExpiredToken',
  'InvalidToken',
]);

function statusOf(error: Record<string, unknown>): number | undefined {
  const response = error.response as { status?: unknown } | undefined;
  const metadata = error.$metadata as { httpStatusCode?: unknown } | undefined;
  const status = response?.status ?? metadata?.httpStatusCode ?? error.code;
  return typeof status === 'number' ? status : undefined;
}

const THROTTLE_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'quotaExceeded',
  'storageQuotaExceeded',
  'dailyLimitExceeded',
]);

function isThrottled(error: Record<string, unknown>, text: string): boolean {
  const data = (error.response as { data?: { error?: { errors?: { reason?: unknown }[] } } })?.data;
  const reasons = [
    ...((error.errors as { reason?: unknown }[] | undefined) ?? []),
    ...(data?.error?.errors ?? []),
  ].map((item) => String(item?.reason ?? ''));
  const googleShaped = Array.isArray(error.errors) || data?.error !== undefined;
  return (
    reasons.some((reason) => THROTTLE_REASONS.has(reason)) ||
    (googleShaped && /rate limit|quota/i.test(text))
  );
}

export function credentialFailureOf(error: unknown): SyncError | null {
  if (isSyncError(error)) {
    return error.code === SyncErrorCode.AUTH_INVALID ||
      error.code === SyncErrorCode.PERMISSION_DENIED
      ? error
      : null;
  }
  if (typeof error !== 'object' || error === null) return null;
  const record = error as Record<string, unknown>;
  const status = statusOf(record);
  const text = `${String(record.name ?? '')} ${String(record.message ?? '')}`;
  if (status === 401 || AUTH_ERROR_NAMES.has(String(record.name)) || /invalid_grant/.test(text)) {
    return new SyncError(SyncErrorCode.AUTH_INVALID, 'The provider rejected the saved credentials');
  }
  if (status === 403 && isThrottled(record, text)) return null;
  if (status === 403 || record.name === 'AccessDenied') {
    return new SyncError(SyncErrorCode.PERMISSION_DENIED, 'The provider refused access');
  }
  return null;
}

const BUSY_STATUSES = new Set([429, 500, 503]);
const BUSY_ERROR_NAMES = new Set(['SlowDown', 'ThrottlingException', 'TooManyRequestsException']);

export function isProviderBusy(error: unknown): boolean {
  if (isSyncError(error)) {
    const status = (error.details as { status?: unknown } | undefined)?.status;
    return (
      error.code === SyncErrorCode.QUOTA_EXCEEDED ||
      (typeof status === 'number' && BUSY_STATUSES.has(status))
    );
  }
  if (typeof error !== 'object' || error === null) return false;
  const record = error as Record<string, unknown>;
  const status = statusOf(record);
  const text = `${String(record.name ?? '')} ${String(record.message ?? '')}`;
  if (status !== undefined) {
    return BUSY_STATUSES.has(status) || (status === 403 && isThrottled(record, text));
  }
  return BUSY_ERROR_NAMES.has(String(record.name)) || /HTTP (429|500|503)\b/.test(text);
}

export function credentialCodeOf(error: unknown): 'auth' | 'permission' | null {
  const failure = credentialFailureOf(error);
  if (!failure) return null;
  return failure.code === SyncErrorCode.PERMISSION_DENIED ? 'permission' : 'auth';
}

const MISSING_OBJECT_NAMES = new Set(['NoSuchKey', 'NotFound']);

export function isMissingBucket(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'NoSuchBucket';
}

export function isMissingObject(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || isMissingBucket(error)) return false;
  const record = error as Record<string, unknown>;
  return MISSING_OBJECT_NAMES.has(String(record.name)) || statusOf(record) === 404;
}

export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderConfigError';
  }
}
