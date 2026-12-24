import { describe, expect, test } from 'bun:test';
import { effectiveMonthlyPremium, termBillingMonths } from '../calculations';
import { zonedMidnight } from '../time-zone';
import { pinProcessTimeZone } from './pin-process-time-zone';
import TERM_BILLING_CASES from './term-billing-months.cases.json';

const HOUR_MS = 3_600_000;

pinProcessTimeZone('Pacific/Auckland');

function localNoon(day: string, timeZone: string): Date {
  const [year, month, date] = day.slice(0, 10).split('-').map(Number) as [number, number, number];
  return new Date(zonedMidnight(year, month - 1, date, timeZone).getTime() + 12 * HOUR_MS);
}

const WHOLE_HOUR_OFFSET_ZONES = Array.from({ length: 26 }, (_, i) => {
  const offset = i - 11;
  if (offset === 0) return 'Etc/GMT';
  return offset > 0 ? `Etc/GMT-${offset}` : `Etc/GMT+${-offset}`;
});

const ZONES = [
  ...WHOLE_HOUR_OFFSET_ZONES,
  'Pacific/Kiritimati',
  'Pacific/Tongatapu',
  'Pacific/Apia',
  'Pacific/Auckland',
  'Pacific/Chatham',
  'Asia/Kolkata',
  'UTC',
  'America/Los_Angeles',
  'Pacific/Pago_Pago',
  'Etc/GMT+12',
];

const FAR_EAST_ZONES = ['Pacific/Auckland', 'Etc/GMT-13', 'Pacific/Kiritimati'];

const SIX_MONTH_TERMS = [
  { start: '2025-01-15', end: '2025-07-15' },
  { start: '2025-10-01', end: '2026-04-01' },
];

describe('termBillingMonths in the owner time zone', () => {
  test('the suite runs with the process clock in Pacific/Auckland', () => {
    expect(new Date('2025-01-01T00:00:00.000Z').getHours()).toBe(13);
  });

  test('the pinned zones span every whole-hour offset from UTC-11 to UTC+14', () => {
    const offsets = new Set(
      ZONES.map((timeZone) => {
        const noon = localNoon('2025-06-15', timeZone);
        const wall = Date.UTC(2025, 5, 15, 12);
        return (wall - noon.getTime()) / HOUR_MS;
      })
    );
    for (let offset = -11; offset <= 14; offset++) expect(offsets.has(offset)).toBe(true);
  });

  test('without a zone the shared cases keep their UTC counts', () => {
    for (const { start, end, months } of TERM_BILLING_CASES) {
      expect(termBillingMonths(new Date(start), new Date(end)), `${start} → ${end}`).toBe(months);
    }
  });

  test('terms entered at local noon count the same months in every zone', () => {
    for (const timeZone of ZONES) {
      for (const { start, end, months } of TERM_BILLING_CASES) {
        const counted = termBillingMonths(
          localNoon(start, timeZone),
          localNoon(end, timeZone),
          timeZone
        );
        expect(counted, `${timeZone} ${start} → ${end}`).toBe(months);
      }
    }
  });

  test('reading UTC fields bills a seventh month for UTC+13/+14 six-month terms', () => {
    const inflated = FAR_EAST_ZONES.flatMap((timeZone) =>
      SIX_MONTH_TERMS.map(({ start, end }) => ({
        term: `${timeZone} ${start} → ${end}`,
        months: termBillingMonths(localNoon(start, timeZone), localNoon(end, timeZone)),
      }))
    );
    expect(inflated).toEqual([
      { term: 'Pacific/Auckland 2025-01-15 → 2025-07-15', months: 7 },
      { term: 'Pacific/Auckland 2025-10-01 → 2026-04-01', months: 7 },
      { term: 'Etc/GMT-13 2025-01-15 → 2025-07-15', months: 6 },
      { term: 'Etc/GMT-13 2025-10-01 → 2026-04-01', months: 7 },
      { term: 'Pacific/Kiritimati 2025-01-15 → 2025-07-15', months: 6 },
      { term: 'Pacific/Kiritimati 2025-10-01 → 2026-04-01', months: 7 },
    ]);
  });

  test('six-month terms bill six months in every pinned zone when the zone is passed', () => {
    for (const timeZone of ZONES) {
      for (const { start, end } of SIX_MONTH_TERMS) {
        const counted = termBillingMonths(
          localNoon(start, timeZone),
          localNoon(end, timeZone),
          timeZone
        );
        expect(counted, `${timeZone} ${start} → ${end}`).toBe(6);
      }
    }
  });

  test('a six-month UTC+14 term spreads its total over six months in the charts', () => {
    const term = {
      startDate: localNoon('2025-10-01', 'Pacific/Kiritimati'),
      endDate: localNoon('2026-04-01', 'Pacific/Kiritimati'),
      monthlyCost: null,
      totalCost: 60_000,
    };
    expect(effectiveMonthlyPremium(term, 'Pacific/Kiritimati')).toBe(10_000);
    expect(effectiveMonthlyPremium(term)).toBeCloseTo(60_000 / 7, 6);
  });

  test('a UTC+14 term from March 1 to April 1 bills one month, not two', () => {
    const startDate = localNoon('2026-03-01', 'Pacific/Kiritimati');
    const endDate = localNoon('2026-04-01', 'Pacific/Kiritimati');
    expect(startDate.toISOString()).toBe('2026-02-28T22:00:00.000Z');
    expect(termBillingMonths(startDate, endDate)).toBe(2);
    expect(termBillingMonths(startDate, endDate, 'Pacific/Kiritimati')).toBe(1);
  });

  test('a UTC+13 term from March 1 to April 1 bills one month, not two', () => {
    const startDate = localNoon('2026-03-01', 'Pacific/Tongatapu');
    const endDate = localNoon('2026-04-01', 'Pacific/Tongatapu');
    expect(startDate.toISOString()).toBe('2026-02-28T23:00:00.000Z');
    expect(termBillingMonths(startDate, endDate)).toBe(2);
    expect(termBillingMonths(startDate, endDate, 'Pacific/Tongatapu')).toBe(1);
  });

  test('an invalid date keeps the UTC result instead of throwing', () => {
    const invalid = new Date(Number.NaN);
    expect(termBillingMonths(invalid, new Date('2026-04-01'), 'Pacific/Kiritimati')).toBeNaN();
  });
});
