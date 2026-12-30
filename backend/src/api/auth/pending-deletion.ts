import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { users } from '../../db/schema';
import { AppError } from '../../errors';

export class AccountPendingDeletionError extends AppError {
  constructor() {
    super("This account is being deleted, so it can't take over a car", 409);
  }

  override get code(): string {
    return 'account_pending_deletion';
  }
}

export function pendingDeletionOf(userId: SQLWrapper | string): SQL {
  return sql`exists (select 1 from ${users} where ${users.id} = ${userId} and ${users.deletionDueAt} is not null)`;
}
