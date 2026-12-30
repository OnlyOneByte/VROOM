import { eq, sql } from 'drizzle-orm';
import type { AppHandle } from '../../db/handle';
import { type LockStrength, type LockTarget, lockAccountMoney, lockAll } from '../../db/row-locks';
import { users } from '../../db/schema';

type UserRowLock = readonly [userId: string, strength: LockStrength];

export function userRowsInIdOrder(rows: readonly UserRowLock[]): LockTarget[] {
  return [...rows]
    .sort(([a], [b]) => Number(a > b) - Number(a < b))
    .map(([userId, strength]) => ({
      strength,
      rows: sql`select 1 from ${users} where ${eq(users.id, userId)}`,
    }));
}

export async function lockForSignOutEverywhere(
  tx: AppHandle,
  actorId: string,
  targetId: string
): Promise<void> {
  await lockAccountMoney(tx, targetId);
  await lockAll(
    tx,
    userRowsInIdOrder([
      [actorId, 'key share'],
      [targetId, 'key share'],
    ])
  );
}
