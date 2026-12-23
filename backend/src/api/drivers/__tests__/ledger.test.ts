import { describe, expect, test } from 'bun:test';
import { ledgerView, type SettlementEntry, settledBy, settlementSchema } from '../ledger';
import type { DriverView } from '../repository';
import { settle } from '../split';

const driver = (id: string, name: string): DriverView => ({
  id,
  vehicleId: 'car',
  userId: null,
  name,
  color: 'chart-1',
  archived: false,
});

const DRIVERS = [driver('a', 'Alice'), driver('b', 'Bob'), driver('c', 'Cleo')];

function entry(
  id: string,
  from: string,
  to: string,
  amount: number,
  day: string,
  createdAt = day
): SettlementEntry {
  return {
    id,
    fromDriverId: from,
    toDriverId: to,
    amount,
    date: new Date(day),
    note: null,
    createdAt: new Date(createdAt),
  };
}

function balancesAfter(balances: Map<string, number>, entries: SettlementEntry[]) {
  const settled = settledBy(entries);
  const ids = new Set([...balances.keys(), ...settled.keys()]);
  return new Map(
    [...ids].map((id) => [id, (balances.get(id) ?? 0) - (settled.get(id) ?? 0)] as const)
  );
}

const valid = {
  fromDriverId: 'a',
  toDriverId: 'b',
  amount: 42.1,
  date: '2024-03-10T12:00:00.000Z',
};

describe('settlement input', () => {
  test('accepts a payment and keeps the amount in parsed units', () => {
    const parsed = settlementSchema.parse({ ...valid, note: '  cash  ' });
    expect(parsed.amount).toBe(42_100);
    expect(parsed.note).toBe('cash');
  });

  test.each([
    ['a driver paying themselves', { toDriverId: 'a' }],
    ['a zero amount', { amount: 0 }],
    ['a negative amount', { amount: -5 }],
    ['an amount that is not a number', { amount: Number.NaN }],
    ['an amount with too many decimals', { amount: 1.00001 }],
    ['a note over 200 characters', { note: 'x'.repeat(201) }],
    ['a date without an offset', { date: '2024-03-10T12:00:00' }],
    ['an unknown key', { payer: 'a' }],
  ])('rejects %s', (_label, change) => {
    expect(settlementSchema.safeParse({ ...valid, ...change }).success).toBe(false);
  });
});

describe('settled amounts', () => {
  test('a payment counts for the payer and against the payee, in whole cents', () => {
    const settled = settledBy([entry('1', 'a', 'b', 1234, '2024-03-10')]);
    expect(Object.fromEntries(settled)).toEqual({ a: 1234, b: -1234 });
  });

  test('recording the suggested transfers settles everyone up', () => {
    const balances = new Map([
      ['a', 7001],
      ['b', -5000],
      ['c', -2001],
    ]);
    const paid = settle(balances).map((t, i) =>
      entry(String(i), t.from, t.to, t.amount, '2024-03-20')
    );
    const after = balancesAfter(balances, paid);
    expect([...after.values()].every((b) => b === 0)).toBe(true);
    expect(settle(after)).toEqual([]);
  });

  test('a part payment leaves the rest to pay', () => {
    const balances = new Map([
      ['a', 5000],
      ['b', -5000],
    ]);
    const after = balancesAfter(balances, [entry('1', 'a', 'b', 2000, '2024-03-20')]);
    expect(settle(after)).toEqual([{ from: 'a', to: 'b', amount: 3000 }]);
  });

  test('a payment between drivers with no costs gives both a balance', () => {
    const after = balancesAfter(new Map(), [entry('1', 'c', 'a', 900, '2024-03-20')]);
    expect(Object.fromEntries(after)).toEqual({ c: -900, a: 900 });
    expect(settle(after)).toEqual([{ from: 'a', to: 'c', amount: 900 }]);
  });
});

describe('ledger view', () => {
  const entries = [
    entry('p1', 'a', 'b', 1000, '2024-03-05'),
    entry('p2', 'c', 'a', 250, '2024-03-12', '2024-03-12T08:00:00.000Z'),
    entry('p3', 'b', 'c', 1999, '2024-03-12', '2024-03-12T09:00:00.000Z'),
    entry('p5', 'c', 'b', 1, '2024-03-12', '2024-03-12T09:00:00.000Z'),
    entry('p4', 'b', 'c', 7, '2024-03-12', '2024-03-12T09:00:00.000Z'),
  ];

  test('managers see every payment, newest first, ties broken by recording time then id', () => {
    const view = ledgerView(entries, {
      everyone: true,
      ownDriver: null,
      scale: 100,
      drivers: DRIVERS,
    });
    expect(view.map((e) => e.id)).toEqual(['p5', 'p4', 'p3', 'p2', 'p1']);
    expect(view[2]).toEqual({
      id: 'p3',
      fromDriverId: 'b',
      fromName: 'Bob',
      toDriverId: 'c',
      toName: 'Cleo',
      amount: 19.99,
      date: '2024-03-12T00:00:00.000Z',
      note: null,
    });
  });

  test('a driver who only sees their own balance sees only payments they made or got', () => {
    const view = ledgerView(entries, {
      everyone: false,
      ownDriver: 'a',
      scale: 100,
      drivers: DRIVERS,
    });
    expect(view.map((e) => e.id)).toEqual(['p2', 'p1']);
  });

  test('a viewer with no driver of their own sees no payments', () => {
    const view = ledgerView(entries, {
      everyone: false,
      ownDriver: null,
      scale: 100,
      drivers: DRIVERS,
    });
    expect(view).toEqual([]);
  });

  test('amounts use the currency scale', () => {
    const [yen] = ledgerView([entry('y', 'a', 'b', 1500, '2024-03-05')], {
      everyone: true,
      ownDriver: null,
      scale: 1,
      drivers: DRIVERS,
    });
    expect(yen?.amount).toBe(1500);
  });

  test('a driver missing from the list shows a generic name', () => {
    const [row] = ledgerView([entry('g', 'gone', 'b', 100, '2024-03-05')], {
      everyone: true,
      ownDriver: null,
      scale: 100,
      drivers: DRIVERS,
    });
    expect(row?.fromName).toBe('Driver');
  });
});
