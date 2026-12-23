import { describe, expect, test } from 'bun:test';
import fc from 'fast-check';
import { type SettlementEntry, settledBy } from '../ledger';

const IDS = ['a', 'b', 'c'] as const;

const payment: fc.Arbitrary<SettlementEntry> = fc
  .record({
    id: fc.uuid(),
    pair: fc
      .tuple(fc.constantFrom(...IDS), fc.constantFrom(...IDS))
      .filter(([from, to]) => from !== to),
    amount: fc.integer({ min: 1, max: 5_000_000 }),
    day: fc.integer({ min: 0, max: 30 }),
  })
  .map(({ id, pair: [from, to], amount, day }) => ({
    id,
    fromDriverId: from,
    toDriverId: to,
    amount,
    date: new Date(Date.UTC(2024, 2, 1 + day)),
    note: null,
    createdAt: new Date(Date.UTC(2024, 2, 1 + day)),
  }));

describe('settled amounts', () => {
  test('always net to zero in whole cents, whatever the order', () => {
    fc.assert(
      fc.property(fc.array(payment, { maxLength: 20 }), (entries) => {
        const settled = settledBy(entries);
        const reversed = settledBy([...entries].reverse());
        const values = [...settled.values()];
        expect(values.reduce((n, v) => n + v, 0)).toBe(0);
        expect(values.every(Number.isInteger)).toBe(true);
        expect(Object.fromEntries(reversed)).toEqual(Object.fromEntries(settled));
      })
    );
  });
});

describe('settled amounts per driver', () => {
  const total = (entries: SettlementEntry[], pick: (e: SettlementEntry) => string, id: string) =>
    entries.filter((e) => pick(e) === id).reduce((n, e) => n + e.amount, 0);

  test('equal everything a driver paid less everything they received', () => {
    const repeated = fc
      .tuple(
        payment,
        fc.array(fc.integer({ min: 1, max: 5_000_000 }), { minLength: 1, maxLength: 4 })
      )
      .map(([first, more]) => [
        first,
        ...more.map((amount, i) => ({ ...first, id: `${first.id}-${i}`, amount })),
      ]);
    fc.assert(
      fc.property(fc.array(payment, { maxLength: 10 }), repeated, (others, installments) => {
        const entries = [...others, ...installments];
        const settled = settledBy(entries);
        for (const id of IDS) {
          const expected =
            total(entries, (e) => e.fromDriverId, id) - total(entries, (e) => e.toDriverId, id);
          expect(settled.get(id) ?? 0).toBe(expected);
        }
      })
    );
  });
});
