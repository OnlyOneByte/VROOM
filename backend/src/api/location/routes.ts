import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { zValidator } from '../../utils/validation';
import { latE6Schema, lngE6Schema } from './point';
import { deleteLocations, nearbyPlaces } from './repository';

const routes = new Hono();

routes.use('*', requireAuth);

const deleteBodySchema = z.object({ labels: z.boolean().default(false) }).strict();
const placesBodySchema = z.object({ latE6: latE6Schema, lngE6: lngE6Schema }).strict();

routes.post('/places', zValidator('json', placesBodySchema), authorize(ownAccount), async (c) => {
  const { latE6, lngE6 } = c.req.valid('json');
  const places = await nearbyPlaces(appContext().asyncDb, c.get('user').id, latE6, lngE6);
  return c.json({ success: true, data: places });
});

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
