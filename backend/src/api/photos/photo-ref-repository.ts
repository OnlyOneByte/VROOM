import { and, asc, eq, getTableColumns, inArray, notExists, sql } from 'drizzle-orm';
import { countNum, insertSelect, rawAll } from '../../db/dialect';
import type { AppDb } from '../../db/handle';
import { carChangedHands, writeUnderLocks } from '../../db/row-locks';
import {
  type NewPhotoRef,
  type Photo,
  type PhotoRef,
  photoRefs,
  photos,
  type UserProvider,
  userPreferences,
  userProviders,
  users,
} from '../../db/schema';
import type { StorageConfig } from '../../types';
import { chunk } from '../../utils/chunk';
import { photoCarGuard } from './photo-repository';

type PhotoOnCar = { entityType: string; entityId: string; userId: string };

export interface ServedRef {
  ref: PhotoRef;
  provider: UserProvider | null;
}

export interface PhotoServing {
  storageConfig: StorageConfig | null;
  refs: ServedRef[];
}

export interface ServableGate {
  entityType: string;
  entityId: string;
  userIds: string[];
}

const servingColumns = {
  storageConfig: userPreferences.storageConfig,
  ref: getTableColumns(photoRefs),
  provider: getTableColumns(userProviders),
};

const newestActiveFirst = [sql`${photoRefs.syncedAt} DESC`, asc(photoRefs.id)];

type ServingRow = {
  storageConfig: StorageConfig | null;
  ref: PhotoRef | null;
  provider: UserProvider | null;
};

function servingFrom(rows: readonly ServingRow[]): PhotoServing {
  const refs: ServedRef[] = [];
  for (const { ref, provider } of rows) if (ref) refs.push({ ref, provider });
  return { storageConfig: rows[0]?.storageConfig ?? null, refs };
}

type SyncCountRow = {
  kind: string;
  entity_type: string;
  status: string | null;
  n: number | string;
};

export interface ProviderSyncCounts {
  photoTotals: { entityType: string; count: number }[];
  refCounts: { entityType: string; status: string; count: number }[];
}

export interface UpdateStatusOptions {
  status: 'pending' | 'active' | 'failed';
  storageRef?: string;
  externalUrl?: string;
  errorMessage?: string;
  retryCount?: number;
  syncedAt?: Date;
}

export class PhotoRefRepository {
  constructor(private db: AppDb) {}

  async findServing(photoId: string, ownerId: string): Promise<PhotoServing> {
    const rows = await this.db
      .select(servingColumns)
      .from(users)
      .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
      .leftJoin(photoRefs, and(eq(photoRefs.photoId, photoId), eq(photoRefs.status, 'active')))
      .leftJoin(
        userProviders,
        and(eq(userProviders.id, photoRefs.providerId), eq(userProviders.userId, users.id))
      )
      .where(eq(users.id, ownerId))
      .orderBy(...newestActiveFirst);
    return servingFrom(rows);
  }

  async findServablePhoto(
    photoId: string,
    gate: ServableGate
  ): Promise<{ photo: Photo; serving: PhotoServing } | null> {
    const rows = await this.db
      .select({ photo: getTableColumns(photos), ...servingColumns })
      .from(photos)
      .leftJoin(userPreferences, eq(userPreferences.userId, photos.userId))
      .leftJoin(photoRefs, and(eq(photoRefs.photoId, photos.id), eq(photoRefs.status, 'active')))
      .leftJoin(
        userProviders,
        and(eq(userProviders.id, photoRefs.providerId), eq(userProviders.userId, photos.userId))
      )
      .where(
        and(
          eq(photos.id, photoId),
          eq(photos.entityType, gate.entityType),
          eq(photos.entityId, gate.entityId),
          inArray(photos.userId, gate.userIds)
        )
      )
      .orderBy(...newestActiveFirst);
    const first = rows[0];
    return first ? { photo: first.photo, serving: servingFrom(rows) } : null;
  }

