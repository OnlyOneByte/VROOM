import { createId } from '@paralleldrive/cuid2';
import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { type AsyncAppDatabase, type AsyncHandle, inAsyncTransaction } from '../../db/async-sqlite';
import {
  aliasedColumns,
  classifyDbError,
  countNum,
  decodeAliased,
  formatYearMonth,
  insertSelect,
  insertSelectFields,
  jsonArraySome,
  rawAll,
  sqlFalse,
  sqlTrue,
  sumNum,
  writerLock,
} from '../../db/dialect';
import {
  carChangedHands,
  ownerCurrency as currencyOfOwner,
  lockVehicles,
  ownsCar,
  ownsCars,
} from '../../db/row-locks';
import type { Expense, NewExpense, SplitMethod } from '../../db/schema';
import { expenses, odometerEntries, photos, users, vehicles } from '../../db/schema';
import {
  ConflictError,
  DatabaseError,
  ExpenseChangedError,
  NotFoundError,
  ValidationError,
} from '../../errors';
import { zonedCalendar } from '../../utils/analytics-charts';
import { getPeriodStartDate, maxOf, minOf } from '../../utils/calculations';
import { chunk, MAX_BIND_PARAMS, rowsPerInsert } from '../../utils/chunk';
import { logger } from '../../utils/logger';
import { clampPagination, type PaginatedResult } from '../../utils/pagination';
import { BaseRepository } from '../../utils/repository';
import { zonedDayWindow, zonedMidnight } from '../../utils/time-zone';
import { hiddenFinancialsScope } from '../../utils/vehicle-access';
import type { WithStoredLocation } from '../location/point';
import { expenseSplitService } from './split-service';
import { latestOf, nextUpdatedAt, nextUpdatedAtFor } from './updated-at';
import {
  type OdometerCheck,
  type OdometerNeighbours,
  odometerOrderError,
  type SplitConfig,
} from './validation';

export interface ExpenseFilters {
  vehicleId?: string;
  userId?: string;
  category?: string | string[];
  startDate?: Date;
  endDate?: Date;
  tags?: string[];
  search?: string;
  moneyScale?: number;
  timeZone?: string;
  startDateIsDay?: boolean;
  endDateIsDay?: boolean;
  hideFinancials?: boolean;
}

type ExpenseSortBy = 'date' | 'amount' | 'category';
type SortDirection = 'asc' | 'desc';

export interface PaginatedExpenseFilters extends ExpenseFilters {
  limit?: number;
  offset?: number;
  sortBy?: ExpenseSortBy;
  sortDir?: SortDirection;
}

// Sort columns are looked up here, never interpolated into SQL.
const EXPENSE_SORT_COLUMNS = {
  date: expenses.date,
  amount: expenses.expenseAmount,
  category: expenses.category,
} as const;

function assertNotChanged(stored: Date | null, expected: Date | undefined): void {
  if (expected && stored?.getTime() !== expected.getTime()) {
    throw new ExpenseChangedError(stored);
  }
}

const NEIGHBOUR_SPAN_SECONDS = 72 * 60 * 60;

interface ReadingSource {
  table: typeof expenses | typeof odometerEntries;
  at: SQLWrapper;
  value: SQLWrapper;
  base: SQL | undefined;
}

function readingSources(vehicleId: string, excludeId?: string): ReadingSource[] {
  return [
    {
      table: expenses,
      at: expenses.date,
      value: expenses.mileage,
      base: and(
        eq(expenses.vehicleId, vehicleId),
        isNotNull(expenses.mileage),
        excludeId ? ne(expenses.id, excludeId) : undefined
      ),
    },
    {
      table: odometerEntries,
      at: odometerEntries.recordedAt,
      value: odometerEntries.odometer,
      base: and(
        eq(odometerEntries.vehicleId, vehicleId),
        excludeId ? ne(odometerEntries.id, excludeId) : undefined
      ),
    },
  ];
}

function readingsNear(source: ReadingSource, side: 'before' | 'after', edge: Date): SQL {
  const { table, at, value, base } = source;
  const onSide = side === 'before' ? lt(at as never, edge) : gte(at as never, edge);
  const nearest = sql`(select ${sql.raw(side === 'before' ? 'max' : 'min')}(${at}) from ${table} where ${and(base, onSide)})`;
  const within =
    side === 'before'
      ? sql`${at} >= ${nearest} - ${sql.raw(String(NEIGHBOUR_SPAN_SECONDS))}`
      : sql`${at} < ${nearest} + ${sql.raw(String(NEIGHBOUR_SPAN_SECONDS))}`;
  return sql`select ${sql.raw(`'${side}'`)} as side, ${at} as at, ${value} as value from ${table} where ${and(base, onSide, within)}`;
}

type NearbyReading = { side: 'before' | 'after'; at: number; value: number };

function nearbyReadingsQuery(
  check: Pick<OdometerCheck, 'vehicleId' | 'date' | 'timeZone' | 'excludeId'>
): SQL {
  const day = zonedDayWindow(check.date, check.timeZone);
  const parts = readingSources(check.vehicleId, check.excludeId).flatMap((source) => [
    readingsNear(source, 'before', day.dayStart),
    readingsNear(source, 'after', day.nextDay),
  ]);
  return sql.join(parts, sql` union all `);
}

export function clearlyInOrder(check: OdometerCheck): SQL {
  return sql`not exists (select 1 from (${nearbyReadingsQuery(check)}) nearby where (nearby.side = 'before' and nearby.value >= ${check.mileage}) or (nearby.side = 'after' and nearby.value <= ${check.mileage}))`;
}

export function belowInitialMileage(check: OdometerCheck): boolean {
  return Boolean(check.initialMileage && check.mileage < check.initialMileage);
}

async function nearbyReadings(tx: AsyncHandle, check: OdometerCheck): Promise<NearbyReading[]> {
  const rows = await rawAll<{ side: 'before' | 'after'; at: unknown; value: unknown }>(
    tx,
    nearbyReadingsQuery(check)
  );
  return rows.map((row) => ({
    side: row.side,
    at: Number(row.at) * 1000,
    value: Number(row.value),
  }));
}

