import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { expenses } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import RAW_CASES from '../../../test-helpers/odometer-parity-cases.json';
import { seedVehicle } from '../../../test-helpers/seed';
import { assertOdometerInOrderLocked } from '../odometer-order';

const midday = (day: string) => new Date(`${day}T12:00:00.000Z`);

type Bound = { before?: number; after?: number };
const SIDES: Record<string, keyof Bound> = {
  MILEAGE_NOT_AFTER_EARLIER: 'before',
  MILEAGE_NOT_BEFORE_LATER: 'after',
};

type Case = (typeof RAW_CASES)[number] & {
  expected: { side: keyof Bound; value: number } | null;
};
const CASES = RAW_CASES as Case[];

let ctx: TestApp;
let car: string;

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'parity' });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function verdict(mileage: number, day: string) {
  try {
    await assertOdometerInOrderLocked(appContext().asyncDb, {
      vehicleId: car,
      mileage,
      date: midday(day),
      timeZone: 'UTC',
    });
    return null;
  } catch (error) {
    const details = (error as { details?: { messageCode?: string; values?: Bound } }).details;
    const side = SIDES[details?.messageCode ?? ''];
    if (!side) throw error;
    return { side, value: details?.values?.[side] };
  }
}

describe('the server odometer check (shared cases with the expense form)', () => {
  test.each(CASES)('$name', async ({ readings, day, mileage, expected }) => {
    for (const [i, reading] of readings.entries()) {
      await appContext()
        .asyncDb.insert(expenses)
        .values({
          id: `parity-${i}`,
          vehicleId: car,
          userId: ctx.user.id,
          category: 'fuel',
          date: midday(reading.day),
          mileage: reading.mileage,
          expenseAmount: 1000,
        });
    }
    expect(await verdict(mileage, day)).toEqual(expected);
  });
});
