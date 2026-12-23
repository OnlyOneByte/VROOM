import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../../../app-context';
import { CONFIG } from '../../../../config';
import { firstRow } from '../../../../db/first-row';
import {
  type CalendarFeed,
  type CalendarFeedOptions,
  calendarFeeds,
  users,
} from '../../../../db/schema';
import { NotFoundError } from '../../../../errors';
import { rateLimiter, requireAuth } from '../../../../middleware';
import { authorize, ownAccount } from '../../../../permissions/authorize';
import { getClientRateKey } from '../../../../utils/client-ip';
import { isValidLocale } from '../../../../utils/money';
import { isValidTimeZone } from '../../../../utils/time-zone';
import { zValidator } from '../../../../utils/validation';
import { buildFeedEvents } from '../../feed-events';
import { toIcs } from '../../ics';

const routes = new Hono();

const FEED_PATH = '/calendar/feed/';
const TOKEN_LIKE = /[A-Za-z0-9_%-]{40,}/g;

export function redactFeedTokens(text: string): string {
  return text.replace(TOKEN_LIKE, '[redacted]');
}
const TOKEN_FILE = /^([A-Za-z0-9_-]{43})\.ics$/;

const DEFAULT_OPTIONS: CalendarFeedOptions = {
  reminders: true,
  insurance: true,
  loans: true,
  vehicleNames: false,
  amounts: false,
};

const optionsSchema = z
  .object({
    reminders: z.boolean(),
    insurance: z.boolean(),
    loans: z.boolean(),
    vehicleNames: z.boolean(),
    amounts: z.boolean(),
    timeZone: z.string().max(64).refine(isValidTimeZone, 'Unknown time zone'),
    locale: z.string().max(35).refine(isValidLocale, 'Unknown locale'),
  })
  .partial()
  .strict();

const feedRateLimiter = rateLimiter({
  ...CONFIG.rateLimit.calendar,
  keyGenerator: (c) => `calendar:${getClientRateKey(c)}`,
});

export function hashFeedToken(token: string): string {
  return new Bun.CryptoHasher('sha256').update(token).digest('hex');
}

function describe(feed: CalendarFeed | undefined) {
  if (!feed) return null;
  return { options: feed.options, createdAt: feed.createdAt, lastUsedAt: feed.lastUsedAt };
}

async function ownerIsDisabled(userId: string): Promise<boolean> {
  const owner = await appContext()
    .asyncDb.select({ disabledAt: users.disabledAt })
    .from(users)
    .where(eq(users.id, userId))
    .then(firstRow);
  return !owner || owner.disabledAt !== null;
}

async function feedOf(userId: string): Promise<CalendarFeed | undefined> {
  return appContext()
    .asyncDb.select()
    .from(calendarFeeds)
    .where(eq(calendarFeeds.userId, userId))
    .then(firstRow);
}

routes.get('/feed/:file', feedRateLimiter, async (c) => {
  const escaped = new URL(c.req.url).pathname.includes('%');
  const token = escaped ? undefined : TOKEN_FILE.exec(c.req.param('file') ?? '')?.[1];
  const feed = token
    ? await appContext()
        .asyncDb.select()
        .from(calendarFeeds)
        .where(eq(calendarFeeds.tokenHash, hashFeedToken(token)))
        .then(firstRow)
    : undefined;
  if (!feed || (await ownerIsDisabled(feed.userId))) throw new NotFoundError('Calendar feed');
  await appContext()
    .asyncDb.update(calendarFeeds)
    .set({ lastUsedAt: new Date() })
    .where(eq(calendarFeeds.id, feed.id));
  const body = toIcs(await buildFeedEvents(feed.userId, { ...DEFAULT_OPTIONS, ...feed.options }));
  return c.body(body, 200, {
    'Content-Type': 'text/calendar; charset=utf-8',
    'Cache-Control': 'private, max-age=900',
  });
});

routes.get('/feed', requireAuth, authorize(ownAccount), async (c) => {
  return c.json({ success: true, data: { feed: describe(await feedOf(c.get('user').id)) } });
});

routes.post(
  '/feed',
  requireAuth,
  zValidator('json', z.object({ options: optionsSchema.optional() }).strict()),
  authorize(ownAccount),
  async (c) => {
    const userId = c.get('user').id;
    const existing = await feedOf(userId);
    const options = { ...DEFAULT_OPTIONS, ...existing?.options, ...c.req.valid('json').options };
    const token = randomBytes(32).toString('base64url');
    const tokenHash = hashFeedToken(token);
    await appContext()
      .asyncDb.insert(calendarFeeds)
      .values({ userId, tokenHash, options })
      .onConflictDoUpdate({
        target: calendarFeeds.userId,
        set: { tokenHash, options, createdAt: new Date(), lastUsedAt: null },
      });
    return c.json(
      {
        success: true,
        data: { feed: describe(await feedOf(userId)), path: `${FEED_PATH}${token}.ics` },
      },
      201
    );
  }
);

routes.put(
  '/feed',
  requireAuth,
  zValidator('json', z.object({ options: optionsSchema }).strict()),
  authorize(ownAccount),
  async (c) => {
    const userId = c.get('user').id;
    const existing = await feedOf(userId);
    if (!existing) throw new NotFoundError('Calendar feed');
    await appContext()
      .asyncDb.update(calendarFeeds)
      .set({ options: { ...DEFAULT_OPTIONS, ...existing.options, ...c.req.valid('json').options } })
      .where(eq(calendarFeeds.id, existing.id));
    return c.json({ success: true, data: { feed: describe(await feedOf(userId)) } });
  }
);

routes.delete('/feed', requireAuth, authorize(ownAccount), async (c) => {
  await appContext()
    .asyncDb.delete(calendarFeeds)
    .where(eq(calendarFeeds.userId, c.get('user').id));
  return c.json({ success: true, data: { feed: null } });
});

export { routes };

export const REFERENCE_COMMIT = '716e30a906b9d03585298453e5a725bfd571bd24';
