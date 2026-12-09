import { and, eq, inArray, isNull, ne, type SQL, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { rawAll } from '../../db/dialect';
import { type Reminder, users, vehicleShares } from '../../db/schema';
import { type MemberRow, memberAccessFromRows, memberAccessQuery } from '../../permissions/grants';
import { financialAccessOf, isFinancialCategory } from '../../utils/vehicle-access';

type RecipientReminder = Pick<Reminder, 'userId' | 'expenseCategory'>;

export type RecipientsOf = (reminder: RecipientReminder, vehicleIds: readonly string[]) => string[];

export function recipientRowsQuery(ownerId: string, cars: readonly string[] | SQL): SQL {
  const inCars = Array.isArray(cars)
    ? inArray(vehicleShares.vehicleId, [...cars])
    : sql`${vehicleShares.vehicleId} in ${cars as SQL}`;
  const from = sql`from ${vehicleShares} inner join ${users} on ${eq(users.id, vehicleShares.sharedWithId)} where ${and(
    inCars,
    eq(vehicleShares.status, 'accepted'),
    ne(vehicleShares.sharedWithId, ownerId),
    isNull(users.disabledAt),
    isNull(users.pendingApprovalAt)
  )}`;
  const none = sql`cast(null as text)`;
  return sql`select distinct 'member' as k, ${vehicleShares.sharedWithId} as a, ${vehicleShares.vehicleId} as b, ${none} as c, ${none} as d, ${none} as e ${from} union all ${memberAccessQuery(sql`(select ${vehicleShares.sharedWithId} ${from})`, cars)}`;
}

export async function recipientsFromRows(
  rows: readonly MemberRow[],
  cars: readonly string[]
): Promise<RecipientsOf> {
  const shares = rows.flatMap((row) =>
    row.k === 'member' && row.a && row.b ? [{ userId: row.a, vehicleId: row.b }] : []
  );
  if (shares.length === 0) return () => [];
  const members = [...new Set(shares.map((share) => share.userId))];
  const { resolvers } = await memberAccessFromRows(rows, members, cars);
  return (reminder, vehicleIds) => {
    const linked = new Set(vehicleIds);
    const financial = isFinancialCategory(reminder.expenseCategory);
    const candidates = new Set(
      shares.filter((share) => linked.has(share.vehicleId)).map((share) => share.userId)
    );
    const recipients: string[] = [];
    for (const userId of candidates) {
      const resolver = resolvers.get(userId);
      if (!resolver) continue;
      const reads = vehicleIds.some(
        (vehicleId) => resolver.can('vehicle.reminder.read', { kind: 'vehicle', vehicleId }).allow
      );
      if (!reads) continue;
      if (
        financial &&
        !vehicleIds.every((vehicleId) => financialAccessOf(resolver, vehicleId).read)
      )
        continue;
      recipients.push(userId);
    }
    return recipients.sort();
  };
}

export async function memberRecipients(
  db: AsyncHandle,
  reminder: RecipientReminder,
  vehicleIds: readonly string[]
): Promise<string[]> {
  if (vehicleIds.length === 0) return [];
  const rows = await rawAll<MemberRow>(db, recipientRowsQuery(reminder.userId, vehicleIds));
  return (await recipientsFromRows(rows, vehicleIds))(reminder, vehicleIds);
}
