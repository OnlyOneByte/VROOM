import { and, asc, eq, inArray, notExists, or, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, countNum, decodeAliased, insertSelect, sumNum } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb } from '../../db/handle';
import { carChangedHands, lockTargets, writeUnderLocks } from '../../db/row-locks';
import {
  expenses,
  insuranceClaims,
  insurancePolicies,
  type NewPhoto,
  odometerEntries,
  type Photo,
  type PhotoRef,
  photoRefs,
  photos,
  vehicles,
} from '../../db/schema';
import { ConflictError, NotFoundError } from '../../errors';
import { chunk } from '../../utils/chunk';
import type { PaginatedResult } from '../../utils/pagination';

export const PHOTO_ENTITY_TABLES = {
  vehicle: vehicles,
  expense: expenses,
  odometer_entry: odometerEntries,
  insurance_policy: insurancePolicies,
  insurance_claim: insuranceClaims,
} as const;

const PHOTO_CAR: Record<string, (entityId: string) => SQL> = {
  vehicle: (entityId) => sql`${entityId}`,
  expense: (entityId) => sql`(select vehicle_id from expenses where id = ${entityId})`,
  odometer_entry: (entityId) =>
    sql`(select vehicle_id from odometer_entries where id = ${entityId})`,
};

const PHOTO_PARENT: Record<string, (entityId: string) => SQL> = {
  expense: (entityId) => sql`select 1 from ${expenses} where ${expenses.id} = ${entityId}`,
  odometer_entry: (entityId) =>
    sql`select 1 from ${odometerEntries} where ${odometerEntries.id} = ${entityId}`,
};

export function photoCarGuard(entityType: string, entityId: string, ownerId: string) {
  const car = PHOTO_CAR[entityType]?.(entityId);
  if (!car) return null;
  return {
    locks: lockTargets('share', [sql`select 1 from ${vehicles} where ${vehicles.id} = ${car}`]),
    owned: sql`not exists (select 1 from ${vehicles} where ${vehicles.id} = ${car} and ${vehicles.userId} <> ${ownerId})`,
  };
}

export class PhotoRepository {
  constructor(private db: AppDb) {}

  async findByUser(userId: string): Promise<Photo[]> {
    return this.db
      .select()
      .from(photos)
      .where(eq(photos.userId, userId))
      .orderBy(asc(photos.createdAt));
  }

  async findOrphanedByUser(userId: string): Promise<Photo[]> {
    const entityGone = Object.entries(PHOTO_ENTITY_TABLES).map(([entityType, table]) =>
      and(
        eq(photos.entityType, entityType),
        notExists(this.db.select({ id: table.id }).from(table).where(eq(table.id, photos.entityId)))
      )
    );
    return this.db
      .select()
      .from(photos)
      .where(and(eq(photos.userId, userId), or(...entityGone)));
  }

  async bytesAddedBy(ownerId: string, creatorIds: string[]): Promise<Map<string, number>> {
    const used = new Map<string, number>();
    if (creatorIds.length === 0) return used;
    const rows = await this.db
      .select({ creatorId: photos.createdBy, bytes: sumNum(photos.fileSize) })
      .from(photos)
      .where(and(eq(photos.userId, ownerId), inArray(photos.createdBy, creatorIds)))
      .groupBy(photos.createdBy);
    for (const row of rows) if (row.creatorId) used.set(row.creatorId, row.bytes);
    return used;
  }

  async findByEntity(entityType: string, entityId: string): Promise<Photo[]> {
    return this.db
      .select()
      .from(photos)
      .where(and(eq(photos.entityType, entityType), eq(photos.entityId, entityId)))
      .orderBy(asc(photos.sortOrder), asc(photos.createdAt));
  }

  // SQLite caps bound parameters at 32766; batch large IN lists.
  async findByEntities(entityType: string, entityIds: string[]): Promise<Photo[]> {
    if (entityIds.length === 0) return [];
    const out: Photo[] = [];
    for (const batch of chunk(entityIds)) {
      const rows = await this.db
        .select()
        .from(photos)
        .where(and(eq(photos.entityType, entityType), inArray(photos.entityId, batch)));
      out.push(...rows);
    }
    return out;
  }

  async findByEntityPaginated(
    entityType: string,
    entityId: string,
    userIds: string[],
    limit: number,
    offset: number
  ): Promise<PaginatedResult<Photo>> {
    // Scoped by userId in SQL, so a caller that skips the ownership check cannot page others' photos.
    const whereClause = and(
      eq(photos.entityType, entityType),
      eq(photos.entityId, entityId),
      inArray(photos.userId, userIds)
    );

    const rows = await this.db
      .select({ photo: photos, total: sql<number>`count(*) over ()` })
      .from(photos)
      .where(whereClause)
      .orderBy(asc(photos.sortOrder), asc(photos.createdAt), asc(photos.id))
      .limit(limit)
      .offset(offset);
    const data = rows.map((row) => row.photo);
    const first = rows[0];
    if (first) return { data, totalCount: Number(first.total) };
    if (offset === 0) return { data, totalCount: 0 };
    const [counted] = await this.db.select({ count: countNum() }).from(photos).where(whereClause);
    return { data, totalCount: counted?.count ?? 0 };
  }

