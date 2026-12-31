import { appContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { Photo, PhotoRef, UserProvider } from '../../db/schema';
import {
  NotFoundError,
  PayloadTooLargeError,
  UnprocessableEntityError,
  ValidationError,
} from '../../errors';
import { logger } from '../../utils/logger';
import type { PaginatedResult } from '../../utils/pagination';
import {
  getStorageProviderRegistry,
  type PreloadedStorage,
  type StorageProviderRegistry,
} from '../providers/domains/storage/registry';
import {
  capabilitiesOf,
  ENTITY_TO_CATEGORY,
  isImageMimeType,
  type PhotoCategory,
  type StorageProvider,
  type StorageRef,
} from '../providers/domains/storage/storage-provider';
import { providerForRef } from './hand-over-source';
import { ALLOWED_MIME_TYPES, validateEntityOwnership } from './helpers';
import type { PhotoServing } from './photo-ref-repository';

export { ALLOWED_MIME_TYPES };

export const MAX_FILE_SIZE = 10_485_760;

async function removeFailedUpload(
  provider: StorageProvider,
  providerId: string,
  storageRef: StorageRef,
  photoId: string | undefined
): Promise<void> {
  if (photoId) {
    try {
      await repos().photos.delete(photoId);
    } catch (cleanupError) {
      logger.warn('Failed to remove photo row after a DB write error', {
        photoId,
        error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
      });
    }
  }
  try {
    await provider.delete({ providerType: provider.type, externalId: storageRef.externalId });
  } catch (cleanupError) {
    logger.warn('Failed to clean up orphaned upload after a DB write error', {
      providerId,
      storageRef: storageRef.externalId,
      error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    });
  }
}

async function persistUploadedPhotoOrCleanup(
  provider: StorageProvider,
  providerId: string,
  storageRef: StorageRef,
  meta: {
    userId: string;
    createdBy: string | null;
    entityType: string;
    entityId: string;
    fileName: string;
    mimeType: string;
    fileSize: number;
  }
): Promise<Photo> {
  let photoId: string | undefined;
  try {
    const photo = await repos().photos.create({
      ...meta,
      isCover: false,
      sortOrder: 0,
    });
    photoId = photo.id;

    await repos().photoRefs.createOnOwnedCar(meta, {
      photoId: photo.id,
      providerId,
      storageRef: storageRef.externalId,
      externalUrl: storageRef.externalUrl ?? null,
      status: 'active',
      syncedAt: new Date(),
    });

    return photo;
  } catch (error) {
    await removeFailedUpload(provider, providerId, storageRef, photoId);
    throw error;
  }
}

async function ownerDefaultProvider(
  ownerId: string,
  uploaderId: string,
  category: PhotoCategory
): ReturnType<StorageProviderRegistry['getDefaultProvider']> {
  try {
    return await getStorageProviderRegistry().getDefaultProvider(ownerId, category);
  } catch (error) {
    const missingProvider = error instanceof ValidationError || error instanceof NotFoundError;
    if (ownerId === uploaderId || !missingProvider) throw error;
    throw new ValidationError(
      "This vehicle's owner doesn't have an active photo storage provider, so photos can't be added to it yet. Ask the owner to connect one in Settings."
    );
  }
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

async function assertUnderShareeCap(ownerId: string, uploaderId: string, size: number) {
  const cap = CONFIG.shareePhotoCapBytes;
  if (cap === 0) {
    throw new PayloadTooLargeError(
      "People a car is shared with can't add photos to its owner's storage on this server."
    );
  }
  const used = (await repos().photos.bytesAddedBy(ownerId, [uploaderId])).get(uploaderId) ?? 0;
  if (used + size > cap) {
    throw new PayloadTooLargeError(
      `You've used ${formatBytes(used)} of the ${formatBytes(cap)} you can add to this owner's photo storage. Remove some of your photos or ask the owner for help.`
    );
  }
}

const memberUploads = new Map<string, Promise<unknown>>();

async function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const run = (memberUploads.get(key) ?? Promise.resolve()).then(work, work);
  const settled = run.catch(() => undefined);
  memberUploads.set(key, settled);
  try {
    return await run;
  } finally {
    if (memberUploads.get(key) === settled) memberUploads.delete(key);
  }
}

export async function uploadPhotoForEntity(
  entityType: string,
  entityId: string,
  userId: string,
  file: File
): Promise<Photo> {
  const ownerId = await validateEntityOwnership(entityType, entityId, userId);

  if (!ALLOWED_MIME_TYPES.includes(file.type)) {
    throw new ValidationError('Only JPEG, PNG, WebP images and PDF files are allowed');
  }
  if (file.size > MAX_FILE_SIZE) {
    throw new PayloadTooLargeError('Photo must be under 10MB');
  }

  if (ownerId === userId) return storePhoto(entityType, entityId, userId, ownerId, file);
  return oneAtATime(`${ownerId}:${userId}`, async () => {
    await assertUnderShareeCap(ownerId, userId, file.size);
    return storePhoto(entityType, entityId, userId, ownerId, file);
  });
}

async function storePhoto(
  entityType: string,
  entityId: string,
  userId: string,
  ownerId: string,
  file: File
): Promise<Photo> {
  const category = ENTITY_TO_CATEGORY[entityType];
  if (!category) {
    throw new ValidationError(`No photo category mapping for entity type: ${entityType}`);
  }

  const { provider, providerId, folderPath } = await ownerDefaultProvider(
    ownerId,
    userId,
    category
  );

  // Google Photos stores images only; fail here rather than with a vendor error mid-upload.
  if (!capabilitiesOf(provider).arbitraryFiles && !isImageMimeType(file.type)) {
    throw new ValidationError(
      `${provider.type} stores images only — choose a Google Drive or S3 provider for PDF documents.`
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const storageRef = await provider.upload({
    fileName: file.name,
    buffer,
    mimeType: file.type,
    entityType,
    entityId,
    pathHint: folderPath,
  });

  const photo = await persistUploadedPhotoOrCleanup(provider, providerId, storageRef, {
    userId: ownerId,
    createdBy: ownerId === userId ? null : userId,
    entityType,
    entityId,
    fileName: file.name,
    mimeType: file.type,
    fileSize: file.size,
  });

  await addPendingBackupRefs(photo, category);

  const existingPhotos = await repos().photos.findByEntity(entityType, entityId);
  if (existingPhotos.length === 1) {
    return await repos().photos.setCoverPhoto(entityType, entityId, photo.id);
  }

  return photo;
}

export async function listPhotosForEntity(
  entityType: string,
  entityId: string,
  userId: string,
  pagination: { limit: number; offset: number },
  checkedOwnerId?: string
): Promise<PaginatedResult<Photo>> {
  const ownerId = checkedOwnerId ?? (await validateEntityOwnership(entityType, entityId, userId));
  return repos().photos.findByEntityPaginated(
    entityType,
    entityId,
    [...new Set([ownerId, userId])],
    pagination.limit,
    pagination.offset
  );
}

type ServedPhoto = Pick<Photo, 'id' | 'userId' | 'entityType'>;

async function requireEntityPhoto(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<Photo> {
  const ownerId = await validateEntityOwnership(entityType, entityId, userId);

  const photo = await repos().photos.findById(photoId);
  if (
    !photo ||
    photo.entityType !== entityType ||
    photo.entityId !== entityId ||
    (photo.userId !== ownerId && photo.userId !== userId)
  ) {
    throw new NotFoundError('Photo');
  }
  return photo;
}

function photoETag(photo: Pick<Photo, 'id' | 'fileSize'>): string {
  return `"${photo.id}-${photo.fileSize}"`;
}

export function ifNoneMatchSatisfies(header: string | undefined | null, etag: string): boolean {
  if (!header) return false;

  const strip = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag);
  const target = strip(etag);

  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === '*' || strip(candidate) === target);
}

interface PhotoServeMetadata {
  etag: string;
  mimeType: string;
}

type BackedUpPhoto = Pick<Photo, 'id' | 'userId' | 'entityType' | 'entityId' | 'mimeType'>;

export async function addPendingBackupRefs(photo: BackedUpPhoto, category: PhotoCategory) {
  const backups = await getStorageProviderRegistry().getBackupProviders(photo.userId, category);
  for (const backup of backups) {
    if (!capabilitiesOf(backup.provider).arbitraryFiles && !isImageMimeType(photo.mimeType)) {
      continue;
    }
    const ref = { photoId: photo.id, providerId: backup.providerId, storageRef: '' };
    const queued = await repos().photoRefs.createIfCarOwned(photo, { ...ref, status: 'pending' });
    if (!queued) return;
  }
}

export async function storeRestoredPhoto(photo: Photo, buffer: Buffer): Promise<void> {
  if (!ALLOWED_MIME_TYPES.includes(photo.mimeType)) {
    throw new UnprocessableEntityError(`Photo type ${photo.mimeType} is not allowed`);
  }
  if (buffer.length > MAX_FILE_SIZE) throw new PayloadTooLargeError('Photo must be under 10MB');
  const category = ENTITY_TO_CATEGORY[photo.entityType];
  if (!category) {
    throw new ValidationError(`No photo category mapping for entity type: ${photo.entityType}`);
  }
  const { provider, providerId, folderPath } =
    await getStorageProviderRegistry().getDefaultProvider(photo.userId, category);
  if (!capabilitiesOf(provider).arbitraryFiles && !isImageMimeType(photo.mimeType)) {
    throw new ValidationError(`${provider.type} stores images only`);
  }
  const storageRef = await provider.upload({
    fileName: photo.fileName,
    buffer,
    mimeType: photo.mimeType,
    entityType: photo.entityType,
    entityId: photo.entityId,
    pathHint: folderPath,
  });
  try {
    await repos().photoRefs.create({
      photoId: photo.id,
      providerId,
      storageRef: storageRef.externalId,
      externalUrl: storageRef.externalUrl ?? null,
      status: 'active',
      syncedAt: new Date(),
    });
  } catch (error) {
    await removeFailedUpload(provider, providerId, storageRef, undefined);
    throw error;
  }
  await addPendingBackupRefs(photo, category);
}

export async function getPhotoServeMetadataForEntity(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<PhotoServeMetadata> {
  const photo = await requireEntityPhoto(entityType, entityId, photoId, userId);
  return { etag: photoETag(photo), mimeType: photo.mimeType };
}

export async function getPhotoThumbnailForEntity(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<{ buffer: Buffer; mimeType: string }> {
  const ownerId = await validateEntityOwnership(entityType, entityId, userId);

  const found = await repos().photoRefs.findServablePhoto(photoId, {
    entityType,
    entityId,
    userIds: [...new Set([ownerId, userId])],
  });
  if (!found) throw new NotFoundError('Photo');
  return { buffer: await readServedPhotoBytes(found), mimeType: found.photo.mimeType };
}

export async function readPhotoBytes(
  photo: Pick<Photo, 'id' | 'userId' | 'entityType'>
): Promise<Buffer> {
  const serving = await repos().photoRefs.findServing(photo.id, photo.userId);
  return readServedPhotoBytes({ photo, serving });
}

function servingProviders(serving: PhotoServing): UserProvider[] {
  return serving.refs.flatMap(({ provider }) => (provider ? [provider] : []));
}

async function defaultProviderId(
  photo: ServedPhoto,
  preloaded: PreloadedStorage
): Promise<string | null> {
  const category = ENTITY_TO_CATEGORY[photo.entityType];
  if (!category) return null;
  try {
    const { providerId } = await getStorageProviderRegistry().getDefaultProvider(
      photo.userId,
      category,
      preloaded
    );
    return providerId;
  } catch (error) {
    if (error instanceof ValidationError || error instanceof NotFoundError) return null;
    throw error;
  }
}

async function readServedPhotoBytes({
  photo,
  serving,
}: {
  photo: ServedPhoto;
  serving: PhotoServing;
}): Promise<Buffer> {
  const preloaded = { storageConfig: serving.storageConfig, providers: servingProviders(serving) };
  const defaultId = await defaultProviderId(photo, preloaded);
  const current = await repos().photoRefs.findServing(photo.id, photo.userId);
  const ref =
    current.refs.find(({ ref }) => ref.providerId === defaultId)?.ref ??
    current.refs[0]?.ref ??
    null;

  if (!ref) {
    throw new UnprocessableEntityError(
      'Photo exists but no storage provider is configured to serve it. Please configure a storage provider in Settings.'
    );
  }

  const provider = await providerForRef(ref, photo.userId);
  return provider.download(
    { providerType: provider.type, externalId: ref.storageRef },
    { maxBytes: MAX_FILE_SIZE }
  );
}

export async function setCoverPhotoForEntity(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<Photo> {
  await requireEntityPhoto(entityType, entityId, photoId, userId);

  return repos().photos.setCoverPhoto(entityType, entityId, photoId);
}

export async function deletePhotoForEntity(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<void> {
  const photo = await requireEntityPhoto(entityType, entityId, photoId, userId);

  const refs = await appContext().asyncDb.transaction(async () => {
    const photoRefs = await repos().photoRefs.findAllByPhotos([photoId]);
    await repos().photos.deleteOwned(photo);
    if (photo.isCover) {
      const remaining = await repos().photos.findByEntity(entityType, entityId);
      if (remaining.length > 0) {
        await repos().photos.setCoverPhoto(entityType, entityId, remaining[0].id);
      }
    }
    return photoRefs;
  });
  await deleteStoredPhotoObjects(refs, photo.userId);
}

async function deletePhotoRowsAndObjects(photoIds: string[], userId: string): Promise<void> {
  if (photoIds.length === 0) return;

  const refs = await repos().photoRefs.findAllByPhotos(photoIds);
  for (const [providerId, providerRefs] of groupActiveRefsByProvider(refs)) {
    await deleteObjectsFromProvider(providerId, providerRefs, userId);
  }

  await repos().photoRefs.deleteByPhotos(photoIds);
}

function groupActiveRefsByProvider(refs: PhotoRef[]): Map<string, PhotoRef[]> {
  const byProvider = new Map<string, PhotoRef[]>();
  for (const ref of refs) {
    if (ref.status !== 'active') continue;
    const bucket = byProvider.get(ref.providerId) ?? [];
    bucket.push(ref);
    byProvider.set(ref.providerId, bucket);
  }
  return byProvider;
}

async function deleteObjectsFromProvider(
  providerId: string,
  refs: PhotoRef[],
  userId: string,
  loaded?: UserProvider[]
): Promise<PhotoRef[]> {
  let provider: StorageProvider;
  try {
    provider = await getStorageProviderRegistry().getProvider(providerId, userId, loaded);
  } catch (error) {
    logger.warn('Failed to get provider for photo delete', {
      providerId,
      error: error instanceof Error ? error.message : String(error),
    });
    return refs;
  }

  const failed: PhotoRef[] = [];
  for (const ref of refs) {
    try {
      await provider.delete({ providerType: provider.type, externalId: ref.storageRef });
    } catch (error) {
      failed.push(ref);
      logger.warn('Failed to delete photo from storage provider', {
        photoId: ref.photoId,
        providerId,
        storageRef: ref.storageRef,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return failed;
}

export async function countOrphanedPhotos(userId: string): Promise<number> {
  return (await repos().photos.findOrphanedByUser(userId)).length;
}

interface OrphanRemoval {
  removed: number;
  failed: number;
}

export async function removeOrphanedPhotos(userId: string): Promise<OrphanRemoval> {
  const orphanIds = (await repos().photos.findOrphanedByUser(userId)).map((p) => p.id);
  if (orphanIds.length === 0) return { removed: 0, failed: 0 };

  const refs = await repos().photoRefs.findAllByPhotos(orphanIds);
  const failedRefs: PhotoRef[] = [];
  for (const [providerId, providerRefs] of groupActiveRefsByProvider(refs)) {
    failedRefs.push(...(await deleteObjectsFromProvider(providerId, providerRefs, userId)));
  }
  const failedRefIds = new Set(failedRefs.map((ref) => ref.id));
  const keptPhotoIds = new Set(failedRefs.map((ref) => ref.photoId));
  const removedIds = orphanIds.filter((id) => !keptPhotoIds.has(id));

  await repos().photoRefs.deleteByIds(
    refs.filter((ref) => !failedRefIds.has(ref.id)).map((ref) => ref.id)
  );
  await repos().photos.deleteByIds(removedIds);
  return { removed: removedIds.length, failed: keptPhotoIds.size };
}

// Photos have no FK to their entity, so children must be deleted explicitly here.
export async function storedPhotoObjects(
  entityType: string,
  entityIds: string[]
): Promise<PhotoRef[]> {
  if (entityIds.length === 0) return [];
  const entityPhotos = await repos().photos.findByEntities(entityType, entityIds);
  if (entityPhotos.length === 0) return [];
  return repos().photoRefs.findAllByPhotos(entityPhotos.map((p) => p.id));
}

export async function deleteStoredPhotoObjects(
  refs: PhotoRef[],
  userId: string,
  providers?: UserProvider[]
): Promise<void> {
  await tryDeleteStoredPhotoObjects(refs, userId, providers);
}

export async function tryDeleteStoredPhotoObjects(
  refs: PhotoRef[],
  userId: string,
  providers?: UserProvider[]
): Promise<PhotoRef[]> {
  const failed: PhotoRef[] = [];
  for (const [providerId, providerRefs] of groupActiveRefsByProvider(refs)) {
    failed.push(...(await deleteObjectsFromProvider(providerId, providerRefs, userId, providers)));
  }
  return failed;
}

export interface PhotoOwners {
  entityType: string;
  entityIds: string[];
}

export async function deleteWithPhotos<T>(
  userId: string,
  owners: () => Promise<PhotoOwners[]>,
  deleteRows: () => Promise<T>
): Promise<T> {
  const refs: PhotoRef[] = [];
  const result = await appContext().asyncDb.transaction(async () => {
    for (const { entityType, entityIds } of await owners()) {
      refs.push(...(await storedPhotoObjects(entityType, entityIds)));
      if (entityIds.length > 0) await repos().photos.deleteByEntities(entityType, entityIds);
    }
    return deleteRows();
  });
  await deleteStoredPhotoObjects(refs, userId);
  return result;
}

export async function deleteVehicleWithPhotos<T>(
  vehicleId: string,
  userId: string,
  deleteRows: () => Promise<T>
): Promise<T> {
  const refs: PhotoRef[] = [];
  const result = await appContext().asyncDb.transaction(async () => {
    refs.push(...(await repos().photos.findRefsForVehicle(vehicleId)));
    await repos().photos.deleteForVehicle(vehicleId);
    return deleteRows();
  });
  await deleteStoredPhotoObjects(refs, userId);
  return result;
}

export async function deletePhotosForEntities(
  entityType: string,
  entityIds: string[],
  userId: string
): Promise<void> {
  if (entityIds.length === 0) return;

  const entityPhotos = await repos().photos.findByEntities(entityType, entityIds);
  if (entityPhotos.length === 0) return;

  await deletePhotoRowsAndObjects(
    entityPhotos.map((p) => p.id),
    userId
  );
  await repos().photos.deleteByEntities(entityType, entityIds);
}
