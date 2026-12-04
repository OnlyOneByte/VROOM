import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { Hono } from 'hono';
import { isLimitStorePrefix, isLimitStoreUrl } from '../../config';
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
import { connectRedis, type RedisCommands, RedisLimitStore } from '../redis-limit-store';

const LIVE_REDIS_URL = process.env.LIMIT_STORE_CONTRACT_REDIS_URL;

function redisStore(redis: RedisCommands): RedisLimitStore {
  return new RedisLimitStore(redis, 'vroom:');
}

function unreachableRedis(): FakeRedis {
  const redis = new FakeRedis();
  redis.failure = new Error('connection refused');
  return redis;
}

describeLimitStoreContract('memory', () => new MemoryLimitStore());
describeLimitStoreContract('redis', () => redisStore(new FakeRedis()));
describe.if(Boolean(LIVE_REDIS_URL))(
  'against the live Redis in LIMIT_STORE_CONTRACT_REDIS_URL',
  () => {
    const live = LIVE_REDIS_URL ? connectRedis(LIVE_REDIS_URL) : new FakeRedis();
    const prefix = `vroom-contract-${crypto.randomUUID()}:`;
    describeLimitStoreContract('redis (live)', () => new RedisLimitStore(live, prefix), 'real');
  }
);

test('every Redis key starts with the configured prefix', async () => {
  const redis = new FakeRedis();
  const store = new RedisLimitStore(redis, 'garage-2:');
  await store.hit('user-1', 60_000, Date.now());
  await store.setIdempotency(
    'user-1:k',
    { fingerprint: 'f', response: {}, timestamp: Date.now(), status: 201, respondedAsync: false },
    60_000
  );
  expect(redis.keys().sort()).toEqual(['garage-2:idempotency:user-1:k', 'garage-2:rate:user-1']);
});

describe('the Redis hit script', () => {
  afterEach(() => {
    setSystemTime();
  });

  test('is sent in full once, then by its hash', async () => {
    const redis = new FakeRedis();
    const store = redisStore(redis);
    await store.hit('sha', 60_000, Date.now());
    await store.hit('sha', 60_000, Date.now());
    expect(redis.commands).toEqual(['EVALSHA', 'EVAL', 'EVALSHA']);
  });

  test('is sent in full again after Redis forgets it', async () => {
    const redis = new FakeRedis();
    const store = redisStore(redis);
    await store.hit('flushed', 60_000, Date.now());
    redis.flushScripts();
    expect((await store.hit('flushed', 60_000, Date.now())).count).toBe(2);
    expect(redis.commands).toEqual(['EVALSHA', 'EVAL', 'EVALSHA', 'EVAL']);
  });

  test('gives a counter that has no expiry one, from the current hit', async () => {
    setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
    const redis = new FakeRedis();
    await redis.send('SET', ['vroom:rate:no-ttl', '5']);
    const window = await redisStore(redis).hit('no-ttl', 60_000, Date.now());
    expect(window).toEqual({ count: 6, resetTime: Date.now() + 60_000 });
    setSystemTime(new Date('2024-01-01T00:01:01.000Z'));
    expect((await redisStore(redis).hit('no-ttl', 60_000, Date.now())).count).toBe(1);
  });
});

describe('while Redis is unreachable', () => {
  let quiet: { mockRestore: () => void } | null = null;
  beforeAll(() => {
    quiet = spyOn(logger, 'warn').mockImplementation(() => undefined);
  });
  afterAll(() => quiet?.mockRestore());
  describeLimitStoreContract(
    'redis, unreachable, falling back to memory',
    () => new FallbackLimitStore(redisStore(unreachableRedis()), new MemoryLimitStore(), 50)
  );
});

describe('RATE_LIMIT_STORE_URL', () => {
  test.each([
    'redis://redis:6379',
    'rediss://:p%2Fw@cache.example.com:6380/2',
    'valkey://127.0.0.1',
  ])('accepts %s', (url) => {
    expect(isLimitStoreUrl(url)).toBe(true);
  });

  test.each(['http://redis:6379', 'redis://', 'redis://:ab/cd@redis:6379', 'redis:/redis'])(
    'refuses %s',
    (url) => {
      expect(isLimitStoreUrl(url)).toBe(false);
    }
  );
});

describe('RATE_LIMIT_STORE_PREFIX', () => {
  test.each(['vroom:', 'garage-2:', 'a', 'team.vroom_prod:', 'x'.repeat(64)])(
    'accepts %s',
    (prefix) => {
      expect(isLimitStorePrefix(prefix)).toBe(true);
    }
  );

  test.each(['', 'has space:', 'star*:', 'new\nline', 'braces{1}:', 'x'.repeat(65)])(
    'refuses %p',
    (prefix) => {
      expect(isLimitStorePrefix(prefix)).toBe(false);
    }
  );
});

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
    const store = new FallbackLimitStore(redisStore(redis), new MemoryLimitStore(), 20);
    warnings.push(spyOn(logger, 'warn').mockImplementation(() => undefined));
    expect((await store.hit('hanging', 60_000, Date.now())).count).toBe(1);
  });

  test('an outage logs one warning a minute, not one per request', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => undefined);
    warnings.push(warn);
    const store = new FallbackLimitStore(
      redisStore(unreachableRedis()),
      new MemoryLimitStore(),
      50
    );
    for (let i = 0; i < 5; i++) await store.hit('outage', 60_000, Date.now());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[1]?.error)).toContain('connection refused');
  });

  test('after a failure, Redis is left alone for a few seconds, then tried again', async () => {
    warnings.push(spyOn(logger, 'warn').mockImplementation(() => undefined));
    const redis = unreachableRedis();
    const store = new FallbackLimitStore(redisStore(redis), new MemoryLimitStore(), 50);
    try {
      setSystemTime(new Date('2024-01-01T00:00:00.000Z'));
      await store.hit('skip', 60_000, Date.now());
      const tried = redis.commands.length;
      await store.getIdempotency('skip', Date.now());
      expect(redis.commands.length).toBe(tried);
      redis.failure = null;
      setSystemTime(new Date('2024-01-01T00:00:06.000Z'));
      await store.hit('skip', 60_000, Date.now());
      expect(redis.commands.length).toBeGreaterThan(tried);
    } finally {
      setSystemTime();
    }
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
    const instances = [redisStore(redis), redisStore(redis)];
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
    const first = await send(redisStore(redis));
    const again = await send(redisStore(redis));
    expect(again).toEqual(first);
    expect(runs).toBe(1);
  });
});
