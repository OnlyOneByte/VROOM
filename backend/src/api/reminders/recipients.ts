import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { rawAll } from '../../db/dialect';
import { type Reminder, users, vehicleShares } from '../../db/schema';
import { type MemberRow, memberAccessFromRows, memberAccessQuery } from '../../permissions/grants';
import { financialAccessOf, isFinancialCategory } from '../../utils/vehicle-access';

export async function memberRecipients(
  db: AsyncHandle,
  reminder: Pick<Reminder, 'userId' | 'expenseCategory'>,
  vehicleIds: readonly string[]
): Promise<string[]> {
  if (vehicleIds.length === 0) return [];
  const cars = [...vehicleIds];
  const from = sql`from ${vehicleShares} inner join ${users} on ${eq(users.id, vehicleShares.sharedWithId)} where ${and(
    inArray(vehicleShares.vehicleId, cars),
    eq(vehicleShares.status, 'accepted'),
    ne(vehicleShares.sharedWithId, reminder.userId),
    isNull(users.disabledAt),
    isNull(users.pendingApprovalAt)
  )}`;
  const none = sql`cast(null as text)`;
  const rows = await rawAll<MemberRow>(
    db,
    sql`select distinct 'member' as k, ${vehicleShares.sharedWithId} as a, ${none} as b, ${none} as c, ${none} as d, ${none} as e ${from} union all ${memberAccessQuery(sql`(select ${vehicleShares.sharedWithId} ${from})`, cars)}`
  );
  const members = rows.flatMap((row) => (row.k === 'member' && row.a ? [row.a] : []));
  if (members.length === 0) return [];
  const { resolvers } = await memberAccessFromRows(rows, members, cars);
  const financial = isFinancialCategory(reminder.expenseCategory);
  const recipients: string[] = [];
  for (const userId of new Set(members)) {
    const resolver = resolvers.get(userId);
    if (!resolver) continue;
    const reads = cars.some(
      (vehicleId) => resolver.can('vehicle.reminder.read', { kind: 'vehicle', vehicleId }).allow
    );
    if (!reads) continue;
    if (financial && !cars.every((vehicleId) => financialAccessOf(resolver, vehicleId).read))
      continue;
    recipients.push(userId);
  }
  return recipients.sort();
}
