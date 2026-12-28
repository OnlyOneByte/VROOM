import { eq, sql } from 'drizzle-orm';
import { aliasedColumns, decodeAliased, rawAll, sqlTrue } from '../../db/dialect';
import type { AppHandle } from '../../db/handle';
import {
  type Expense,
  expenses,
  sessions,
  type UserPreferences,
  userPreferences,
  users,
} from '../../db/schema';
import {
  isExpenseCars,
  type SnapshotCars,
  type SnapshotRow,
  snapshotUnion,
} from '../../permissions/grants';
import { storedSessionId } from './session-id';
import { demoRoleExists, lookupFromRow, type SessionLookup } from './session-store';

export interface PrefetchedSession {
  storedId: string;
  lookup: SessionLookup;
  grantRows: SnapshotRow[];
  preferences: UserPreferences | null;
  expense: Expense | null;
}

export async function sessionWithGrants(
  db: AppHandle,
  sessionId: string,
  vehicleIds: SnapshotCars
): Promise<PrefetchedSession> {
  const storedId = storedSessionId(sessionId);
  const expenseId = isExpenseCars(vehicleIds) ? vehicleIds.expenseId : null;
  const expenseCells = expenseId ? sql`, ${aliasedColumns(expenses, 'x')}` : sql``;
  const expenseJoin = expenseId
    ? sql` left join ${expenses} on ${eq(expenses.id, expenseId)}`
    : sql``;
  const userRef = sql`(select ${sessions.userId} from ${sessions} where ${eq(sessions.id, storedId)})`;
  const rows = await rawAll<Record<string, unknown>>(
    db,
    sql`select ${aliasedColumns(sessions, 's')}, ${aliasedColumns(users, 'u')}, ${aliasedColumns(userPreferences, 'p')}${expenseCells}, ${demoRoleExists(users.id)} as demo_role, snap.* from ${sessions} inner join ${users} on ${eq(sessions.userId, users.id)} left join ${userPreferences} on ${eq(userPreferences.userId, users.id)}${expenseJoin} left join (${snapshotUnion(userRef, vehicleIds)}) snap on ${sqlTrue()} where ${eq(sessions.id, storedId)} order by snap.k, snap.a, snap.b, snap.c`
  );
  const first = rows[0];
  return {
    storedId,
    lookup: first ? lookupFromRow(first) : [null, null],
    grantRows: rows.filter((row) => row.k != null) as unknown as SnapshotRow[],
    preferences:
      first?.p0 == null ? null : decodeAliased<UserPreferences>(userPreferences, first, 'p'),
    expense: first?.x0 == null ? null : decodeAliased<Expense>(expenses, first, 'x'),
  };
}
