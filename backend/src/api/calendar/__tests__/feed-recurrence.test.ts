import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { appContext } from '../../../app-context';
import { type NewReminder, reminders, reminderVehicles, vehicles } from '../../../db/schema';
import { createTestApp, SETUP_TIMEOUT_MS, type TestApp } from '../../../test-helpers/http-client';
import { buildFeedEvents } from '../feed-events';

const db = () => appContext().asyncDb;
const NOW = new Date('2027-01-01T09:00:00.000Z');

let ctx: TestApp;
let carId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  const [car] = await db()
    .insert(vehicles)
    .values({ userId: ctx.user.id, make: 'Kia', model: 'Niro', year: 2022 })
    .returning();
  carId = car?.id ?? '';
}, SETUP_TIMEOUT_MS);

afterEach(() => ctx.close());

async function seed(name: string, values: Partial<NewReminder> & { startDate: Date }) {
  const [row] = await db()
    .insert(reminders)
    .values({
      userId: ctx.user.id,
      name,
      type: 'notification',
      frequency: 'monthly',
      nextDueDate: values.startDate,
      ...values,
    })
    .returning();
  await db()
    .insert(reminderVehicles)
    .values({ reminderId: row?.id ?? '', vehicleId: carId });
}

async function datesOf(name: string, timeZone?: string): Promise<string[]> {
  const events = await buildFeedEvents(
    ctx.user.id,
    {
      reminders: true,
      insurance: false,
      loans: false,
      vehicleNames: false,
      amounts: false,
      timeZone,
    },
    NOW
  );
  return events.filter((e) => e.summary === `Reminder: ${name}`).map((e) => e.date);
}

describe('recurring reminders in the calendar feed', () => {
  test('a monthly reminder on the 31st shows every month of the year ahead', async () => {
    await seed('Rotate tyres', { startDate: new Date('2027-01-31T12:00:00.000Z') });

    const dates = await datesOf('Rotate tyres');

    expect(dates).toHaveLength(12);
    expect(dates.slice(0, 4)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31', '2027-04-30']);
    expect(dates.at(-1)).toBe('2027-12-31');
  });

  test('a weekly reminder shows each week, each with its own UID', async () => {
    await seed('Check tyre pressure', {
      frequency: 'weekly',
      startDate: new Date('2027-01-04T12:00:00.000Z'),
    });

    const events = (
      await buildFeedEvents(
        ctx.user.id,
        { reminders: true, insurance: false, loans: false, vehicleNames: false, amounts: false },
        NOW
      )
    ).filter((e) => e.summary === 'Reminder: Check tyre pressure');

    expect(events).toHaveLength(52);
    expect(new Set(events.map((e) => e.uid)).size).toBe(52);
  });

  test('stops at the end date', async () => {
    await seed('Lease check-in', {
      startDate: new Date('2027-02-10T12:00:00.000Z'),
      endDate: new Date('2027-04-15T12:00:00.000Z'),
    });

    expect(await datesOf('Lease check-in')).toEqual(['2027-02-10', '2027-03-10', '2027-04-10']);
  });

  test('keeps the same local day across a daylight-saving change', async () => {
    await seed('Wash the car', {
      frequency: 'weekly',
      startDate: new Date('2027-03-02T04:30:00.000Z'),
    });

    const dates = await datesOf('Wash the car', 'America/New_York');

    expect(dates.slice(0, 3)).toEqual(['2027-03-01', '2027-03-08', '2027-03-15']);
  });

  test("an occurrence due today stays in a feed ahead of UTC, like New Zealand's", async () => {
    await seed('Weekly check', {
      frequency: 'weekly',
      startDate: new Date('2026-12-03T23:00:00.000Z'),
    });

    const dates = await datesOf('Weekly check', 'Pacific/Auckland');

    expect(dates.slice(0, 3)).toEqual(['2026-12-04', '2027-01-01', '2027-01-08']);
  });

  test('reaches 365 days ahead, the same span as loans and insurance', async () => {
    await seed('Yearly service', {
      frequency: 'yearly',
      startDate: new Date('2027-01-01T12:00:00.000Z'),
    });

    expect(await datesOf('Yearly service')).toEqual(['2027-01-01']);
    expect(await datesOf('Yearly service', 'Pacific/Auckland')).toEqual(['2027-01-02']);
  });

  test('years of overdue daily reminders still build the feed quickly', async () => {
    for (let i = 0; i < 100; i++) {
      await seed(`Daily ${i}`, {
        frequency: 'custom',
        intervalValue: 1,
        intervalUnit: 'day',
        startDate: new Date('2013-01-01T12:00:00.000Z'),
      });
    }

    const started = performance.now();
    const dates = await datesOf('Daily 7', 'Europe/Berlin');
    const elapsed = performance.now() - started;

    expect(dates[0]).toBe('2013-01-01');
    expect(dates[1]).toBe('2027-01-01');
    expect(elapsed).toBeLessThan(1_500);
  });

  test('an overdue reminder keeps its due date, then continues from today', async () => {
    await seed('Overdue service', {
      frequency: 'weekly',
      startDate: new Date('2026-06-01T12:00:00.000Z'),
    });

    const dates = await datesOf('Overdue service');

    expect(dates.slice(0, 3)).toEqual(['2026-06-01', '2027-01-04', '2027-01-11']);
    expect(dates).toHaveLength(53);
  });

  test('a very frequent reminder is capped', async () => {
    await seed('Daily walkaround', {
      frequency: 'custom',
      intervalValue: 1,
      intervalUnit: 'day',
      startDate: new Date('2027-01-02T12:00:00.000Z'),
    });

    expect(await datesOf('Daily walkaround')).toHaveLength(60);
  });

  test('mileage-only and inactive reminders stay out', async () => {
    await seed('Oil by miles', {
      triggerMode: 'mileage',
      startDate: new Date('2027-01-05T12:00:00.000Z'),
    });
    await seed('Paused', { isActive: false, startDate: new Date('2027-01-05T12:00:00.000Z') });

    expect(await datesOf('Oil by miles')).toEqual([]);
    expect(await datesOf('Paused')).toEqual([]);
  });
});
