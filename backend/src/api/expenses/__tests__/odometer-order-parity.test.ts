import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { expenses } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import CASES from '../../../test-helpers/odometer-parity-cases.json';
import { seedVehicle } from '../../../test-helpers/seed';
import { assertOdometerInOrder } from '../repository';

const midday = (day: string) => new Date(`${day}T12:00:00.000Z`);

let ctx: TestApp;
let car: string;

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'parity' });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

async function verdict(mileage: number, day: string) {
  try {
    await assertOdometerInOrder(appContext().asyncDb, {
      vehicleId: car,
      mileage,
      date: midday(day),
      timeZone: 'UTC',
    });
    return null;
  } catch (error) {
    const { messageCode, values } =
      (error as { details?: { messageCode?: string; values?: Record<string, number> } }).details ??
      {};
    if (messageCode === 'MILEAGE_NOT_AFTER_EARLIER') return { side: 'before', value: values?.before };
    if (messageCode === 'MILEAGE_NOT_BEFORE_LATER') return { side: 'after', value: values?.after };
    throw error;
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
