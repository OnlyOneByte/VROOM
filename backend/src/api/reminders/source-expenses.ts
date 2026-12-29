import { and, eq, getTableColumns, type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, nullColumns, sqlTrue } from '../../db/dialect';
import {
  type Expense,
  expenses,
  type Reminder,
  reminders,
  reminderVehicles,
  userPreferences,
  vehicles,
} from '../../db/schema';
import type { SnapshotRow } from '../../permissions/grants';

export interface ReminderSourceExpenses {
  reminder: Reminder;
  vehicleIds: string[];
  ownerCurrency: string | null;
  grantRows: SnapshotRow[];
  expenses: Expense[];
}

export type GrantsOverCars = (inLinkedCars: (column: SQLWrapper) => SQL) => SQL;

const EXPENSE_ROW = 'expense';
const LINK_ROW = 'link';
const expenseKind = sql.raw(`'${EXPENSE_ROW}'`);
const linkKind = sql.raw(`'${LINK_ROW}'`);

const noExpenseCells = sql.raw(
  Object.keys(getTableColumns(expenses))
    .map((_, i) => `null as x${i}`)
    .join(', ')
);

const noExpenseValues = sql.raw(
  Object.keys(getTableColumns(expenses))
    .map(() => 'null')
    .join(', ')
);

export function sourceExpensesQuery(reminderId: string, grantsOver: GrantsOverCars): SQL {
  const ownerOfReminder = sql`(select ${reminders.userId} from ${reminders} where ${eq(reminders.id, reminderId)})`;
  const linkedCars = sql`select ${reminderVehicles.vehicleId} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, reminderId)}`;
  const linked = and(
    eq(expenses.sourceType, 'reminder'),
    eq(expenses.sourceId, reminderId),
    eq(expenses.userId, ownerOfReminder)
  );
  const ownerCurrency = sql`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${eq(userPreferences.userId, reminders.userId)})`;
  const grantRows = sql`select snap.*, ${noExpenseCells} from (${grantsOver((column) => sql`${column} in (${linkedCars})`)}) snap`;
  const linkRows = sql`select ${linkKind}, ${reminderVehicles.vehicleId}, null, null, null, null, ${nullColumns(vehicles)}, ${noExpenseValues} from ${reminderVehicles} where ${eq(reminderVehicles.reminderId, reminderId)}`;
  const expenseRows = sql`select ${expenseKind}, null, null, null, null, null, ${nullColumns(vehicles)}, ${aliasedColumns(expenses, 'x')} from ${expenses} where ${linked}`;
  const parts = sql`${grantRows} union all ${expenseRows} union all ${linkRows}`;
  return sql`select ${aliasedColumns(reminders, 'r')}, ${ownerCurrency} as owner_currency, part.* from ${reminders} left join (${parts}) part on ${sqlTrue()} where ${eq(reminders.id, reminderId)} order by part.k, part.a, part.b, part.c`;
}

const byTime = (a: Date | null, b: Date | null): number => {
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  return a.getTime() - b.getTime();
};

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const bySourceOrder = (a: Expense, b: Expense): number =>
  byTime(a.date, b.date) || byTime(a.createdAt, b.createdAt) || byId(a.id, b.id);

const isGrantRow = (row: Record<string, unknown>): boolean =>
  row['k'] != null && row['k'] !== EXPENSE_ROW && row['k'] !== LINK_ROW;

export function decodeSourceExpenses(
  rows: readonly Record<string, unknown>[]
): ReminderSourceExpenses | null {
  const first = rows[0];
  if (!first) return null;
  const currency = first['owner_currency'];
  return {
    reminder: decodeAliased<Reminder>(reminders, first, 'r'),
    vehicleIds: rows
      .filter((row) => row['k'] === LINK_ROW)
      .map((row) => String(row['a']))
      .sort(byId),
    ownerCurrency: typeof currency === 'string' ? currency : null,
    grantRows: rows.filter(isGrantRow) as unknown as SnapshotRow[],
    expenses: rows
      .filter((row) => row['k'] === EXPENSE_ROW)
      .map((row) => decodeAliased<Expense>(expenses, row, 'x'))
      .sort(bySourceOrder),
  };
}