  async findActiveByPhoto(photoId: string): Promise<PhotoRef | null> {
    const result = await this.db
      .select()
      .from(photoRefs)
      .where(and(eq(photoRefs.photoId, photoId), eq(photoRefs.status, 'active')))
      .orderBy(sql`${photoRefs.syncedAt} DESC`)
      .limit(1);
    return result[0] ?? null;
  }

  async create(data: NewPhotoRef): Promise<PhotoRef> {
    const result = await this.db.insert(photoRefs).values(data).returning();
    return result[0];
  }

  async createOnOwnedCar(photo: PhotoOnCar, data: NewPhotoRef): Promise<void> {
    if (!(await this.createIfCarOwned(photo, data))) throw carChangedHands();
  }

  async createIfCarOwned(photo: PhotoOnCar, data: NewPhotoRef): Promise<boolean> {
    const guard = photoCarGuard(photo.entityType, photo.entityId, photo.userId);
    if (!guard) {
      await this.create(data);
      return true;
    }
    const rows = await writeUnderLocks(
      this.db,
      guard.locks,
      sql`${insertSelect(photoRefs, data, sql`where ${guard.owned}`)} returning ${sql.identifier('id')}`
    );
    return rows.length > 0;
  }

  async updateStatus(id: string, options: UpdateStatusOptions): Promise<void> {
    const updates: Record<string, unknown> = { status: options.status };
    if (options.storageRef !== undefined) updates.storageRef = options.storageRef;
    if (options.externalUrl !== undefined) updates.externalUrl = options.externalUrl;
    if (options.errorMessage !== undefined) updates.errorMessage = options.errorMessage;
    if (options.retryCount !== undefined) updates.retryCount = options.retryCount;
    if (options.syncedAt !== undefined) updates.syncedAt = options.syncedAt;

    await this.db.update(photoRefs).set(updates).where(eq(photoRefs.id, id));
  }

  private providersSeenUpdatedAt: number | null = null;

  async findPendingOrFailed(limit: number): Promise<PhotoRef[]> {
    const queued = await this.db
      .select(getTableColumns(photoRefs))
      .from(photoRefs)
      .innerJoin(userProviders, eq(userProviders.id, photoRefs.providerId))
      .where(
        and(inArray(photoRefs.status, ['pending', 'failed']), sql`${photoRefs.retryCount} < 3`)
      )
      .orderBy(
        sql`row_number() over (partition by ${userProviders.userId} order by ${photoRefs.createdAt}, ${photoRefs.id})`,
        asc(photoRefs.createdAt),
        asc(photoRefs.id)
      )
      .limit(limit);
    if (queued.length >= limit) return queued;
    return [...queued, ...(await this.findRevivedSinceProviderUpdate(limit - queued.length))];
  }

  private async findRevivedSinceProviderUpdate(limit: number): Promise<PhotoRef[]> {
    const [{ latest }] = await this.db
      .select({ latest: sql<number | null>`max(${userProviders.updatedAt})` })
      .from(userProviders)
      .where(eq(userProviders.domain, 'storage'));
    if (latest === null || latest === this.providersSeenUpdatedAt) return [];

    const revived = await this.db
      .select()
      .from(photoRefs)
      .where(
        and(
          eq(photoRefs.status, 'failed'),
          sql`${photoRefs.retryCount} >= 3`,
          sql`EXISTS (
            SELECT 1 FROM photo_refs AS involved
            JOIN user_providers AS provider ON provider.id = involved.provider_id
            WHERE (involved.id = ${photoRefs.id}
                OR (involved.photo_id = ${photoRefs.photoId} AND involved.status = 'active'))
              AND provider.updated_at > COALESCE(${photoRefs.syncedAt}, ${photoRefs.createdAt}, 0)
          )`
        )
      )
      .orderBy(asc(photoRefs.createdAt))
      .limit(limit);
    if (revived.length === 0) this.providersSeenUpdatedAt = latest;
    return revived;
  }

