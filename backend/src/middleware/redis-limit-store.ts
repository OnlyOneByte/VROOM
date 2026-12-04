import { createHash } from 'node:crypto';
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

export const HIT_SCRIPT = [
  "local count = redis.call('INCR', KEYS[1])",
  "local left = redis.call('PTTL', KEYS[1])",
  "if left < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) left = tonumber(ARGV[1]) end",
  'return {count, left}',
].join('\n');

export const HIT_SCRIPT_SHA = createHash('sha1').update(HIT_SCRIPT).digest('hex');

export class RedisLimitStore implements LimitStore {
  constructor(
    private readonly redis: RedisCommands,
    private readonly prefix: string
  ) {}

  async hit(key: string, windowMs: number, now: number): Promise<RateWindow> {
    const args = ['1', `${this.prefix}rate:${key}`, String(windowMs)];
    const reply = await this.redis.send('EVALSHA', [HIT_SCRIPT_SHA, ...args]).catch((error) => {
      if (!String(error instanceof Error ? error.message : error).includes('NOSCRIPT')) throw error;
      return this.redis.send('EVAL', [HIT_SCRIPT, ...args]);
    });
    const [count, left] = reply as [number, number];
    return { count: Number(count), resetTime: now + Number(left) };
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
