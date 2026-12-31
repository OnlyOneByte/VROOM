import { and, eq, inArray, isNotNull, ne, type SQL, sql } from 'drizzle-orm';
import {
  aliasedColumns,
  decodeAliased,
  insertionOrder,
  jsonAggregate,
  jsonRecord,
  rawAll,
} from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb } from '../../db/handle';
import { lockTargets, vehicleRow, writeUnderLocks } from '../../db/row-locks';
import type {
  NewVehicle,
  PhotoRef,
  UserProvider,
  Vehicle,
  VehicleWithFinancing,
} from '../../db/schema';
import {
  expenses,
  odometerEntries,
  photoRefs,
  photos,
  reminders,
  reminderVehicles,
  userProviders,
  vehicleFinancing,
  vehicles,
} from '../../db/schema';
import type { SplitConfig } from '../../db/types';
import { DatabaseError, NotFoundError, VehicleChangedError } from '../../errors';
import { chunk } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { BaseRepository } from '../../utils/repository';
import { ownedVehiclesScope } from '../../utils/vehicle-access';
import { nextUpdatedAt, nextUpdatedAtFor } from '../expenses/updated-at';
import {
  absoluteTotalAfterPrune,
  pruneVehicleFromSplitConfig,
} from '../reminders/split-config-helpers';
import { insertIfCurrency, ownerCurrencyIs } from '../settings/repository';

export interface DeletedVehicle {
  refs: PhotoRef[];
  providers: UserProvider[];
  groupIds: string[];
  latestLegUpdate: Date | null;
  splitReminders: { id: string; config: SplitConfig }[];
  orphanReminderIds: string[];
}

function jsonList<T>(value: unknown): T[] {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  return Array.isArray(parsed) ? (parsed as T[]) : [];
}

export class VehicleRepository extends BaseRepository<Vehicle, NewVehicle> {
  constructor(db: AppDb) {
    super(db, vehicles);
  }

  async deleteInOneStatement(vehicleId: string, userId: string): Promise<DeletedVehicle | null> {
    if (!dbCapabilities().oneStatement) return null;
    const doomed = sql`select ${photos.id} from ${photos} where ${and(eq(photos.entityType, 'vehicle'), eq(photos.entityId, vehicleId))}
      union all select ${photos.id} from ${photos} where ${and(eq(photos.entityType, 'expense'), sql`${photos.entityId} in (select ${expenses.id} from ${expenses} where ${eq(expenses.vehicleId, vehicleId)})`)}
      union all select ${photos.id} from ${photos} where ${and(eq(photos.entityType, 'odometer_entry'), sql`${photos.entityId} in (select ${odometerEntries.id} from ${odometerEntries} where ${eq(odometerEntries.vehicleId, vehicleId)})`)}`;
    const groups = sql`select distinct ${expenses.groupId} from ${expenses} where ${and(eq(expenses.vehicleId, vehicleId), eq(expenses.userId, userId), isNotNull(expenses.groupId))}`;
    const otherCars = sql`select 1 from ${reminderVehicles} where ${reminderVehicles.reminderId} = ${reminders.id} and ${reminderVehicles.vehicleId} <> ${vehicleId}`;
    const rows = await writeUnderLocks<Record<string, unknown>>(
      this.db,
      lockTargets('update', [vehicleRow(vehicleId)]),
      sql`with doomed as (${doomed}), gone_vehicle as (delete from ${vehicles} where ${and(eq(vehicles.id, vehicleId), eq(vehicles.userId, userId))} returning 1),
      gone_photos as (delete from ${photos} where ${photos.id} in (select id from doomed) and exists (select 1 from gone_vehicle) returning 1),
      info as (select (select count(*) from gone_vehicle) as deleted,
        (select ${jsonAggregate(sql`g.group_id`)} from (${groups}) g) as group_ids,
        (select max(${expenses.updatedAt}) from ${expenses} where ${and(eq(expenses.userId, userId), ne(expenses.vehicleId, vehicleId))} and ${expenses.groupId} in (${groups})) as latest_leg,
        (select ${jsonAggregate(jsonRecord({ id: reminders.id, config: reminders.expenseSplitConfig }))} from ${reminders} where ${and(eq(reminders.userId, userId), isNotNull(reminders.expenseSplitConfig))}) as splits,
        (select ${jsonAggregate(reminders.id)} from ${reminders} where ${and(eq(reminders.userId, userId), eq(reminders.isActive, true))} and not exists (${otherCars})) as orphans),
      refs as (select ${aliasedColumns(photoRefs, 'r')}, ${aliasedColumns(userProviders, 'p')} from doomed join ${photoRefs} on ${photoRefs.photoId} = doomed.id
        left join ${userProviders} on ${and(eq(userProviders.id, photoRefs.providerId), eq(userProviders.userId, userId))})
      select info.*, refs.* from info left join refs on true`
    );
    const info = rows[0];
    if (!info || Number(info.deleted) === 0) throw new NotFoundError('Resource');
    const providers = new Map<string, UserProvider>();
    for (const row of rows) {
      if (row.p0 == null) continue;
      const provider = decodeAliased<UserProvider>(userProviders, row, 'p');
      providers.set(provider.id, provider);
    }
    return {
      refs: rows.flatMap((row) =>
        row.r0 == null ? [] : [decodeAliased<PhotoRef>(photoRefs, row, 'r')]
      ),
      providers: [...providers.values()],
      groupIds: jsonList<string>(info.group_ids),
      latestLegUpdate:
        info.latest_leg == null
          ? null
          : (expenses.updatedAt.mapFromDriverValue(info.latest_leg as never) as Date),
      splitReminders: jsonList<{ id: string; config: unknown }>(info.splits).map((row) => ({
        id: row.id,
        config: (typeof row.config === 'string'
          ? JSON.parse(row.config)
          : row.config) as SplitConfig,
      })),
      orphanReminderIds: jsonList<string>(info.orphans),
    };
  }

