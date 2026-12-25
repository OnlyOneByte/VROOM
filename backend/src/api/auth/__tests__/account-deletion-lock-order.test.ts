import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedCar } from '../../../test-helpers/members';
import { purgeAccount } from '../deletion-purge';

const LOCKING =
  /\bfor (share|update|no key update|key share)( skip locked)?\)?(?:\s+select\b.*)?$/i;
const FIRST_TABLE = /from "(\w+)"/i;

function lockedTables(statements: readonly string[]): string[] {
  return statements.flatMap((statement) => {
    const match = LOCKING.exec(statement);
    const strength = match?.[1] && `${match[1]}${match[2] ?? ''}`.toLowerCase();
    const table = FIRST_TABLE.exec(statement)?.[1];
    return strength && table ? [`${table} ${strength}`] : [];
  });
}

describe.skipIf(ACTIVE_DIALECT !== 'pg')('the purge takes its row locks in one order', () => {
  let ctx: TestApp;

  beforeEach(async () => {
    ctx = await createTestApp();
  }, SETUP_TIMEOUT_MS);

  afterEach(() => ctx.close());

  test("preferences, its cars, its shares, its storage, its roles and reminders, then the account and its sessions, and only then, without waiting, what it credits on others' cars", async () => {
    await seedCar(ctx, 'lock-order-car');
    const due = Math.floor(Date.now() / 1000) - 60;
    await ctx.sql.run(
      'UPDATE users SET deletion_requested_at = ?, deletion_due_at = ? WHERE id = ?',
      [due - 604_800, due, ctx.user.id]
    );

    const { result, live } = await traceStatements(() =>
      purgeAccount(ctx.user.id, new Date(due * 1000))
    );

    expect(result).toBe('purged');
    expect(lockedTables(live.sent)).toEqual([
      'user_preferences share',
      'vehicles update',
      'vehicle_shares share',
      'user_providers update',
      'roles update',
      'reminders update',
      'users update',
      'sessions update',
      'expenses update skip locked',
    ]);
  });
});
