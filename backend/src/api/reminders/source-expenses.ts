import { and, eq, getTableColumns, type SQL, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, nullColumns, sqlTrue } from '../../db/dialect';
import {
  type Expense,
  expenses,
  type Reminder,
  reminders,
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

const EXPENSE_ROW = 'expense';
const expenseKind = sql.raw(`'${EXPENSE_ROW}'`);

const noExpenseCells = sql.raw(
  Object.keys(getTableColumns(expenses))
    .map((_, i) => `null as x${i}`)
    .join(', ')
);

export function sourceExpensesQuery(reminderId: string, grantSnapshot: SQL): SQL {
  const ownerOfReminder = sql`(select ${reminders.userId} from ${reminders} where ${eq(reminders.id, reminderId)})`;
  const linked = and(
    eq(expenses.sourceType, 'reminder'),
    eq(expenses.sourceId, reminderId),
    eq(expenses.userId, ownerOfReminder)
  );
  const ownerCurrency = sql`(select ${userPreferences.currencyUnit} from ${userPreferences} where ${eq(userPreferences.userId, reminders.userId)})`;
  const parts = sql`select snap.*, ${noExpenseCells} from (${grantSnapshot}) snap union all select ${expenseKind}, null, null, null, null, null, ${nullColumns(vehicles)}, ${aliasedColumns(expenses, 'x')} from ${expenses} where ${linked}`;
  return sql`select ${aliasedColumns(reminders, 'r')}, ${ownerCurrency} as owner_currency, part.* from ${reminders} left join (${parts}) part on ${sqlTrue()} where ${eq(reminders.id, reminderId)} order by part.k, part.a, part.b, part.c`;
}

const byTime = (a: Date | null, b: Date | null): number => {
  if (a === null || b === null) return a === b ? 0 : a === null ? -1 : 1;
  return a.getTime() - b.getTime();
};

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const bySourceOrder = (a: Expense, b: Expense): number =>
  byTime(a.date, b.date) || byTime(a.createdAt, b.createdAt) || byId(a.id, b.id);

export function decodeSourceExpenses(
  rows: readonly Record<string, unknown>[],
  vehicleIds: readonly string[]
): ReminderSourceExpenses | null {
  const first = rows[0];
  if (!first) return null;
  const currency = first['owner_currency'];
  return {
    reminder: decodeAliased<Reminder>(reminders, first, 'r'),
    vehicleIds: [...vehicleIds],
    ownerCurrency: typeof currency === 'string' ? currency : null,
    grantRows: rows.filter(
      (row) => row['k'] != null && row['k'] !== EXPENSE_ROW
    ) as unknown as SnapshotRow[],
    expenses: rows
      .filter((row) => row['k'] === EXPENSE_ROW)
      .map((row) => decodeAliased<Expense>(expenses, row, 'x'))
      .sort(bySourceOrder),
  };
}
