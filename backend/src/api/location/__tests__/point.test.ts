import { describe, expect, test } from 'bun:test';
import { coarsenE6, ENTRY_POINT_PAIRS, restoredLocation, TRIP_POINT_PAIRS } from '../point';

describe('coarsenE6', () => {
  test('rounds to about 1 km for approx and 10 km for city, and never yields -0', () => {
    expect(coarsenE6(47_606_249, 'exact')).toBe(47_606_249);
    expect(coarsenE6(47_606_249, 'approx')).toBe(47_610_000);
    expect(coarsenE6(-122_332_071, 'city')).toBe(-122_300_000);
    expect(Object.is(coarsenE6(-4_000, 'city'), 0)).toBe(true);
  });
});

describe('restoredLocation', () => {
  test("keeps a point at the coarser of the account's and the row's precision", () => {
    const row = { id: 'e1', latE6: 47_606_249, lngE6: -122_332_071, locPrecision: 'exact' };
    expect(restoredLocation(row, ENTRY_POINT_PAIRS, 'city')).toEqual({
      id: 'e1',
      latE6: 47_600_000,
      lngE6: -122_300_000,
      locPrecision: 'city',
    });
    const coarse = { ...row, latE6: 47_600_000, lngE6: -122_300_000, locPrecision: 'city' };
    expect(restoredLocation(coarse, ENTRY_POINT_PAIRS, 'exact').locPrecision).toBe('city');
  });

  test('drops a malformed, half or out-of-range point', () => {
    const malformed: [unknown, unknown][] = [
      [47.6, -122.3],
      [47_606_249, null],
      [90_000_001, 0],
      ['47606249', '-122332071'],
    ];
    for (const [latE6, lngE6] of malformed) {
      const row: Record<string, unknown> = { latE6, lngE6, locPrecision: 'exact' };
      expect(restoredLocation(row, ENTRY_POINT_PAIRS, 'exact')).toEqual({
        latE6: null,
        lngE6: null,
        locPrecision: null,
      });
    }
  });

  test('drops every point while the account has location off', () => {
    const row: Record<string, unknown> = {
      latE6: 47_606_249,
      lngE6: -122_332_071,
      locPrecision: 'exact',
    };
    expect(restoredLocation(row, ENTRY_POINT_PAIRS, null)).toEqual({
      latE6: null,
      lngE6: null,
      locPrecision: null,
    });
  });

  test('a trip keeps whichever end is well formed', () => {
    const trip: Record<string, unknown> = {
      startLatE6: 1_000_000,
      startLngE6: 2_000_000,
      endLatE6: 'x',
      endLngE6: 3,
      locPrecision: null,
    };
    expect(restoredLocation(trip, TRIP_POINT_PAIRS, 'exact')).toEqual({
      startLatE6: 1_000_000,
      startLngE6: 2_000_000,
      endLatE6: null,
      endLngE6: null,
      locPrecision: 'exact',
    });
  });
});
