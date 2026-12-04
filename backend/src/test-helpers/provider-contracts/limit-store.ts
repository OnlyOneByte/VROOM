import { describe, expect, test } from 'bun:test';
import type { IdempotencyRecord, LimitStore } from '../../middleware/limit-store';

const SHORT_MS = 1_000;
const PAST_SHORT_MS = 1_300;
const CLOCK_SLACK_MS = 250;

function record(fingerprint = 'fingerprint'): IdempotencyRecord {
  return {
    fingerprint,
    response: { id: 'expense-1', amount: 12.5 },
    timestamp: Date.now(),
    status: 201,
    respondedAsync: false,
  };
}

export function describeLimitStoreContract(name: string, create: () => LimitStore): void {
  describe(`${name} limit store contract`, () => {
    const key = (label: string) => `${label}-${crypto.randomUUID()}`;

    test('the first hit opens a window of the given length', async () => {
      const now = Date.now();
      const window = await create().hit(key('open'), 60_000, now);
      expect(window.count).toBe(1);
      expect(Math.abs(window.resetTime - (now + 60_000))).toBeLessThanOrEqual(CLOCK_SLACK_MS);
    });

    test('each hit inside the window counts up and keeps the reset time', async () => {
      const store = create();
      const k = key('count');
      const first = await store.hit(k, 60_000, Date.now());
      await store.hit(k, 60_000, Date.now());
      const third = await store.hit(k, 60_000, Date.now());
      expect(third.count).toBe(3);
      expect(Math.abs(third.resetTime - first.resetTime)).toBeLessThanOrEqual(CLOCK_SLACK_MS);
    });

    test('hits sent at once are each counted', async () => {
      const store = create();
      const k = key('concurrent');
      const windows = await Promise.all(
        Array.from({ length: 20 }, () => store.hit(k, 60_000, Date.now()))
      );
      expect(windows.map((window) => window.count).sort((a, b) => a - b)).toEqual(
        Array.from({ length: 20 }, (_, i) => i + 1)
      );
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
      await store.hit(k, SHORT_MS, Date.now());
      await store.hit(k, SHORT_MS, Date.now());
      await Bun.sleep(PAST_SHORT_MS);
      expect((await store.hit(k, SHORT_MS, Date.now())).count).toBe(1);
    });

    test('an idempotency key nobody stored reads as missing', async () => {
      expect(await create().getIdempotency(key('missing'), Date.now())).toBeUndefined();
    });

    test('a stored idempotency record reads back unchanged, for its key only', async () => {
      const store = create();
      const k = key('stored');
      const kept = record();
      await store.setIdempotency(k, kept, 60_000);
      expect(await store.getIdempotency(k, Date.now())).toEqual(kept);
      expect(await store.getIdempotency(`${k}-other`, Date.now())).toBeUndefined();
    });

    test('storing a key again replaces its record', async () => {
      const store = create();
      const k = key('replace');
      await store.setIdempotency(k, record('first'), 60_000);
      await store.setIdempotency(k, record('second'), 60_000);
      expect((await store.getIdempotency(k, Date.now()))?.fingerprint).toBe('second');
    });

    test('an idempotency record is gone once its time to live has passed', async () => {
      const store = create();
      const k = key('ttl');
      await store.setIdempotency(k, record(), SHORT_MS);
      expect(await store.getIdempotency(k, Date.now())).toBeDefined();
      await Bun.sleep(PAST_SHORT_MS);
      expect(await store.getIdempotency(k, Date.now())).toBeUndefined();
    });
  });
}
