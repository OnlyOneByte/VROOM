import type { Context, Next } from 'hono';
import { DEMO_USER_ID } from '../api/auth/demo-account';
import { CONFIG } from '../config';
import { createErrorResponse } from '../errors';
import { getClientRateKey } from '../utils/client-ip';
import { limitStore, memoryLimitStore } from './limit-store';

interface RateLimitConfig {
  windowMs: number;
  limit: number;
  keyGenerator: (c: Context) => string;
  message?: string;
}

let cleanupTimer: ReturnType<typeof setInterval> | null = null;

export function clearRateLimits(): void {
  memoryLimitStore.clear();
}

export function trackedRateLimitKeys(): number {
  return memoryLimitStore.trackedWindows();
}

function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(
    () => memoryLimitStore.dropExpiredWindows(Date.now()),
    CONFIG.rateLimit.cleanupInterval
  );
  if (cleanupTimer && typeof cleanupTimer === 'object' && 'unref' in cleanupTimer) {
    cleanupTimer.unref();
  }
}

export function rateLimiter(config: RateLimitConfig) {
  ensureCleanupTimer();
  return async (c: Context, next: Next) => {
    if (CONFIG.disableRateLimit) return next();

    const key = config.keyGenerator(c);
    const now = Date.now();
    const entry = await limitStore().hit(key, config.windowMs, now);

    if (entry.count > config.limit) {
      const retryAfter = Math.ceil((entry.resetTime - now) / 1000);
      return c.json(
        createErrorResponse('RATE_LIMIT_EXCEEDED', config.message || 'Too many requests', {
          retryAfter,
        }),
        429,
        {
          'Retry-After': retryAfter.toString(),
          'X-RateLimit-Limit': config.limit.toString(),
          'X-RateLimit-Remaining': '0',
          'X-RateLimit-Reset': entry.resetTime.toString(),
        }
      );
    }

    return next();
  };
}

interface ConcurrencyLimitConfig {
  limit: number;
  keyGenerator: (c: Context) => string;
  message: string;
  status: 429 | 503;
}

const BUSY_RETRY_AFTER_SECONDS = 5;

export function concurrencyLimiter(config: ConcurrencyLimitConfig) {
  const inFlight = new Map<string, number>();
  const code = config.status === 503 ? 'SERVER_BUSY' : 'RATE_LIMIT_EXCEEDED';
  return async (c: Context, next: Next) => {
    if (CONFIG.disableRateLimit) {
      await next();
      return;
    }
    const key = config.keyGenerator(c);
    const running = inFlight.get(key) ?? 0;
    if (running >= config.limit) {
      return c.json(
        createErrorResponse(code, config.message, { retryAfter: BUSY_RETRY_AFTER_SECONDS }),
        config.status,
        { 'Retry-After': String(BUSY_RETRY_AFTER_SECONDS) }
      );
    }
    inFlight.set(key, running + 1);
    const release = () => {
      const left = (inFlight.get(key) ?? 1) - 1;
      if (left > 0) inFlight.set(key, left);
      else inFlight.delete(key);
    };
    try {
      await next();
    } finally {
      const jobStillRunning = slotsHeldUntil.get(c);
      if (jobStillRunning) void jobStillRunning.finally(release);
      else release();
    }
  };
}

const slotsHeldUntil = new WeakMap<Context, Promise<unknown>>();

export function holdConcurrencySlotsUntil(c: Context, job: Promise<unknown>): void {
  slotsHeldUntil.set(
    c,
    job.catch(() => undefined)
  );
}

const heavyJobsPerUser = concurrencyLimiter({
  limit: 1,
  keyGenerator: (c) => `heavy-jobs:${c.get('user').id}`,
  message: 'Wait for your other import or restore to finish',
  status: 429,
});

const heavyJobsOnServer = concurrencyLimiter({
  limit: CONFIG.rateLimit.heavyJobsAtOnce,
  keyGenerator: () => 'heavy-jobs',
  message: 'The server is busy with other imports and restores. Try again in a moment.',
  status: 503,
});

export const heavyJobLimiter = (c: Context, next: Next) =>
  heavyJobsPerUser(c, async () => {
    const refused = await heavyJobsOnServer(c, next);
    if (refused) c.res = refused;
  });

const importPreviewsPerUser = concurrencyLimiter({
  limit: 2,
  keyGenerator: (c) => `import-previews:${c.get('user').id}`,
  message: 'Wait for your other import preview to finish',
  status: 429,
});

const importPreviewsOnServer = concurrencyLimiter({
  limit: CONFIG.rateLimit.importPreviewsAtOnce,
  keyGenerator: () => 'import-previews',
  message: 'The server is busy with other imports. Try again in a moment.',
  status: 503,
});

export const importPreviewJobLimiter = (c: Context, next: Next) =>
  importPreviewsPerUser(c, async () => {
    const refused = await importPreviewsOnServer(c, next);
    if (refused) c.res = refused;
  });

const globalLimits = (times: number, keyGenerator: (c: Context) => string): RateLimitConfig => ({
  get windowMs() {
    return CONFIG.rateLimit.global.windowMs;
  },
  get limit() {
    return CONFIG.rateLimit.global.limit * times;
  },
  get message() {
    return CONFIG.rateLimit.global.message;
  },
  keyGenerator,
});

export const globalRateLimiter = rateLimiter(
  globalLimits(1, (c) => {
    // Keys by trusted client IP: the raw X-Forwarded-For header is spoofable.
    const user = c.get('user');
    if (user?.id === DEMO_USER_ID) return `global:demo:${getClientRateKey(c)}`;
    return `global:${user?.id || getClientRateKey(c)}`;
  })
);

export const signedOutAbuseLimiter = rateLimiter(
  globalLimits(10, (c) => `global-ip:${getClientRateKey(c)}`)
);
