import { and, eq, isNotNull, sql } from 'drizzle-orm';
import type { AppDb } from '../../db/handle';
import { lockRows } from '../../db/row-locks';
import { reminders } from '../../db/schema';
import { absoluteTotalAfterPrune, pruneVehicleFromSplitConfig } from './split-config-helpers';

export function pruneSplitConfigsForDeletedVehicle(
  db: AppDb,
  userId: string,
  deletedVehicleId: string
): Promise<number> {
  return db.transaction(async (tx) => {
    const split = and(eq(reminders.userId, userId), isNotNull(reminders.expenseSplitConfig));
    await lockRows(tx, 'no key update', [sql`select 1 from ${reminders} where ${split}`]);
    const rows = await tx
      .select({ id: reminders.id, expenseSplitConfig: reminders.expenseSplitConfig })
      .from(reminders)
      .where(split);

    let changed = 0;
    for (const row of rows) {
      const config = row.expenseSplitConfig;
      if (!config) continue;
      const pruned = pruneVehicleFromSplitConfig(config, deletedVehicleId);
      if (pruned === config) continue;
      const absoluteTotal = absoluteTotalAfterPrune(config, deletedVehicleId);
      await tx
        .update(reminders)
        .set({
          expenseSplitConfig: pruned,
          ...(absoluteTotal === null ? {} : { expenseAmount: absoluteTotal }),
          updatedAt: new Date(),
        })
        .where(and(eq(reminders.id, row.id), eq(reminders.userId, userId)));
      changed++;
    }
    return changed;
  });
}