async function odometerNeighbours(
  tx: AsyncHandle,
  check: OdometerCheck
): Promise<OdometerNeighbours> {
  const day = zonedDayWindow(check.date, check.timeZone);
  const rows = await nearbyReadings(tx, check);
  const earlier = rows.filter((row) => row.side === 'before');
  const later = rows.filter((row) => row.side === 'after');
  const earlierDay = earlier.length
    ? zonedDayWindow(new Date(maxOf(earlier.map((row) => row.at))), check.timeZone)
    : null;
  const laterDay = later.length
    ? zonedDayWindow(new Date(minOf(later.map((row) => row.at))), check.timeZone)
    : null;
  const inEarlierDay = earlier.filter(
    (row) =>
      earlierDay && row.at >= earlierDay.dayStart.getTime() && row.at < day.dayStart.getTime()
  );
  const inLaterDay = later.filter(
    (row) => laterDay && row.at >= day.nextDay.getTime() && row.at < laterDay.nextDay.getTime()
  );
  return {
    before: inEarlierDay.length ? maxOf(inEarlierDay.map((row) => row.value)) : null,
    after: inLaterDay.length ? minOf(inLaterDay.map((row) => row.value)) : null,
  };
}

export async function assertOdometerInOrder(
  tx: AsyncHandle,
  check: OdometerCheck | null
): Promise<void> {
  if (!check) return;
  await lockVehicles(tx, [check.vehicleId]);
  await assertOdometerInOrderLocked(tx, check);
}

export async function assertOdometerInOrderLocked(
  tx: AsyncHandle,
  check: OdometerCheck | null
): Promise<void> {
  if (!check) return;
  const neighbours = await odometerNeighbours(tx, check);
  const error = odometerOrderError(check.mileage, neighbours, check.initialMileage);
  if (error) {
    throw new ValidationError(error.message, {
      messageCode: error.messageCode,
      values: error.values,
    });
  }
}

function startOfDayIfDateOnly(d: Date, timeZone: string | undefined, isDay: boolean): Date {
  if (!timeZone || !isDay) return d;
  return zonedMidnight(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), timeZone);
}

function endOfDayIfDateOnly(d: Date, timeZone: string | undefined, isDay: boolean): Date {
  if (timeZone) {
    if (!isDay) return d;
    const nextDay = zonedMidnight(
      d.getUTCFullYear(),
      d.getUTCMonth(),
      d.getUTCDate() + 1,
      timeZone
    );
    return new Date(nextDay.getTime() - 1);
  }
  const isLocalMidnight =
    d.getHours() === 0 && d.getMinutes() === 0 && d.getSeconds() === 0 && d.getMilliseconds() === 0;
  if (!isLocalMidnight) return d;
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);
}

function buildExpenseConditions(filters: ExpenseFilters): SQL[] {
  const conditions: SQL[] = [];

  if (filters.vehicleId) {
    conditions.push(eq(expenses.vehicleId, filters.vehicleId));
  }
  if (typeof filters.category === 'string') {
    conditions.push(eq(expenses.category, filters.category));
  } else if (filters.category?.length) {
    conditions.push(inArray(expenses.category, filters.category));
  }
  if (filters.startDate) {
    conditions.push(
      gte(
        expenses.date,
        startOfDayIfDateOnly(filters.startDate, filters.timeZone, filters.startDateIsDay === true)
      )
    );
  }
  if (filters.endDate) {
    conditions.push(
      lte(
        expenses.date,
        endOfDayIfDateOnly(filters.endDate, filters.timeZone, filters.endDateIsDay === true)
      )
    );
  }
  if (filters.tags?.length) {
    for (const tag of filters.tags) {
      conditions.push(jsonArraySome(expenses.tags, (element) => sql`${element} = ${tag}`));
    }
  }
  const search = filters.search?.trim();
  if (search) conditions.push(searchCondition(search, filters.moneyScale ?? 100));
  if (filters.hideFinancials) conditions.push(hiddenFinancialsScope());

  return conditions;
}

const CURRENCY_AROUND = /^\p{Sc}?\s*(.*?)\s*\p{Sc}?$/u;
const DECIMAL_TAIL = /^(.*\d)[.,](\d{1,2})$/;
const GROUPED_WHOLE = /^\d{1,3}(?<sep>[.,\s])\d{3}(?:\k<sep>\d{3})*$/;

function parseWhole(digits: string, decimalMark?: string): number | null {
  if (/^\d+$/.test(digits)) return Number(digits);
  const grouped = GROUPED_WHOLE.exec(digits);
  if (!grouped || grouped.groups?.sep === decimalMark) return null;
  return Number(digits.replace(/\D/g, ''));
}

export function parseAmountTerm(term: string): { whole: number; cents?: number } | null {
  const core = CURRENCY_AROUND.exec(term)?.[1] ?? '';
  const decimal = DECIMAL_TAIL.exec(core);
  if (decimal) {
    const whole = parseWhole(decimal[1] ?? '', core.charAt(decimal[1]?.length ?? 0));
    if (whole !== null) return { whole, cents: Number((decimal[2] ?? '').padEnd(2, '0')) };
  }
  const whole = parseWhole(core);
  return whole === null ? null : { whole };
}

const THOUSANDTHS_TAIL = /^(.*\d)[.,](\d{3})$/;
const THOUSANDTHS_SCALE = 1000;

function thousandthsCondition(term: string, scale: number): SQL | undefined {
  if (scale !== THOUSANDTHS_SCALE) return undefined;
  const core = CURRENCY_AROUND.exec(term)?.[1] ?? '';
  const tail = THOUSANDTHS_TAIL.exec(core);
  if (!tail) return undefined;
  const whole = parseWhole(tail[1] ?? '', core.charAt(tail[1]?.length ?? 0));
  if (whole === null) return undefined;
  return eq(expenses.expenseAmount, whole * scale + Number(tail[2]));
}

function parsedAmountCondition(term: string, scale: number): SQL | undefined {
  const amount = parseAmountTerm(term);
  if (!amount) return undefined;
  const whole = amount.whole * scale;
  if (amount.cents === undefined) {
    return sql`(${expenses.expenseAmount} >= ${whole} AND ${expenses.expenseAmount} < ${whole + scale})`;
  }
  const minor = (amount.cents * scale) / 100;
  return Number.isInteger(minor) ? eq(expenses.expenseAmount, whole + minor) : undefined;
}

