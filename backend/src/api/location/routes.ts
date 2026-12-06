import { Hono } from 'hono';
import { z } from 'zod';
import { appContext } from '../../app-context';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { zValidator } from '../../utils/validation';
import { deleteLocations } from './repository';

const routes = new Hono();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

const deleteBodySchema = z.object({ labels: z.boolean().default(false) }).strict();

routes.delete('/', zValidator('json', deleteBodySchema), authorize(ownAccount), async (c) => {
  const { labels } = c.req.valid('json');
  const deleted = await deleteLocations(appContext().asyncDb, c.get('user').id, labels);
  return c.json({ success: true, data: deleted, message: 'Location data deleted' });
});

export { routes };
