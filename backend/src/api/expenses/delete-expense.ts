import { and, eq, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  carChangedHands,
  type LockTarget,
  lockTargets,
  ownsCar,
  writeUnderLocks,
} from '../../db/row-locks';
import {
  expenses,
  type PhotoRef,
  photoRefs,
  photos,
  type UserProvider,
  userProviders,
  vehicles,
} from '../../db/schema';
import { ConflictError, ExpenseChangedError, NotFoundError } from '../../errors';
import { logger } from '../../utils/logger';

export interface RemovedPhotos {
  refs: PhotoRef[];
  providers: UserProvider[];
}

export interface DeleteGuard {
  ownerId: string;
  vehicleId: string;
  expectedUpdatedAt?: Date;
}

interface ExpenseDelete extends Partial<DeleteGuard> {
  id: string;
}

function expenseRow({ id, ownerId, vehicleId, expectedUpdatedAt }: ExpenseDelete): SQL | undefined {
  return and(
    eq(expenses.id, id),
    vehicleId ? eq(expenses.vehicleId, vehicleId) : undefined,
    expectedUpdatedAt ? eq(expenses.updatedAt, expectedUpdatedAt) : undefined,
    ownerId ? eq(expenses.userId, ownerId) : undefined,
    ownerId ? ownsCar(expenses.vehicleId, ownerId) : undefined
  );
}

function ownerOf({ id, ownerId }: ExpenseDelete): SQL {
  return ownerId
    ? sql`${ownerId}`
    : sql`(select ${expenses.userId} from ${expenses} where ${eq(expenses.id, id)})`;
}

function photosOf(expenseId: string): SQL | undefined {
  return and(eq(photos.entityType, 'expense'), eq(photos.entityId, expenseId));
}

function refsWithProviders(photoIds: SQL, ownerId: SQL): SQL {
  return sql`select ${aliasedColumns(photoRefs, 'r')}, ${aliasedColumns(userProviders, 'p')} from ${photoRefs}
    left join ${userProviders} on ${and(eq(userProviders.id, photoRefs.providerId), sql`${userProviders.userId} = ${ownerId}`)}
    where ${photoRefs.photoId} in (${photoIds})`;
}

function removedPhotos(rows: readonly Record<string, unknown>[]): RemovedPhotos {
  const refs: PhotoRef[] = [];
  const providers = new Map<string, UserProvider>();
  for (const row of rows) {
    if (row.r0 == null) continue;
    refs.push(decodeAliased<PhotoRef>(photoRefs, row, 'r'));
    if (row.p0 == null) continue;
    const provider = decodeAliased<UserProvider>(userProviders, row, 'p');
    providers.set(provider.id, provider);
  }
  return { refs, providers: [...providers.values()] };
}

interface ObservedExpense {
  updatedAt: Date | null;
  vehicleId: string;
}

async function refusedDelete(db: AppHandle, target: ExpenseDelete): Promise<Error> {
  const [now] = await db
    .select({ updatedAt: expenses.updatedAt, vehicleId: expenses.vehicleId })
    .from(expenses)
    .where(eq(expenses.id, target.id));
  return refusal(target, now);
}

function refusal(target: ExpenseDelete, now: ObservedExpense | undefined): Error {
  if (!now) return new NotFoundError('Resource');
  const expected = target.expectedUpdatedAt;
  if (expected && now.updatedAt?.getTime() !== expected.getTime()) {
    return new ExpenseChangedError(now.updatedAt);
  }
  if (target.vehicleId && now.vehicleId !== target.vehicleId) return expenseMovedCars();
  return carChangedHands();
}

function expenseMovedCars(): ConflictError {
  return new ConflictError(
    'This expense moved to another car while deleting. Reload and try again.'
  );
}

function carThenExpense({ id, vehicleId }: ExpenseDelete): LockTarget[] {
  if (!vehicleId) return [];
  return [
    ...lockTargets('share', [sql`select 1 from ${vehicles} where ${eq(vehicles.id, vehicleId)}`]),
    ...lockTargets('update', [sql`select 1 from ${expenses} where ${eq(expenses.id, id)}`]),
  ];
}

function observedUnderLocks(row: Record<string, unknown> | undefined): ObservedExpense | undefined {
  if (row?.now_vehicle == null) return undefined;
  const updatedAt = row.now_updated_at;
  return {
    vehicleId: String(row.now_vehicle),
    updatedAt:
      updatedAt == null
        ? null
        : (expenses.updatedAt.mapFromDriverValue(updatedAt as never) as Date),
  };
}

async function deleteInOneStatement(db: AppDb, target: ExpenseDelete): Promise<RemovedPhotos> {
  const rows = await writeUnderLocks<Record<string, unknown>>(
    db,
    carThenExpense(target),
    sql`with observed as (select ${expenses.vehicleId} as vehicle_id, ${expenses.updatedAt} as updated_at from ${expenses} where ${eq(expenses.id, target.id)}),
    gone as (delete from ${expenses} where ${expenseRow(target)} returning ${expenses.id} as expense_id),
    gone_photos as (delete from ${photos} where ${eq(photos.entityType, 'expense')} and ${photos.entityId} in (select expense_id from gone) returning ${photos.id} as photo_id),
    refs as (${refsWithProviders(sql`select photo_id from gone_photos`, ownerOf(target))})
    select (select count(*) from gone) as deleted, (select vehicle_id from observed) as now_vehicle, (select updated_at from observed) as now_updated_at, refs.* from (select 1 as one) as info left join refs on true`
  );
  if (Number(rows[0]?.deleted ?? 0) === 0) throw refusal(target, observedUnderLocks(rows[0]));
  return removedPhotos(rows);
}

function deleteInTransaction(db: AppDb, target: ExpenseDelete): Promise<RemovedPhotos> {
  return db.transaction(async (tx) => {
    const rows = await rawAll<Record<string, unknown>>(
      tx,
      refsWithProviders(
        sql`select ${photos.id} from ${photos} where ${photosOf(target.id)}`,
        ownerOf(target)
      )
    );
    await tx.delete(photos).where(photosOf(target.id));
    const deleted = await tx
      .delete(expenses)
      .where(expenseRow(target))
      .returning({ id: expenses.id });
    if (deleted.length === 0) throw await refusedDelete(tx, target);
    return removedPhotos(rows);
  });
}

export type FilesCleanup = (removed: RemovedPhotos) => Promise<void>;

const cleanupsInFlight = new Set<Promise<void>>();

function cleanUpAfterResponse(cleanup: () => Promise<void>): void {
  const running = cleanup().catch((error: unknown) => {
    logger.warn('Stored photo cleanup after an expense delete failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
  cleanupsInFlight.add(running);
  void running.finally(() => cleanupsInFlight.delete(running));
}

export async function photoCleanupsSettled(): Promise<void> {
  await Promise.all([...cleanupsInFlight]);
}

export async function deleteExpenseWithPhotos(
  db: AppDb,
  id: string,
  guard?: DeleteGuard,
  cleanUpFiles?: FilesCleanup
): Promise<void> {
  const target = { id, ...guard };
  const removed = dbCapabilities().oneStatement
    ? await deleteInOneStatement(db, target)
    : await deleteInTransaction(db, target);
  if (cleanUpFiles && removed.refs.length > 0) cleanUpAfterResponse(() => cleanUpFiles(removed));
}