function amountCondition(term: string, scale: number): SQL | undefined {
  const parsed = parsedAmountCondition(term, scale);
  const thousandths = thousandthsCondition(term, scale);
  if (parsed && thousandths) return sql`(${parsed} OR ${thousandths})`;
  return parsed ?? thousandths;
}

function searchCondition(search: string, scale: number): SQL {
  const escaped = search.toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`);
  const pattern = `%${escaped}%`;
  const like = (column: SQL) => sql`lower(${column}) LIKE ${pattern} ESCAPE '\\'`;
  const amount = amountCondition(search, scale);
  return sql`(${like(sql`${expenses.description}`)}
    OR ${like(sql`${expenses.category}`)}
    OR ${like(sql`${expenses.location}`)}
    OR ${jsonArraySome(expenses.tags, like)}
    OR EXISTS (SELECT 1 FROM ${vehicles} WHERE ${vehicles.id} = ${expenses.vehicleId}
      AND (${like(sql`${vehicles.nickname}`)} OR ${like(sql`${vehicles.make}`)} OR ${like(sql`${vehicles.model}`)}))
    ${amount ? sql`OR ${amount}` : sql``})`;
}

export type { PaginatedResult } from '../../utils/pagination';

interface ExpenseSummaryFilters {
  userId: string;
  vehicleId?: string;
  period?: '7d' | '30d' | '90d' | '1y' | 'all';
  timeZone?: string;
  hideFinancials?: boolean;
}

export interface ExpenseSummary {
  totalAmount: number;
  expenseCount: number;
  monthlyAverage: number;
  recentAmount: number;
  categoryBreakdown: Array<{ category: string; amount: number; count: number }>;
  monthlyTrend: Array<{ period: string; amount: number; count: number }>;
  costBuckets: CostBuckets;
}

export const OWNERSHIP_CATEGORIES = ['financial', 'regulatory'] as const;

export interface CostBucketTotals {
  ownershipTotal: number;
  runningTotal: number;
}

export interface VehicleCostBuckets extends CostBucketTotals {
  vehicleId: string;
  previous: CostBucketTotals | null;
}

export interface CostBuckets extends CostBucketTotals {
  previous: CostBucketTotals | null;
  byVehicle: VehicleCostBuckets[];
}

function summaryVisibility(filters: ExpenseSummaryFilters): SQL[] {
  return buildExpenseConditions({
    vehicleId: filters.vehicleId,
    hideFinancials: filters.hideFinancials,
  });
}

function sumBuckets(rows: CostBucketTotals[]): CostBucketTotals {
  return rows.reduce(
    (acc, row) => ({
      ownershipTotal: acc.ownershipTotal + row.ownershipTotal,
      runningTotal: acc.runningTotal + row.runningTotal,
    }),
    { ownershipTotal: 0, runningTotal: 0 }
  );
}

interface SummaryWindow {
  start: Date | null;
  previousStart: Date | null;
  recentStart: Date;
}

interface SummaryGroup {
  vehicleId: string;
  category: string;
  month: Date | string;
  periodAmount: number;
  periodCount: number;
  recentAmount: number;
  bucketCount: number;
  previousAmount: number;
}

function summaryWindow(period: NonNullable<ExpenseSummaryFilters['period']>, now: Date) {
  const start = getPeriodStartDate(period, now);
  return {
    start,
    previousStart: start ? new Date(start.getTime() - (now.getTime() - start.getTime())) : null,
    recentStart: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000),
  };
}

type Tally = { amount: number; count: number };

function addTo(map: Map<string, Tally>, key: string, amount: number, count: number): void {
  const bucket = map.get(key) ?? { amount: 0, count: 0 };
  bucket.amount += amount;
  bucket.count += count;
  map.set(key, bucket);
}

function summarize(
  groups: readonly SummaryGroup[],
  window: SummaryWindow,
  timeZone: string | undefined
): ExpenseSummary {
  const calendar = zonedCalendar(timeZone);
  const categories = new Map<string, Tally>();
  const months = new Map<string, Tally>();
  let totalAmount = 0;
  let expenseCount = 0;
  let recentAmount = 0;
  for (const group of groups) {
    recentAmount += Number(group.recentAmount) || 0;
    const count = Number(group.periodCount) || 0;
    if (count === 0) continue;
    const amount = Number(group.periodAmount) || 0;
    totalAmount += amount;
    expenseCount += count;
    addTo(categories, group.category, amount, count);
    const month =
      group.month instanceof Date ? calendar.day(group.month).slice(0, 7) : String(group.month);
    addTo(months, month, amount, count);
  }
  const monthlyTrend = [...months.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([period, bucket]) => ({ period, ...bucket }));
  return {
    totalAmount,
    expenseCount,
    monthlyAverage: computeMonthlyAverage(totalAmount, monthlyTrend),
    recentAmount,
    categoryBreakdown: [...categories.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([category, bucket]) => ({ category, ...bucket })),
    monthlyTrend,
    costBuckets: costBucketsOf(groups, window.start !== null),
  };
}

function costBucketsOf(groups: readonly SummaryGroup[], hasPrevious: boolean): CostBuckets {
  const isOwnership = (category: string) =>
    (OWNERSHIP_CATEGORIES as readonly string[]).includes(category);
  const vehicles = new Map<string, { current: CostBucketTotals; previous: CostBucketTotals }>();
  for (const group of groups) {
    if ((Number(group.bucketCount) || 0) === 0) continue;
    const entry = vehicles.get(group.vehicleId) ?? {
      current: { ownershipTotal: 0, runningTotal: 0 },
      previous: { ownershipTotal: 0, runningTotal: 0 },
    };
    const key = isOwnership(group.category) ? 'ownershipTotal' : 'runningTotal';
    entry.current[key] += Number(group.periodAmount) || 0;
    entry.previous[key] += Number(group.previousAmount) || 0;
    vehicles.set(group.vehicleId, entry);
  }
  const byVehicle = [...vehicles.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([vehicleId, entry]) => ({
      vehicleId,
      ...entry.current,
      previous: hasPrevious ? entry.previous : null,
    }));
  return {
    ...sumBuckets(byVehicle),
    previous: hasPrevious
      ? sumBuckets(byVehicle.map((row) => row.previous ?? zeroBuckets()))
      : null,
    byVehicle,
  };
}

function zeroBuckets(): CostBucketTotals {
  return { ownershipTotal: 0, runningTotal: 0 };
}

function computeMonthlyAverage(
  totalAmount: number,
  monthlyTrend: Array<{ period: string }>
): number {
  if (monthlyTrend.length === 0) return 0;
  const firstMonth = monthlyTrend[0]?.period;
  const lastMonth = monthlyTrend[monthlyTrend.length - 1]?.period;
  if (!firstMonth || !lastMonth) return 0;
  const [firstYear, firstMon] = firstMonth.split('-').map(Number) as [number, number];
  const [lastYear, lastMon] = lastMonth.split('-').map(Number) as [number, number];
  const calendarMonths = (lastYear - firstYear) * 12 + (lastMon - firstMon) + 1;
  return totalAmount / Math.max(calendarMonths, 1);
}

function replayFor(existing: Expense, vehicleId: string): Expense {
  if (existing.vehicleId !== vehicleId) {
    throw new ConflictError('This request was already used for a different expense');
  }
  return existing;
}

interface ImportRowKeys {
  clientId?: string | null;
  legacyClientId?: string;
  aliasClientId?: string;
}

interface ImportKeySets {
  seen: Set<string>;
  stored: Set<string>;
}

function isImportDuplicate(row: ImportRowKeys, keys: ImportKeySets): boolean {
  const { clientId, legacyClientId, aliasClientId } = row;
  if (clientId && keys.seen.has(clientId)) return true;
  if (legacyClientId && keys.stored.has(legacyClientId)) return true;
  return !!aliasClientId && keys.stored.has(aliasClientId);
}

type ImportRow = NewExpense & { legacyClientId?: string; aliasClientId?: string };

interface LegacyKeyUpgrade {
  from: string;
  to: string;
}

interface ImportPlan {
  inserts: NewExpense[];
  upgrades: LegacyKeyUpgrade[];
}

function planLegacyUpgrade(row: ImportRowKeys, keys: ImportKeySets): LegacyKeyUpgrade | null {
  const { clientId, legacyClientId } = row;
  if (!clientId || !legacyClientId || keys.seen.has(clientId)) return null;
  if (!keys.stored.has(legacyClientId)) return null;
  keys.stored.delete(legacyClientId);
  keys.seen.delete(legacyClientId);
  keys.stored.add(clientId);
  keys.seen.add(clientId);
  return { from: legacyClientId, to: clientId };
}

function planImport(rows: readonly ImportRow[], userId: string, stored: Set<string>): ImportPlan {
  const keys: ImportKeySets = { seen: new Set(stored), stored };
  const plan: ImportPlan = { inserts: [], upgrades: [] };
  for (const { legacyClientId, aliasClientId, ...row } of rows) {
    const rowKeys = { clientId: row.clientId, legacyClientId, aliasClientId };
    if (isImportDuplicate(rowKeys, keys)) {
      const upgrade = planLegacyUpgrade(rowKeys, keys);
      if (upgrade) plan.upgrades.push(upgrade);
      continue;
    }
    plan.inserts.push({ ...row, userId });
    if (row.clientId) keys.seen.add(row.clientId);
  }
  return plan;
}

function importKeysOf(rows: readonly ImportRow[]): string[] {
  const wanted = new Set<string>();
  for (const { clientId, legacyClientId, aliasClientId } of rows) {
    for (const key of [clientId, legacyClientId, aliasClientId]) if (key) wanted.add(key);
  }
  return [...wanted];
}

async function storedImportKeys(
  db: AsyncHandle,
  userId: string,
  rows: readonly ImportRow[]
): Promise<Set<string>> {
  const stored = new Set<string>();
  for (const batch of chunk(importKeysOf(rows), MAX_BIND_PARAMS - 1)) {
    const found = await db
      .select({ clientId: expenses.clientId })
      .from(expenses)
      .where(and(eq(expenses.userId, userId), inArray(expenses.clientId, batch)));
    for (const row of found) if (row.clientId) stored.add(row.clientId);
  }
  return stored;
}

const BIND_PARAMS_PER_UPGRADE = 3;
export const IMPORT_UPGRADES_PER_UPDATE = rowsPerInsert(BIND_PARAMS_PER_UPGRADE);

function upgradeBatchesWithoutKeyChains(
  upgrades: readonly LegacyKeyUpgrade[]
): LegacyKeyUpgrade[][] {
  const batches: LegacyKeyUpgrade[][] = [];
  let batch: LegacyKeyUpgrade[] = [];
  let keys = new Set<string>();
  for (const upgrade of upgrades) {
    const overlaps = keys.has(upgrade.from) || keys.has(upgrade.to);
    if (overlaps || batch.length === IMPORT_UPGRADES_PER_UPDATE) {
      batches.push(batch);
      batch = [];
      keys = new Set();
    }
    batch.push(upgrade);
    keys.add(upgrade.from).add(upgrade.to);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

async function upgradeLegacyKeys(
  tx: AsyncHandle,
  userId: string,
  batch: readonly LegacyKeyUpgrade[]
): Promise<void> {
  const froms = batch.map((upgrade) => upgrade.from);
  const scope = and(eq(expenses.userId, userId), inArray(expenses.clientId, froms));
  const renamed = sql.join(
    batch.map((upgrade) => sql`when ${upgrade.from} then ${upgrade.to}`),
    sql` `
  );
  await tx
    .update(expenses)
    .set({
      clientId: sql`case ${expenses.clientId} ${renamed} end`,
      updatedAt: await nextUpdatedAtFor(tx, scope),
    })
    .where(scope);
}

const EXPENSE_COLUMNS = Object.values(getTableColumns(expenses));
export const IMPORT_ROWS_PER_INSERT = rowsPerInsert(EXPENSE_COLUMNS.length + 1);

function ownerCurrencyOf(userId: string, fallbackCurrency: string): SQL {
  return currencyOfOwner(userId, fallbackCurrency);
}

async function insertImportBatch(
  db: AsyncHandle,
  batch: readonly NewExpense[],
  userId: string,
  currency: { seen: string; fallback: string }
): Promise<number> {
  const columns = sql.join(
    EXPENSE_COLUMNS.map((column) => sql.identifier(column.name)),
    sql`, `
  );
  const values = sql.join(
    batch.map(
      (row) => sql`(${sql.join(Object.values(insertSelectFields(expenses, row)), sql`, `)})`
    ),
    sql`, `
  );
  const ownerCurrency = ownerCurrencyOf(userId, currency.fallback);
  const inserted = await rawAll<{ id: string }>(
    db,
    sql`insert into ${expenses} (${columns}) select * from (values ${values}) as v where ${ownerCurrency} = ${currency.seen} on conflict (${sql.identifier('user_id')}, ${sql.identifier('client_id')}) where ${sql.identifier('client_id')} is not null do nothing returning ${sql.identifier('id')}`
  );
  if (inserted.length === 0) {
    const [now] = await rawAll<{ currency: string }>(db, sql`select ${ownerCurrency} as currency`);
    if (now?.currency !== currency.seen) {
      throw new ConflictError(
        'The currency changed while this was being saved. Reload and try again'
      );
    }
  }
  return inserted.length;
}

function splitCars(config: SplitConfig): string[] {
  return config.method === 'even'
    ? config.vehicleIds
    : config.allocations.map((allocation) => allocation.vehicleId);
}

function stillOwnedBy(ownerId: string, vehicleId: string | undefined): SQL | undefined {
  return and(eq(expenses.userId, ownerId), ownsCar(vehicleId ?? expenses.vehicleId, ownerId));
}

function refusedEdit(now: { updatedAt: Date | null } | undefined, expected?: Date): Error {
  if (!now) return new NotFoundError('Resource');
  if (expected && now.updatedAt?.getTime() !== expected.getTime()) {
    return new ExpenseChangedError(now.updatedAt);
  }
  return carChangedHands();
}

export class ExpenseRepository extends BaseRepository<Expense, NewExpense> {
  constructor(db: AsyncAppDatabase) {
    super(db, expenses);
  }

  async findByIdAndUserId(id: string, userId: string): Promise<Expense | null> {
    const result = await this.db
      .select()
      .from(expenses)
      .where(and(eq(expenses.id, id), eq(expenses.userId, userId)))
      .limit(1);
    return result[0] ?? null;
  }

  private sourceScope(sourceType: string, sourceId: string, userId: string): SQL | undefined {
    return and(
      eq(expenses.sourceType, sourceType),
      eq(expenses.sourceId, sourceId),
      eq(expenses.userId, userId)
    );
  }

  async findBySource(sourceType: string, sourceId: string, userId: string): Promise<Expense[]> {
    return this.db
      .select()
      .from(expenses)
      .where(this.sourceScope(sourceType, sourceId, userId))
      .orderBy(asc(expenses.date));
  }

  async findIdsByVehicleId(vehicleId: string): Promise<string[]> {
    return this.findIdsByColumn(expenses.vehicleId, vehicleId);
  }

  private groupOwnedBy(groupId: string, userId: string): SQL | undefined {
    return and(eq(expenses.groupId, groupId), eq(expenses.userId, userId));
  }

  async findIdsByGroupId(groupId: string, userId: string): Promise<string[]> {
    const rows = await this.db
      .select({ id: expenses.id })
      .from(expenses)
      .where(this.groupOwnedBy(groupId, userId));
    return rows.map((r) => r.id);
  }

  async getSplitGroupAccessInfo(
    groupId: string,
    requesterId: string
  ): Promise<{
    vehicleIds: string[];
    ownerId: string;
    authors: (string | null)[];
    sourceType: string | null;
    category: string;
  } | null> {
    const rows = await this.db
      .select({
        vehicleId: expenses.vehicleId,
        userId: expenses.userId,
        createdBy: expenses.createdBy,
        sourceType: expenses.sourceType,
        category: expenses.category,
      })
      .from(expenses)
      .where(eq(expenses.groupId, groupId));
    const owners = new Set(rows.map((r) => r.userId));
    const ownerId = owners.has(requesterId)
      ? requesterId
      : owners.size === 1
        ? rows[0]?.userId
        : undefined;
    const own = rows.filter((r) => r.userId === ownerId);
    if (!ownerId || own.length === 0) return null;
    return {
      vehicleIds: [...new Set(own.map((r) => r.vehicleId))],
      ownerId,
      authors: [...new Set(own.map((r) => r.createdBy))],
      sourceType: own[0].sourceType,
      category: own[0].category,
    };
  }

  async findByClientId(clientId: string, userId: string): Promise<Expense | null> {
    const result = await this.db
      .select()
      .from(expenses)
      .where(and(eq(expenses.clientId, clientId), eq(expenses.userId, userId)))
      .limit(1);
    return result[0] ?? null;
  }

  async findClientIds(clientIds: string[], userId: string): Promise<Set<string>> {
    if (clientIds.length === 0) return new Set();
    const rows = await this.db
      .select({ clientId: expenses.clientId })
      .from(expenses)
      .where(and(inArray(expenses.clientId, clientIds), eq(expenses.userId, userId)));
    return new Set(rows.map((row) => row.clientId).filter((id): id is string => id !== null));
  }

  async findReplay(clientId: string, userId: string, vehicleId: string): Promise<Expense | null> {
    const existing = await this.findByClientId(clientId, userId);
    return existing && replayFor(existing, vehicleId);
  }

  async createIdempotent(
    data: WithStoredLocation<NewExpense>,
    odometer: OdometerCheck | null = null
  ): Promise<Expense> {
    const create = async () => {
      await assertOdometerInOrder(this.db, odometer);
      const [created] = await rawAll<Record<string, unknown>>(
        this.db,
        sql`${insertSelect(expenses, data, sql`where ${ownsCar(data.vehicleId, data.userId)}`)} on conflict do nothing returning ${aliasedColumns(expenses, 'e')}`
      );
      if (created) return decodeAliased<Expense>(expenses, created, 'e');
      const existing = data.clientId && (await this.findByClientId(data.clientId, data.userId));
      if (!existing) throw carChangedHands();
      return replayFor(existing, data.vehicleId);
    };
    return inAsyncTransaction() ? create() : this.db.transaction(create);
  }

  async createIfCurrency(
    data: WithStoredLocation<NewExpense>,
    currency: string,
    fallbackCurrency: string
  ): Promise<Expense | null> {
    const ownerCurrency = currencyOfOwner(users.id, fallbackCurrency);
    const [created] = await this.db
      .insert(expenses)
      .select(
        (qb) =>
          qb
            .select(insertSelectFields(expenses, data))
            .from(users)
            .where(
              and(
                eq(users.id, data.userId),
                sql`${ownerCurrency} = ${currency}`,
                ownsCar(data.vehicleId, data.userId)
              )
            ) as never
      )
      .onConflictDoNothing()
      .returning();
    return created ?? null;
  }

  async updateIfUnchanged(
    id: string,
    data: Partial<WithStoredLocation<NewExpense>>,
    seen: { updatedAt: Date | null; ownerId: string; currency: string; fallbackCurrency: string }
  ): Promise<Expense | null> {
    const ownerCurrency = currencyOfOwner(expenses.userId, seen.fallbackCurrency);
    const [updated] = await this.db
      .update(expenses)
      .set({ ...data, updatedAt: nextUpdatedAt([seen.updatedAt]) })
      .where(
        and(
          eq(expenses.id, id),
          seen.updatedAt ? eq(expenses.updatedAt, seen.updatedAt) : isNull(expenses.updatedAt),
          isNull(expenses.groupId),
          sql`${ownerCurrency} = ${seen.currency}`,
          stillOwnedBy(seen.ownerId, data.vehicleId)
        )
      )
      .returning();
    return updated ?? null;
  }

  async update(
    id: string,
    data: Partial<WithStoredLocation<NewExpense>>,
    odometer: OdometerCheck | null = null,
    expectedUpdatedAt?: Date,
    ownerId?: string
  ): Promise<Expense> {
    return this.db.transaction(async (tx) => {
      const storedVersion = async () => {
        const [row] = await tx
          .select({
            updatedAt: expenses.updatedAt,
            groupId: expenses.groupId,
            userId: expenses.userId,
          })
          .from(expenses)
          .where(eq(expenses.id, id));
        return row;
      };
      const current = await storedVersion();
      if (!current) throw new NotFoundError('Resource');
      assertNotChanged(current.updatedAt, expectedUpdatedAt);
      await assertOdometerInOrder(tx, odometer);
      const legTimes = current.groupId
        ? (
            await tx
              .select({ updatedAt: expenses.updatedAt })
              .from(expenses)
              .where(this.groupOwnedBy(current.groupId, current.userId))
          ).map((leg) => leg.updatedAt)
        : [];
      const [updated] = await tx
        .update(expenses)
        .set({ ...data, updatedAt: nextUpdatedAt([current.updatedAt, ...legTimes]) })
        .where(
          and(
            eq(expenses.id, id),
            expectedUpdatedAt ? eq(expenses.updatedAt, expectedUpdatedAt) : undefined,
            ownerId ? stillOwnedBy(ownerId, data.vehicleId) : undefined
          )
        )
        .returning();
      if (!updated) throw refusedEdit(await storedVersion(), expectedUpdatedAt);
      return updated;
    });
  }

  async delete(id: string, expectedUpdatedAt?: Date): Promise<void> {
    const deleted = await this.db
      .delete(expenses)
      .where(
        and(
          eq(expenses.id, id),
          expectedUpdatedAt ? eq(expenses.updatedAt, expectedUpdatedAt) : undefined
        )
      )
      .returning({ id: expenses.id });
    if (deleted.length > 0) return;
    const [now] = await this.db
      .select({ updatedAt: expenses.updatedAt })
      .from(expenses)
      .where(eq(expenses.id, id));
    if (!now) throw new NotFoundError('Resource');
    throw new ExpenseChangedError(now.updatedAt);
  }

  async importExpenses(
    rows: ImportRow[],
    userId: string,
    currency: { seen: string; fallback: string }
  ): Promise<{ imported: number; duplicates: number }> {
    if (rows.length === 0) return { imported: 0, duplicates: 0 };
    try {
      return await this.db.transaction(async (tx) => {
        const lock = writerLock(`expense-import:${userId}`);
        if (lock) await rawAll(tx, lock);
        const plan = planImport(rows, userId, await storedImportKeys(tx, userId, rows));
        for (const batch of upgradeBatchesWithoutKeyChains(plan.upgrades))
          await upgradeLegacyKeys(tx, userId, batch);
        let imported = 0;
        for (const batch of chunk(plan.inserts, IMPORT_ROWS_PER_INSERT))
          imported += await insertImportBatch(tx, batch, userId, currency);
        return { imported, duplicates: rows.length - imported };
      });
    } catch (error) {
      if (error instanceof ConflictError) throw error;
      if (classifyDbError(error) === 'unique') {
        logger.warn('Import hit a unique index', {
          userId,
          rowCount: rows.length,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new ConflictError('These expenses changed during the import. Try the import again');
      }
      logger.error('Failed to import expenses', {
        userId,
        rowCount: rows.length,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to import expenses', error);
    }
  }

  async findPaginated(filters: PaginatedExpenseFilters): Promise<PaginatedResult<Expense>> {
    try {
      const { limit, offset } = clampPagination(filters);

      const conditions = buildExpenseConditions(filters);

      const baseWhere = and(eq(expenses.userId, filters.userId ?? ''), ...conditions);

      const sortColumn = EXPENSE_SORT_COLUMNS[filters.sortBy ?? 'date'];
      const dir = filters.sortDir === 'asc' ? asc : desc;
      const rows = await this.db
        .select({ expense: expenses, total: sql<number>`count(*) over ()` })
        .from(expenses)
        .where(baseWhere)
        .orderBy(dir(sortColumn), dir(expenses.id))
        .limit(limit)
        .offset(offset);

      const counted = async () =>
        (await this.db.select({ count: countNum() }).from(expenses).where(baseWhere))[0]?.count ??
        0;
      const first = rows[0];
      const totalCount = first ? Number(first.total) : offset > 0 ? await counted() : 0;

      return {
        data: rows.map((row) => row.expense),
        totalCount,
      };
    } catch (error) {
      logger.error('Failed to find paginated expenses', {
        filters,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to find paginated expenses', error);
    }
  }

  async findAll(filters: ExpenseFilters): Promise<Expense[]> {
    try {
      const conditions = buildExpenseConditions(filters);

      const result = await this.db
        .select()
        .from(expenses)
        .where(and(eq(expenses.userId, filters.userId ?? ''), ...conditions))
        .orderBy(desc(expenses.date), desc(expenses.id));

      return result;
    } catch (error) {
      logger.error('Failed to find expenses', {
        filters,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to find expenses', error);
    }
  }

  async getMonthlyTotals(
    filters: ExpenseFilters
  ): Promise<Array<{ month: string; amount: number; count: number }>> {
    const rows = await this.db
      .select({ date: expenses.date, amount: expenses.expenseAmount })
      .from(expenses)
      .where(and(eq(expenses.userId, filters.userId ?? ''), ...buildExpenseConditions(filters)));
    const calendar = zonedCalendar(filters.timeZone);
    const months = new Map<string, { amount: number; count: number }>();
    for (const row of rows) {
      const month = calendar.day(row.date).slice(0, 7);
      const bucket = months.get(month) ?? { amount: 0, count: 0 };
      bucket.amount += row.amount;
      bucket.count += 1;
      months.set(month, bucket);
    }
    return [...months.entries()]
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([month, bucket]) => ({ month, ...bucket }));
  }

  async countAll(filters: Pick<ExpenseSummaryFilters, 'userId' | 'vehicleId' | 'hideFinancials'>) {
    try {
      const [row] = await this.db
        .select({ expenseCount: countNum() })
        .from(expenses)
        .where(and(eq(expenses.userId, filters.userId), ...summaryVisibility(filters)));
      return Number(row?.expenseCount) || 0;
    } catch (error) {
      throw new DatabaseError('Failed to count expenses', error);
    }
  }

  async getSummary(filters: ExpenseSummaryFilters): Promise<ExpenseSummary> {
    try {
      const now = new Date();
      const window = summaryWindow(filters.period ?? 'all', now);
      const groups = await this.summaryGroups(filters, window);
      return summarize(groups, window, filters.timeZone);
    } catch (error) {
      logger.error('Failed to get expense summary', {
        filters,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to get expense summary', error);
    }
  }

  private async summaryGroups(
    filters: ExpenseSummaryFilters,
    window: SummaryWindow
  ): Promise<SummaryGroup[]> {
    const { start, previousStart, recentStart } = window;
    const earliest = previousStart
      ? new Date(Math.min(previousStart.getTime(), recentStart.getTime()))
      : null;
    const conditions: SQL[] = [eq(expenses.userId, filters.userId), ...summaryVisibility(filters)];
    if (earliest) conditions.push(gte(expenses.date, earliest));
    const inPeriod = start ? gte(expenses.date, start) : sqlTrue();
    const inBuckets = previousStart ? gte(expenses.date, previousStart) : sqlTrue();
    const inPrevious = start ? sql`${inBuckets} AND ${lt(expenses.date, start)}` : sqlFalse();
    const amountWhen = (when: SQL) =>
      sumNum(sql`CASE WHEN ${when} THEN ${expenses.expenseAmount} ELSE 0 END`);
    const countWhen = (when: SQL) => sumNum(sql`CASE WHEN ${when} THEN 1 ELSE 0 END`);
    const month = filters.timeZone ? expenses.date : formatYearMonth(expenses.date);
    const rows = await this.db
      .select({
        vehicleId: expenses.vehicleId,
        category: expenses.category,
        month,
        periodAmount: amountWhen(inPeriod),
        periodCount: countWhen(inPeriod),
        recentAmount: amountWhen(gte(expenses.date, window.recentStart)),
        bucketCount: countWhen(inBuckets),
        previousAmount: amountWhen(inPrevious),
      })
      .from(expenses)
      .where(and(...conditions))
      .groupBy(expenses.vehicleId, expenses.category, month);
    return rows.map((row) => ({ ...row, month: row.month as Date | string }));
  }

  // photo-service imports this module, so receipt file removal has to stay with the caller.
  async deleteBySource(sourceType: string, sourceId: string, userId: string): Promise<number> {
    try {
      return await this.db.transaction(async (tx) => {
        const linked = await tx
          .select({ id: expenses.id })
          .from(expenses)
          .where(this.sourceScope(sourceType, sourceId, userId));
        if (linked.length === 0) return 0;
        const linkedIds = linked.map((e) => e.id);
        await tx
          .delete(photos)
          .where(and(eq(photos.entityType, 'expense'), inArray(photos.entityId, linkedIds)));
        await tx.delete(expenses).where(this.sourceScope(sourceType, sourceId, userId));
        return linked.length;
      });
    } catch (error) {
      logger.error('Failed to delete expenses by source', {
        sourceType,
        sourceId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to delete expenses by source', error);
    }
  }

  async clearSource(
    sourceType: string,
    sourceId: string,
    userId: string,
    handle?: AsyncHandle
  ): Promise<number> {
    try {
      const scope = this.sourceScope(sourceType, sourceId, userId);
      const clear = async (tx: AsyncHandle) =>
        tx
          .update(expenses)
          .set({ sourceType: null, sourceId: null, updatedAt: await nextUpdatedAtFor(tx, scope) })
          .where(scope)
          .returning({ id: expenses.id });
      const result = handle ? await clear(handle) : await this.db.transaction(clear);

      return result.length;
    } catch (error) {
      logger.error('Failed to clear source on expenses', {
        sourceType,
        sourceId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to clear source on expenses', error);
    }
  }

  async createSplitExpense(
    data: {
      splitConfig: SplitConfig;
      category: string;
      tags?: string[];
      date: Date;
      description?: string;
      totalAmount: number;
      sourceType?: string;
      sourceId?: string;
    },
    {
      ownerId,
      createdBy,
      payerFor,
    }: {
      ownerId: string;
      createdBy: string | null;
      payerFor?: (vehicleId: string) => string | null;
    }
  ): Promise<Expense[]> {
    try {
      const allocations = expenseSplitService.computeAllocations(
        data.splitConfig,
        data.totalAmount
      );
      const splitMethod: SplitMethod = data.splitConfig.method;

      return await this.db.transaction(async (tx) => {
        const groupId = createId();

        return expenseSplitService.createSiblings(tx, {
          groupId,
          userId: ownerId,
          createdBy,
          splitMethod,
          groupTotal: data.totalAmount,
          allocations,
          category: data.category,
          date: data.date,
          tags: data.tags,
          description: data.description,
          sourceType: data.sourceType,
          sourceId: data.sourceId,
          payerFor,
        });
      });
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ConflictError) throw error;
      logger.error('Failed to create split expense', {
        ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to create split expense', error);
    }
  }

  async createSplitExpenseIfCurrency(
    data: Parameters<ExpenseRepository['createSplitExpense']>[0],
    owner: Parameters<ExpenseRepository['createSplitExpense']>[1],
    currency: string,
    fallbackCurrency: string
  ): Promise<Expense[] | null> {
    const rows = expenseSplitService.siblingRows({
      groupId: createId(),
      userId: owner.ownerId,
      createdBy: owner.createdBy,
      splitMethod: data.splitConfig.method,
      groupTotal: data.totalAmount,
      allocations: expenseSplitService.computeAllocations(data.splitConfig, data.totalAmount),
      category: data.category,
      date: data.date,
      tags: data.tags,
      description: data.description,
      sourceType: data.sourceType,
      sourceId: data.sourceId,
      payerFor: owner.payerFor,
    });
    if (rows.length === 0) return null;
    const ownerCurrency = currencyOfOwner(users.id, fallbackCurrency);
    const cars = rows.map((row) => row.vehicleId);
    const guard = sql`from ${users} where ${and(eq(users.id, owner.ownerId), sql`${ownerCurrency} = ${currency}`, ownsCars(cars, owner.ownerId))}`;
    const columns = sql.join(
      Object.values(getTableColumns(expenses)).map((column) => sql.identifier(column.name)),
      sql`, `
    );
    const selects = rows.map(
      (row) =>
        sql`select ${sql.join(Object.values(insertSelectFields(expenses, row)), sql`, `)} ${guard}`
    );
    try {
      const inserted = await rawAll<Record<string, unknown>>(
        this.db,
        sql`insert into ${expenses} (${columns}) ${sql.join(selects, sql` union all `)} returning ${aliasedColumns(expenses, 'e')}`
      );
      if (inserted.length === 0) return null;
      const byId = new Map(
        inserted.map((row) => {
          const expense = decodeAliased<Expense>(expenses, row, 'e');
          return [expense.id, expense] as const;
        })
      );
      return rows.flatMap((row) => byId.get(row.id as string) ?? []);
    } catch (error) {
      logger.error('Failed to create split expense', {
        ownerId: owner.ownerId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to create split expense', error);
    }
  }

  async getSplitExpense(groupId: string, userId: string): Promise<Expense[]> {
    const siblings = await this.db
      .select()
      .from(expenses)
      .where(this.groupOwnedBy(groupId, userId));

    if (siblings.length === 0) {
      throw new NotFoundError('Split expense');
    }

    return siblings;
  }

  async deleteSplitExpense(groupId: string, userId: string): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const siblings = await tx
          .select({ id: expenses.id })
          .from(expenses)
          .where(this.groupOwnedBy(groupId, userId));
        if (siblings.length === 0) throw new NotFoundError('Split expense');
        const siblingIds = siblings.map((s) => s.id);
        await tx
          .delete(photos)
          .where(and(eq(photos.entityType, 'expense'), inArray(photos.entityId, siblingIds)));
        await tx.delete(expenses).where(this.groupOwnedBy(groupId, userId));
      });
    } catch (error) {
      if (error instanceof NotFoundError) throw error;
      logger.error('Failed to delete split expense', {
        groupId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to delete split expense', error);
    }
  }

  async updateSplitExpense(
    groupId: string,
    data: { splitConfig: SplitConfig; totalAmount?: number },
    userId: string,
    expectedUpdatedAt?: Date
  ): Promise<Expense[]> {
    try {
      return await this.db.transaction(async (tx) => {
        const owned = ownsCars(splitCars(data.splitConfig), userId);
        const rows = await tx
          .select({ leg: expenses, owned: sql<number>`case when ${owned} then 1 else 0 end` })
          .from(expenses)
          .where(this.groupOwnedBy(groupId, userId))
          .orderBy(asc(expenses.createdAt), asc(expenses.id));
        const [firstOld, ...restOld] = rows.map((row) => row.leg);
        if (!firstOld) {
          throw new NotFoundError('Split expense');
        }
        const legTimes = [firstOld, ...restOld].map((leg) => leg.updatedAt);
        assertNotChanged(latestOf(legTimes), expectedUpdatedAt);
        if (Number(rows[0]?.owned) !== 1) throw carChangedHands();

        const totalAmount =
          data.splitConfig.method === 'absolute'
            ? data.splitConfig.allocations.reduce((sum, a) => sum + a.amount, 0)
            : (data.totalAmount ?? firstOld.groupTotal ?? firstOld.expenseAmount);

        return expenseSplitService.updateSiblings(tx, {
          groupId,
          existing: [firstOld, ...restOld],
          createdBy: firstOld.createdBy,
          splitMethod: data.splitConfig.method,
          groupTotal: totalAmount,
          allocations: expenseSplitService.computeAllocations(data.splitConfig, totalAmount),
          updatedAt: nextUpdatedAt(legTimes),
        });
      });
    } catch (error) {
      if (
        error instanceof NotFoundError ||
        error instanceof ExpenseChangedError ||
        error instanceof ConflictError
      ) {
        throw error;
      }
      logger.error('Failed to update split expense', {
        groupId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new DatabaseError('Failed to update split expense', error);
    }
  }
}
