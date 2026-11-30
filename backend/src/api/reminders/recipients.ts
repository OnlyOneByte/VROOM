import { and, eq, inArray, isNull, ne } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { type Reminder, users, vehicleShares } from '../../db/schema';
import { resolverFor, vehicleResources } from '../../permissions/grants';
import { financialAccessOf, isFinancialCategory } from '../../utils/vehicle-access';

export async function memberRecipients(
  db: AsyncHandle,
  reminder: Pick<Reminder, 'userId' | 'expenseCategory'>,
  vehicleIds: readonly string[]
): Promise<string[]> {
  if (vehicleIds.length === 0) return [];
  const members = await db
    .selectDistinct({ userId: vehicleShares.sharedWithId })
    .from(vehicleShares)
    .innerJoin(users, eq(users.id, vehicleShares.sharedWithId))
    .where(
      and(
        inArray(vehicleShares.vehicleId, [...vehicleIds]),
        eq(vehicleShares.status, 'accepted'),
        ne(vehicleShares.sharedWithId, reminder.userId),
        isNull(users.disabledAt),
        isNull(users.pendingApprovalAt)
      )
    );
  const financial = isFinancialCategory(reminder.expenseCategory);
  const recipients: string[] = [];
  for (const { userId } of members) {
    if (!userId) continue;
    const resolver = await resolverFor(userId, vehicleResources(vehicleIds), db);
    const reads = vehicleIds.some(
      (vehicleId) => resolver.can('vehicle.reminder.read', { kind: 'vehicle', vehicleId }).allow
    );
    if (!reads) continue;
    if (financial && !vehicleIds.every((vehicleId) => financialAccessOf(resolver, vehicleId).read))
      continue;
    recipients.push(userId);
  }
  return recipients.sort();
}