  async resetFailedForProvider(providerId: string): Promise<void> {
    await this.db
      .update(photoRefs)
      .set({ status: 'pending', retryCount: 0, errorMessage: null })
      .where(and(eq(photoRefs.providerId, providerId), eq(photoRefs.status, 'failed')));
  }

  async countPhotosOnlyOnProvider(providerId: string): Promise<number> {
    const [row] = await this.db
      .select({ count: countNum() })
      .from(photoRefs)
      .where(
        and(
          eq(photoRefs.providerId, providerId),
          eq(photoRefs.status, 'active'),
          sql`NOT EXISTS (
            SELECT 1 FROM photo_refs AS other
            WHERE other.photo_id = ${photoRefs.photoId}
              AND other.provider_id != ${providerId}
              AND other.status = 'active'
          )`
        )
      );
    return Number(row?.count ?? 0);
  }

  async deleteByProvider(providerId: string): Promise<void> {
    await this.db.delete(photoRefs).where(eq(photoRefs.providerId, providerId));
  }

  async findAllByPhotos(photoIds: string[]): Promise<PhotoRef[]> {
    if (photoIds.length === 0) return [];
    const results: PhotoRef[] = [];
    for (const batch of chunk(photoIds)) {
      const rows = await this.db.select().from(photoRefs).where(inArray(photoRefs.photoId, batch));
      results.push(...rows);
    }
    return results;
  }

  async deleteByIds(refIds: string[]): Promise<void> {
    for (const batch of chunk(refIds)) {
      await this.db.delete(photoRefs).where(inArray(photoRefs.id, batch));
    }
  }

  async deleteByPhotos(photoIds: string[]): Promise<void> {
    if (photoIds.length === 0) return;
    for (const batch of chunk(photoIds)) {
      await this.db.delete(photoRefs).where(inArray(photoRefs.photoId, batch));
    }
  }

  async queueMissingForProvider(
    userId: string,
    providerId: string,
    entityTypes: readonly string[]
  ): Promise<number> {
    let created = 0;
    await this.db.transaction(async (tx) => {
      for (const entityType of entityTypes) {
        const notExistsClause = notExists(
          tx
            .select({ id: photoRefs.id })
            .from(photoRefs)
            .where(and(eq(photoRefs.photoId, photos.id), eq(photoRefs.providerId, providerId)))
        );
        const missingPhotos = await tx
          .select({ id: photos.id })
          .from(photos)
          .where(
            and(eq(photos.entityType, entityType), eq(photos.userId, userId), notExistsClause)
          );
        for (const photo of missingPhotos) {
          await tx.insert(photoRefs).values({
            photoId: photo.id,
            providerId,
            storageRef: '',
            status: 'pending',
          });
          created++;
        }
      }
    });
    return created;
  }

  async syncCountsForProvider(userId: string, providerId: string): Promise<ProviderSyncCounts> {
    const rows = await rawAll<SyncCountRow>(
      this.db,
      sql`select 'total' as kind, ${photos.entityType} as entity_type, null as status, count(*) as n from ${photos} where ${eq(photos.userId, userId)} group by ${photos.entityType}
      union all select 'ref' as kind, ${photos.entityType} as entity_type, ${photoRefs.status} as status, count(*) as n from ${photoRefs} inner join ${photos} on ${eq(photoRefs.photoId, photos.id)} where ${and(eq(photoRefs.providerId, providerId), inArray(photoRefs.status, ['active', 'failed']))} group by ${photos.entityType}, ${photoRefs.status}`
    );
    const counts: ProviderSyncCounts = { photoTotals: [], refCounts: [] };
    for (const row of rows) {
      const count = Number(row.n);
      if (row.kind === 'total') counts.photoTotals.push({ entityType: row.entity_type, count });
      else
        counts.refCounts.push({ entityType: row.entity_type, status: String(row.status), count });
    }
    return counts;
  }
}