  async cleanUpAfterDeleteInOneStatement(
    vehicleId: string,
    userId: string,
    deleted: DeletedVehicle
  ): Promise<void> {
    const now = new Date();
    const writes: SQL[] = [];
    if (deleted.groupIds.length > 0) {
      const legs = and(eq(expenses.userId, userId), inArray(expenses.groupId, deleted.groupIds));
      writes.push(
        this.db
          .update(expenses)
          .set({
            groupTotal: sql`(SELECT sum(legs.expense_amount) FROM ${expenses} AS legs
            WHERE legs.group_id = ${expenses.groupId} AND legs.user_id = ${expenses.userId})`,
            updatedAt: nextUpdatedAt([deleted.latestLegUpdate]),
          })
          .where(legs)
          .getSQL()
      );
    }
    const orphans = new Set(deleted.orphanReminderIds);
    const pruned = new Set<string>();
    for (const { id, config } of deleted.splitReminders) {
      const next = pruneVehicleFromSplitConfig(config, vehicleId);
      if (next === config) continue;
      const absoluteTotal = absoluteTotalAfterPrune(config, vehicleId);
      pruned.add(id);
      writes.push(
        this.db
          .update(reminders)
          .set({
            expenseSplitConfig: next,
            ...(absoluteTotal === null ? {} : { expenseAmount: absoluteTotal }),
            ...(orphans.has(id) && { isActive: false }),
            updatedAt: now,
          })
          .where(and(eq(reminders.id, id), eq(reminders.userId, userId)))
          .getSQL()
      );
    }
    const deactivate = [...orphans].filter((id) => !pruned.has(id));
    if (deactivate.length > 0) {
      writes.push(
        this.db
          .update(reminders)
          .set({ isActive: false, updatedAt: now })
          .where(and(eq(reminders.userId, userId), inArray(reminders.id, deactivate)))
          .getSQL()
      );
    }
    if (writes.length === 0) return;
    const ctes = writes.map(
      (write, i) => sql`${sql.identifier(`w${i}`)} as (${write} returning 1)`
    );
    await rawAll(this.db, sql`with ${sql.join(ctes, sql`, `)} select 1`);
  }

  async archiveIfCurrency(
    vehicleId: string,
    ownerId: string,
    sale: Pick<NewVehicle, 'soldAt' | 'salePrice' | 'archiveNote'>,
    currency: string
  ): Promise<Vehicle | null> {
    const now = new Date();
    const rows = await this.db
      .update(vehicles)
      .set({
        ...sale,
        archivedAt: sql`coalesce(${vehicles.archivedAt}, ${vehicles.archivedAt.mapToDriverValue(now)})`,
        updatedAt: now,
      })
      .where(
        and(
          eq(vehicles.id, vehicleId),
          eq(vehicles.userId, ownerId),
          ownerCurrencyIs(ownerId, currency)
        )
      )
      .returning();
    return rows[0] ?? null;
  }