  async findById(photoId: string): Promise<Photo | null> {
    const result = await this.db.select().from(photos).where(eq(photos.id, photoId)).limit(1);
    return result[0] || null;
  }

  async create(data: NewPhoto): Promise<Photo> {
    const car = PHOTO_CAR[data.entityType]?.(data.entityId);
    if (!car || !dbCapabilities().oneStatement) {
      const result = await this.db.insert(photos).values(data).returning();
      return result[0];
    }
    const parent = PHOTO_PARENT[data.entityType]?.(data.entityId);
    const [row] = await writeUnderLocks<Record<string, unknown>>(
      this.db,
      [
        ...lockTargets('share', [sql`select 1 from ${vehicles} where ${vehicles.id} = ${car}`]),
        ...lockTargets('key share', parent ? [parent] : []),
      ],
      sql`${insertSelect(photos, data, sql`where not exists (select 1 from ${vehicles} where ${vehicles.id} = ${car} and ${vehicles.userId} <> ${data.userId})${parent ? sql` and exists (${parent})` : sql``}`)} returning ${aliasedColumns(photos, 'p')}`
    );
    if (!row) throw new ConflictError('This car changed while the photo was uploading. Try again.');
    return decodeAliased<Photo>(photos, row, 'p');
  }

  async setCoverPhoto(entityType: string, entityId: string, photoId: string): Promise<Photo> {
    return this.db.transaction(async (tx) => {
      const target = await tx
        .select({ id: photos.id })
        .from(photos)
        .where(
          and(
            eq(photos.id, photoId),
            eq(photos.entityType, entityType),
            eq(photos.entityId, entityId)
          )
        )
        .limit(1);

      if (target.length === 0) {
        throw new NotFoundError('Photo');
      }

      await tx
        .update(photos)
        .set({ isCover: false })
        .where(and(eq(photos.entityType, entityType), eq(photos.entityId, entityId)));

      const result = await tx
        .update(photos)
        .set({ isCover: true })
        .where(eq(photos.id, photoId))
        .returning();

      return result[0];
    });
  }

  async delete(photoId: string): Promise<void> {
    await this.db.delete(photos).where(eq(photos.id, photoId));
  }

  async deleteOwned(photo: Pick<Photo, 'id' | 'userId' | 'entityType' | 'entityId'>) {
    const guard = photoCarGuard(photo.entityType, photo.entityId, photo.userId);
    const mine = and(eq(photos.id, photo.id), eq(photos.userId, photo.userId));
    const rows = await writeUnderLocks(
      this.db,
      guard?.locks ?? [],
      sql`delete from ${photos} where ${and(mine, guard?.owned)} returning ${sql.identifier('id')}`
    );
    if (rows.length === 0 && (await this.findById(photo.id))) throw carChangedHands();
  }

  async deleteByIds(photoIds: string[]): Promise<void> {
    for (const batch of chunk(photoIds)) {
      await this.db.delete(photos).where(inArray(photos.id, batch));
    }
  }

  async deleteByEntity(entityType: string, entityId: string): Promise<void> {
    await this.db
      .delete(photos)
      .where(and(eq(photos.entityType, entityType), eq(photos.entityId, entityId)));
  }

  async findRefsForVehicle(vehicleId: string): Promise<PhotoRef[]> {
    return this.db
      .select()
      .from(photoRefs)
      .where(
        inArray(
          photoRefs.photoId,
          this.db.select({ id: photos.id }).from(photos).where(this.vehiclePhotos(vehicleId))
        )
      )
      .orderBy(asc(photoRefs.id));
  }

  async deleteForVehicle(vehicleId: string): Promise<void> {
    await this.db.delete(photos).where(this.vehiclePhotos(vehicleId));
  }

  private vehiclePhotos(vehicleId: string): SQL | undefined {
    const childPhotos = (entityType: string, table: typeof expenses | typeof odometerEntries) =>
      and(
        eq(photos.entityType, entityType),
        inArray(
          photos.entityId,
          this.db.select({ id: table.id }).from(table).where(eq(table.vehicleId, vehicleId))
        )
      );
    return or(
      and(eq(photos.entityType, 'vehicle'), eq(photos.entityId, vehicleId)),
      childPhotos('expense', expenses),
      childPhotos('odometer_entry', odometerEntries)
    );
  }

  async deleteByEntities(entityType: string, entityIds: string[]): Promise<void> {
    if (entityIds.length === 0) return;
    for (const batch of chunk(entityIds)) {
      await this.db
        .delete(photos)
        .where(and(eq(photos.entityType, entityType), inArray(photos.entityId, batch)));
    }
  }
}
