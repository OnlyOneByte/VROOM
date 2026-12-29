import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { appContext, repos } from '../../../../app-context';
import { countNum } from '../../../../db/dialect';
import type { Photo, PhotoRef } from '../../../../db/schema';
import { photoRefs, photos, userPreferences, userProviders } from '../../../../db/schema';
import { NotFoundError, UnprocessableEntityError, ValidationError } from '../../../../errors';
import { errorHandler } from '../../../../middleware';
import type { PhotoCategory, StorageConfig } from '../../../../types';
import { DEFAULT_STORAGE_CONFIG } from '../../../../types';
import { buildPaginatedResponse, type PaginatedResult } from '../../../../utils/pagination';
import {
  assertMaySeeExpense,
  requireVehicleAccess,
  seesFinancials,
  vehicleAccess,
} from '../../../../utils/vehicle-access';
import { withoutOwnerIds } from '../../../drivers/attribution';
import { getStorageProviderRegistry } from '../../../providers/domains/storage/registry';
import type { StorageProvider } from '../../../providers/domains/storage/storage-provider';
import { ENTITY_TO_CATEGORY } from '../../../providers/domains/storage/storage-provider';
import { handOverSourceOwner } from '../../hand-over-source';
import { photoThumbnailResponse } from '../../helpers';
import { MAX_FILE_SIZE } from '../../photo-service';

export const DEV_REFERENCE_SHA = '4d14af1e5d69084b69f47d7fa4789acdd9287f9b';

const db = () => appContext().asyncDb;

async function validateEntityOwnership(
  entityType: string,
  entityId: string,
  userId: string
): Promise<string> {
  switch (entityType) {
    case 'vehicle':
      return (await requireVehicleAccess(entityId, userId)).ownerId;
    case 'insurance_policy': {
      const policy = await repos().insurancePolicies.findById(entityId);
      if (!policy) throw new NotFoundError('Insurance policy');
      return policy.userId;
    }
    case 'insurance_claim': {
      const ownerId = await repos().insuranceClaims.findOwnerUserId(entityId);
      if (!ownerId) throw new NotFoundError('Insurance claim');
      return ownerId;
    }
    case 'expense': {
      const expense = await repos().expenses.findById(entityId);
      if (!expense) throw new NotFoundError('Expense');
      const access = await requireVehicleAccess(expense.vehicleId, userId);
      assertMaySeeExpense(seesFinancials(access), expense);
      return access.ownerId;
    }
    case 'odometer_entry': {
      const entry = await repos().odometer.findById(entityId);
      if (!entry) throw new NotFoundError('Odometer entry');
      return (await requireVehicleAccess(entry.vehicleId, userId)).ownerId;
    }
    default:
      throw new ValidationError(`Unknown entity type: ${entityType}`);
  }
}

async function findByEntityPaginated(
  entityType: string,
  entityId: string,
  userIds: string[],
  limit: number,
  offset: number
): Promise<PaginatedResult<Photo>> {
  const whereClause = and(
    eq(photos.entityType, entityType),
    eq(photos.entityId, entityId),
    inArray(photos.userId, userIds)
  );

  const [countResult, data] = await Promise.all([
    db().select({ count: countNum() }).from(photos).where(whereClause),
    db()
      .select()
      .from(photos)
      .where(whereClause)
      .orderBy(asc(photos.sortOrder), asc(photos.createdAt))
      .limit(limit)
      .offset(offset),
  ]);

  const totalCount = countResult[0]?.count ?? 0;
  return { data, totalCount };
}

export async function listPhotosForEntity(
  entityType: string,
  entityId: string,
  userId: string,
  pagination: { limit: number; offset: number },
  checkedOwnerId?: string
): Promise<PaginatedResult<Photo>> {
  const ownerId = checkedOwnerId ?? (await validateEntityOwnership(entityType, entityId, userId));
  return findByEntityPaginated(
    entityType,
    entityId,
    [...new Set([ownerId, userId])],
    pagination.limit,
    pagination.offset
  );
}

async function findPhotoById(photoId: string): Promise<Photo | null> {
  const result = await db().select().from(photos).where(eq(photos.id, photoId)).limit(1);
  return result[0] || null;
}

