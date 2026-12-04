import { CONFIG } from '../config';
import { logger } from '../utils/logger';
import { connectRedis, RedisLimitStore } from './redis-limit-store';

export interface RateWindow {
  count: number;
  resetTime: number;
}

export interface IdempotencyRecord {
  fingerprint: string;
  response: unknown;
  timestamp: number;
  status: number;
  respondedAsync: boolean;
}

export interface LimitStore {
  hit(key: string, windowMs: number, now: number): Promise<RateWindow>;
  getIdempotency(key: string, now: number): Promise<IdempotencyRecord | undefined>;
  setIdempotency(key: string, record: IdempotencyRecord, ttlMs: number): Promise<void>;
}

const IDEMPOTENCY_MAX_SIZE = 10_000;

export class MemoryLimitStore implements LimitStore {
  private readonly windows = new Map<string, RateWindow>();
  private readonly records = new Map<string, { record: IdempotencyRecord; expiresAt: number }>();
  private evictionCursor: Iterator<string> | null = null;

  async hit(key: string, windowMs: number, now: number): Promise<RateWindow> {
    const entry = this.windows.get(key);
    if (entry && entry.resetTime >= now) {
      entry.count++;
      return { ...entry };
    }
    this.startWindow(key, { count: 1, resetTime: now + windowMs });
    return { count: 1, resetTime: now + windowMs };
  }

  async getIdempotency(key: string, now: number): Promise<IdempotencyRecord | undefined> {
    const kept = this.records.get(key);
    if (!kept || now > kept.expiresAt) {
      this.records.delete(key);
      return undefined;
    }
    return kept.record;
  }

  async setIdempotency(key: string, record: IdempotencyRecord, ttlMs: number): Promise<void> {
    if (this.records.size >= IDEMPOTENCY_MAX_SIZE) {
      const now = Date.now();
      for (const [kept, { expiresAt }] of this.records.entries()) {
        if (now > expiresAt) this.records.delete(kept);
      }
    }
    this.records.set(key, { record, expiresAt: record.timestamp + ttlMs });
  }

  dropExpiredWindows(now: number): void {
    for (const [key, entry] of this.windows.entries()) {
      if (entry.resetTime < now) this.windows.delete(key);
    }
  }

  trackedWindows(): number {
    return this.windows.size;
  }

  clear(): void {
    this.windows.clear();
    this.records.clear();
    this.evictionCursor = null;
  }

  private startWindow(key: string, window: RateWindow): void {
    this.windows.delete(key);
    while (this.windows.size >= CONFIG.rateLimit.maxTrackedKeys) {
      if (!this.evictOldest()) break;
    }
    this.windows.set(key, window);
  }

  private evictOldest(): boolean {
    for (let attempt = 0; attempt < 2; attempt++) {
      this.evictionCursor ??= this.windows.keys();
      const next = this.evictionCursor.next();
      if (!next.done) {
        this.windows.delete(next.value);
        return true;
      }
      this.evictionCursor = null;
    }
    return false;
  }
}

const FALLBACK_WARNING_EVERY_MS = 60_000;
const PRIMARY_RETRY_AFTER_MS = 5_000;

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export class FallbackLimitStore implements LimitStore {
  private lastWarningAt = Number.NEGATIVE_INFINITY;
  private skipPrimaryUntil = 0;

  constructor(
    private readonly primary: LimitStore,
    private readonly fallback: LimitStore,
    private readonly timeoutMs: number
  ) {}

  hit(key: string, windowMs: number, now: number): Promise<RateWindow> {
    return this.attempt((store) => store.hit(key, windowMs, now));
  }

  getIdempotency(key: string, now: number): Promise<IdempotencyRecord | undefined> {
    return this.attempt((store) => store.getIdempotency(key, now));
  }

  setIdempotency(key: string, record: IdempotencyRecord, ttlMs: number): Promise<void> {
    return this.attempt((store) => store.setIdempotency(key, record, ttlMs));
  }

  private async attempt<T>(run: (store: LimitStore) => Promise<T>): Promise<T> {
    if (Date.now() < this.skipPrimaryUntil) return run(this.fallback);
    try {
      return await withTimeout(run(this.primary), this.timeoutMs);
    } catch (error) {
      this.skipPrimaryUntil = Date.now() + PRIMARY_RETRY_AFTER_MS;
      this.warn(error);
      return run(this.fallback);
    }
  }

  private warn(error: unknown): void {
    const now = Date.now();
    if (now - this.lastWarningAt < FALLBACK_WARNING_EVERY_MS) return;
    this.lastWarningAt = now;
    logger.warn(
      'The rate-limit store is unreachable; this process enforces limits and idempotency keys from its own memory until it answers',
      { error: error instanceof Error ? error.message : String(error) }
    );
  }
}

export const memoryLimitStore = new MemoryLimitStore();

export function limitStoreFor(url: string | undefined): LimitStore {
  if (!url) return memoryLimitStore;
  logger.info('Rate limits and idempotency keys are shared through Redis', {
    host: new URL(url).host,
  });
  return new FallbackLimitStore(
    new RedisLimitStore(connectRedis(url), CONFIG.rateLimit.storePrefix),
    memoryLimitStore,
    CONFIG.rateLimit.storeTimeoutMs
  );
}

let activeStore: LimitStore = limitStoreFor(CONFIG.rateLimit.storeUrl);

export function limitStore(): LimitStore {
  return activeStore;
}

export function useLimitStore(store: LimitStore): LimitStore {
  const previous = activeStore;
  activeStore = store;
  return previous;
}
