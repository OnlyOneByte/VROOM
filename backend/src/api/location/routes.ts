import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { CONFIG } from '../../config';
import { changeTracker, rateLimiter, requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { zValidator } from '../../utils/validation';
import { latE6Schema, lngE6Schema } from './point';
import { deleteLocations, nearbyPlaces } from './repository';
import { reverseGeocode } from './reverse';

const routes = new Hono();

routes.use('*', requireAuth);

const deleteBodySchema = z.object({ labels: z.boolean().default(false) }).strict();
const placesBodySchema = z.object({ latE6: latE6Schema, lngE6: lngE6Schema }).strict();

routes.post('/places', zValidator('json', placesBodySchema), authorize(ownAccount), async (c) => {
  const { latE6, lngE6 } = c.req.valid('json');
  const places = await nearbyPlaces(appContext().asyncDb, c.get('user').id, latE6, lngE6);
  return c.json({ success: true, data: places });
});

const reverseBodySchema = z
  .object({
    latE6: latE6Schema,
    lngE6: lngE6Schema,
    lang: z
      .string()
      .max(35)
      .regex(
        /^[A-Za-z]{2,3}(-[A-Za-z0-9]{1,8})*$/,
        'Language must be a language tag like en or de-CH'
      )
      .default('en'),
    prefer: z.enum(['fuel']).optional(),
  })
  .strict();

const reverseLimiter = rateLimiter({
  ...CONFIG.rateLimit.placeLookup,
  keyGenerator: (c) => `placeLookup:${c.get('user').id}`,
});

routes.post(
  '/reverse',
  zValidator('json', reverseBodySchema),
  authorize(ownAccount),
  reverseLimiter,
  async (c) => {
    const result = await reverseGeocode(
      appContext().asyncDb,
      c.get('user').id,
      c.req.valid('json')
    );
    return c.json({ success: true, data: result });
  }
);

routes.delete(
  '/',
  changeTracker,
  zValidator('json', deleteBodySchema),
  authorize(ownAccount),
  async (c) => {
    const { labels } = c.req.valid('json');
    const deleted = await deleteLocations(appContext().asyncDb, c.get('user').id, labels);
    return c.json({ success: true, data: deleted, message: 'Location data deleted' });
  }
);

export { routes };
