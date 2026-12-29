import { Hono } from 'hono';
import { NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, ownAccount } from '../../permissions/authorize';
import { buildPaginatedResponse } from '../../utils/pagination';
import { commonSchemas, zValidator } from '../../utils/validation';
import { withoutOwnerIds } from '../drivers/attribution';
import {
  fromPhotoEntity,
  parseUploadedPhoto,
  photoUploadLimiter,
  requestEntityOwner,
  requireEntryEdit,
  withPhotoAuthor,
} from './helpers';
import {
  countOrphanedPhotos,
  deletePhotoForEntity,
  listPhotosForEntity,
  removeOrphanedPhotos,
  uploadPhotoForEntity,
} from './photo-service';
import { photoThumbnail } from './thumbnail';

const routes = new Hono();

routes.use('*', requireAuth);
routes.use('*', changeTracker);

routes.get('/orphans', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const count = await countOrphanedPhotos(user.id);
  return c.json({ success: true, data: { count } });
});

routes.delete('/orphans', authorize(ownAccount), async (c) => {
  const user = c.get('user');
  const result = await removeOrphanedPhotos(user.id);
  return c.json({ success: true, data: result });
});

routes.get(
  '/:entityType/:entityId',
  zValidator('query', commonSchemas.pagination),
  authorize(fromPhotoEntity),
  async (c) => {
    const entityType = c.req.param('entityType');
    const entityId = c.req.param('entityId');
    if (!entityType || !entityId) throw new NotFoundError('Entity');

    const { limit, offset } = c.req.valid('query');
    const user = c.get('user');
    const ownerId = await requestEntityOwner(c, entityType, entityId);
    const result = await listPhotosForEntity(
      entityType,
      entityId,
      user.id,
      { limit, offset },
      ownerId
    );
    const rows = result.data.map((photo) => withoutOwnerIds(c, photo));
    return c.json(buildPaginatedResponse(rows, result.totalCount, limit, offset));
  }
);

routes.post(
  '/:entityType/:entityId',
  photoUploadLimiter,
  authorize(fromPhotoEntity),
  requireEntryEdit,
  async (c) => {
    const entityType = c.req.param('entityType');
    const entityId = c.req.param('entityId');
    if (!entityType || !entityId) throw new NotFoundError('Entity');

    const user = c.get('user');
    const file = await parseUploadedPhoto(c);

    const photo = await uploadPhotoForEntity(entityType, entityId, user.id, file);
    return c.json({ success: true, data: withoutOwnerIds(c, photo) }, 201);
  }
);

routes.get('/:entityType/:entityId/:photoId/thumbnail', authorize(fromPhotoEntity), async (c) => {
  const entityType = c.req.param('entityType');
  const entityId = c.req.param('entityId');
  const photoId = c.req.param('photoId');
  if (!entityType || !entityId || !photoId) throw new NotFoundError('Photo');

  return photoThumbnail(c, entityType, entityId, photoId);
});

routes.delete(
  '/:entityType/:entityId/:photoId',
  authorize(withPhotoAuthor(fromPhotoEntity)),
  requireEntryEdit,
  async (c) => {
    const entityType = c.req.param('entityType');
    const entityId = c.req.param('entityId');
    const photoId = c.req.param('photoId');
    if (!entityType || !entityId || !photoId) throw new NotFoundError('Photo');

    const user = c.get('user');
    await deletePhotoForEntity(entityType, entityId, photoId, user.id);
    return c.body(null, 204);
  }
);

export { routes };
