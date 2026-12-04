import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Hono } from 'hono';
import { FakeRedis } from '../../test-helpers/fake-redis';
import { describeLimitStoreContract } from '../../test-helpers/provider-contracts/limit-store';
import { logger } from '../../utils/logger';
import { idempotency } from '../idempotency';
import {
  FallbackLimitStore,
  type LimitStore,
  limitStoreFor,
  MemoryLimitStore,
  memoryLimitStore,
  useLimitStore,
} from '../limit-store';
import { rateLimiter } from '../rate-limit';
import { RedisLimitStore } from '../redis-limit-store';

function unreachableRedis(): FakeRedis {
  const redis = new FakeRedis();
  redis.failure = new Error('connection refused');
  return redis;
}

describeLimitStoreContract('memory', () => new MemoryLimitStore());
describeLimitStoreContract('redis', () => new RedisLimitStore(new FakeRedis()));
describeLimitStoreContract(
  'redis, unreachable, falling back to memory',
  () => new FallbackLimitStore(new RedisLimitStore(unreachableRedis()), new MemoryLimitStore(), 50)
);

describe('choosing the limit store', () => {
  const warnings: { mockRestore: () => void }[] = [];
  afterEach(() => {
    for (const spy of warnings.splice(0)) spy.mockRestore();
  });

  test('without RATE_LIMIT_STORE_URL the server keeps limits in its own memory', () => {
    expect(limitStoreFor(undefined)).toBe(memoryLimitStore);
  });

  test('a Redis that never answers is given up on after the timeout', async () => {
    const redis = new FakeRedis();
    redis.hang = true;
    const store = new FallbackLimitStore(new RedisLimitStore(redis), new MemoryLimitStore(), 20);
    warnings.push(spyOn(logger, 'warn').mockImplementation(() => undefined));
    expect((await store.hit('hanging', 60_000, Date.now())).count).toBe(1);
  });

  test('an outage logs one warning a minute, not one per request', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    warnings.push(warn);
    const store = new FallbackLimitStore(
      new RedisLimitStore(unreachableRedis()),
      new MemoryLimitStore(),
      50
    );
    for (let i = 0; i < 5; i++) await store.hit('outage', 60_000, Date.now());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[1]?.error)).toContain('connection refused');
  });

  test('a configured Redis that is down still lets requests through, within limits', async () => {
    warnings.push(spyOn(logger, 'warn').mockImplementation(() => undefined));
    warnings.push(spyOn(logger, 'info').mockImplementation(() => undefined));
    const store = limitStoreFor('redis://127.0.0.1:1');
    expect(store).toBeInstanceOf(FallbackLimitStore);
    const k = `down-${crypto.randomUUID()}`;
    expect((await store.hit(k, 60_000, Date.now())).count).toBe(1);
    expect((await store.hit(k, 60_000, Date.now())).count).toBe(2);
  });
});

describe('rate limits shared through Redis', () => {
  let previous: LimitStore | null = null;
  afterEach(() => {
    if (previous) useLimitStore(previous);
    previous = null;
  });

  test('two server instances on one Redis enforce one limit between them', async () => {
    const redis = new FakeRedis();
    const instances = [new RedisLimitStore(redis), new RedisLimitStore(redis)];
    const app = new Hono();
    app.use('*', rateLimiter({ windowMs: 60_000, limit: 2, keyGenerator: () => 'shared-user' }));
    app.get('/ping', (c) => c.json({ ok: true }));
    const statuses: number[] = [];
    for (const instance of [0, 1, 0]) {
      previous ??= useLimitStore(instances[instance] as LimitStore);
      useLimitStore(instances[instance] as LimitStore);
      statuses.push((await app.request('/ping')).status);
    }
    expect(statuses).toEqual([200, 200, 429]);
  });

  test('a request repeated on another instance replays the first answer', async () => {
    const redis = new FakeRedis();
    let runs = 0;
    const app = new Hono();
    app.use('*', idempotency());
    app.post('/expenses', (c) => c.json({ run: ++runs }, 201));
    const send = async (instance: LimitStore) => {
      previous ??= useLimitStore(instance);
      useLimitStore(instance);
      const res = await app.request('/expenses', {
        method: 'POST',
        headers: { 'Idempotency-Key': 'retry' },
        body: '{}',
      });
      return { status: res.status, body: await res.json() };
    };
    const first = await send(new RedisLimitStore(redis));
    const again = await send(new RedisLimitStore(redis));
    expect(again).toEqual(first);
    expect(runs).toBe(1);
  });
});
