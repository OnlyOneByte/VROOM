import { describe, expect, test } from 'bun:test';
import { parsedToMinor } from '../../../utils/money';
import { ledgerView, type SettlementEntry, settledBy, settlementSchema } from '../ledger';
import type { DriverView } from '../repository';
import { netBalances, settle } from '../split';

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
  createdAt = day,
  note: string | null = null
): SettlementEntry {
  return {
    id,
    fromDriverId: from,
    toDriverId: to,
    amount,
    date: new Date(day),
    note,
    createdAt: new Date(createdAt),
  };
}

const after = (balances: Map<string, number>, entries: SettlementEntry[]) =>
  netBalances(balances, new Map(), settledBy(entries));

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

  test('the note is optional', () => {
    const parsed = settlementSchema.parse(valid);
    expect(parsed.note).toBeUndefined();
    expect(parsed.amount).toBe(42_100);
  });

  test('accepts a date with a non-UTC offset', () => {
    const parsed = settlementSchema.parse({ ...valid, date: '2024-03-10T12:00:00+05:30' });
    expect(new Date(parsed.date).toISOString()).toBe('2024-03-10T06:30:00.000Z');
  });

  test('a three-decimal amount survives into a three-decimal currency', () => {
    const parsed = settlementSchema.parse({ ...valid, amount: 1.234 });
    expect(parsed.amount).toBe(1234);
    expect(parsedToMinor(parsed.amount, 1000)).toBe(1234);
    expect(parsedToMinor(settlementSchema.parse(valid).amount, 100)).toBe(4210);
  });

  test('a fractional amount is refused for a whole-unit currency', () => {
    const parsed = settlementSchema.parse({ ...valid, amount: 1.5 });
    expect(() => parsedToMinor(parsed.amount, 1)).toThrow('must be whole numbers');
    expect(parsedToMinor(settlementSchema.parse({ ...valid, amount: 1500 }).amount, 1)).toBe(1500);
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
  test('a payment counts for the payer and against the payee, in whole minor units', () => {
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
    const settledUp = after(balances, paid);
    expect(Object.fromEntries(settledUp)).toEqual({ a: 0, b: 0, c: 0 });
    expect(settle(settledUp)).toEqual([]);
  });

  test('a part payment leaves the rest to pay', () => {
    const balances = new Map([
      ['a', 5000],
      ['b', -5000],
    ]);
    const rest = after(balances, [entry('1', 'a', 'b', 2000, '2024-03-20')]);
    expect(Object.fromEntries(rest)).toEqual({ a: 3000, b: -3000 });
    expect(settle(rest)).toEqual([{ from: 'a', to: 'b', amount: 3000 }]);
  });

  test('installments between the same two drivers add up', () => {
    const balances = new Map([
      ['a', 2000],
      ['b', -2000],
    ]);
    const rest = after(balances, [
      entry('1', 'a', 'b', 500, '2024-03-20'),
      entry('2', 'a', 'b', 750, '2024-03-21'),
    ]);
    expect(Object.fromEntries(rest)).toEqual({ a: 750, b: -750 });
    expect(settle(rest)).toEqual([{ from: 'a', to: 'b', amount: 750 }]);
  });

  test('a payment between drivers with no costs gives both a balance', () => {
    const rest = after(new Map(), [entry('1', 'c', 'a', 900, '2024-03-20')]);
    expect(Object.fromEntries(rest)).toEqual({ c: -900, a: 900 });
    expect(settle(rest)).toEqual([{ from: 'a', to: 'c', amount: 900 }]);
  });
});

describe('ledger view', () => {
  const entries = [
    entry('z1', 'b', 'c', 300, '2024-03-01', '2024-03-30T12:00:00.000Z'),
    entry('q9', 'a', 'b', 1000, '2024-03-12', '2024-03-12T08:00:00.000Z'),
    entry('r2', 'b', 'c', 1999, '2024-03-12', '2024-03-12T09:00:00.000Z', 'fuel run'),
    entry('q1', 'c', 'a', 250, '2024-03-12', '2024-03-12T10:00:00.000Z'),
    entry('r3', 'c', 'b', 1, '2024-03-12', '2024-03-12T09:00:00.000Z'),
    entry('a0', 'b', 'a', 7, '2024-03-20', '2024-03-20T09:00:00.000Z'),
  ];

  test('managers see every payment by payment date, then recording time, then id', () => {
    const view = ledgerView(entries, {
      everyone: true,
      ownDriver: null,
      scale: 100,
      drivers: DRIVERS,
    });
    expect(view.map((e) => e.id)).toEqual(['a0', 'q1', 'r3', 'r2', 'q9', 'z1']);
    expect(view[3]).toEqual({
      id: 'r2',
      fromDriverId: 'b',
      fromName: 'Bob',
      toDriverId: 'c',
      toName: 'Cleo',
      amount: 19.99,
      date: '2024-03-12T00:00:00.000Z',
      note: 'fuel run',
    });
  });

  test('a driver who only sees their own balance sees only payments they made or got', () => {
    const view = ledgerView(entries, {
      everyone: false,
      ownDriver: 'a',
      scale: 100,
      drivers: DRIVERS,
    });
    expect(view.map((e) => e.id)).toEqual(['a0', 'q1', 'q9']);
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

  test.each([
    ['a whole-unit currency', 1, 1500, 1500],
    ['a two-decimal currency', 100, 1500, 15],
    ['a three-decimal currency', 1000, 1234, 1.234],
  ])('amounts use the scale of %s', (_label, scale, minor, shown) => {
    const [row] = ledgerView([entry('y', 'a', 'b', minor, '2024-03-05')], {
      everyone: true,
      ownDriver: null,
      scale,
      drivers: DRIVERS,
    });
    expect(row?.amount).toBe(shown);
  });

  test('a recorded three-decimal payment lists in the same major amount', () => {
    const minor = parsedToMinor(settlementSchema.parse({ ...valid, amount: 1.234 }).amount, 1000);
    const [row] = ledgerView([entry('k', 'a', 'b', minor, '2024-03-05')], {
      everyone: true,
      ownDriver: null,
      scale: 1000,
      drivers: DRIVERS,
    });
    expect(row?.amount).toBe(1.234);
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
