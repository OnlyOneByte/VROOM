import type { IdempotencyRecord, LimitStore, RateWindow } from './limit-store';

export interface RedisCommands {
  send(command: string, args: string[]): Promise<unknown>;
}

export function connectRedis(url: string): RedisCommands {
  const client = new Bun.RedisClient(url, {
    autoReconnect: false,
    enableOfflineQueue: false,
    connectionTimeout: 2_000,
  });
  let connecting: Promise<void> | null = null;
  return {
    async send(command, args) {
      if (!client.connected) {
        connecting ??= client.connect().finally(() => {
          connecting = null;
        });
        await connecting;
      }
      return client.send(command, args);
    },
  };
}

export class RedisLimitStore implements LimitStore {
  constructor(
    private readonly redis: RedisCommands,
    private readonly prefix = 'vroom:'
  ) {}

  async hit(key: string, windowMs: number, now: number): Promise<RateWindow> {
    const stored = `${this.prefix}rate:${key}`;
    const [count, , ttl] = await Promise.all([
      this.redis.send('INCR', [stored]),
      this.redis.send('PEXPIRE', [stored, String(windowMs), 'NX']),
      this.redis.send('PTTL', [stored]),
    ]);
    const left = Number(ttl);
    return { count: Number(count), resetTime: now + (left > 0 ? left : windowMs) };
  }

  async getIdempotency(key: string): Promise<IdempotencyRecord | undefined> {
    const stored = await this.redis.send('GET', [`${this.prefix}idempotency:${key}`]);
    return typeof stored === 'string' ? (JSON.parse(stored) as IdempotencyRecord) : undefined;
  }

  async setIdempotency(key: string, record: IdempotencyRecord, ttlMs: number): Promise<void> {
    await this.redis.send('SET', [
      `${this.prefix}idempotency:${key}`,
      JSON.stringify(record),
      'PX',
      String(ttlMs),
    ]);
  }
}
