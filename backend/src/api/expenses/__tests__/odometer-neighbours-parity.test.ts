import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { sql } from 'drizzle-orm';
import { appContext } from '../../../app-context';
import { rawAll } from '../../../db/dialect';
import { expenses, odometerEntries } from '../../../db/schema';
import { traceStatements } from '../../../db/statement-count';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { seedVehicle } from '../../../test-helpers/seed';
import { zonedDayWindow } from '../../../utils/time-zone';
import { assertOdometerInOrderLocked, clearlyInOrder } from '../odometer-order';

type Reading = { id: string; at: number; value: number };

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2025, 2, 25, 0, 0, 0);
const ZONES = ['UTC', 'America/New_York', 'Australia/Lord_Howe', 'Asia/Kolkata', 'Pacific/Chatham'];

let ctx: TestApp;
let car: string;
let otherCar: string;
let readings: Reading[];

beforeEach(async () => {
  ctx = await createTestApp();
  car = await seedVehicle(ctx, { nickname: 'checked' });
  otherCar = await seedVehicle(ctx, { nickname: 'other' });
  readings = [];
  const offsets = [5, 7, 30, 31, 55, 79, 80, 81.5, 150, 151, 152, 200, 260, 330, 331];
  for (const [i, hours] of offsets.entries()) {
    const at = START + hours * HOUR + (i % 3) * 60_000;
    const value = 1000 + i * 37 + (i % 4 === 0 ? 500 : 0);
    const id = `nb-${i}`;
    readings.push({ id, at, value });
    if (i % 2 === 0) {
      await appContext()
        .asyncDb.insert(expenses)
        .values({
          id,
          vehicleId: car,
          userId: ctx.user.id,
          category: 'fuel',
          date: new Date(at),
          mileage: value,
          expenseAmount: 1000,
        });
    } else {
      await appContext()
        .asyncDb.insert(odometerEntries)
        .values({
          id,
          vehicleId: car,
          userId: ctx.user.id,
          odometer: value,
          recordedAt: new Date(at),
        });
    }
  }
  await appContext()
    .asyncDb.insert(expenses)
    .values({
      id: 'nb-no-mileage',
      vehicleId: car,
      userId: ctx.user.id,
      category: 'maintenance',
      date: new Date(START + 100 * HOUR),
      expenseAmount: 1000,
    });
  await appContext()
    .asyncDb.insert(odometerEntries)
    .values({
      id: 'nb-other-car',
      vehicleId: otherCar,
      userId: ctx.user.id,
      odometer: 1,
      recordedAt: new Date(START + 100 * HOUR),
    });
}, SETUP_TIMEOUT_MS);
afterEach(() => ctx.close());

function reference(date: Date, timeZone: string, excludeId?: string) {
  const day = zonedDayWindow(date, timeZone);
  const rows = readings.filter((r) => r.id !== excludeId);
  const before = rows.filter((r) => r.at < day.dayStart.getTime());
  const after = rows.filter((r) => r.at >= day.nextDay.getTime());
  const earlier = before.length
    ? zonedDayWindow(new Date(Math.max(...before.map((r) => r.at))), timeZone)
    : null;
  const later = after.length
    ? zonedDayWindow(new Date(Math.min(...after.map((r) => r.at))), timeZone)
    : null;
  const inEarlier = before.filter((r) => earlier && r.at >= earlier.dayStart.getTime());
  const inLater = after.filter((r) => later && r.at < later.nextDay.getTime());
  return {
    before: inEarlier.length ? Math.max(...inEarlier.map((r) => r.value)) : null,
    after: inLater.length ? Math.min(...inLater.map((r) => r.value)) : null,
  };
}

async function refusal(mileage: number, date: Date, timeZone: string, excludeId?: string) {
  try {
    await assertOdometerInOrderLocked(appContext().asyncDb, {
      vehicleId: car,
      mileage,
      date,
      timeZone,
      excludeId,
    });
    return null;
  } catch (error) {
    return (error as { details?: { values?: Record<string, number> } }).details?.values ?? {};
  }
}

async function neighbours(date: Date, timeZone: string, excludeId?: string) {
  const low = await refusal(-1, date, timeZone, excludeId);
  const high = await refusal(1e12, date, timeZone, excludeId);
  return { before: low?.before ?? null, after: high?.after ?? null };
}

describe('odometer neighbours', () => {
  test('match the per-row reference across zones, days and exclusions', async () => {
    for (const timeZone of ZONES) {
      for (let hours = -12; hours <= 360; hours += 7) {
        const date = new Date(START + hours * HOUR);
        for (const excludeId of [undefined, 'nb-4', 'nb-7']) {
          const label = { timeZone, at: date.toISOString(), excludeId };
          expect({ ...label, got: await neighbours(date, timeZone, excludeId) }).toEqual({
            ...label,
            got: reference(date, timeZone, excludeId),
          });
        }
      }
    }
  });

  test('the one-statement guard only lets through readings the full check accepts', async () => {
    let allowed = 0;
    for (const timeZone of ZONES) {
      for (let hours = -12; hours <= 360; hours += 11) {
        const date = new Date(START + hours * HOUR);
        const { before, after } = reference(date, timeZone);
        const candidates = [before, after, 999, 1_000, 1_300, 1_600, 2_000].flatMap((v) =>
          v == null ? [] : [v - 1, v, v + 1]
        );
        for (const mileage of candidates) {
          const check = { vehicleId: car, mileage, date, timeZone };
          const [row] = await rawAll<{ ok: unknown }>(
            appContext().asyncDb,
            sql`select case when ${clearlyInOrder(check)} then 1 else 0 end as ok`
          );
          if (Number(row?.ok) !== 1) continue;
          allowed += 1;
          const label = { timeZone, at: date.toISOString(), mileage };
          expect({ ...label, refused: await refusal(mileage, date, timeZone) }).toEqual({
            ...label,
            refused: null,
          });
        }
      }
    }
    expect(allowed).toBeGreaterThan(50);
  });

  test('take one statement', async () => {
    const { live } = await traceStatements(() =>
      assertOdometerInOrderLocked(appContext().asyncDb, {
        vehicleId: car,
        mileage: 1100,
        date: new Date(START + 100 * HOUR),
        timeZone: 'America/New_York',
      }).catch(() => undefined)
    );
    expect(live.sent.length).toBe(1);
  });
});
