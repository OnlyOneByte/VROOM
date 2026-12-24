import type { Table } from 'drizzle-orm';
import { getTableColumns } from 'drizzle-orm';
import { TABLE_SCHEMA_MAP } from '../../config';
import type { SplitConfig } from '../../db/types';
import { minorUnitScale } from '../../utils/money';
import type { BackupTables } from './backup-format';

export const MONEY_CENTS_FIELDS = new Set<string>([
  'purchasePrice',
  'salePrice',
  'originalAmount',
  'paymentAmount',
  'residualValue',
  'excessMileageFee',
  'deductibleAmount',
  'coverageLimit',
  'totalCost',
  'monthlyCost',
  'premiumTotal',
  'feesTotal',
  'refundTotal',
  'premiumAmount',
  'limitPerPerson',
  'limitPerAccident',
  'limitAmount',
  'limitPerDay',
  'deductible',
  'amount',
  'payoutAmount',
  'expenseAmount',
  'groupTotal',
]);

export function toNumberOrNull(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/,/g, '').trim();
  if (text === '' || text === 'null' || text === 'NULL' || text === 'undefined') return null;
  const num = Number(text);
  return Number.isNaN(num) ? null : num;
}

function roundHalfAway(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value)) || 0;
}

export function rescaleParts(total: number, parts: number[], from: number, to: number) {
  const rescaledTotal = roundHalfAway((total * to) / from);
  const scaled = parts.map((part) => Math.round(part) * to);
  const floored = scaled.map((value) => Math.floor(value / from));
  const byRemainder = scaled
    .map((value, index) => ({ index, remainder: value - (floored[index] ?? 0) * from }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  let left = rescaledTotal - floored.reduce((sum, part) => sum + part, 0);
  for (const { index } of byRemainder) {
    if (left <= 0) break;
    floored[index] = (floored[index] ?? 0) + 1;
    left--;
  }
  return { total: rescaledTotal, parts: floored };
}

function parseSplitConfig(value: unknown): unknown {
  if (typeof value !== 'string' || value === '') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function rescaleReminder(
  row: Record<string, unknown>,
  total: number | null,
  from: number,
  to: number
): Record<string, unknown> {
  const parsed = parseSplitConfig(row.expenseSplitConfig);
  if (!parsed || typeof parsed !== 'object' || (parsed as SplitConfig).method !== 'absolute') {
    return row;
  }
  const split = parsed as Extract<SplitConfig, { method: 'absolute' }>;
  if (!Array.isArray(split.allocations)) return row;
  const amounts = split.allocations.map((a) => Number(a.amount));
  const rescaled = rescaleParts(total ?? amounts.reduce((a, b) => a + b, 0), amounts, from, to);
  const out = {
    ...split,
    allocations: split.allocations.map((a, i) => ({ ...a, amount: rescaled.parts[i] })),
  };
  return {
    ...row,
    expenseSplitConfig: typeof row.expenseSplitConfig === 'string' ? JSON.stringify(out) : out,
  };
}

function rescaleSplitGroups(
  rows: Record<string, unknown>[],
  sourceRows: Record<string, unknown>[],
  from: number,
  to: number
) {
  const legsByGroup = new Map<string, number[]>();
  sourceRows.forEach((row, index) => {
    if (row.groupId) {
      const group = String(row.groupId);
      legsByGroup.set(group, [...(legsByGroup.get(group) ?? []), index]);
    }
  });
  for (const indexes of legsByGroup.values()) {
    const total = toNumberOrNull(sourceRows[indexes[0] ?? -1]?.groupTotal);
    if (total === null) continue;
    const ordered = [...indexes].sort((a, b) =>
      String(sourceRows[a]?.id).localeCompare(String(sourceRows[b]?.id))
    );
    const { parts } = rescaleParts(
      total,
      ordered.map((i) => toNumberOrNull(sourceRows[i]?.expenseAmount) ?? 0),
      from,
      to
    );
    ordered.forEach((rowIndex, i) => {
      const row = rows[rowIndex];
      if (row) row.expenseAmount = parts[i];
    });
  }
  return rows;
}

export function rescaleMoneyTables(
  tables: BackupTables,
  from: number,
  to: number,
  schemas: Record<string, Table> = TABLE_SCHEMA_MAP
): BackupTables {
  const rescale = (amount: number) => roundHalfAway((amount * to) / from);
  const upgraded: BackupTables = { ...tables };
  for (const [key, rows] of Object.entries(tables)) {
    const table = schemas[key];
    if (!table) continue;
    const columns = Object.keys(getTableColumns(table));
    const moneyColumns = columns.filter((name) => MONEY_CENTS_FIELDS.has(name));
    const rescaled = rows.map((row) => {
      const out = { ...row };
      for (const column of moneyColumns) {
        const amount = toNumberOrNull(row[column]);
        if (amount !== null) out[column] = rescale(amount);
      }
      return columns.includes('expenseSplitConfig')
        ? rescaleReminder(out, toNumberOrNull(row.expenseAmount), from, to)
        : out;
    });
    upgraded[key] =
      key === 'expenses'
        ? rescaleSplitGroups(rescaled, rows, from, to)
        : key === 'insuranceTermVehicles'
          ? rescalePremiumShares(rescaled, rows, from, to)
          : rescaled;
  }
  return upgraded;
}

function rescalePremiumShares(
  rows: Record<string, unknown>[],
  sourceRows: Record<string, unknown>[],
  from: number,
  to: number
) {
  const byTerm = new Map<string, number[]>();
  sourceRows.forEach((row, index) => {
    if (toNumberOrNull(row.premiumAmount) === null) return;
    const term = String(row.termId);
    byTerm.set(term, [...(byTerm.get(term) ?? []), index]);
  });
  for (const unsorted of byTerm.values()) {
    const indexes = [...unsorted].sort((a, b) =>
      String(sourceRows[a]?.vehicleId).localeCompare(String(sourceRows[b]?.vehicleId))
    );
    const amounts = indexes.map((i) => toNumberOrNull(sourceRows[i]?.premiumAmount) ?? 0);
    const total = amounts.reduce((sum, amount) => sum + amount, 0);
    const { parts } = rescaleParts(total, amounts, from, to);
    indexes.forEach((rowIndex, i) => {
      const row = rows[rowIndex];
      if (row) row.premiumAmount = parts[i];
    });
  }
  return rows;
}

export function dollarsToCents(tables: BackupTables): BackupTables {
  const upgraded: BackupTables = { ...tables };
  for (const [key, rows] of Object.entries(tables)) {
    const table = TABLE_SCHEMA_MAP[key];
    if (!table) continue;
    const moneyColumns = Object.keys(getTableColumns(table)).filter((name) =>
      MONEY_CENTS_FIELDS.has(name)
    );
    upgraded[key] = rows.map((row) => {
      const out = { ...row };
      for (const column of moneyColumns) {
        const dollars = toNumberOrNull(row[column]);
        if (dollars !== null) out[column] = dollars * 100;
      }
      return out;
    });
  }
  return upgraded;
}

export function centsToMinorUnits(tables: BackupTables, accountCurrency = 'USD'): BackupTables {
  const currency = tables.userPreferences?.[0]?.currencyUnit ?? accountCurrency;
  const scale = minorUnitScale(String(currency));
  return scale === 100 ? tables : rescaleMoneyTables(tables, 100, scale);
}
