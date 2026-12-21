import { and, eq, type SQL } from 'drizzle-orm';
import { jsonEquals } from '../../db/dialect';
import { ownsCars } from '../../db/row-locks';
import type { Reminder } from '../../db/schema';
import { reminders } from '../../db/schema';

export interface ClaimExpectation {
  ownerId: string;
  splitConfig?: Reminder['expenseSplitConfig'];
  cars?: readonly string[];
}

function sameSplitConfig(config: Reminder['expenseSplitConfig']): SQL {
  return jsonEquals(reminders.expenseSplitConfig, config == null ? null : JSON.stringify(config));
}

export function claimUnchanged({
  ownerId,
  splitConfig,
  cars = [],
}: ClaimExpectation): SQL | undefined {
  return and(
    eq(reminders.userId, ownerId),
    splitConfig === undefined ? undefined : sameSplitConfig(splitConfig),
    ownsCars(cars, ownerId)
  );
}