export async function requireEntityPhoto(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<Photo> {
  const ownerId = await validateEntityOwnership(entityType, entityId, userId);

  const photo = await findPhotoById(photoId);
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

function ifNoneMatchSatisfies(header: string | undefined | null, etag: string): boolean {
  if (!header) return false;

  const strip = (tag: string): string => (tag.startsWith('W/') ? tag.slice(2) : tag);
  const target = strip(etag);

  return header
    .split(',')
    .map((candidate) => candidate.trim())
    .some((candidate) => candidate === '*' || strip(candidate) === target);
}

async function loadStorageConfig(userId: string): Promise<StorageConfig> {
  const row = await db()
    .select({ storageConfig: userPreferences.storageConfig })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);

  const settings = row[0];
  if (!settings?.storageConfig) {
    return DEFAULT_STORAGE_CONFIG;
  }

  return {
    defaults: { ...DEFAULT_STORAGE_CONFIG.defaults, ...settings.storageConfig.defaults },
    providerCategories: settings.storageConfig.providerCategories ?? {},
  };
}

async function findOwnedProvider(providerId: string, userId: string) {
  const row = await db()
    .select()
    .from(userProviders)
    .where(and(eq(userProviders.id, providerId), eq(userProviders.userId, userId)))
    .limit(1);
  return row[0] ?? null;
}

async function getDefaultProviderId(userId: string, category: PhotoCategory): Promise<string> {
  const storageConfig = await loadStorageConfig(userId);

  const providerId = storageConfig.defaults[category];
  if (!providerId) {
    throw new ValidationError('No storage provider configured for this photo category');
  }

  const providerRow = await findOwnedProvider(providerId, userId);
  if (!providerRow) {
    throw new NotFoundError('Storage provider');
  }

  if (providerRow.status === 'disabled') {
    throw new ValidationError('Storage provider is turned off');
  }

  await getStorageProviderRegistry().createProviderInstance(providerRow);
  return providerId;
}

async function getProvider(providerId: string, userId: string): Promise<StorageProvider> {
  const providerRow = await findOwnedProvider(providerId, userId);
  if (!providerRow) {
    throw new NotFoundError('Storage provider');
  }
  return getStorageProviderRegistry().createProviderInstance(providerRow);
}

async function providerForRef(
  ref: Pick<PhotoRef, 'id' | 'providerId'>,
  photoUserId: string
): Promise<StorageProvider> {
  try {
    return await getProvider(ref.providerId, photoUserId);
  } catch (error) {
    if (!(error instanceof NotFoundError)) throw error;
    const owner = await handOverSourceOwner(ref.id, photoUserId);
    if (!owner) throw error;
    return getProvider(ref.providerId, owner);
  }
}

async function findActiveByPhotoAndProvider(
  photoId: string,
  providerId: string
): Promise<PhotoRef | null> {
  const result = await db()
    .select()
    .from(photoRefs)
    .where(
      and(
        eq(photoRefs.photoId, photoId),
        eq(photoRefs.providerId, providerId),
        eq(photoRefs.status, 'active')
      )
    )
    .limit(1);
  return result[0] ?? null;
}

async function findActiveByPhoto(photoId: string): Promise<PhotoRef | null> {
  const result = await db()
    .select()
    .from(photoRefs)
    .where(and(eq(photoRefs.photoId, photoId), eq(photoRefs.status, 'active')))
    .orderBy(sql`${photoRefs.syncedAt} DESC`)
    .limit(1);
  return result[0] ?? null;
}

export async function devReadPhotoBytes(
  photo: Pick<Photo, 'id' | 'userId' | 'entityType'>
): Promise<Buffer> {
  const photoId = photo.id;
  const category = ENTITY_TO_CATEGORY[photo.entityType];

  let ref = null;
  if (category) {
    try {
      const defaultProviderId = await getDefaultProviderId(photo.userId, category);
      ref = await findActiveByPhotoAndProvider(photoId, defaultProviderId);
    } catch (error) {
      if (!(error instanceof ValidationError) && !(error instanceof NotFoundError)) {
        throw error;
      }
    }
  }

  if (!ref) {
    ref = await findActiveByPhoto(photoId);
  }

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

async function getPhotoServeMetadataForEntity(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<{ etag: string; mimeType: string }> {
  const photo = await requireEntityPhoto(entityType, entityId, photoId, userId);
  return { etag: photoETag(photo), mimeType: photo.mimeType };
}

async function getPhotoThumbnailForEntity(
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<{ buffer: Buffer; mimeType: string }> {
  const photo = await requireEntityPhoto(entityType, entityId, photoId, userId);
  return { buffer: await devReadPhotoBytes(photo), mimeType: photo.mimeType };
}

async function thumbnail(
  ifNoneMatch: string | undefined,
  entityType: string,
  entityId: string,
  photoId: string,
  userId: string
): Promise<Response> {
  const { etag, mimeType: storedMimeType } = await getPhotoServeMetadataForEntity(
    entityType,
    entityId,
    photoId,
    userId
  );

  if (ifNoneMatchSatisfies(ifNoneMatch, etag)) {
    const headers = photoThumbnailResponse(Buffer.alloc(0), storedMimeType).headers;
    headers.set('ETag', etag);
    return new Response(null, { status: 304, headers });
  }

  const { buffer, mimeType } = await getPhotoThumbnailForEntity(
    entityType,
    entityId,
    photoId,
    userId
  );

  const response = photoThumbnailResponse(buffer, mimeType);
  response.headers.set('ETag', etag);
  return response;
}

async function listEntityPhotos(c: Context): Promise<Response> {
  const entityType = c.req.param('entityType');
  const entityId = c.req.param('entityId');
  if (!entityType || !entityId) throw new NotFoundError('Entity');

  const { limit, offset } = c.req.valid('query' as never) as { limit: number; offset: number };
  const user = c.get('user');
  const result = await listPhotosForEntity(entityType, entityId, user.id, { limit, offset });
  const rows = result.data.map((photo) => withoutOwnerIds(c, photo));
  return c.json(buildPaginatedResponse(rows, result.totalCount, limit, offset));
}

async function entityThumbnail(c: Context): Promise<Response> {
  const entityType = c.req.param('entityType');
  const entityId = c.req.param('entityId');
  const photoId = c.req.param('photoId');
  if (!entityType || !entityId || !photoId) throw new NotFoundError('Photo');
  return thumbnail(c.req.header('if-none-match'), entityType, entityId, photoId, c.get('user').id);
}

async function listVehiclePhotos(c: Context): Promise<Response> {
  const vehicleId = c.req.param('vehicleId');
  if (!vehicleId) throw new NotFoundError('Vehicle');

  const { limit, offset } = c.req.valid('query' as never) as { limit: number; offset: number };
  const user = c.get('user');
  const { ownerId } = await vehicleAccess(c, vehicleId);
  const result = await listPhotosForEntity(
    'vehicle',
    vehicleId,
    user.id,
    { limit, offset },
    ownerId
  );
  const rows = result.data.map((photo) => withoutOwnerIds(c, photo));
  return c.json(buildPaginatedResponse(rows, result.totalCount, limit, offset));
}

async function vehicleThumbnail(c: Context): Promise<Response> {
  const vehicleId = c.req.param('vehicleId');
  const photoId = c.req.param('photoId');
  if (!vehicleId || !photoId) throw new NotFoundError('Photo');
  return thumbnail(c.req.header('if-none-match'), 'vehicle', vehicleId, photoId, c.get('user').id);
}

const DEV_HANDLERS: Record<string, (c: Context) => Promise<Response>> = {
  'GET /api/v1/photos/:entityType/:entityId': listEntityPhotos,
  'GET /api/v1/photos/:entityType/:entityId/:photoId/thumbnail': entityThumbnail,
  'GET /api/v1/vehicles/:vehicleId/photos': listVehiclePhotos,
  'GET /api/v1/vehicles/:vehicleId/photos/:photoId/thumbnail': vehicleThumbnail,
};

export function referenceApp(live: Hono): Hono {
  const lastHandler = new Map<string, number>();
  live.routes.forEach((route, index) => {
    lastHandler.set(`${route.method} ${route.path}`, index);
  });
  const app = new Hono();
  app.onError(errorHandler);
  const replaced = new Set<string>();
  live.routes.forEach((route, index) => {
    const key = `${route.method} ${route.path}`;
    const dev = DEV_HANDLERS[key];
    if (dev && lastHandler.get(key) === index) {
      app.on(route.method, route.path, dev);
      replaced.add(key);
    } else {
      app.on(route.method, route.path, route.handler);
    }
  });
  const missing = Object.keys(DEV_HANDLERS).filter((key) => !replaced.has(key));
  if (missing.length > 0) throw new Error(`The live app does not serve ${missing.join(', ')}`);
  return app;
}
