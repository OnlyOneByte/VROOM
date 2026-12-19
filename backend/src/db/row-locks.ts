import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { type AsyncAppDatabase, type AsyncHandle, inAsyncTransaction } from './async-sqlite';
import { rawAll } from './dialect';
import { ACTIVE_DIALECT } from './dialect/active';
import { userPreferences, vehicles } from './schema';

export type LockStrength = 'update' | 'no key update' | 'share' | 'key share';

export function rowLock(strength: LockStrength): SQL {
  return ACTIVE_DIALECT === 'pg' ? sql.raw(` for ${strength}`) : sql``;
}

export async function lockRows(
  db: AsyncHandle,
  strength: LockStrength,
  queries: readonly SQL[]
): Promise<void> {
  if (ACTIVE_DIALECT !== 'pg' || queries.length === 0) return;
  if (!inAsyncTransaction()) throw new Error('Row locks last only inside a transaction');
  const names = queries.map((_, i) => sql.identifier(`locked_${i}`));
  const ctes = queries.map((query, i) => {
    const prior = i === 0 ? sql`` : sql` and (select count(*) from ${names[i - 1]}) >= 0`;
    return sql`${names[i]} as (${query}${prior}${rowLock(strength)})`;
  });
  const counts = names.map((name) => sql`(select count(*) from ${name})`);
  await rawAll(db, sql`with ${sql.join(ctes, sql`, `)} select ${sql.join(counts, sql`, `)}`);
}

export function vehicleRow(vehicleId: string): SQL {
  return sql`select 1 from ${vehicles} where ${vehicles.id} = ${vehicleId}`;
}

export function lockVehicles(db: AsyncHandle, vehicleIds: readonly string[]): Promise<void> {
  const ids = [...new Set(vehicleIds)].sort();
  return lockRows(db, 'no key update', ids.map(vehicleRow));
}

export function ownerCurrency(userId: SQLWrapper | string, fallback: string): SQL {
  return sql`coalesce((select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} = ${userId}${rowLock('key share')}), ${fallback})`;
}

export function underRowLocks<T>(
  db: AsyncAppDatabase,
  strength: LockStrength,
  queries: readonly SQL[],
  write: (handle: AsyncHandle) => Promise<T>
): Promise<T> {
  if (ACTIVE_DIALECT !== 'pg' || queries.length === 0) return write(db);
  return db.transaction(async (tx) => {
    await lockRows(tx, strength, queries);
    return write(tx);
  });
}

export function underVehicleLock<T>(
  db: AsyncAppDatabase,
  vehicleIds: readonly string[],
  write: (handle: AsyncHandle) => Promise<T>
): Promise<T> {
  const ids = [...new Set(vehicleIds)].sort();
  return underRowLocks(db, 'no key update', ids.map(vehicleRow), write);
}
