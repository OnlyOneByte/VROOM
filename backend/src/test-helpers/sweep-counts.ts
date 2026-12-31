import type { QueryTrace } from './query-trace';

export const SWEEP_SEED_ENV = 'QUERY_BUDGET_EXPENSES_PER_CAR';
export const SWEEP_COUNTS_ENV = 'QUERY_BUDGET_COUNTS_FILE';

export type StatementCounts = Pick<QueryTrace, 'statements' | 'roundTrips' | 'detached'>;

export interface SweepCounts {
  expensesPerCar: number;
  routes: Record<string, StatementCounts>;
}

export function sweepSeedSize(budgeted: number): number {
  const asked = process.env[SWEEP_SEED_ENV];
  if (asked === undefined) return budgeted;
  const size = Number(asked);
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`${SWEEP_SEED_ENV} must be a positive whole number, got "${asked}"`);
  }
  return size;
}

export async function writeSweepCounts(
  expensesPerCar: number,
  traces: Record<string, QueryTrace>
): Promise<void> {
  const file = process.env[SWEEP_COUNTS_ENV];
  if (!file) return;
  const routes = Object.fromEntries(
    Object.entries(traces).map(([key, { statements, roundTrips, detached }]) => [
      key,
      { statements, roundTrips, detached },
    ])
  );
  const counts: SweepCounts = { expensesPerCar, routes };
  await Bun.write(file, JSON.stringify(counts));
}

const described = (counts: StatementCounts | undefined) =>
  counts
    ? `${counts.statements} statements, ${counts.roundTrips} round trips, ${counts.detached} detached`
    : 'not traced';

export function seedGrowth(
  base: Record<string, StatementCounts>,
  larger: Record<string, StatementCounts>
): Map<string, string> {
  const keys = [...new Set([...Object.keys(base), ...Object.keys(larger)])].sort();
  return new Map(
    keys
      .filter((key) => !Bun.deepEquals(base[key], larger[key]))
      .map((key) => [key, `${described(base[key])} -> ${described(larger[key])}`])
  );
}
