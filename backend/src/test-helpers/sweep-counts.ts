import type { QueryTrace } from './query-trace';

export const SWEEP_SEED_ENV = 'QUERY_BUDGET_EXPENSES_PER_CAR';
export const SWEEP_COUNTS_ENV = 'QUERY_BUDGET_COUNTS_FILE';

export type StatementCounts = Pick<QueryTrace, 'statements' | 'roundTrips' | 'detached'>;
export type RouteCounts = StatementCounts & Pick<QueryTrace, 'status'>;

export interface SweepCounts {
  db: string;
  expensesPerCar: number;
  routes: Record<string, RouteCounts>;
}

export interface SeedGrowth {
  grows: Map<string, string>;
  otherChanges: Map<string, string>;
}

const COUNTED = ['statements', 'roundTrips', 'detached'] as const;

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
  db: string,
  expensesPerCar: number,
  traces: Record<string, QueryTrace>
): Promise<void> {
  const file = process.env[SWEEP_COUNTS_ENV];
  if (!file) return;
  const routes = Object.fromEntries(
    Object.entries(traces).map(([key, { status, statements, roundTrips, detached }]) => [
      key,
      { status, statements, roundTrips, detached },
    ])
  );
  const counts: SweepCounts = { db, expensesPerCar, routes };
  await Bun.write(file, JSON.stringify(counts));
}

const described = (counts: StatementCounts | undefined) =>
  counts
    ? `${counts.statements} statements, ${counts.roundTrips} round trips, ${counts.detached} detached`
    : 'not traced';

const sameCounts = (base: StatementCounts, larger: StatementCounts) =>
  COUNTED.every((field) => base[field] === larger[field]);

const onlyGrew = (base: StatementCounts, larger: StatementCounts) =>
  COUNTED.every((field) => larger[field] >= base[field]);

export function seedGrowth(
  base: Record<string, StatementCounts>,
  larger: Record<string, StatementCounts>
): SeedGrowth {
  const keys = [...new Set([...Object.keys(base), ...Object.keys(larger)])].sort();
  const growth: SeedGrowth = { grows: new Map(), otherChanges: new Map() };
  for (const key of keys) {
    const before = base[key];
    const after = larger[key];
    if (before && after && sameCounts(before, after)) continue;
    const kind = before && after && onlyGrew(before, after) ? 'grows' : 'otherChanges';
    growth[kind].set(key, `${described(before)} -> ${described(after)}`);
  }
  return growth;
}
