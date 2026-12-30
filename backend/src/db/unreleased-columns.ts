import { type Column, getTableColumns, getTableName, type Table } from 'drizzle-orm';
import type { InsuranceTerm, InsuranceTermVehicle } from './sqlite/schema';

export const UNRELEASED_COLUMNS = {
  insurance_terms: ['startDay', 'endDay', 'cancelledDay', 'firstDueDay'],
  insurance_term_vehicles: ['addedDay', 'removedDay'],
} as const satisfies {
  insurance_terms: readonly (keyof InsuranceTerm)[];
  insurance_term_vehicles: readonly (keyof InsuranceTermVehicle)[];
};

type UnreleasedColumns = typeof UNRELEASED_COLUMNS;

function unreleasedOf(table: Table): readonly string[] {
  const name = getTableName(table);
  return name in UNRELEASED_COLUMNS ? UNRELEASED_COLUMNS[name as keyof UnreleasedColumns] : [];
}

export function releasedColumns(table: Table): Record<string, Column> {
  const unreleased = unreleasedOf(table);
  return Object.fromEntries(
    Object.entries(getTableColumns(table)).filter(([key]) => !unreleased.includes(key))
  );
}

export function withoutUnreleasedColumns<K extends keyof UnreleasedColumns, T extends object>(
  table: K,
  row: T
): Omit<T, UnreleasedColumns[K][number]> {
  const unreleased: readonly string[] = UNRELEASED_COLUMNS[table];
  return Object.fromEntries(
    Object.entries(row).filter(([key]) => !unreleased.includes(key))
  ) as Omit<T, UnreleasedColumns[K][number]>;
}

export function keepUnreleasedColumnsOutOfInserts(table: Table): void {
  const columns = getTableColumns(table);
  for (const key of unreleasedOf(table)) {
    Object.assign(columns[key] as Column, { shouldDisableInsert: () => true });
  }
}
