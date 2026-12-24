import { and, eq, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { ConflictError } from '../errors';
import { rawAll, writerLock } from './dialect';
import { dbCapabilities } from './dialect/active';
import type { AppHandle } from './handle';
import { inAsyncTransaction } from './handle';
import { expenses, userPreferences, vehicles } from './schema';

export type LockStrength = 'update' | 'no key update' | 'share' | 'key share';

export function rowLock(strength: LockStrength): SQL {
  return dbCapabilities().rowLocks ? sql.raw(` for ${strength}`) : sql``;
}

export interface LockTarget {
  strength: LockStrength;
  rows: SQL;
}

export function lockStatement(targets: readonly LockTarget[]): SQL {
  const names = targets.map((_, i) => sql.identifier(`locked_${i}`));
  const ctes = targets.map(({ strength, rows }, i) => {
    const prior = i === 0 ? sql`` : sql` and (select count(*) from ${names[i - 1]}) >= 0`;
    return sql`${names[i]} as (${rows}${prior}${rowLock(strength)})`;
  });
  const counts = names.map((name) => sql`(select count(*) from ${name})`);
  return sql`with ${sql.join(ctes, sql`, `)} select ${sql.join(counts, sql`, `)}`;
}

export function lockTargets(strength: LockStrength, queries: readonly SQL[]): LockTarget[] {
  return queries.map((rows) => ({ strength, rows }));
}

export async function lockRows(
  db: AppHandle,
  strength: LockStrength,
  queries: readonly SQL[]
): Promise<void> {
  await lockAll(db, lockTargets(strength, queries));
}

export async function lockAll(db: AppHandle, targets: readonly LockTarget[]): Promise<void> {
  if (!dbCapabilities().rowLocks || targets.length === 0) return;
  if (!inAsyncTransaction()) throw new Error('Row locks last only inside a transaction');
  await rawAll(db, lockStatement(targets));
}

export async function lockKey(db: AppHandle, key: string): Promise<boolean> {
  const lock = writerLock(key);
  if (!lock) return false;
  if (!inAsyncTransaction()) throw new Error('A key lock lasts only inside a transaction');
  await rawAll(db, lock);
  return true;
}

export async function checkUnderKey(
  db: AppHandle,
  key: string,
  check: () => Promise<boolean>
): Promise<boolean> {
  if (!(await check())) return false;
  return (await lockKey(db, key)) ? check() : true;
}

interface Pipelining {
  pipeline(lock: SQL, write: SQL): Promise<Record<string, unknown>[]>;
}

export async function writeUnderLocks<T>(
  db: AppHandle,
  targets: readonly LockTarget[],
  write: SQL
): Promise<T[]> {
  if (!dbCapabilities().rowLocks || targets.length === 0) return rawAll<T>(db, write);
  if (inAsyncTransaction()) {
    await lockAll(db, targets);
    return rawAll<T>(db, write);
  }
  return (await (db as unknown as Pipelining).pipeline(lockStatement(targets), write)) as T[];
}

export function vehicleRow(vehicleId: string): SQL {
  return sql`select 1 from ${vehicles} where ${vehicles.id} = ${vehicleId}`;
}

export function vehicleLocks(vehicleIds: readonly string[]): LockTarget[] {
  const ids = [...new Set(vehicleIds)].sort();
  return lockTargets('no key update', ids.map(vehicleRow));
}

export function lockVehicles(db: AppHandle, vehicleIds: readonly string[]): Promise<void> {
  return lockAll(db, vehicleLocks(vehicleIds));
}

export function ownsCar(vehicleId: SQLWrapper | string, ownerId: SQLWrapper | string): SQL {
  return sql`exists (select 1 from ${vehicles} where ${vehicles.id} = ${vehicleId} and ${vehicles.userId} = ${ownerId}${rowLock('share')})`;
}

export function ownsCars(
  vehicleIds: readonly string[],
  ownerId: SQLWrapper | string
): SQL | undefined {
  return and(...[...new Set(vehicleIds)].sort().map((car) => ownsCar(car, ownerId)));
}

export function carChangedHands(): ConflictError {
  return new ConflictError(
    'This car changed owners or was removed while saving. Reload and try again.'
  );
}

export function ownerCurrency(userId: SQLWrapper | string, fallback: string): SQL {
  return sql`coalesce((select ${userPreferences.currencyUnit} from ${userPreferences} where ${userPreferences.userId} = ${userId}${rowLock('key share')}), ${fallback})`;
}

export async function heldAccountCurrency(
  db: AppHandle,
  userId: string
): Promise<string | undefined> {
  const lock = inAsyncTransaction() ? rowLock('key share') : sql``;
  const [row] = await rawAll<{ currency: string }>(
    db,
    sql`select ${userPreferences.currencyUnit} as currency from ${userPreferences} where ${userPreferences.userId} = ${userId}${lock}`
  );
  return row?.currency;
}

export async function lockPreferencesRow(
  db: AppHandle,
  userId: string,
  strength: LockStrength
): Promise<void> {
  if (!dbCapabilities().rowLocks) return;
  const row = sql`select 1 as found from ${userPreferences} where ${userPreferences.userId} = ${userId}${rowLock(strength)}`;
  if ((await rawAll(db, row)).length === 0) await rawAll(db, row);
}

const accountCurrencyKey = (userId: string) => `account-currency:${userId}`;

export async function holdAccountCurrency(
  db: AppHandle,
  userId: string
): Promise<string | undefined> {
  await lockKey(db, accountCurrencyKey(userId));
  const [row] = await rawAll<{ currency: string }>(
    db,
    sql`select ${userPreferences.currencyUnit} as currency from ${userPreferences} where ${userPreferences.userId} = ${userId}${rowLock('update')}`
  );
  return row?.currency;
}

export async function holdAccountForRestore(
  db: AppHandle,
  userId: string
): Promise<string | undefined> {
  const currency = await holdAccountCurrency(db, userId);
  await lockRows(db, 'update', [
    sql`select 1 from ${vehicles} where ${vehicles.userId} = ${userId} order by ${vehicles.id}`,
  ]);
  return currency;
}

export async function lockSplitGroup(
  db: AppHandle,
  groupId: string,
  userId: string,
  addedCars: readonly string[] = []
): Promise<void> {
  if (!dbCapabilities().rowLocks) return;
  await lockKey(db, `split-group:${userId}:${groupId}`);
  const group = and(eq(expenses.groupId, groupId), eq(expenses.userId, userId));
  const current = await rawAll<{ vehicleId: string }>(
    db,
    sql`select ${expenses.vehicleId} as "vehicleId" from ${expenses} where ${group}`
  );
  const cars = [...new Set([...current.map((leg) => leg.vehicleId), ...addedCars])].sort();
  await lockAll(db, [
    ...lockTargets('key share', [
      sql`select 1 from ${userPreferences} where ${eq(userPreferences.userId, userId)}`,
    ]),
    ...lockTargets(
      'share',
      cars.map((car) => sql`${vehicleRow(car)} and ${eq(vehicles.userId, userId)}`)
    ),
    ...lockTargets('update', [sql`select 1 from ${expenses} where ${group}`]),
  ]);
}

export function lockOverridesOf(
  db: AppHandle,
  userId: string,
  scope: 'server' | 'vehicle',
  scopeId: string | null | undefined
): Promise<boolean> {
  return lockKey(db, `overrides:${userId}:${scope}:${scope === 'server' ? '' : (scopeId ?? '')}`);
}
