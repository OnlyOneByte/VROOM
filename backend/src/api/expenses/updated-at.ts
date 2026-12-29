import { type SQL, sql } from 'drizzle-orm';
import type { AppHandle } from '../../db/handle';
import { expenses } from '../../db/schema';
import { ExpenseChangedError } from '../../errors';

export const UPDATED_AT_STEP_MS = 1000;

export function latestOf(times: (Date | null)[]): Date | null {
  const latest = times.reduce((max, d) => Math.max(max, d?.getTime() ?? 0), 0);
  return latest > 0 ? new Date(latest) : null;
}

export function nextUpdatedAt(previous: (Date | null)[]): Date {
  const latest = latestOf(previous)?.getTime() ?? 0;
  return new Date(Math.max(Date.now(), latest + UPDATED_AT_STEP_MS));
}

export async function nextUpdatedAtFor(tx: AppHandle, where: SQL | undefined): Promise<Date> {
  const rows = await tx.select({ updatedAt: expenses.updatedAt }).from(expenses).where(where);
  return nextUpdatedAt(rows.map((row) => row.updatedAt));
}

export function nextUpdatedAtOf(where: SQL | undefined): SQL<Date> {
  const wallClock = Math.floor(Date.now() / 1000);
  const bumped = sql`(select max(${expenses.updatedAt}) from ${expenses} where ${where}) + ${UPDATED_AT_STEP_MS / 1000}`;
  return sql<Date>`case when ${bumped} > ${wallClock} then ${bumped} else ${wallClock} end`;
}

export function assertNotChanged(stored: Date | null, expected: Date | undefined): void {
  if (expected && stored?.getTime() !== expected.getTime()) {
    throw new ExpenseChangedError(stored);
  }
}
