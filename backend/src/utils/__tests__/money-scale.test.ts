import { describe, expect, test } from 'bun:test';
import { ValidationError } from '../../errors';
import {
  minorUnitScale,
  PARSED_SCALE,
  parsedToMinor,
  reminderFromApi,
  splitConfigFromApi,
  toMajor,
  toParsedUnits,
} from '../money';

describe('parsed amounts become the owner currency minor unit', () => {
  test.each([
    [12_340, 100, 1234],
    [1_200_000, 1, 1200],
    [12_345, 1000, 12_345],
    [12_340, 1000, 12_340],
  ])('%p parsed thousandths at scale %p store as %p', (parsed, scale, minor) => {
    expect(parsedToMinor(parsed, scale)).toBe(minor);
    expect(toMajor(scale).major(minor)).toBe(parsed / PARSED_SCALE);
  });

  test('an amount finer than the currency allows is refused, not rounded', () => {
    expect(() => parsedToMinor(12_340, 1)).toThrow(ValidationError);
    expect(() => parsedToMinor(12_340, 1)).toThrow('must be whole numbers');
    expect(() => parsedToMinor(12_345, 100)).toThrow('at most 2 decimal places');
  });

  test('a 3-decimal amount survives parsing for a 3-decimal currency', () => {
    const scale = minorUnitScale('BHD');
    expect(scale).toBe(1000);
    const minor = parsedToMinor(toParsedUnits(1.235), scale);
    expect(minor).toBe(1235);
    expect(toMajor(scale).major(minor)).toBe(1.235);
  });

  test('absolute split allocations and the reminder amount convert together', () => {
    const split = {
      method: 'absolute' as const,
      allocations: [
        { vehicleId: 'a', amount: 15_000 },
        { vehicleId: 'b', amount: 5000 },
      ],
    };
    expect(splitConfigFromApi(split, 1).allocations.map((a) => a.amount)).toEqual([15, 5]);
    expect(reminderFromApi({ expenseAmount: 20_000, expenseSplitConfig: split }, 1)).toEqual({
      expenseAmount: 20,
      expenseSplitConfig: {
        ...split,
        allocations: [
          { vehicleId: 'a', amount: 15 },
          { vehicleId: 'b', amount: 5 },
        ],
      },
    });
    const even = { method: 'even' as const, vehicleIds: ['a'] };
    expect(splitConfigFromApi(even, 1)).toBe(even);
  });
});
