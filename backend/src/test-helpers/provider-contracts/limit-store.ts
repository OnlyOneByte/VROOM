import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { IdempotencyRecord, LimitStore } from '../../middleware/limit-store';

const START = new Date('2024-01-01T00:00:00.000Z');
const at = (ms: number) => setSystemTime(new Date(START.getTime() + ms));

function record(timestamp: number, fingerprint = 'fingerprint'): IdempotencyRecord {
  return {
    fingerprint,
    response: { id: 'expense-1', amount: 12.5 },
    timestamp,
    status: 201,
    respondedAsync: false,
  };
}

export function describeLimitStoreContract(name: string, create: () => LimitStore): void {
  describe(`${name} limit store contract`, () => {
    const key = (label: string) => `${label}-${crypto.randomUUID()}`;
    afterEach(() => {
      setSystemTime();
    });

    test('the first hit opens a window of the given length', async () => {
      at(0);
      const window = await create().hit(key('open'), 60_000, Date.now());
      expect(window).toEqual({ count: 1, resetTime: START.getTime() + 60_000 });
    });

    test('each hit inside the window counts up and keeps the reset time', async () => {
      const store = create();
      const k = key('count');
      at(0);
      await store.hit(k, 60_000, Date.now());
      at(10_000);
      await store.hit(k, 60_000, Date.now());
      const third = await store.hit(k, 60_000, Date.now());
      expect(third.count).toBe(3);
      expect(third.resetTime).toBe(START.getTime() + 60_000);
    });

    test('keys count apart', async () => {
      const store = create();
      const a = key('a');
      await store.hit(a, 60_000, Date.now());
      await store.hit(a, 60_000, Date.now());
      expect((await store.hit(key('b'), 60_000, Date.now())).count).toBe(1);
    });

    test('once the window has passed, the next hit opens a new one', async () => {
      const store = create();
      const k = key('expire');
      at(0);
      await store.hit(k, 1_000, Date.now());
      await store.hit(k, 1_000, Date.now());
      at(2_000);
      const window = await store.hit(k, 1_000, Date.now());
      expect(window).toEqual({ count: 1, resetTime: START.getTime() + 3_000 });
    });

    test('an idempotency key nobody stored reads as missing', async () => {
      expect(await create().getIdempotency(key('missing'), Date.now())).toBeUndefined();
    });

    test('a stored idempotency record reads back unchanged, for its key only', async () => {
      const store = create();
      const k = key('stored');
      const kept = record(Date.now());
      await store.setIdempotency(k, kept, 60_000);
      expect(await store.getIdempotency(k, Date.now())).toEqual(kept);
      expect(await store.getIdempotency(`${k}-other`, Date.now())).toBeUndefined();
    });

    test('storing a key again replaces its record', async () => {
      const store = create();
      const k = key('replace');
      await store.setIdempotency(k, record(Date.now(), 'first'), 60_000);
      await store.setIdempotency(k, record(Date.now(), 'second'), 60_000);
      expect((await store.getIdempotency(k, Date.now()))?.fingerprint).toBe('second');
    });

    test('an idempotency record is gone once its time to live has passed', async () => {
      const store = create();
      const k = key('ttl');
      at(0);
      await store.setIdempotency(k, record(Date.now()), 1_000);
      at(500);
      expect(await store.getIdempotency(k, Date.now())).toBeDefined();
      at(2_000);
      expect(await store.getIdempotency(k, Date.now())).toBeUndefined();
    });
  });
}
