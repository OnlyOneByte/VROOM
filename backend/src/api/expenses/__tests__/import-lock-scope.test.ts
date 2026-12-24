import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { rawAll } from '../../../db/dialect';
import { ACTIVE_DIALECT } from '../../../db/dialect/active';
import { expenses } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { type ImportRow, oneStatementImport } from '../import-write';

const USD = { seen: 'USD', fallback: 'USD' };

describe.skipIf(ACTIVE_DIALECT !== 'pg')('the rows a one-statement import locks', () => {
  let ctx: TestApp;
  let vehicleId: string;

  beforeEach(async () => {
    ctx = await createTestApp();
    vehicleId = await seedVehicle(ctx, { make: 'Honda', model: 'Civic', year: 2021 });
    await appContext()
      .asyncDb.insert(expenses)
      .values({
        vehicleId,
        userId: ctx.user.id,
        category: 'misc',
        date: new Date(Date.UTC(2024, 0, 1, 12)),
        expenseAmount: 1000,
        clientId: 'legacy-0',
      });
  }, SETUP_TIMEOUT_MS);
  afterEach(() => ctx.close());

  const row = (clientId: string, legacyClientId?: string): ImportRow =>
    ({
      vehicleId,
      category: 'misc',
      date: new Date(Date.UTC(2024, 0, 2, 12)),
      expenseAmount: 500,
      clientId,
      ...(legacyClientId && { legacyClientId }),
    }) as ImportRow;

  async function lockedTables(file: ImportRow[]): Promise<Record<string, boolean>> {
    const plan = await rawAll<Record<string, string>>(
      appContext().asyncDb,
      sql`explain (analyze, costs off, timing off) ${oneStatementImport(file, ctx.user.id, USD)}`
    );
    const lines = plan.map((line) => Object.values(line)[0] ?? '');
    const locked: Record<string, boolean> = {};
    for (const [i, line] of lines.entries()) {
      const scan = lines.slice(i + 1).find((next) => /Scan/.test(next));
      const table = /LockRows/.test(line) && scan?.match(/ on (\w+)/)?.[1];
      if (table) locked[table] = !/never executed/.test(line);
    }
    return locked;
  }

  test('a file with only a legacy-key upgrade checks the car but never locks the currency', async () => {
    expect(await lockedTables([row('current-0', 'legacy-0')])).toEqual({
      user_preferences: false,
      vehicles: true,
    });
  });

  test('a file with rows to insert locks the currency and the car', async () => {
    expect(await lockedTables([row('current-0', 'legacy-0'), row('new-1')])).toEqual({
      user_preferences: true,
      vehicles: true,
    });
  });

  test('a file with nothing to write locks neither', async () => {
    expect(await lockedTables([row('legacy-0')])).toEqual({
      user_preferences: false,
      vehicles: false,
    });
  });
});
