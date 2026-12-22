import { and, eq, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, rawAll } from '../../db/dialect';
import { dbCapabilities } from '../../db/dialect/active';
import type { AppDb, AppHandle } from '../../db/handle';
import {
  expenses,
  type PhotoRef,
  photoRefs,
  photos,
  type UserProvider,
  userProviders,
} from '../../db/schema';
import { ExpenseChangedError, NotFoundError } from '../../errors';

export interface RemovedPhotos {
  refs: PhotoRef[];
  providers: UserProvider[];
}

function expenseRow(id: string, expectedUpdatedAt?: Date): SQL | undefined {
  return and(
    eq(expenses.id, id),
    expectedUpdatedAt ? eq(expenses.updatedAt, expectedUpdatedAt) : undefined
  );
}

function photosOf(expenseId: string): SQL | undefined {
  return and(eq(photos.entityType, 'expense'), eq(photos.entityId, expenseId));
}

function refsWithProviders(photoIds: SQL, ownerId: SQL): SQL {
  return sql`select ${aliasedColumns(photoRefs, 'r')}, ${aliasedColumns(userProviders, 'p')} from ${photoRefs}
    left join ${userProviders} on ${and(eq(userProviders.id, photoRefs.providerId), eq(userProviders.userId, ownerId))}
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

async function refusedDelete(db: AppHandle, id: string): Promise<Error> {
  const [now] = await db
    .select({ updatedAt: expenses.updatedAt })
    .from(expenses)
    .where(eq(expenses.id, id));
  return now ? new ExpenseChangedError(now.updatedAt) : new NotFoundError('Resource');
}

async function deleteInOneStatement(
  db: AppDb,
  id: string,
  expectedUpdatedAt?: Date
): Promise<RemovedPhotos> {
  const rows = await rawAll<Record<string, unknown>>(
    db,
    sql`with gone as (delete from ${expenses} where ${expenseRow(id, expectedUpdatedAt)} returning ${expenses.id} as expense_id, ${expenses.userId} as owner_id),
    gone_photos as (delete from ${photos} where ${eq(photos.entityType, 'expense')} and ${photos.entityId} in (select expense_id from gone) returning ${photos.id} as photo_id),
    refs as (${refsWithProviders(sql`select photo_id from gone_photos`, sql`(select owner_id from gone)`)})
    select (select count(*) from gone) as deleted, refs.* from (select 1 as one) as info left join refs on true`
  );
  if (Number(rows[0]?.deleted ?? 0) === 0) throw await refusedDelete(db, id);
  return removedPhotos(rows);
}

function deleteInTransaction(
  db: AppDb,
  id: string,
  expectedUpdatedAt?: Date
): Promise<RemovedPhotos> {
  return db.transaction(async (tx) => {
    const rows = await rawAll<Record<string, unknown>>(
      tx,
      refsWithProviders(
        sql`select ${photos.id} from ${photos} where ${photosOf(id)}`,
        sql`(select ${expenses.userId} from ${expenses} where ${eq(expenses.id, id)})`
      )
    );
    await tx.delete(photos).where(photosOf(id));
    const deleted = await tx
      .delete(expenses)
      .where(expenseRow(id, expectedUpdatedAt))
      .returning({ id: expenses.id });
    if (deleted.length === 0) throw await refusedDelete(tx, id);
    return removedPhotos(rows);
  });
}

export function deleteExpenseWithPhotos(
  db: AppDb,
  id: string,
  expectedUpdatedAt?: Date
): Promise<RemovedPhotos> {
  return dbCapabilities().oneStatement
    ? deleteInOneStatement(db, id, expectedUpdatedAt)
    : deleteInTransaction(db, id, expectedUpdatedAt);
}