  async updateChecked(
    id: string,
    data: Partial<NewVehicle>,
    version: { seen: Date | null; expected?: Date | undefined }
  ): Promise<Vehicle> {
    const [updated] = await this.db
      .update(vehicles)
      .set({ ...data, updatedAt: nextUpdatedAt([version.seen]) })
      .where(
        and(
          eq(vehicles.id, id),
          version.expected ? eq(vehicles.updatedAt, version.expected) : undefined
        )
      )
      .returning();
    if (updated) return updated;
    const [now] = await this.db
      .select({ updatedAt: vehicles.updatedAt })
      .from(vehicles)
      .where(eq(vehicles.id, id));
    if (!now) throw new NotFoundError('Vehicle');
    throw new VehicleChangedError(now.updatedAt);
  }

  async unarchive(vehicleId: string, ownerId: string): Promise<Vehicle | null> {
    const rows = await this.db
      .update(vehicles)
      .set({ archivedAt: null, updatedAt: new Date() })
      .where(
        and(
          eq(vehicles.id, vehicleId),
          eq(vehicles.userId, ownerId),
          isNotNull(vehicles.archivedAt)
        )
      )
      .returning();
    return rows[0] ?? null;
  }

  async splitGroupIdsOnVehicle(vehicleId: string, userId: string): Promise<string[]> {
    const rows = await this.db
      .selectDistinct({ groupId: expenses.groupId })
      .from(expenses)
      .where(
        and(
          eq(expenses.vehicleId, vehicleId),
          eq(expenses.userId, userId),
          isNotNull(expenses.groupId)
        )
      );
    return rows.map((r) => r.groupId).filter((groupId): groupId is string => groupId !== null);
  }

  async shrinkSplitGroupsToSurvivingLegs(userId: string, groupIds: string[]): Promise<void> {
    for (const batch of chunk(groupIds)) {
      const legs = and(eq(expenses.userId, userId), inArray(expenses.groupId, batch));
      await this.db.transaction(async (tx) => {
        await tx
          .update(expenses)
          .set({
            groupTotal: sql`(SELECT sum(legs.expense_amount) FROM ${expenses} AS legs
            WHERE legs.group_id = ${expenses.groupId} AND legs.user_id = ${expenses.userId})`,
            updatedAt: await nextUpdatedAtFor(tx, legs),
          })
          .where(legs);
      });
    }
  }

  async deleteOwned(vehicleId: string, ownerId: string): Promise<void> {
    const gone = await this.db
      .delete(vehicles)
      .where(and(eq(vehicles.id, vehicleId), eq(vehicles.userId, ownerId)))
      .returning({ id: vehicles.id });
    if (gone.length === 0) throw new NotFoundError('Resource');
  }

  createIfCurrency(data: NewVehicle, currency: string): Promise<Vehicle | null> {
    return insertIfCurrency<Vehicle>(this.db, vehicles, data, data.userId, currency);
  }

  async findByUserId(userId: string): Promise<VehicleWithFinancing[]> {
    try {
      const result = await this.db
        .select({
          vehicle: vehicles,
          financing: vehicleFinancing,
        })
        .from(vehicles)
        .leftJoin(vehicleFinancing, eq(vehicles.id, vehicleFinancing.vehicleId))
        .where(ownedVehiclesScope(userId))
        .orderBy(vehicles.createdAt, insertionOrder(vehicles, vehicles.id));

      return result.map((row) => ({
        ...row.vehicle,
        financing: row.financing || undefined,
      })) as VehicleWithFinancing[];
    } catch (error) {
      logger.error('Failed to find vehicles by user', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError(`Failed to find vehicles for user ${userId}`, error);
    }
  }

  // No user scope here: callers must have checked access.
  async findByIds(vehicleIds: string[]): Promise<VehicleWithFinancing[]> {
    if (vehicleIds.length === 0) return [];
    const result = await this.db
      .select({ vehicle: vehicles, financing: vehicleFinancing })
      .from(vehicles)
      .leftJoin(vehicleFinancing, eq(vehicles.id, vehicleFinancing.vehicleId))
      .where(inArray(vehicles.id, vehicleIds))
      .orderBy(vehicles.createdAt, insertionOrder(vehicles, vehicles.id));
    return result.map((row) => ({
      ...row.vehicle,
      financing: row.financing || undefined,
    })) as VehicleWithFinancing[];
  }

  // User-scoped: a global lookup would leak plate existence across tenants.
  async findByLicensePlate(licensePlate: string, userId: string): Promise<Vehicle | null> {
    const result = await this.db
      .select()
      .from(vehicles)
      .where(and(ownedVehiclesScope(userId), eq(vehicles.licensePlate, licensePlate)))
      .limit(1);
    return result[0] || null;
  }
}
