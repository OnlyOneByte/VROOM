import { describe, expect, test } from 'bun:test';
import { ExpenseSplitService } from '../../api/expenses/split-repository';
import { amortizedBalance } from '../../api/financing/repository';
import CASES from '../../test-helpers/money-parity-cases.json';
import { minorUnitScale, parsedToMinor, toParsedUnits } from '../money';

function toStoredMinor(major: number, currency: string): number {
  return parsedToMinor(toParsedUnits(major), minorUnitScale(currency));
}

describe('money parity with the frontend (shared cases)', () => {
  test.each(CASES.evenSplits)(
    'an even $currency split of $total over $vehicles cars stores the amounts the preview shows',
    ({ currency, total, vehicles, expected }) => {
      const vehicleIds = Array.from({ length: vehicles }, (_, i) => `v${i}`);
      const stored = new ExpenseSplitService().computeAllocations(
        { method: 'even', vehicleIds },
        toStoredMinor(total, currency)
      );
      expect(stored.map((row) => row.amount / minorUnitScale(currency))).toEqual(expected);
    }
  );

  test.each(CASES.loanBalances)(
    'a $currency loan balance after its payments is the one the Finance tab shows',
    ({ currency, originalAmount, apr, startDate, payments, expectedBalance }) => {
      const balance = amortizedBalance(
        {
          originalAmount: toStoredMinor(originalAmount, currency),
          apr,
          startDate: new Date(startDate),
          financingType: 'loan',
        },
        payments.map((p) => ({ date: new Date(p.date), amount: toStoredMinor(p.amount, currency) }))
      );
      expect(balance / minorUnitScale(currency)).toBe(expectedBalance);
    }
  );
});
