import { and, eq, type SQL, sql } from 'drizzle-orm';
import { ACTIVE_DIALECT } from '../../db/dialect/active';
import { ownsCars } from '../../db/row-locks';
import type { Reminder } from '../../db/schema';
import { reminders } from '../../db/schema';

export interface ClaimExpectation {
  ownerId: string;
  splitConfig?: Reminder['expenseSplitConfig'];
  cars?: readonly string[];
}

function sameSplitConfig(config: Reminder['expenseSplitConfig']): SQL {
  const value = config == null ? null : JSON.stringify(config);
  return ACTIVE_DIALECT === 'pg'
    ? sql`${reminders.expenseSplitConfig} is not distinct from cast(${value} as jsonb)`
    : sql`json(${reminders.expenseSplitConfig}) is json(${value})`;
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
